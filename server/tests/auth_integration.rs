mod common;

use std::{
    env,
    net::{Ipv4Addr, SocketAddr},
    sync::Arc,
    time::Duration,
};

use axum::{
    body::Body,
    extract::ConnectInfo,
    http::{header::AUTHORIZATION, HeaderMap, Method, Request, StatusCode},
    Router,
};
use chat_server::{
    auth::token::{Claims, AUDIENCE, ISSUER},
    build_router,
    config::AuthConfig,
    database::Database,
    state::AppState,
};
use http_body_util::BodyExt;
use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};
use serde_json::{json, Value};
use sqlx::{postgres::PgPoolOptions, PgPool};
use tower::ServiceExt;
use uuid::Uuid;

const PASSWORD: &str = "correct horse battery 1";
const LOCALHOST: Ipv4Addr = Ipv4Addr::LOCALHOST;

struct TestApp {
    router: Router,
    pool: PgPool,
    auth: AuthConfig,
}

struct TestResponse {
    status: StatusCode,
    headers: HeaderMap,
    raw: String,
    json: Value,
}

async fn setup(max_requests: u32) -> Option<TestApp> {
    dotenvy::dotenv().ok();
    let database_url = match env::var("TEST_DATABASE_URL").or_else(|_| env::var("DATABASE_URL")) {
        Ok(url) => url,
        Err(_) => {
            eprintln!(
                "skipping authentication integration test: set DATABASE_URL or TEST_DATABASE_URL"
            );
            return None;
        }
    };
    let pool = PgPoolOptions::new()
        .max_connections(5)
        .acquire_timeout(Duration::from_secs(2))
        .connect(&database_url)
        .await
        .expect("connect to authentication test database");
    let database = Database::from_pool(pool.clone());
    database.migrate().await.expect("run auth migrations");
    let auth = common::auth_config_with_rate_limit(max_requests);
    let state =
        Arc::new(AppState::new(database, auth.clone()).expect("build authentication test state"));
    Some(TestApp {
        router: build_router(state, None),
        pool,
        auth,
    })
}

async fn call(
    app: &TestApp,
    method: Method,
    uri: &str,
    body: Option<Value>,
    bearer: Option<&str>,
    address: Ipv4Addr,
) -> TestResponse {
    let raw_body = body.map(|body| body.to_string());
    call_raw(app, method, uri, raw_body, bearer, address).await
}

async fn call_raw(
    app: &TestApp,
    method: Method,
    uri: &str,
    body: Option<String>,
    bearer: Option<&str>,
    address: Ipv4Addr,
) -> TestResponse {
    let mut builder = Request::builder().method(method).uri(uri);
    if body.is_some() {
        builder = builder.header("content-type", "application/json");
    }
    if let Some(token) = bearer {
        builder = builder.header(AUTHORIZATION, format!("Bearer {token}"));
    }
    let mut request = builder
        .body(body.map_or_else(Body::empty, Body::from))
        .expect("build authentication test request");
    request
        .extensions_mut()
        .insert(ConnectInfo(SocketAddr::from((address, 42_000))));

    let response = app
        .router
        .clone()
        .oneshot(request)
        .await
        .expect("authentication test response");
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("read authentication test body")
        .to_bytes();
    let raw = String::from_utf8(bytes.to_vec()).expect("UTF-8 response body");
    let json = if raw.is_empty() {
        Value::Null
    } else {
        serde_json::from_str(&raw).expect("JSON response body")
    };
    TestResponse {
        status,
        headers,
        raw,
        json,
    }
}

fn identity() -> (String, String) {
    let unique = Uuid::new_v4().simple().to_string();
    (
        format!("user_{}", &unique[..12]),
        format!("{}@example.com", &unique[..16]),
    )
}

fn registration(username: &str, email: &str) -> Value {
    json!({
        "username": username,
        "email": email,
        "password": PASSWORD,
    })
}

async fn register(app: &TestApp, username: &str, email: &str) -> TestResponse {
    call(
        app,
        Method::POST,
        "/api/auth/register",
        Some(registration(username, email)),
        None,
        LOCALHOST,
    )
    .await
}

async fn login(app: &TestApp, email: &str, password: &str) -> TestResponse {
    call(
        app,
        Method::POST,
        "/api/auth/login",
        Some(json!({ "email": email, "password": password })),
        None,
        LOCALHOST,
    )
    .await
}

async fn create_account(app: &TestApp) -> (String, String) {
    let (username, email) = identity();
    let response = register(app, &username, &email).await;
    assert_eq!(response.status, StatusCode::CREATED, "{}", response.raw);
    (username, email)
}

#[tokio::test]
async fn registration_login_me_and_logout_form_a_revocable_session_flow() {
    let Some(app) = setup(1_000).await else {
        return;
    };
    let (username, email) = identity();

    let response = register(&app, &username.to_uppercase(), &email.to_uppercase()).await;
    assert_eq!(response.status, StatusCode::CREATED, "{}", response.raw);
    assert_eq!(response.json["username"], username);
    assert_eq!(response.json["email"], email);
    assert!(response.json.get("id").is_some());
    assert!(!response.raw.contains("password"));
    assert!(!response.raw.contains(PASSWORD));

    let stored_hash =
        sqlx::query_scalar::<_, String>("SELECT password_hash FROM users WHERE email = $1")
            .bind(&email)
            .fetch_one(&app.pool)
            .await
            .expect("read stored password hash");
    assert!(stored_hash.starts_with("$argon2id$"));
    assert_ne!(stored_hash, PASSWORD);
    assert!(!stored_hash.contains(PASSWORD));

    let response = login(&app, &email, PASSWORD).await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.raw);
    assert_eq!(response.json["token_type"], "Bearer");
    assert_eq!(response.json["expires_in"], 900);
    assert!(!response.raw.contains("password_hash"));
    let token = response.json["access_token"]
        .as_str()
        .expect("access token string")
        .to_owned();

    let response = call(
        &app,
        Method::GET,
        "/api/auth/me",
        None,
        Some(&token),
        LOCALHOST,
    )
    .await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.raw);
    assert_eq!(response.json["username"], username);
    assert_eq!(response.json["email"], email);
    assert!(!response.raw.contains("password"));

    let response = call(
        &app,
        Method::POST,
        "/api/auth/logout",
        None,
        Some(&token),
        LOCALHOST,
    )
    .await;
    assert_eq!(response.status, StatusCode::NO_CONTENT, "{}", response.raw);
    assert!(response.raw.is_empty());

    let response = call(
        &app,
        Method::GET,
        "/api/auth/me",
        None,
        Some(&token),
        LOCALHOST,
    )
    .await;
    assert_eq!(response.status, StatusCode::UNAUTHORIZED);
    assert_eq!(response.json["error"]["code"], "unauthorized");

    app.pool.close().await;
}

#[tokio::test]
async fn duplicate_email_and_username_return_the_same_conflict() {
    let Some(app) = setup(1_000).await else {
        return;
    };
    let (username, email) = create_account(&app).await;
    let (other_username, other_email) = identity();

    let duplicate_email = register(&app, &other_username, &email).await;
    let duplicate_username = register(&app, &username, &other_email).await;
    assert_eq!(duplicate_email.status, StatusCode::CONFLICT);
    assert_eq!(duplicate_username.status, StatusCode::CONFLICT);
    assert_eq!(duplicate_email.json, duplicate_username.json);
    assert_eq!(duplicate_email.json["error"]["code"], "account_exists");
    assert!(!duplicate_email.raw.contains(&email));
    assert!(!duplicate_username.raw.contains(&username));

    app.pool.close().await;
}

#[tokio::test]
async fn wrong_password_and_unknown_email_are_indistinguishable() {
    let Some(app) = setup(1_000).await else {
        return;
    };
    let (_, email) = create_account(&app).await;

    let wrong_password = login(&app, &email, "wrong password 1").await;
    let unknown_email = login(&app, "nobody@example.com", PASSWORD).await;
    assert_eq!(wrong_password.status, StatusCode::UNAUTHORIZED);
    assert_eq!(unknown_email.status, StatusCode::UNAUTHORIZED);
    assert_eq!(wrong_password.json, unknown_email.json);
    assert_eq!(wrong_password.json["error"]["code"], "invalid_credentials");
    assert!(!wrong_password.raw.contains(&email));

    app.pool.close().await;
}

#[tokio::test]
async fn protected_routes_reject_missing_invalid_and_expired_tokens() {
    let Some(app) = setup(1_000).await else {
        return;
    };

    for token in [None, Some("not-a-jwt")] {
        let response = call(&app, Method::GET, "/api/auth/me", None, token, LOCALHOST).await;
        assert_eq!(response.status, StatusCode::UNAUTHORIZED);
        assert_eq!(response.json["error"]["code"], "unauthorized");
    }

    let now = jsonwebtoken::get_current_timestamp() as usize;
    let expired_claims = Claims {
        sub: Uuid::new_v4().to_string(),
        sid: Uuid::new_v4().to_string(),
        iss: ISSUER.to_owned(),
        aud: AUDIENCE.to_owned(),
        iat: now - 120,
        exp: now - 60,
    };
    let expired = encode(
        &Header::new(Algorithm::HS256),
        &expired_claims,
        &EncodingKey::from_secret(app.auth.jwt_secret().as_bytes()),
    )
    .expect("encode expired test token");
    let response = call(
        &app,
        Method::GET,
        "/api/auth/me",
        None,
        Some(&expired),
        LOCALHOST,
    )
    .await;
    assert_eq!(response.status, StatusCode::UNAUTHORIZED);
    assert_eq!(response.json["error"]["code"], "unauthorized");

    let other_secret = format!("{}{}", Uuid::new_v4(), Uuid::new_v4());
    let wrong_signature = encode(
        &Header::new(Algorithm::HS256),
        &Claims {
            exp: now + 300,
            ..expired_claims
        },
        &EncodingKey::from_secret(other_secret.as_bytes()),
    )
    .expect("encode incorrectly signed test token");
    let response = call(
        &app,
        Method::GET,
        "/api/auth/me",
        None,
        Some(&wrong_signature),
        LOCALHOST,
    )
    .await;
    assert_eq!(response.status, StatusCode::UNAUTHORIZED);

    app.pool.close().await;
}

#[tokio::test]
async fn validation_and_json_errors_are_sanitized_and_consistent() {
    let Some(app) = setup(1_000).await else {
        return;
    };

    let response = call(
        &app,
        Method::POST,
        "/api/auth/register",
        Some(json!({
            "username": "bad name",
            "email": "not-an-email",
            "password": "onlyletters"
        })),
        None,
        LOCALHOST,
    )
    .await;
    assert_eq!(response.status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(response.json["error"]["code"], "validation_failed");
    let details = response.json["error"]["details"]
        .as_array()
        .expect("validation details");
    for field in ["username", "email", "password"] {
        assert!(details.iter().any(|issue| issue["field"] == field));
    }
    assert!(!response.raw.contains("onlyletters"));
    assert!(!response.raw.contains("bad name"));

    let response = call_raw(
        &app,
        Method::POST,
        "/api/auth/register",
        Some("{not-json".to_owned()),
        None,
        LOCALHOST,
    )
    .await;
    assert_eq!(response.status, StatusCode::BAD_REQUEST);
    assert_eq!(response.json["error"]["code"], "invalid_json");

    app.pool.close().await;
}

#[tokio::test]
async fn authentication_rate_limit_applies_per_client_address() {
    let Some(app) = setup(2).await else {
        return;
    };
    let (username, email) = identity();

    for _ in 0..2 {
        let response = login(&app, "nobody@example.com", PASSWORD).await;
        assert_eq!(response.status, StatusCode::UNAUTHORIZED);
    }

    let response = register(&app, &username, &email).await;
    assert_eq!(response.status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(response.json["error"]["code"], "rate_limited");
    assert!(response.headers.contains_key("retry-after"));

    let response = call(
        &app,
        Method::POST,
        "/api/auth/login",
        Some(json!({ "email": "nobody@example.com", "password": PASSWORD })),
        None,
        Ipv4Addr::new(127, 0, 0, 2),
    )
    .await;
    assert_eq!(response.status, StatusCode::UNAUTHORIZED);

    app.pool.close().await;
}
