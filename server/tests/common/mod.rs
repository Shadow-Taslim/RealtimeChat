#![allow(dead_code)]

use std::{sync::Arc, time::Duration};

use chat_server::{database::Database, state::AppState};
use sqlx::postgres::PgPoolOptions;

pub fn lazy_database() -> Database {
    let pool = PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(100))
        .connect_lazy("postgres://localhost/rustchat")
        .expect("valid lazy test database URL");
    Database::from_pool(pool)
}

pub fn app_state() -> Arc<AppState> {
    Arc::new(AppState::new(lazy_database()))
}
