use std::sync::Arc;

use axum::{
    extract::{rejection::JsonRejection, Path, Query, State},
    http::StatusCode,
    Extension, Json,
};
use chat_shared::{ConversationMessage, ReadReceipt};
use validator::Validate;

use crate::{
    auth::middleware::AuthContext,
    error::AppError,
    models::{
        AddConversationMembersRequest, AuthResponse, ConversationResponse,
        CreateDirectConversationRequest, CreateGroupConversationRequest, HealthResponse,
        LoginRequest, MarkReadRequest, MessageHistoryQuery, MessageHistoryResponse,
        PaginatedResponse, PaginationQuery, PublicUserResponse, RegisterRequest, SearchUsersQuery,
        UpdateMessageRequest, UpdateProfileRequest, UserResponse,
    },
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

pub async fn user_profile(
    State(state): State<Arc<AppState>>,
    Path(user_id): Path<uuid::Uuid>,
) -> Result<Json<PublicUserResponse>, AppError> {
    services::public_user(&state, user_id).await.map(Json)
}

pub async fn update_profile(
    State(state): State<Arc<AppState>>,
    Extension(context): Extension<AuthContext>,
    payload: Result<Json<UpdateProfileRequest>, JsonRejection>,
) -> Result<Json<UserResponse>, AppError> {
    let Json(request) = payload.map_err(|_| AppError::InvalidJson)?;
    let request = request.normalized();
    request.validate()?;
    services::update_profile(&state, context.user.id, request)
        .await
        .map(Json)
}

pub async fn search_users(
    State(state): State<Arc<AppState>>,
    Query(query): Query<SearchUsersQuery>,
) -> Result<Json<PaginatedResponse<PublicUserResponse>>, AppError> {
    let query = query.normalized();
    query.validate()?;
    services::search_users(&state, query).await.map(Json)
}

pub async fn create_direct_conversation(
    State(state): State<Arc<AppState>>,
    Extension(context): Extension<AuthContext>,
    payload: Result<Json<CreateDirectConversationRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<ConversationResponse>), AppError> {
    let Json(request) = payload.map_err(|_| AppError::InvalidJson)?;
    let result =
        services::create_direct_conversation(&state, context.user.id, request.user_id).await?;
    let status = if result.created {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok((status, Json(result.conversation)))
}

pub async fn create_group_conversation(
    State(state): State<Arc<AppState>>,
    Extension(context): Extension<AuthContext>,
    payload: Result<Json<CreateGroupConversationRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<ConversationResponse>), AppError> {
    let Json(request) = payload.map_err(|_| AppError::InvalidJson)?;
    let request = request.normalized();
    request.validate()?;
    let conversation =
        services::create_group_conversation(&state, context.user.id, request).await?;
    Ok((StatusCode::CREATED, Json(conversation)))
}

pub async fn list_conversations(
    State(state): State<Arc<AppState>>,
    Extension(context): Extension<AuthContext>,
    Query(pagination): Query<PaginationQuery>,
) -> Result<Json<PaginatedResponse<ConversationResponse>>, AppError> {
    pagination.validate()?;
    services::list_conversations(&state, context.user.id, pagination)
        .await
        .map(Json)
}

pub async fn conversation_details(
    State(state): State<Arc<AppState>>,
    Extension(context): Extension<AuthContext>,
    Path(conversation_id): Path<uuid::Uuid>,
) -> Result<Json<ConversationResponse>, AppError> {
    services::conversation_details(&state, context.user.id, conversation_id)
        .await
        .map(Json)
}

pub async fn message_history(
    State(state): State<Arc<AppState>>,
    Extension(context): Extension<AuthContext>,
    Path(conversation_id): Path<uuid::Uuid>,
    Query(query): Query<MessageHistoryQuery>,
) -> Result<Json<MessageHistoryResponse>, AppError> {
    query.validate()?;
    services::message_history(&state, context.user.id, conversation_id, query)
        .await
        .map(Json)
}

pub async fn edit_message(
    State(state): State<Arc<AppState>>,
    Extension(context): Extension<AuthContext>,
    Path((conversation_id, message_id)): Path<(uuid::Uuid, uuid::Uuid)>,
    payload: Result<Json<UpdateMessageRequest>, JsonRejection>,
) -> Result<Json<ConversationMessage>, AppError> {
    let Json(request) = payload.map_err(|_| AppError::InvalidJson)?;
    let request = request.normalized();
    request.validate()?;
    services::edit_message(
        &state,
        context.user.id,
        conversation_id,
        message_id,
        request,
    )
    .await
    .map(|mutation| Json(mutation.message))
}

pub async fn delete_message(
    State(state): State<Arc<AppState>>,
    Extension(context): Extension<AuthContext>,
    Path((conversation_id, message_id)): Path<(uuid::Uuid, uuid::Uuid)>,
) -> Result<StatusCode, AppError> {
    services::delete_message(&state, context.user.id, conversation_id, message_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn mark_read(
    State(state): State<Arc<AppState>>,
    Extension(context): Extension<AuthContext>,
    Path(conversation_id): Path<uuid::Uuid>,
    payload: Result<Json<MarkReadRequest>, JsonRejection>,
) -> Result<Json<ReadReceipt>, AppError> {
    let Json(request) = payload.map_err(|_| AppError::InvalidJson)?;
    services::mark_read(&state, context.user.id, conversation_id, request.message_id)
        .await
        .map(|update| Json(update.receipt))
}

pub async fn add_conversation_members(
    State(state): State<Arc<AppState>>,
    Extension(context): Extension<AuthContext>,
    Path(conversation_id): Path<uuid::Uuid>,
    payload: Result<Json<AddConversationMembersRequest>, JsonRejection>,
) -> Result<Json<ConversationResponse>, AppError> {
    let Json(request) = payload.map_err(|_| AppError::InvalidJson)?;
    request.validate()?;
    services::add_conversation_members(&state, context.user.id, conversation_id, request)
        .await
        .map(Json)
}

pub async fn remove_conversation_member(
    State(state): State<Arc<AppState>>,
    Extension(context): Extension<AuthContext>,
    Path((conversation_id, user_id)): Path<(uuid::Uuid, uuid::Uuid)>,
) -> Result<StatusCode, AppError> {
    services::remove_conversation_member(&state, context.user.id, conversation_id, user_id).await?;
    Ok(StatusCode::NO_CONTENT)
}
