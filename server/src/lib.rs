pub mod auth;
pub mod config;
pub(crate) mod connection_manager;
pub mod database;
pub mod error;
pub mod handlers;
pub mod models;
pub mod repositories;
pub mod routes;
pub mod services;
pub mod state;
pub(crate) mod typing_manager;
pub mod ws;

use std::{path::PathBuf, sync::Arc};

use axum::Router;
use state::AppState;
use tower_http::{
    cors::CorsLayer,
    services::{ServeDir, ServeFile},
    trace::TraceLayer,
};

/// Builds the Axum router with health, authenticated APIs/WebSocket, and optional SPA assets.
pub fn build_router(state: Arc<AppState>, static_dir: Option<PathBuf>) -> Router {
    state.start_typing_expiry_worker();
    let mut router = Router::new()
        .merge(routes::router(state.clone()))
        .with_state(state);

    if let Some(dir) = static_dir {
        if dir.exists() {
            let index_file = dir.join("index.html");
            let serve_dir = ServeDir::new(&dir).not_found_service(ServeFile::new(index_file));
            router = router.fallback_service(serve_dir);
        }
    }

    router
        .layer(CorsLayer::permissive())
        .layer(TraceLayer::new_for_http())
}
