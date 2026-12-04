use std::sync::Arc;

use axum::{extract::State, Json};

use crate::{error::AppError, models::HealthResponse, services, state::AppState};

pub async fn health(State(state): State<Arc<AppState>>) -> Result<Json<HealthResponse>, AppError> {
    services::health(state.database()).await.map(Json)
}
