use std::{sync::Arc, time::Duration};

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        State,
    },
    response::IntoResponse,
    Extension,
};
use chat_shared::{validate_message_content, ClientEvent, ServerEvent};
use futures_util::{SinkExt, StreamExt};
use tokio::{
    sync::mpsc,
    time::{interval, Instant, MissedTickBehavior},
};
use tracing::{debug, warn};
use uuid::Uuid;

use crate::{
    auth::middleware::AuthContext,
    connection_manager::{OutboundFrame, OUTBOUND_CAPACITY},
    error::AppError,
    services,
    state::AppState,
};

const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(30);
const HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(90);
const MAX_EVENT_BYTES: usize = 16 * 1024;

/// Upgrades only requests accepted by the same session middleware as protected HTTP APIs.
pub async fn ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
    Extension(context): Extension<AuthContext>,
) -> impl IntoResponse {
    ws.max_message_size(MAX_EVENT_BYTES)
        .on_upgrade(move |socket| handle_socket(socket, state, context.user.id))
}

async fn handle_socket(socket: WebSocket, state: Arc<AppState>, user_id: Uuid) {
    let connection_id = Uuid::new_v4();
    let (ws_sender, mut ws_receiver) = socket.split();
    let (out_tx, out_rx) = mpsc::channel::<OutboundFrame>(OUTBOUND_CAPACITY);
    let registration = state
        .connections()
        .register(user_id, connection_id, out_tx.clone())
        .await;
    let close_signal = registration.close_signal;

    if out_tx
        .send(OutboundFrame::Event(ServerEvent::Ready {
            user_id,
            heartbeat_interval_secs: HEARTBEAT_INTERVAL.as_secs(),
        }))
        .await
        .is_err()
    {
        let last_for_user = state.connections().unregister(user_id, connection_id).await;
        services::cleanup_connection(&state, user_id, connection_id, last_for_user).await;
        return;
    }

    match services::presence_snapshot(&state, user_id).await {
        Ok(users) => {
            if !send_event(&out_tx, ServerEvent::PresenceSnapshot { users }).await {
                let last_for_user = state.connections().unregister(user_id, connection_id).await;
                services::cleanup_connection(&state, user_id, connection_id, last_for_user).await;
                return;
            }
        }
        Err(error) => {
            warn!(%error, "failed to build initial presence snapshot");
            if !send_event(
                &out_tx,
                ServerEvent::error(
                    "presence_unavailable",
                    "Presence snapshot is temporarily unavailable",
                    None,
                    true,
                ),
            )
            .await
            {
                let last_for_user = state.connections().unregister(user_id, connection_id).await;
                services::cleanup_connection(&state, user_id, connection_id, last_for_user).await;
                return;
            }
        }
    }
    if registration.first_connection {
        services::announce_online(&state, user_id).await;
    }

    let mut writer_task = tokio::spawn(spawn_writer(ws_sender, out_rx));
    let mut writer_finished = false;
    let mut heartbeat = interval(HEARTBEAT_INTERVAL);
    heartbeat.set_missed_tick_behavior(MissedTickBehavior::Delay);
    heartbeat.tick().await;
    let mut last_activity = Instant::now();

    loop {
        tokio::select! {
            result = &mut writer_task => {
                writer_finished = true;
                if let Err(error) = result {
                    warn!(%connection_id, "WebSocket writer task ended abnormally: {error}");
                }
                break;
            }
            _ = close_signal.notified() => {
                let _ = out_tx.try_send(OutboundFrame::Close);
                break;
            }
            _ = heartbeat.tick() => {
                if last_activity.elapsed() >= HEARTBEAT_TIMEOUT {
                    debug!(%connection_id, "closing stale WebSocket connection");
                    let _ = out_tx.try_send(OutboundFrame::Close);
                    break;
                }
                if out_tx.try_send(OutboundFrame::Ping(connection_id.as_bytes().to_vec())).is_err() {
                    break;
                }
            }
            frame_result = ws_receiver.next() => {
                let Some(frame_result) = frame_result else {
                    break;
                };
                let frame = match frame_result {
                    Ok(frame) => frame,
                    Err(error) => {
                        debug!(%connection_id, "WebSocket read error: {error}");
                        break;
                    }
                };
                last_activity = Instant::now();

                match frame {
                    Message::Text(text) => {
                        if !handle_text_event(&text, &state, user_id, connection_id, &out_tx).await {
                            break;
                        }
                    }
                    Message::Binary(_) => {
                        if !send_event(
                            &out_tx,
                            ServerEvent::error(
                                "unsupported_frame",
                                "Use JSON text frames for application events",
                                None,
                                false,
                            ),
                        ).await {
                            break;
                        }
                    }
                    Message::Ping(payload) => {
                        if out_tx.send(OutboundFrame::Pong(payload.to_vec())).await.is_err() {
                            break;
                        }
                    }
                    Message::Pong(_) => {
                        // Receiving any frame refreshed last_activity above.
                    }
                    Message::Close(_) => break,
                }
            }
        }
    }

    let last_for_user = state.connections().unregister(user_id, connection_id).await;
    services::cleanup_connection(&state, user_id, connection_id, last_for_user).await;
    let _ = out_tx.try_send(OutboundFrame::Close);
    drop(out_tx);

    if !writer_finished
        && tokio::time::timeout(Duration::from_secs(1), &mut writer_task)
            .await
            .is_err()
    {
        writer_task.abort();
    }
}

async fn spawn_writer(
    mut sender: futures_util::stream::SplitSink<WebSocket, Message>,
    mut receiver: mpsc::Receiver<OutboundFrame>,
) {
    while let Some(outbound) = receiver.recv().await {
        let frame = match outbound {
            OutboundFrame::Event(event) => {
                let Ok(json) = serde_json::to_string(&event) else {
                    continue;
                };
                Message::Text(json.into())
            }
            OutboundFrame::Ping(payload) => Message::Ping(payload.into()),
            OutboundFrame::Pong(payload) => Message::Pong(payload.into()),
            OutboundFrame::Close => {
                let _ = sender.send(Message::Close(None)).await;
                break;
            }
        };
        if sender.send(frame).await.is_err() {
            break;
        }
    }
}

/// Returns false when the outbound side is closed and the read loop should stop.
async fn handle_text_event(
    text: &str,
    state: &Arc<AppState>,
    user_id: Uuid,
    connection_id: Uuid,
    out_tx: &mpsc::Sender<OutboundFrame>,
) -> bool {
    let value = match serde_json::from_str::<serde_json::Value>(text) {
        Ok(value) => value,
        Err(_) => {
            return send_event(
                out_tx,
                ServerEvent::error(
                    "invalid_json",
                    "The event must be a valid JSON object",
                    None,
                    false,
                ),
            )
            .await;
        }
    };
    let client_id = value
        .get("client_id")
        .and_then(serde_json::Value::as_str)
        .and_then(|value| Uuid::parse_str(value).ok());

    let event = match serde_json::from_value::<ClientEvent>(value) {
        Ok(event) => event,
        Err(_) => {
            return send_event(
                out_tx,
                ServerEvent::error(
                    "invalid_event",
                    "Unknown event type or invalid event fields",
                    client_id,
                    false,
                ),
            )
            .await;
        }
    };

    match event {
        ClientEvent::Ping { nonce } => send_event(out_tx, ServerEvent::Pong { nonce }).await,
        ClientEvent::TypingStart { conversation_id } => {
            match services::typing_start(state, user_id, connection_id, conversation_id).await {
                Ok(()) => true,
                Err(error) => send_event(out_tx, typing_error(error)).await,
            }
        }
        ClientEvent::TypingStop { conversation_id } => {
            match services::typing_stop(state, user_id, connection_id, conversation_id).await {
                Ok(()) => true,
                Err(error) => send_event(out_tx, typing_error(error)).await,
            }
        }
        ClientEvent::MessageRead {
            conversation_id,
            message_id,
        } => match services::mark_read(state, user_id, conversation_id, message_id).await {
            Ok(update) => {
                if update.changed {
                    // The service already broadcast the advanced receipt, including to this socket.
                    true
                } else {
                    // Idempotent retries still receive the current position on the requesting socket.
                    send_event(
                        out_tx,
                        ServerEvent::MessageRead {
                            receipt: update.receipt,
                        },
                    )
                    .await
                }
            }
            Err(error) => send_event(out_tx, message_error(error, None)).await,
        },
        ClientEvent::MessageSend {
            conversation_id,
            client_id,
            content,
        } => {
            let content = match validate_message_content(&content) {
                Ok(content) => content,
                Err(message) => {
                    return send_event(
                        out_tx,
                        ServerEvent::error("validation_failed", message, Some(client_id), false),
                    )
                    .await;
                }
            };

            match services::send_message(state, user_id, conversation_id, client_id, &content).await
            {
                Ok(persisted) => {
                    if !send_event(
                        out_tx,
                        ServerEvent::MessageAck {
                            client_id,
                            message: persisted.message.clone(),
                        },
                    )
                    .await
                    {
                        return false;
                    }
                    if persisted.created {
                        services::broadcast(
                            state,
                            &persisted.recipient_ids,
                            ServerEvent::MessageNew {
                                message: persisted.message,
                            },
                        )
                        .await;
                    }
                    true
                }
                Err(error) => send_event(out_tx, message_error(error, Some(client_id))).await,
            }
        }
    }
}

async fn send_event(out_tx: &mpsc::Sender<OutboundFrame>, event: ServerEvent) -> bool {
    out_tx.send(OutboundFrame::Event(event)).await.is_ok()
}

fn message_error(error: AppError, client_id: Option<Uuid>) -> ServerEvent {
    match error {
        AppError::ConversationNotFound => ServerEvent::error(
            "conversation_not_found",
            "Conversation not found",
            client_id,
            false,
        ),
        AppError::MessageNotFound => {
            ServerEvent::error("message_not_found", "Message not found", client_id, false)
        }
        AppError::Forbidden => {
            ServerEvent::error("forbidden", "Operation is not authorized", client_id, false)
        }
        AppError::MessageConflict => ServerEvent::error(
            "message_conflict",
            "The client message ID was already used for different content",
            client_id,
            false,
        ),
        AppError::Database(error) => {
            warn!(%error, "message persistence failed");
            ServerEvent::error(
                "database_unavailable",
                "Message could not be persisted; retry with the same client ID",
                client_id,
                true,
            )
        }
        error => {
            warn!(%error, "unexpected message processing failure");
            ServerEvent::error(
                "internal_error",
                "Message could not be processed",
                client_id,
                true,
            )
        }
    }
}

fn typing_error(error: AppError) -> ServerEvent {
    match error {
        AppError::ConversationNotFound => ServerEvent::error(
            "conversation_not_found",
            "Conversation not found",
            None,
            false,
        ),
        AppError::Database(error) => {
            warn!(%error, "typing membership lookup failed");
            ServerEvent::error(
                "database_unavailable",
                "Typing status could not be updated; retry the event",
                None,
                true,
            )
        }
        error => {
            warn!(%error, "unexpected typing processing failure");
            ServerEvent::error(
                "internal_error",
                "Typing status could not be processed",
                None,
                true,
            )
        }
    }
}
