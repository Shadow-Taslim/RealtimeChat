use chat_shared::{ConversationMessage, ReadReceipt};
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

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct PublicUserResponse {
    pub id: Uuid,
    pub username: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Clone, FromRow)]
pub(crate) struct PublicUserRecord {
    pub id: Uuid,
    pub username: String,
    pub created_at: DateTime<Utc>,
}

impl From<PublicUserRecord> for PublicUserResponse {
    fn from(user: PublicUserRecord) -> Self {
        Self {
            id: user.id,
            username: user.username,
            created_at: user.created_at,
        }
    }
}

#[derive(Debug, Deserialize, Validate)]
#[validate(schema(function = "profile_update_present"))]
pub struct UpdateProfileRequest {
    #[validate(length(min = 3, max = 32), custom(function = "valid_username"))]
    pub username: Option<String>,
    #[validate(email, length(max = 254))]
    pub email: Option<String>,
}

impl UpdateProfileRequest {
    pub fn normalized(mut self) -> Self {
        self.username = self.username.map(|username| username.trim().to_lowercase());
        self.email = self.email.map(|email| email.trim().to_lowercase());
        self
    }
}

fn profile_update_present(request: &UpdateProfileRequest) -> Result<(), ValidationError> {
    if request.username.is_some() || request.email.is_some() {
        Ok(())
    } else {
        Err(ValidationError::new("profile_update_required"))
    }
}

fn default_page() -> u64 {
    1
}

fn default_per_page() -> u64 {
    20
}

#[derive(Debug, Deserialize, Validate)]
pub struct PaginationQuery {
    #[serde(default = "default_page")]
    #[validate(range(min = 1, max = 1_000_000))]
    pub page: u64,
    #[serde(default = "default_per_page")]
    #[validate(range(min = 1, max = 100))]
    pub per_page: u64,
}

impl PaginationQuery {
    pub fn limit(&self) -> i64 {
        self.per_page as i64
    }

    pub fn offset(&self) -> i64 {
        ((self.page - 1) * self.per_page) as i64
    }
}

#[derive(Debug, Deserialize, Validate)]
pub struct SearchUsersQuery {
    #[validate(length(min = 1, max = 32))]
    pub q: String,
    #[serde(default = "default_page")]
    #[validate(range(min = 1, max = 1_000_000))]
    pub page: u64,
    #[serde(default = "default_per_page")]
    #[validate(range(min = 1, max = 100))]
    pub per_page: u64,
}

impl SearchUsersQuery {
    pub fn normalized(mut self) -> Self {
        self.q = self.q.trim().to_lowercase();
        self
    }

    pub fn pagination(&self) -> PaginationQuery {
        PaginationQuery {
            page: self.page,
            per_page: self.per_page,
        }
    }
}

#[derive(Debug, Serialize)]
pub struct PaginatedResponse<T> {
    pub items: Vec<T>,
    pub page: u64,
    pub per_page: u64,
    pub total: u64,
    pub total_pages: u64,
}

impl<T> PaginatedResponse<T> {
    pub fn new(items: Vec<T>, pagination: &PaginationQuery, total: u64) -> Self {
        let total_pages = if total == 0 {
            0
        } else {
            total.div_ceil(pagination.per_page)
        };
        Self {
            items,
            page: pagination.page,
            per_page: pagination.per_page,
            total,
            total_pages,
        }
    }
}

fn default_history_limit() -> u64 {
    50
}

#[derive(Debug, Deserialize, Validate)]
pub struct MessageHistoryQuery {
    #[serde(default = "default_history_limit")]
    #[validate(range(min = 1, max = 100))]
    pub limit: u64,
    pub before: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MessageCursor {
    pub sequence: i64,
}

impl MessageCursor {
    pub fn parse(raw: &str) -> Result<Self, crate::error::AppError> {
        let sequence = raw
            .parse::<i64>()
            .ok()
            .filter(|sequence| *sequence > 0)
            .ok_or(crate::error::AppError::InvalidCursor)?;
        Ok(Self { sequence })
    }

    pub fn encode(sequence: i64) -> String {
        sequence.to_string()
    }
}

#[derive(Debug, Serialize)]
pub struct MessageHistoryResponse {
    /// Items are chronological within each page; `before` pages move toward older messages.
    pub items: Vec<ConversationMessage>,
    pub next_cursor: Option<String>,
    pub has_more: bool,
}

#[derive(Debug, Deserialize, Validate)]
pub struct UpdateMessageRequest {
    #[validate(length(min = 1, max = 2000))]
    pub content: String,
}

impl UpdateMessageRequest {
    pub fn normalized(mut self) -> Self {
        self.content = self.content.trim().to_owned();
        self
    }
}

#[derive(Debug, Deserialize)]
pub struct MarkReadRequest {
    pub message_id: Uuid,
}

#[derive(Clone, FromRow)]
pub(crate) struct ReadReceiptRecord {
    pub conversation_id: Uuid,
    pub user_id: Uuid,
    pub last_read_message_id: Uuid,
    pub last_read_at: DateTime<Utc>,
}

impl From<ReadReceiptRecord> for ReadReceipt {
    fn from(record: ReadReceiptRecord) -> Self {
        Self {
            conversation_id: record.conversation_id,
            reader_id: record.user_id,
            last_read_message_id: record.last_read_message_id,
            last_read_at: record.last_read_at,
        }
    }
}

#[derive(Clone, FromRow)]
pub(crate) struct MessageRecord {
    pub id: Uuid,
    pub sequence: i64,
    pub conversation_id: Uuid,
    pub sender_id: Uuid,
    pub sender_username: String,
    pub client_id: Uuid,
    pub content: String,
    pub created_at: DateTime<Utc>,
    pub edited_at: Option<DateTime<Utc>>,
    pub deleted_at: Option<DateTime<Utc>>,
}

impl From<MessageRecord> for ConversationMessage {
    fn from(record: MessageRecord) -> Self {
        Self {
            id: record.id,
            sequence: record.sequence,
            conversation_id: record.conversation_id,
            sender_id: record.sender_id,
            sender_username: record.sender_username,
            client_id: record.client_id,
            content: record.content,
            created_at: record.created_at,
            edited_at: record.edited_at,
            deleted_at: record.deleted_at,
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct CreateDirectConversationRequest {
    pub user_id: Uuid,
}

#[derive(Debug, Deserialize, Validate)]
pub struct CreateGroupConversationRequest {
    #[validate(length(min = 1, max = 100))]
    pub name: String,
    #[serde(default)]
    #[validate(length(max = 50), custom(function = "unique_user_ids"))]
    pub member_ids: Vec<Uuid>,
}

impl CreateGroupConversationRequest {
    pub fn normalized(mut self) -> Self {
        self.name = self.name.trim().to_owned();
        self
    }
}

#[derive(Debug, Deserialize, Validate)]
pub struct AddConversationMembersRequest {
    #[validate(length(min = 1, max = 50), custom(function = "unique_user_ids"))]
    pub member_ids: Vec<Uuid>,
}

fn unique_user_ids(user_ids: &[Uuid]) -> Result<(), ValidationError> {
    let unique = user_ids.iter().collect::<std::collections::HashSet<_>>();
    if unique.len() == user_ids.len() {
        Ok(())
    } else {
        Err(ValidationError::new("duplicate_user_ids"))
    }
}

#[derive(Clone, FromRow)]
pub(crate) struct ConversationRecord {
    pub id: Uuid,
    pub kind: String,
    pub name: Option<String>,
    pub created_at: DateTime<Utc>,
}

#[derive(Clone, FromRow)]
pub(crate) struct ConversationMemberRecord {
    pub conversation_id: Uuid,
    pub user_id: Uuid,
    pub username: String,
    pub user_created_at: DateTime<Utc>,
    pub role: String,
    pub joined_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ConversationMemberResponse {
    pub user: PublicUserResponse,
    pub role: String,
    pub joined_at: DateTime<Utc>,
}

impl From<ConversationMemberRecord> for ConversationMemberResponse {
    fn from(member: ConversationMemberRecord) -> Self {
        Self {
            user: PublicUserResponse {
                id: member.user_id,
                username: member.username,
                created_at: member.user_created_at,
            },
            role: member.role,
            joined_at: member.joined_at,
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ConversationResponse {
    pub id: Uuid,
    pub kind: String,
    pub name: Option<String>,
    pub created_at: DateTime<Utc>,
    pub members: Vec<ConversationMemberResponse>,
    pub last_message: Option<ConversationMessage>,
    pub unread_count: u64,
}

impl ConversationRecord {
    pub(crate) fn into_response(
        self,
        members: Vec<ConversationMemberRecord>,
        last_message: Option<ConversationMessage>,
        unread_count: u64,
    ) -> ConversationResponse {
        ConversationResponse {
            id: self.id,
            kind: self.kind,
            name: self.name,
            created_at: self.created_at,
            members: members.into_iter().map(Into::into).collect(),
            last_message,
            unread_count,
        }
    }
}

#[derive(Debug)]
pub struct DirectConversationResult {
    pub conversation: ConversationResponse,
    pub created: bool,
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
