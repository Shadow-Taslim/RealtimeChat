pub mod state;
pub mod ws;

use std::{path::PathBuf, sync::Arc};

use axum::{Json, Router, routing::get};
use serde::Serialize;
use state::AppState;
use tower_http::{
    cors::CorsLayer,
    services::{ServeDir, ServeFile},
    trace::TraceLayer,
};

#[derive(Serialize)]
struct HealthResponse {
    status: &'static str,
}

async fn health() -> Json<HealthResponse> {
    Json(HealthResponse { status: "ok" })
}

/// Builds the Axum router with `/health`, `/ws`, and optional static SPA asset serving.
pub fn build_router(state: Arc<AppState>, static_dir: Option<PathBuf>) -> Router {
    let mut router = Router::new()
        .route("/health", get(health))
        .route("/ws", get(ws::ws_handler))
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

