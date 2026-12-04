use chrono::{DateTime, Utc};
use uuid::Uuid;

use crate::{
    auth::{password, token},
    database::Database,
    error::AppError,
    models::{AuthResponse, HealthResponse, LoginRequest, RegisterRequest, UserResponse},
    repositories::{SessionRepository, UserRepository},
    state::AppState,
};

pub async fn health(database: &Database) -> Result<HealthResponse, AppError> {
    database.ping().await?;
    Ok(HealthResponse::healthy())
}

pub async fn register(
    state: &AppState,
    request: RegisterRequest,
) -> Result<UserResponse, AppError> {
    let password_hash = password::hash(request.password).await?;
    let user = UserRepository::new(state.database())
        .create(
            Uuid::new_v4(),
            &request.username,
            &request.email,
            &password_hash,
        )
        .await?;
    Ok(user.into())
}

pub async fn login(state: &AppState, request: LoginRequest) -> Result<AuthResponse, AppError> {
    let user = UserRepository::new(state.database())
        .find_by_email(&request.email)
        .await?;
    let password_hash = user
        .as_ref()
        .map(|user| user.password_hash.as_str())
        .unwrap_or_else(|| state.dummy_password_hash())
        .to_owned();
    let password_matches = password::verify(request.password, password_hash).await?;

    let Some(user) = user.filter(|_| password_matches) else {
        return Err(AppError::InvalidCredentials);
    };

    let session_id = Uuid::new_v4();
    let issued = token::issue(state.auth_config(), user.id, session_id)?;
    let expires_at = DateTime::<Utc>::from_timestamp(issued.expires_at as i64, 0)
        .ok_or(AppError::InvalidTokenExpiry)?;
    SessionRepository::new(state.database())
        .create(session_id, user.id, expires_at)
        .await?;

    Ok(AuthResponse {
        access_token: issued.token,
        token_type: "Bearer",
        expires_in: issued.expires_in,
        user: user.into(),
    })
}

pub async fn logout(state: &AppState, user_id: Uuid, session_id: Uuid) -> Result<(), AppError> {
    SessionRepository::new(state.database())
        .revoke(session_id, user_id)
        .await?;
    Ok(())
}
