use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::FromRow;
use uuid::Uuid;
use validator::{Validate, ValidationError};

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct HealthResponse {
    pub status: &'static str,
    pub database: &'static str,
}

impl HealthResponse {
    pub fn healthy() -> Self {
        Self {
            status: "ok",
            database: "connected",
        }
    }
}

#[derive(Debug, Serialize)]
pub struct ErrorResponse {
    pub error: ErrorBody,
}

impl ErrorResponse {
    pub fn new(code: &str, message: &str) -> Self {
        Self {
            error: ErrorBody {
                code: code.to_owned(),
                message: message.to_owned(),
                details: None,
            },
        }
    }
}

#[derive(Debug, Serialize)]
pub struct ErrorBody {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Vec<ValidationIssue>>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct ValidationIssue {
    pub field: String,
    pub code: String,
}

#[derive(Clone, FromRow)]
pub(crate) struct UserRecord {
    pub id: Uuid,
    pub username: String,
    pub email: String,
    pub password_hash: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct UserResponse {
    pub id: Uuid,
    pub username: String,
    pub email: String,
    pub created_at: DateTime<Utc>,
}

impl From<UserRecord> for UserResponse {
    fn from(user: UserRecord) -> Self {
        Self {
            id: user.id,
            username: user.username,
            email: user.email,
            created_at: user.created_at,
        }
    }
}

#[derive(Deserialize, Validate)]
pub struct RegisterRequest {
    #[validate(length(min = 3, max = 32), custom(function = "valid_username"))]
    pub username: String,
    #[validate(email, length(max = 254))]
    pub email: String,
    #[validate(length(min = 12, max = 128), custom(function = "strong_password"))]
    pub password: String,
}

impl RegisterRequest {
    pub fn normalized(mut self) -> Self {
        self.username = self.username.trim().to_lowercase();
        self.email = self.email.trim().to_lowercase();
        self
    }
}

#[derive(Deserialize, Validate)]
pub struct LoginRequest {
    #[validate(email, length(max = 254))]
    pub email: String,
    #[validate(length(min = 1, max = 128))]
    pub password: String,
}

impl LoginRequest {
    pub fn normalized(mut self) -> Self {
        self.email = self.email.trim().to_lowercase();
        self
    }
}

#[derive(Debug, Serialize)]
pub struct AuthResponse {
    pub access_token: String,
    pub token_type: &'static str,
    pub expires_in: u64,
    pub user: UserResponse,
}

fn valid_username(username: &str) -> Result<(), ValidationError> {
    if username
        .chars()
        .all(|character| character.is_ascii_alphanumeric() || character == '_')
    {
        Ok(())
    } else {
        Err(ValidationError::new("username_characters"))
    }
}

fn strong_password(password: &str) -> Result<(), ValidationError> {
    let has_letter = password.chars().any(char::is_alphabetic);
    let has_number = password.chars().any(char::is_numeric);
    if has_letter && has_number {
        Ok(())
    } else {
        Err(ValidationError::new("password_strength"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn healthy_response_has_stable_contract() {
        let response = HealthResponse::healthy();
        let json = serde_json::to_value(response).expect("serialize health response");

        assert_eq!(json["status"], "ok");
        assert_eq!(json["database"], "connected");
    }

    #[test]
    fn registration_normalizes_identity_but_not_password() {
        let request = RegisterRequest {
            username: "  Ferris_1  ".to_owned(),
            email: "  FERRIS@EXAMPLE.COM ".to_owned(),
            password: "  correct horse battery 1  ".to_owned(),
        }
        .normalized();

        assert_eq!(request.username, "ferris_1");
        assert_eq!(request.email, "ferris@example.com");
        assert_eq!(request.password, "  correct horse battery 1  ");
        assert!(request.validate().is_ok());
    }

    #[test]
    fn registration_rejects_invalid_fields() {
        let request = RegisterRequest {
            username: "bad name".to_owned(),
            email: "not-an-email".to_owned(),
            password: "onlyletters".to_owned(),
        };
        let errors = request.validate().expect_err("invalid registration");
        assert!(errors.field_errors().contains_key("username"));
        assert!(errors.field_errors().contains_key("email"));
        assert!(errors.field_errors().contains_key("password"));
    }
}
