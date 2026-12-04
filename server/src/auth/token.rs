use jsonwebtoken::{decode, encode, Algorithm, DecodingKey, EncodingKey, Header, Validation};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{config::AuthConfig, error::AppError};

pub const ISSUER: &str = "rustchat";
pub const AUDIENCE: &str = "rustchat-api";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Claims {
    pub sub: String,
    pub sid: String,
    pub iss: String,
    pub aud: String,
    pub iat: usize,
    pub exp: usize,
}

pub struct IssuedToken {
    pub token: String,
    pub expires_in: u64,
    pub expires_at: usize,
}

pub fn issue(
    config: &AuthConfig,
    user_id: Uuid,
    session_id: Uuid,
) -> Result<IssuedToken, AppError> {
    let issued_at = jsonwebtoken::get_current_timestamp() as usize;
    let expires_in = config.token_ttl().as_secs();
    let expires_at = issued_at.saturating_add(expires_in as usize);
    let claims = Claims {
        sub: user_id.to_string(),
        sid: session_id.to_string(),
        iss: ISSUER.to_owned(),
        aud: AUDIENCE.to_owned(),
        iat: issued_at,
        exp: expires_at,
    };
    let token = encode(
        &Header::new(Algorithm::HS256),
        &claims,
        &EncodingKey::from_secret(config.jwt_secret().as_bytes()),
    )
    .map_err(AppError::TokenIssue)?;

    Ok(IssuedToken {
        token,
        expires_in,
        expires_at,
    })
}

pub fn verify(config: &AuthConfig, token: &str) -> Result<Claims, AppError> {
    let mut validation = Validation::new(Algorithm::HS256);
    validation.leeway = 0;
    validation.set_issuer(&[ISSUER]);
    validation.set_audience(&[AUDIENCE]);
    validation.set_required_spec_claims(&["exp", "iat", "sub"]);

    decode::<Claims>(
        token,
        &DecodingKey::from_secret(config.jwt_secret().as_bytes()),
        &validation,
    )
    .map(|data| data.claims)
    .map_err(|_| AppError::Unauthorized)
}
