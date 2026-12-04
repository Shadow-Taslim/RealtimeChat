mod common;

use std::{env, net::SocketAddr, path::PathBuf, sync::Arc, time::Duration};

use axum::{body::Body, http::Request};
use chat_server::{build_router, config::Config, database::Database, state::AppState};
use http_body_util::BodyExt;
use sqlx::postgres::PgPoolOptions;
use tower::ServiceExt;

fn configured_database_url() -> Option<String> {
    dotenvy::dotenv().ok();
    env::var("TEST_DATABASE_URL")
        .or_else(|_| env::var("DATABASE_URL"))
        .ok()
}

fn config(database_url: String) -> Config {
    Config {
        socket_addr: SocketAddr::from(([127, 0, 0, 1], 3000)),
        database_url,
        database_max_connections: 2,
        database_acquire_timeout: Duration::from_secs(2),
        static_dir: PathBuf::from("client/dist"),
        auth: common::auth_config(),
    }
}

#[tokio::test]
async fn database_connects_migrates_and_health_returns_ok() {
    let Some(database_url) = configured_database_url() else {
        eprintln!("skipping PostgreSQL integration test: set DATABASE_URL or TEST_DATABASE_URL");
        return;
    };

    let database = Database::connect(&config(database_url))
        .await
        .expect("connect to test PostgreSQL");
    database.migrate().await.expect("run test migrations");

    let app = build_router(
        Arc::new(AppState::new(database.clone(), common::auth_config()).expect("test state")),
        None,
    );
    let response = app
        .oneshot(
            Request::builder()
                .uri("/health")
                .body(Body::empty())
                .expect("health request"),
        )
        .await
        .expect("health response");

    assert_eq!(response.status(), 200);
    let body = response
        .into_body()
        .collect()
        .await
        .expect("read health body")
        .to_bytes();
    let json: serde_json::Value = serde_json::from_slice(&body).expect("health JSON");
    assert_eq!(json["status"], "ok");
    assert_eq!(json["database"], "connected");

    database.close().await;
}

#[tokio::test]
async fn unavailable_database_returns_safe_503_response() {
    let pool = PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(100))
        .connect_lazy("postgres://127.0.0.1:1/rustchat")
        .expect("valid unavailable database URL");
    let database = Database::from_pool(pool);
    let app = build_router(
        Arc::new(AppState::new(database, common::auth_config()).expect("test state")),
        None,
    );

    let response = app
        .oneshot(
            Request::builder()
                .uri("/health")
                .body(Body::empty())
                .expect("health request"),
        )
        .await
        .expect("health response");

    assert_eq!(response.status(), 503);
    let body = response
        .into_body()
        .collect()
        .await
        .expect("read error body")
        .to_bytes();
    let json: serde_json::Value = serde_json::from_slice(&body).expect("error JSON");
    assert_eq!(json["error"]["code"], "database_unavailable");
    assert!(body.len() < 1_024);
}
