use crate::{database::Database, error::AppError, models::HealthResponse};

pub async fn health(database: &Database) -> Result<HealthResponse, AppError> {
    database.ping().await?;
    Ok(HealthResponse::healthy())
}
