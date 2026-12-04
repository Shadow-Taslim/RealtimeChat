#![allow(dead_code)]

use std::{sync::Arc, time::Duration};

use chat_server::{config::AuthConfig, database::Database, state::AppState};
use sqlx::postgres::PgPoolOptions;
use uuid::Uuid;

pub fn auth_config() -> AuthConfig {
    auth_config_with_rate_limit(1_000)
}

pub fn auth_config_with_rate_limit(max_requests: u32) -> AuthConfig {
    let jwt_secret = format!("{}{}", Uuid::new_v4(), Uuid::new_v4());
    AuthConfig::new(
        jwt_secret,
        Duration::from_secs(900),
        max_requests,
        Duration::from_secs(60),
    )
}

pub fn lazy_database() -> Database {
    let pool = PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(100))
        .connect_lazy("postgres://localhost/rustchat")
        .expect("valid lazy test database URL");
    Database::from_pool(pool)
}

pub fn app_state() -> Arc<AppState> {
    Arc::new(AppState::new(lazy_database(), auth_config()).expect("valid test app state"))
}
