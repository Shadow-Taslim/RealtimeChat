use std::sync::Arc;

use axum::{routing::get, Router};

use crate::{handlers, state::AppState};

pub fn router() -> Router<Arc<AppState>> {
    Router::new().route("/health", get(handlers::health))
}
