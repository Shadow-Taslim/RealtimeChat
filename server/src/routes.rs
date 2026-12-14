use std::sync::Arc;

use axum::{
    middleware,
    routing::{delete, get, patch, post},
    Router,
};

use crate::{auth, handlers, state::AppState, ws};

pub fn router(state: Arc<AppState>) -> Router<Arc<AppState>> {
    let public_auth = Router::new()
        .route("/register", post(handlers::register))
        .route("/login", post(handlers::login))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            auth::middleware::rate_limit,
        ));
    let protected = Router::new()
        .route("/ws", get(ws::ws_handler))
        .route("/api/auth/me", get(handlers::me))
        .route("/api/auth/logout", post(handlers::logout))
        .route("/api/users/me", patch(handlers::update_profile))
        .route("/api/users/search", get(handlers::search_users))
        .route("/api/users/{user_id}", get(handlers::user_profile))
        .route("/api/conversations", get(handlers::list_conversations))
        .route(
            "/api/conversations/direct",
            post(handlers::create_direct_conversation),
        )
        .route(
            "/api/conversations/group",
            post(handlers::create_group_conversation),
        )
        .route(
            "/api/conversations/{conversation_id}",
            get(handlers::conversation_details),
        )
        .route(
            "/api/conversations/{conversation_id}/messages",
            get(handlers::message_history),
        )
        .route(
            "/api/conversations/{conversation_id}/messages/{message_id}",
            patch(handlers::edit_message).delete(handlers::delete_message),
        )
        .route(
            "/api/conversations/{conversation_id}/read",
            post(handlers::mark_read),
        )
        .route(
            "/api/conversations/{conversation_id}/members",
            post(handlers::add_conversation_members),
        )
        .route(
            "/api/conversations/{conversation_id}/members/{user_id}",
            delete(handlers::remove_conversation_member),
        )
        .layer(middleware::from_fn_with_state(
            state,
            auth::middleware::require_auth,
        ));

    Router::new()
        .route("/health", get(handlers::health))
        .nest("/api/auth", public_auth)
        .merge(protected)
}
