use std::{io, net::SocketAddr};

use axum::{
    http::{header::RETRY_AFTER, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use thiserror::Error;
use tracing::{error, warn};

use crate::{
    config::ConfigError,
    models::{ErrorResponse, ValidationIssue},
};

#[derive(Debug, Error)]
pub enum AppError {
    #[error("failed to load environment file: {0}")]
    Environment(#[from] dotenvy::Error),
    #[error("configuration error: {0}")]
    Config(#[from] ConfigError),
    #[error("database error: {0}")]
    Database(#[from] sqlx::Error),
    #[error("database migration error: {0}")]
    Migration(#[from] sqlx::migrate::MigrateError),
    #[error("failed to bind TCP listener at {address}: {source}")]
    Bind {
        address: SocketAddr,
        #[source]
        source: io::Error,
    },
    #[error("HTTP server failed: {0}")]
    Server(#[source] io::Error),
    #[error("request validation failed")]
    Validation(#[from] validator::ValidationErrors),
    #[error("malformed JSON request")]
    InvalidJson,
    #[error("invalid credentials")]
    InvalidCredentials,
    #[error("invalid or expired authentication")]
    Unauthorized,
    #[error("account already exists")]
    AccountExists,
    #[error("user not found")]
    UserNotFound,
    #[error("conversation not found")]
    ConversationNotFound,
    #[error("operation is not authorized")]
    Forbidden,
    #[error("invalid conversation operation")]
    InvalidConversationOperation,
    #[error("invalid conversation membership")]
    InvalidMembership,
    #[error("conversation membership already exists")]
    MembershipConflict,
    #[error("client message ID was already used for different content")]
    MessageConflict,
    #[error("message not found")]
    MessageNotFound,
    #[error("invalid message history cursor")]
    InvalidCursor,
    #[error("authentication rate limit exceeded")]
    RateLimited { retry_after: u64 },
    #[error("password processing failed")]
    PasswordHash(#[from] argon2::password_hash::Error),
    #[error("password worker failed")]
    PasswordTask(#[source] tokio::task::JoinError),
    #[error("token issuance failed")]
    TokenIssue(#[source] jsonwebtoken::errors::Error),
    #[error("token expiration is outside the supported range")]
    InvalidTokenExpiry,
    #[error("client socket address is unavailable")]
    ClientAddressUnavailable,
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        let mut details = None;
        let mut retry_after = None;
        let (status, code, message) = match &self {
            Self::Database(error) => {
                warn!(error = %error, "database operation failed");
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    "database_unavailable",
                    "Database is unavailable",
                )
            }
            Self::Validation(errors) => {
                details = Some(
                    errors
                        .field_errors()
                        .iter()
                        .flat_map(|(field, field_errors)| {
                            field_errors.iter().map(|error| ValidationIssue {
                                field: field.to_string(),
                                code: error.code.to_string(),
                            })
                        })
                        .collect(),
                );
                (
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "validation_failed",
                    "Check the submitted fields",
                )
            }
            Self::InvalidJson => (
                StatusCode::BAD_REQUEST,
                "invalid_json",
                "Request body must be valid JSON",
            ),
            Self::InvalidCredentials => (
                StatusCode::UNAUTHORIZED,
                "invalid_credentials",
                "Invalid email or password",
            ),
            Self::Unauthorized => (
                StatusCode::UNAUTHORIZED,
                "unauthorized",
                "Authentication is invalid, expired, or revoked",
            ),
            Self::AccountExists => (
                StatusCode::CONFLICT,
                "account_exists",
                "An account with this email or username already exists",
            ),
            Self::UserNotFound => (StatusCode::NOT_FOUND, "user_not_found", "User not found"),
            Self::ConversationNotFound => (
                StatusCode::NOT_FOUND,
                "conversation_not_found",
                "Conversation not found",
            ),
            Self::Forbidden => (
                StatusCode::FORBIDDEN,
                "forbidden",
                "You are not allowed to perform this operation",
            ),
            Self::InvalidConversationOperation => (
                StatusCode::BAD_REQUEST,
                "invalid_conversation_operation",
                "The requested conversation operation is not supported",
            ),
            Self::InvalidMembership => (
                StatusCode::UNPROCESSABLE_ENTITY,
                "invalid_membership",
                "One or more membership changes are invalid",
            ),
            Self::MembershipConflict => (
                StatusCode::CONFLICT,
                "membership_conflict",
                "One or more users are already conversation members",
            ),
            Self::MessageConflict => (
                StatusCode::CONFLICT,
                "message_conflict",
                "The client message ID was already used for different content",
            ),
            Self::MessageNotFound => (
                StatusCode::NOT_FOUND,
                "message_not_found",
                "Message not found",
            ),
            Self::InvalidCursor => (
                StatusCode::BAD_REQUEST,
                "invalid_cursor",
                "The message history cursor is invalid",
            ),
            Self::RateLimited {
                retry_after: seconds,
            } => {
                retry_after = Some(*seconds);
                (
                    StatusCode::TOO_MANY_REQUESTS,
                    "rate_limited",
                    "Too many authentication attempts; try again later",
                )
            }
            _ => {
                error!(error = %self, "request failed");
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal_error",
                    "An internal server error occurred",
                )
            }
        };

        let mut response = ErrorResponse::new(code, message);
        response.error.details = details;
        let mut response = (status, Json(response)).into_response();
        if let Some(seconds) = retry_after {
            if let Ok(value) = HeaderValue::from_str(&seconds.to_string()) {
                response.headers_mut().insert(RETRY_AFTER, value);
            }
        }
        response
    }
}
