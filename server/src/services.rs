use std::collections::VecDeque;

use chat_shared::{PresenceState, ServerEvent};
use chrono::{DateTime, Utc};
use tokio::time::Instant;
use tracing::warn;
use uuid::Uuid;

use crate::{
    auth::{password, token},
    connection_manager::Disconnection,
    database::Database,
    error::AppError,
    models::{
        AddConversationMembersRequest, AuthResponse, ConversationResponse,
        CreateGroupConversationRequest, DirectConversationResult, HealthResponse, LoginRequest,
        MessageHistoryQuery, MessageHistoryResponse, PaginatedResponse, PaginationQuery,
        PublicUserResponse, RegisterRequest, SearchUsersQuery, UpdateMessageRequest,
        UpdateProfileRequest, UserResponse,
    },
    repositories::{
        ConversationRepository, DeletedMessage, MessageMutation, MessageRepository,
        PersistedMessage, ReadUpdate, SessionRepository, UserRepository,
    },
    state::AppState,
    typing_manager::{TypingStop, TYPING_TTL},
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

pub async fn public_user(state: &AppState, user_id: Uuid) -> Result<PublicUserResponse, AppError> {
    UserRepository::new(state.database())
        .find_public_by_id(user_id)
        .await?
        .map(Into::into)
        .ok_or(AppError::UserNotFound)
}

pub async fn update_profile(
    state: &AppState,
    user_id: Uuid,
    request: UpdateProfileRequest,
) -> Result<UserResponse, AppError> {
    let user = UserRepository::new(state.database())
        .update_profile(
            user_id,
            request.username.as_deref(),
            request.email.as_deref(),
        )
        .await?;
    Ok(user.into())
}

pub async fn search_users(
    state: &AppState,
    query: SearchUsersQuery,
) -> Result<PaginatedResponse<PublicUserResponse>, AppError> {
    let repository = UserRepository::new(state.database());
    let pagination = query.pagination();
    let users = repository
        .search_public(&query.q, pagination.limit(), pagination.offset())
        .await?;
    let total = repository.count_search(&query.q).await?;
    Ok(PaginatedResponse::new(
        users.into_iter().map(Into::into).collect(),
        &pagination,
        total,
    ))
}

pub async fn create_direct_conversation(
    state: &AppState,
    actor_id: Uuid,
    target_user_id: Uuid,
) -> Result<DirectConversationResult, AppError> {
    if actor_id == target_user_id {
        return Err(AppError::InvalidConversationOperation);
    }
    let users = UserRepository::new(state.database());
    if users.find_public_by_id(target_user_id).await?.is_none() {
        return Err(AppError::UserNotFound);
    }
    let conversations = ConversationRepository::new(state.database());
    let (conversation_id, created) = conversations
        .create_direct(actor_id, target_user_id)
        .await?;
    let conversation = conversations
        .find_for_member(conversation_id, actor_id)
        .await?;
    Ok(DirectConversationResult {
        conversation,
        created,
    })
}

pub async fn create_group_conversation(
    state: &AppState,
    owner_id: Uuid,
    request: CreateGroupConversationRequest,
) -> Result<ConversationResponse, AppError> {
    if request.member_ids.contains(&owner_id) {
        return Err(AppError::InvalidMembership);
    }
    let users = UserRepository::new(state.database());
    if !users.all_exist(&request.member_ids).await? {
        return Err(AppError::InvalidMembership);
    }
    let conversations = ConversationRepository::new(state.database());
    let conversation_id = conversations
        .create_group(owner_id, &request.name, &request.member_ids)
        .await?;
    conversations
        .find_for_member(conversation_id, owner_id)
        .await
}

pub async fn list_conversations(
    state: &AppState,
    user_id: Uuid,
    pagination: PaginationQuery,
) -> Result<PaginatedResponse<ConversationResponse>, AppError> {
    let (conversations, total) = ConversationRepository::new(state.database())
        .list_for_user(user_id, pagination.limit(), pagination.offset())
        .await?;
    Ok(PaginatedResponse::new(conversations, &pagination, total))
}

pub async fn conversation_details(
    state: &AppState,
    user_id: Uuid,
    conversation_id: Uuid,
) -> Result<ConversationResponse, AppError> {
    ConversationRepository::new(state.database())
        .find_for_member(conversation_id, user_id)
        .await
}

pub async fn add_conversation_members(
    state: &AppState,
    actor_id: Uuid,
    conversation_id: Uuid,
    request: AddConversationMembersRequest,
) -> Result<ConversationResponse, AppError> {
    let conversations = ConversationRepository::new(state.database());
    conversations
        .add_members(conversation_id, actor_id, &request.member_ids)
        .await?;
    conversations
        .find_for_member(conversation_id, actor_id)
        .await
}

pub async fn remove_conversation_member(
    state: &AppState,
    actor_id: Uuid,
    conversation_id: Uuid,
    member_id: Uuid,
) -> Result<(), AppError> {
    ConversationRepository::new(state.database())
        .remove_member(conversation_id, actor_id, member_id)
        .await
}

/// Durable message path, kept independent from WebSocket framing and fan-out.
pub async fn send_message(
    state: &AppState,
    sender_id: Uuid,
    conversation_id: Uuid,
    client_id: Uuid,
    content: &str,
) -> Result<PersistedMessage, AppError> {
    MessageRepository::new(state.database())
        .persist_for_member(sender_id, conversation_id, client_id, content)
        .await
}

pub async fn message_history(
    state: &AppState,
    user_id: Uuid,
    conversation_id: Uuid,
    query: MessageHistoryQuery,
) -> Result<MessageHistoryResponse, AppError> {
    MessageRepository::new(state.database())
        .history_for_member(
            user_id,
            conversation_id,
            query.limit,
            query.before.as_deref(),
        )
        .await
}

pub async fn edit_message(
    state: &AppState,
    actor_id: Uuid,
    conversation_id: Uuid,
    message_id: Uuid,
    request: UpdateMessageRequest,
) -> Result<MessageMutation, AppError> {
    let mutation = MessageRepository::new(state.database())
        .edit_for_author(actor_id, conversation_id, message_id, &request.content)
        .await?;
    if mutation.changed {
        broadcast(
            state,
            &mutation.recipient_ids,
            ServerEvent::MessageUpdated {
                message: mutation.message.clone(),
            },
        )
        .await;
    }
    Ok(mutation)
}

pub async fn delete_message(
    state: &AppState,
    actor_id: Uuid,
    conversation_id: Uuid,
    message_id: Uuid,
) -> Result<DeletedMessage, AppError> {
    let deleted = MessageRepository::new(state.database())
        .delete_for_author(actor_id, conversation_id, message_id)
        .await?;
    broadcast(
        state,
        &deleted.recipient_ids,
        ServerEvent::MessageDeleted {
            conversation_id: deleted.conversation_id,
            message_id: deleted.message_id,
            deleted_at: deleted.deleted_at,
        },
    )
    .await;
    Ok(deleted)
}

pub async fn mark_read(
    state: &AppState,
    user_id: Uuid,
    conversation_id: Uuid,
    message_id: Uuid,
) -> Result<ReadUpdate, AppError> {
    let update = MessageRepository::new(state.database())
        .mark_read(user_id, conversation_id, message_id)
        .await?;
    if update.changed {
        broadcast(
            state,
            &update.recipient_ids,
            ServerEvent::MessageRead {
                receipt: update.receipt.clone(),
            },
        )
        .await;
    }
    Ok(update)
}

/// Builds an authorized snapshot. Offline rows reveal only durable last-seen metadata.
pub(crate) async fn presence_snapshot(
    state: &AppState,
    user_id: Uuid,
) -> Result<Vec<PresenceState>, AppError> {
    let users = UserRepository::new(state.database())
        .presence_for_user(user_id)
        .await?;
    let mut snapshot = Vec::with_capacity(users.len());
    for (contact_id, last_seen_at) in users {
        snapshot.push(PresenceState {
            user_id: contact_id,
            online: state.connections().is_online(contact_id).await,
            last_seen_at,
        });
    }
    Ok(snapshot)
}

/// Announces a first-device connection, unless that device disappeared during database work.
pub(crate) async fn announce_online(state: &AppState, user_id: Uuid) {
    let result = async {
        let recipients = ConversationRepository::new(state.database())
            .presence_recipients(user_id)
            .await?;
        let last_seen_at = UserRepository::new(state.database())
            .last_seen_at(user_id)
            .await?;
        Ok::<_, AppError>((recipients, last_seen_at))
    }
    .await;
    match result {
        Ok((recipients, last_seen_at)) if state.connections().is_online(user_id).await => {
            broadcast(
                state,
                &recipients,
                ServerEvent::PresenceChanged {
                    presence: PresenceState {
                        user_id,
                        online: true,
                        last_seen_at,
                    },
                },
            )
            .await;
        }
        Ok(_) => {}
        Err(error) => warn!(%error, "failed to announce online presence"),
    }
}

pub(crate) async fn typing_start(
    state: &AppState,
    user_id: Uuid,
    connection_id: Uuid,
    conversation_id: Uuid,
) -> Result<(), AppError> {
    let recipients = ConversationRepository::new(state.database())
        .typing_recipients(conversation_id, user_id)
        .await?;
    let now = Instant::now();
    state
        .typing()
        .start(conversation_id, user_id, connection_id, now)
        .await;
    let expires_at = Utc::now() + chrono::Duration::seconds(TYPING_TTL.as_secs() as i64);
    broadcast(
        state,
        &recipients,
        ServerEvent::TypingStart {
            conversation_id,
            user_id,
            expires_at,
        },
    )
    .await;
    Ok(())
}

pub(crate) async fn typing_stop(
    state: &AppState,
    user_id: Uuid,
    connection_id: Uuid,
    conversation_id: Uuid,
) -> Result<(), AppError> {
    // Authorization is checked even for an idempotent stop to avoid conversation disclosure.
    ConversationRepository::new(state.database())
        .typing_recipients(conversation_id, user_id)
        .await?;
    let stops = state
        .typing()
        .stop(conversation_id, user_id, connection_id, Instant::now())
        .await;
    let mut events = VecDeque::new();
    queue_typing_stops(state, stops, &mut events).await;
    process_realtime(state, events, VecDeque::new()).await;
    Ok(())
}

/// Runs from the application-scoped sweeper and never writes typing data to PostgreSQL.
pub(crate) async fn expire_typing(state: &AppState, now: Instant) {
    let stops = state.typing().expire(now).await;
    let mut events = VecDeque::new();
    queue_typing_stops(state, stops, &mut events).await;
    process_realtime(state, events, VecDeque::new()).await;
}

/// All socket removal paths converge here so typing and presence cannot be skipped.
pub(crate) async fn cleanup_connection(
    state: &AppState,
    user_id: Uuid,
    connection_id: Uuid,
    last_for_user: bool,
) {
    process_realtime(
        state,
        VecDeque::new(),
        VecDeque::from([Disconnection {
            user_id,
            connection_id,
            last_for_user,
        }]),
    )
    .await;
}

/// Nonblocking fan-out plus iterative cleanup of any sockets evicted by that fan-out.
pub(crate) async fn broadcast(state: &AppState, recipient_ids: &[Uuid], event: ServerEvent) {
    process_realtime(
        state,
        VecDeque::from([(recipient_ids.to_vec(), event)]),
        VecDeque::new(),
    )
    .await;
}

async fn process_realtime(
    state: &AppState,
    mut events: VecDeque<(Vec<Uuid>, ServerEvent)>,
    mut disconnections: VecDeque<Disconnection>,
) {
    loop {
        if let Some(disconnection) = disconnections.pop_front() {
            let stops = state
                .typing()
                .remove_connection(disconnection.connection_id, Instant::now())
                .await;
            queue_typing_stops(state, stops, &mut events).await;

            if disconnection.last_for_user {
                let result = async {
                    let last_seen_at = UserRepository::new(state.database())
                        .touch_last_seen(disconnection.user_id, Utc::now())
                        .await?;
                    let recipients = ConversationRepository::new(state.database())
                        .presence_recipients(disconnection.user_id)
                        .await?;
                    Ok::<_, AppError>((recipients, last_seen_at))
                }
                .await;
                match result {
                    Ok((recipients, last_seen_at)) => {
                        // A replacement device may have registered while last-seen was persisted.
                        if !state.connections().is_online(disconnection.user_id).await {
                            events.push_back((
                                recipients,
                                ServerEvent::PresenceChanged {
                                    presence: PresenceState {
                                        user_id: disconnection.user_id,
                                        online: false,
                                        last_seen_at,
                                    },
                                },
                            ));
                        }
                    }
                    Err(error) => warn!(%error, "failed to persist offline presence"),
                }
            }
            continue;
        }

        let Some((recipients, event)) = events.pop_front() else {
            break;
        };
        let evicted = state.connections().broadcast(&recipients, event).await;
        disconnections.extend(evicted);
    }
}

async fn queue_typing_stops(
    state: &AppState,
    stops: Vec<TypingStop>,
    events: &mut VecDeque<(Vec<Uuid>, ServerEvent)>,
) {
    for stop in stops {
        match ConversationRepository::new(state.database())
            .member_ids(stop.conversation_id)
            .await
        {
            Ok(recipients) => events.push_back((
                recipients,
                ServerEvent::TypingStop {
                    conversation_id: stop.conversation_id,
                    user_id: stop.user_id,
                },
            )),
            Err(error) => warn!(%error, "failed to load typing cleanup recipients"),
        }
    }
}
