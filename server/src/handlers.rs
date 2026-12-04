use std::sync::Arc;

use axum::{
    extract::{rejection::JsonRejection, State},
    http::StatusCode,
    Extension, Json,
};
use validator::Validate;

use crate::{
    auth::middleware::AuthContext,
    error::AppError,
    models::{AuthResponse, HealthResponse, LoginRequest, RegisterRequest, UserResponse},
    services,
    state::AppState,
};

pub async fn health(State(state): State<Arc<AppState>>) -> Result<Json<HealthResponse>, AppError> {
    services::health(state.database()).await.map(Json)
}

pub async fn register(
    State(state): State<Arc<AppState>>,
    payload: Result<Json<RegisterRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<UserResponse>), AppError> {
    let Json(request) = payload.map_err(|_| AppError::InvalidJson)?;
    let request = request.normalized();
    request.validate()?;
    let user = services::register(&state, request).await?;
    Ok((StatusCode::CREATED, Json(user)))
}

pub async fn login(
    State(state): State<Arc<AppState>>,
    payload: Result<Json<LoginRequest>, JsonRejection>,
) -> Result<Json<AuthResponse>, AppError> {
    let Json(request) = payload.map_err(|_| AppError::InvalidJson)?;
    let request = request.normalized();
    request.validate()?;
    services::login(&state, request).await.map(Json)
}

pub async fn me(Extension(context): Extension<AuthContext>) -> Json<UserResponse> {
    Json(context.user)
}

pub async fn logout(
    State(state): State<Arc<AppState>>,
    Extension(context): Extension<AuthContext>,
) -> Result<StatusCode, AppError> {
    services::logout(&state, context.user.id, context.session_id).await?;
    Ok(StatusCode::NO_CONTENT)
}
