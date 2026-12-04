use std::sync::Arc;

use axum::{
    middleware,
    routing::{get, post},
    Router,
};

use crate::{auth, handlers, state::AppState};

pub fn router(state: Arc<AppState>) -> Router<Arc<AppState>> {
    let public_auth = Router::new()
        .route("/register", post(handlers::register))
        .route("/login", post(handlers::login))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            auth::middleware::rate_limit,
        ));
    let protected_auth = Router::new()
        .route("/me", get(handlers::me))
        .route("/logout", post(handlers::logout))
        .layer(middleware::from_fn_with_state(
            state,
            auth::middleware::require_auth,
        ));

    Router::new().route("/health", get(handlers::health)).nest(
        "/api/auth",
        Router::new().merge(public_auth).merge(protected_auth),
    )
}
