use std::{net::SocketAddr, sync::Arc};

use axum::{
    extract::{ConnectInfo, Request, State},
    http::header::AUTHORIZATION,
    middleware::Next,
    response::Response,
};
use uuid::Uuid;

use crate::{
    auth::token, error::AppError, models::UserResponse, repositories::SessionRepository,
    state::AppState,
};

#[derive(Clone)]
pub struct AuthContext {
    pub user: UserResponse,
    pub session_id: Uuid,
}

pub async fn rate_limit(
    State(state): State<Arc<AppState>>,
    request: Request,
    next: Next,
) -> Result<Response, AppError> {
    let address = request
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|connect_info| connect_info.0.ip())
        .ok_or(AppError::ClientAddressUnavailable)?;

    state.auth_rate_limiter().check(address).await?;
    Ok(next.run(request).await)
}

pub async fn require_auth(
    State(state): State<Arc<AppState>>,
    mut request: Request,
    next: Next,
) -> Result<Response, AppError> {
    let token = authentication_token(&request)?;
    let claims = token::verify(state.auth_config(), token)?;
    let user_id = Uuid::parse_str(&claims.sub).map_err(|_| AppError::Unauthorized)?;
    let session_id = Uuid::parse_str(&claims.sid).map_err(|_| AppError::Unauthorized)?;

    let user = SessionRepository::new(state.database())
        .find_active_user(session_id, user_id)
        .await?
        .ok_or(AppError::Unauthorized)?;

    request.extensions_mut().insert(AuthContext {
        user: user.into(),
        session_id,
    });
    Ok(next.run(request).await)
}

fn authentication_token(request: &Request) -> Result<&str, AppError> {
    if request.headers().contains_key(AUTHORIZATION) {
        return bearer_token(request);
    }

    // Browser WebSocket constructors cannot set Authorization headers. JWTs use only
    // base64url characters and dots, so no additional query decoding is necessary.
    if request.uri().path() == "/ws" {
        let query = request.uri().query().ok_or(AppError::Unauthorized)?;
        let mut values = query
            .split('&')
            .filter_map(|pair| pair.strip_prefix("access_token="));
        let token = values.next().ok_or(AppError::Unauthorized)?;
        if token.is_empty() || values.next().is_some() {
            return Err(AppError::Unauthorized);
        }
        return Ok(token);
    }

    Err(AppError::Unauthorized)
}

fn bearer_token(request: &Request) -> Result<&str, AppError> {
    let value = request
        .headers()
        .get(AUTHORIZATION)
        .ok_or(AppError::Unauthorized)?
        .to_str()
        .map_err(|_| AppError::Unauthorized)?;
    let (scheme, token) = value.split_once(' ').ok_or(AppError::Unauthorized)?;
    if !scheme.eq_ignore_ascii_case("bearer") || token.is_empty() {
        return Err(AppError::Unauthorized);
    }
    Ok(token)
}
