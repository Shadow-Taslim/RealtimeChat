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
    http::{header::AUTHORIZATION, Method, Request, StatusCode},
    Router,
};
use chat_server::{build_router, database::Database, state::AppState};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use sqlx::{postgres::PgPoolOptions, PgPool};
use tower::ServiceExt;
use uuid::Uuid;

const PASSWORD: &str = "correct horse battery 1";

struct TestApp {
    router: Router,
    pool: PgPool,
}

struct TestResponse {
    status: StatusCode,
    raw: String,
    json: Value,
}

struct TestUser {
    id: Uuid,
    username: String,
    email: String,
    token: String,
}

async fn setup() -> Option<TestApp> {
    dotenvy::dotenv().ok();
    let database_url = match env::var("TEST_DATABASE_URL").or_else(|_| env::var("DATABASE_URL")) {
        Ok(url) => url,
        Err(_) => {
            eprintln!(
                "skipping conversation integration test: set DATABASE_URL or TEST_DATABASE_URL"
            );
            return None;
        }
    };
    let pool = PgPoolOptions::new()
        .max_connections(8)
        .acquire_timeout(Duration::from_secs(2))
        .connect(&database_url)
        .await
        .expect("connect to conversation test database");
    let database = Database::from_pool(pool.clone());
    database
        .migrate()
        .await
        .expect("run conversation migrations");
    let state = Arc::new(
        AppState::new(database, common::auth_config()).expect("build conversation test state"),
    );
    Some(TestApp {
        router: build_router(state, None),
        pool,
    })
}

async fn call(
    app: &TestApp,
    method: Method,
    uri: &str,
    body: Option<Value>,
    bearer: Option<&str>,
) -> TestResponse {
    let mut builder = Request::builder().method(method).uri(uri);
    if body.is_some() {
        builder = builder.header("content-type", "application/json");
    }
    if let Some(token) = bearer {
        builder = builder.header(AUTHORIZATION, format!("Bearer {token}"));
    }
    let mut request = builder
        .body(body.map_or_else(Body::empty, |body| Body::from(body.to_string())))
        .expect("build conversation test request");
    request
        .extensions_mut()
        .insert(ConnectInfo(SocketAddr::from((Ipv4Addr::LOCALHOST, 42_000))));

    let response = app
        .router
        .clone()
        .oneshot(request)
        .await
        .expect("conversation test response");
    let status = response.status();
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("read conversation test body")
        .to_bytes();
    let raw = String::from_utf8(bytes.to_vec()).expect("UTF-8 response body");
    let json = if raw.is_empty() {
        Value::Null
    } else {
        serde_json::from_str(&raw).unwrap_or(Value::Null)
    };
    TestResponse { status, raw, json }
}

fn identity() -> (String, String) {
    let unique = Uuid::new_v4().simple().to_string();
    (
        format!("user_{}", &unique[..16]),
        format!("{}@example.com", &unique[..16]),
    )
}

async fn create_user(app: &TestApp) -> TestUser {
    let (username, email) = identity();
    create_user_with_name(app, username, email).await
}

async fn create_user_with_name(app: &TestApp, username: String, email: String) -> TestUser {
    let response = call(
        app,
        Method::POST,
        "/api/auth/register",
        Some(json!({"username": username, "email": email, "password": PASSWORD})),
        None,
    )
    .await;
    assert_eq!(response.status, StatusCode::CREATED, "{}", response.raw);
    let id = Uuid::parse_str(response.json["id"].as_str().expect("registered user id"))
        .expect("valid registered user UUID");

    let response = call(
        app,
        Method::POST,
        "/api/auth/login",
        Some(json!({"email": email, "password": PASSWORD})),
        None,
    )
    .await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.raw);
    let token = response.json["access_token"]
        .as_str()
        .expect("access token")
        .to_owned();
    TestUser {
        id,
        username,
        email,
        token,
    }
}

async fn create_group(
    app: &TestApp,
    owner: &TestUser,
    name: &str,
    members: &[Uuid],
) -> TestResponse {
    call(
        app,
        Method::POST,
        "/api/conversations/group",
        Some(json!({"name": name, "member_ids": members})),
        Some(&owner.token),
    )
    .await
}

fn response_id(response: &TestResponse) -> Uuid {
    Uuid::parse_str(response.json["id"].as_str().expect("conversation id"))
        .expect("valid conversation UUID")
}

fn member_role(response: &TestResponse, user_id: Uuid) -> Option<String> {
    response.json["members"].as_array().and_then(|members| {
        members
            .iter()
            .find(|member| member["user"]["id"] == user_id.to_string())
            .map(|member| member["role"].as_str().expect("member role").to_owned())
    })
}

#[tokio::test]
async fn profiles_expose_only_public_fields_and_updates_are_validated() {
    let Some(app) = setup().await else { return };
    let user = create_user(&app).await;
    let viewer = create_user(&app).await;
    let uri = format!("/api/users/{}", user.id);

    let response = call(&app, Method::GET, &uri, None, None).await;
    assert_eq!(response.status, StatusCode::UNAUTHORIZED);
    let response = call(&app, Method::GET, &uri, None, Some(&viewer.token)).await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.raw);
    assert_eq!(response.json["id"], user.id.to_string());
    assert_eq!(response.json["username"], user.username);
    assert!(response.json.get("email").is_none());
    assert!(!response.raw.contains(&user.email));
    assert!(!response.raw.to_lowercase().contains("password"));

    let missing = call(
        &app,
        Method::GET,
        &format!("/api/users/{}", Uuid::new_v4()),
        None,
        Some(&viewer.token),
    )
    .await;
    assert_eq!(missing.status, StatusCode::NOT_FOUND);

    let empty = call(
        &app,
        Method::PATCH,
        "/api/users/me",
        Some(json!({})),
        Some(&user.token),
    )
    .await;
    assert_eq!(empty.status, StatusCode::UNPROCESSABLE_ENTITY);
    let blank = call(
        &app,
        Method::PATCH,
        "/api/users/me",
        Some(json!({"username": "   "})),
        Some(&user.token),
    )
    .await;
    assert_eq!(blank.status, StatusCode::UNPROCESSABLE_ENTITY);

    let updated_name = format!("UPDATED_{}", &Uuid::new_v4().simple().to_string()[..10]);
    let updated = call(
        &app,
        Method::PATCH,
        "/api/users/me",
        Some(json!({"username": updated_name})),
        Some(&user.token),
    )
    .await;
    assert_eq!(updated.status, StatusCode::OK, "{}", updated.raw);
    assert_eq!(updated.json["username"], updated_name.to_lowercase());
    assert_eq!(updated.json["email"], user.email);
    assert!(!updated.raw.to_lowercase().contains("password"));

    let conflict = call(
        &app,
        Method::PATCH,
        "/api/users/me",
        Some(json!({"username": viewer.username})),
        Some(&user.token),
    )
    .await;
    assert_eq!(conflict.status, StatusCode::CONFLICT);
    app.pool.close().await;
}

#[tokio::test]
async fn user_search_is_authenticated_ordered_paginated_and_public() {
    let Some(app) = setup().await else { return };
    let prefix = format!("search{}", &Uuid::new_v4().simple().to_string()[..10]);
    let viewer = create_user(&app).await;
    for index in 0..3 {
        let username = format!("{prefix}_{index}");
        let email = format!("{prefix}_{index}@example.com");
        create_user_with_name(&app, username, email).await;
    }

    let first = call(
        &app,
        Method::GET,
        &format!("/api/users/search?q={prefix}&page=1&per_page=2"),
        None,
        Some(&viewer.token),
    )
    .await;
    assert_eq!(first.status, StatusCode::OK, "{}", first.raw);
    assert_eq!(first.json["items"].as_array().expect("users").len(), 2);
    assert_eq!(first.json["total"], 3);
    assert_eq!(first.json["total_pages"], 2);
    assert_eq!(first.json["page"], 1);
    assert_eq!(first.json["items"][0]["username"], format!("{prefix}_0"));
    assert!(first.json["items"][0].get("email").is_none());
    assert!(!first.raw.contains("@example.com"));

    let second = call(
        &app,
        Method::GET,
        &format!("/api/users/search?q={prefix}&page=2&per_page=2"),
        None,
        Some(&viewer.token),
    )
    .await;
    assert_eq!(second.status, StatusCode::OK);
    assert_eq!(second.json["items"].as_array().expect("users").len(), 1);
    assert_eq!(second.json["items"][0]["username"], format!("{prefix}_2"));

    for uri in [
        format!("/api/users/search?q={prefix}&per_page=101"),
        "/api/users/search?q=%20%20%20".to_owned(),
    ] {
        let response = call(&app, Method::GET, &uri, None, Some(&viewer.token)).await;
        assert_eq!(response.status, StatusCode::UNPROCESSABLE_ENTITY, "{uri}");
    }
    let unauthenticated = call(
        &app,
        Method::GET,
        &format!("/api/users/search?q={prefix}"),
        None,
        None,
    )
    .await;
    assert_eq!(unauthenticated.status, StatusCode::UNAUTHORIZED);
    app.pool.close().await;
}

#[tokio::test]
async fn direct_conversations_are_idempotent_private_and_immutable() {
    let Some(app) = setup().await else { return };
    let first = create_user(&app).await;
    let second = create_user(&app).await;
    let outsider = create_user(&app).await;

    let self_chat = call(
        &app,
        Method::POST,
        "/api/conversations/direct",
        Some(json!({"user_id": first.id})),
        Some(&first.token),
    )
    .await;
    assert_eq!(self_chat.status, StatusCode::BAD_REQUEST);
    let missing = call(
        &app,
        Method::POST,
        "/api/conversations/direct",
        Some(json!({"user_id": Uuid::new_v4()})),
        Some(&first.token),
    )
    .await;
    assert_eq!(missing.status, StatusCode::NOT_FOUND);

    let create_body = Some(json!({"user_id": second.id}));
    let (created, concurrent) = tokio::join!(
        call(
            &app,
            Method::POST,
            "/api/conversations/direct",
            create_body.clone(),
            Some(&first.token),
        ),
        call(
            &app,
            Method::POST,
            "/api/conversations/direct",
            create_body,
            Some(&first.token),
        )
    );
    for response in [&created, &concurrent] {
        assert!(
            response.status == StatusCode::CREATED || response.status == StatusCode::OK,
            "{}",
            response.raw
        );
        assert_eq!(response.json["kind"], "direct");
        assert_eq!(
            response.json["members"].as_array().expect("members").len(),
            2
        );
        assert!(!response.raw.contains("password"));
        assert!(!response.raw.contains("@example.com"));
        assert!(response.json.get("direct_user_low").is_none());
    }
    let conversation_id = response_id(&created);
    assert_eq!(response_id(&concurrent), conversation_id);

    let reverse = call(
        &app,
        Method::POST,
        "/api/conversations/direct",
        Some(json!({"user_id": first.id})),
        Some(&second.token),
    )
    .await;
    assert_eq!(reverse.status, StatusCode::OK);
    assert_eq!(response_id(&reverse), conversation_id);
    let stored = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM conversations WHERE kind = 'direct' AND \
         ((direct_user_low = $1 AND direct_user_high = $2) OR \
          (direct_user_low = $2 AND direct_user_high = $1))",
    )
    .bind(first.id)
    .bind(second.id)
    .fetch_one(&app.pool)
    .await
    .expect("count direct conversations");
    assert_eq!(stored, 1);

    let details_uri = format!("/api/conversations/{conversation_id}");
    let details = call(&app, Method::GET, &details_uri, None, Some(&second.token)).await;
    assert_eq!(details.status, StatusCode::OK);
    let hidden = call(&app, Method::GET, &details_uri, None, Some(&outsider.token)).await;
    assert_eq!(hidden.status, StatusCode::NOT_FOUND);
    let missing_auth = call(&app, Method::GET, &details_uri, None, None).await;
    assert_eq!(missing_auth.status, StatusCode::UNAUTHORIZED);

    let list = call(
        &app,
        Method::GET,
        "/api/conversations",
        None,
        Some(&first.token),
    )
    .await;
    assert_eq!(list.status, StatusCode::OK);
    assert_eq!(list.json["total"], 1);
    assert_eq!(list.json["items"][0]["id"], conversation_id.to_string());
    let outsider_list = call(
        &app,
        Method::GET,
        "/api/conversations",
        None,
        Some(&outsider.token),
    )
    .await;
    assert_eq!(outsider_list.json["total"], 0);
    assert!(outsider_list.json["items"]
        .as_array()
        .expect("items")
        .is_empty());

    let add = call(
        &app,
        Method::POST,
        &format!("/api/conversations/{conversation_id}/members"),
        Some(json!({"member_ids": [outsider.id]})),
        Some(&first.token),
    )
    .await;
    assert_eq!(add.status, StatusCode::BAD_REQUEST);
    let remove = call(
        &app,
        Method::DELETE,
        &format!("/api/conversations/{conversation_id}/members/{}", second.id),
        None,
        Some(&first.token),
    )
    .await;
    assert_eq!(remove.status, StatusCode::BAD_REQUEST);
    app.pool.close().await;
}

#[tokio::test]
async fn group_roles_membership_validation_and_authorization_are_enforced() {
    let Some(app) = setup().await else { return };
    let owner = create_user(&app).await;
    let member = create_user(&app).await;
    let added = create_user(&app).await;
    let outsider = create_user(&app).await;
    let group_name = format!("Weekend {}", Uuid::new_v4().simple());

    let created = create_group(&app, &owner, &format!("  {group_name}  "), &[member.id]).await;
    assert_eq!(created.status, StatusCode::CREATED, "{}", created.raw);
    assert_eq!(created.json["kind"], "group");
    assert_eq!(created.json["name"], group_name);
    assert_eq!(member_role(&created, owner.id).as_deref(), Some("owner"));
    assert_eq!(member_role(&created, member.id).as_deref(), Some("member"));
    assert_eq!(
        created.json["members"].as_array().expect("members").len(),
        2
    );
    assert!(!created.raw.contains("@example.com"));
    let conversation_id = response_id(&created);

    let duplicate = create_group(&app, &owner, "Duplicate IDs", &[member.id, member.id]).await;
    assert_eq!(duplicate.status, StatusCode::UNPROCESSABLE_ENTITY);
    let owner_in_list = create_group(&app, &owner, "Owner Duplicate", &[owner.id]).await;
    assert_eq!(owner_in_list.status, StatusCode::UNPROCESSABLE_ENTITY);
    let unknown = create_group(&app, &owner, "Unknown User", &[Uuid::new_v4()]).await;
    assert_eq!(unknown.status, StatusCode::UNPROCESSABLE_ENTITY);

    let details_uri = format!("/api/conversations/{conversation_id}");
    let member_details = call(&app, Method::GET, &details_uri, None, Some(&member.token)).await;
    assert_eq!(member_details.status, StatusCode::OK);
    let outsider_details = call(&app, Method::GET, &details_uri, None, Some(&outsider.token)).await;
    assert_eq!(outsider_details.status, StatusCode::NOT_FOUND);

    let members_uri = format!("/api/conversations/{conversation_id}/members");
    let outsider_add = call(
        &app,
        Method::POST,
        &members_uri,
        Some(json!({"member_ids": [Uuid::new_v4()]})),
        Some(&outsider.token),
    )
    .await;
    assert_eq!(outsider_add.status, StatusCode::NOT_FOUND);
    let member_add = call(
        &app,
        Method::POST,
        &members_uri,
        Some(json!({"member_ids": [added.id]})),
        Some(&member.token),
    )
    .await;
    assert_eq!(member_add.status, StatusCode::FORBIDDEN);
    let unknown_add = call(
        &app,
        Method::POST,
        &members_uri,
        Some(json!({"member_ids": [Uuid::new_v4()]})),
        Some(&owner.token),
    )
    .await;
    assert_eq!(unknown_add.status, StatusCode::UNPROCESSABLE_ENTITY);

    let atomic_conflict = call(
        &app,
        Method::POST,
        &members_uri,
        Some(json!({"member_ids": [member.id, added.id]})),
        Some(&owner.token),
    )
    .await;
    assert_eq!(atomic_conflict.status, StatusCode::CONFLICT);
    let not_partially_added = call(&app, Method::GET, &details_uri, None, Some(&added.token)).await;
    assert_eq!(not_partially_added.status, StatusCode::NOT_FOUND);

    let owner_add = call(
        &app,
        Method::POST,
        &members_uri,
        Some(json!({"member_ids": [added.id]})),
        Some(&owner.token),
    )
    .await;
    assert_eq!(owner_add.status, StatusCode::OK, "{}", owner_add.raw);
    assert_eq!(member_role(&owner_add, added.id).as_deref(), Some("member"));
    let duplicate_add = call(
        &app,
        Method::POST,
        &members_uri,
        Some(json!({"member_ids": [added.id]})),
        Some(&owner.token),
    )
    .await;
    assert_eq!(duplicate_add.status, StatusCode::CONFLICT);

    let remove_added_uri = format!("{members_uri}/{}", added.id);
    let member_remove = call(
        &app,
        Method::DELETE,
        &remove_added_uri,
        None,
        Some(&member.token),
    )
    .await;
    assert_eq!(member_remove.status, StatusCode::FORBIDDEN);
    let outsider_remove = call(
        &app,
        Method::DELETE,
        &remove_added_uri,
        None,
        Some(&outsider.token),
    )
    .await;
    assert_eq!(outsider_remove.status, StatusCode::NOT_FOUND);
    let owner_remove_self = call(
        &app,
        Method::DELETE,
        &format!("{members_uri}/{}", owner.id),
        None,
        Some(&owner.token),
    )
    .await;
    assert_eq!(owner_remove_self.status, StatusCode::BAD_REQUEST);
    let remove_missing = call(
        &app,
        Method::DELETE,
        &format!("{members_uri}/{}", Uuid::new_v4()),
        None,
        Some(&owner.token),
    )
    .await;
    assert_eq!(remove_missing.status, StatusCode::UNPROCESSABLE_ENTITY);

    let removed = call(
        &app,
        Method::DELETE,
        &remove_added_uri,
        None,
        Some(&owner.token),
    )
    .await;
    assert_eq!(removed.status, StatusCode::NO_CONTENT);
    assert!(removed.raw.is_empty());
    let removed_access = call(&app, Method::GET, &details_uri, None, Some(&added.token)).await;
    assert_eq!(removed_access.status, StatusCode::NOT_FOUND);
    let owner_count = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM conversation_members WHERE conversation_id = $1 AND role = 'owner'",
    )
    .bind(conversation_id)
    .fetch_one(&app.pool)
    .await
    .expect("count group owners");
    assert_eq!(owner_count, 1);
    app.pool.close().await;
}

#[tokio::test]
async fn conversation_listing_paginates_only_the_callers_conversations() {
    let Some(app) = setup().await else { return };
    let owner = create_user(&app).await;
    let unrelated = create_user(&app).await;
    for index in 0..3 {
        let response = create_group(&app, &owner, &format!("Page group {index}"), &[]).await;
        assert_eq!(response.status, StatusCode::CREATED, "{}", response.raw);
    }

    let first = call(
        &app,
        Method::GET,
        "/api/conversations?page=1&per_page=2",
        None,
        Some(&owner.token),
    )
    .await;
    assert_eq!(first.status, StatusCode::OK, "{}", first.raw);
    assert_eq!(first.json["items"].as_array().expect("items").len(), 2);
    assert_eq!(first.json["total"], 3);
    assert_eq!(first.json["total_pages"], 2);
    let second = call(
        &app,
        Method::GET,
        "/api/conversations?page=2&per_page=2",
        None,
        Some(&owner.token),
    )
    .await;
    assert_eq!(second.json["items"].as_array().expect("items").len(), 1);
    let other = call(
        &app,
        Method::GET,
        "/api/conversations",
        None,
        Some(&unrelated.token),
    )
    .await;
    assert_eq!(other.json["total"], 0);
    let invalid = call(
        &app,
        Method::GET,
        "/api/conversations?per_page=0",
        None,
        Some(&owner.token),
    )
    .await;
    assert_eq!(invalid.status, StatusCode::UNPROCESSABLE_ENTITY);
    app.pool.close().await;
}

#[tokio::test]
async fn conversation_schema_has_required_indexes_and_foreign_keys() {
    let Some(app) = setup().await else { return };
    for index in [
        "conversations_direct_pair_unique",
        "conversation_members_user_conversation_idx",
        "conversation_members_single_owner_idx",
    ] {
        let present = sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = $1)",
        )
        .bind(index)
        .fetch_one(&app.pool)
        .await
        .expect("check conversation index");
        assert!(present, "missing index {index}");
    }
    let foreign_keys = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM information_schema.table_constraints \
         WHERE constraint_type = 'FOREIGN KEY' \
           AND table_name IN ('conversations', 'conversation_members')",
    )
    .fetch_one(&app.pool)
    .await
    .expect("count conversation foreign keys");
    assert_eq!(foreign_keys, 4);
    app.pool.close().await;
}
