use std::sync::Arc;

use axum::{
    extract::{
        State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    response::IntoResponse,
};
use chat_shared::{
    ClientMessage, ServerMessage, normalize_room, normalize_username, validate_message_content,
};
use futures_util::{SinkExt, StreamExt};
use tokio::sync::{broadcast, mpsc};
use tracing::{debug, warn};
use uuid::Uuid;

use crate::state::AppState;

/// Upgrades an HTTP request to a bidirectional chat WebSocket connection.
pub async fn ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_socket(socket, state))
}

async fn handle_socket(socket: WebSocket, state: Arc<AppState>) {
    let conn_id = Uuid::new_v4();
    let (mut ws_sender, mut ws_receiver) = socket.split();

    // Direct channel for unicast responses (Joined, Error, Pong) and forwarded room broadcasts.
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<ServerMessage>();

    let writer_task = tokio::spawn(async move {
        while let Some(msg) = out_rx.recv().await {
            let Ok(json) = serde_json::to_string(&msg) else {
                continue;
            };
            if ws_sender.send(Message::Text(json.into())).await.is_err() {
                break;
            }
        }
    });

    let mut current_user: Option<String> = None;
    let mut current_room: Option<String> = None;
    let mut forward_task: Option<tokio::task::JoinHandle<()>> = None;

    while let Some(frame_result) = ws_receiver.next().await {
        let frame = match frame_result {
            Ok(frame) => frame,
            Err(err) => {
                debug!(%conn_id, "WebSocket read error: {err}");
                break;
            }
        };

        let text = match frame {
            Message::Text(utf8) => utf8,
            Message::Close(_) => break,
            Message::Ping(_) | Message::Pong(_) | Message::Binary(_) => continue,
        };

        let client_msg: ClientMessage = match serde_json::from_str(text.as_str()) {
            Ok(parsed) => parsed,
            Err(err) => {
                let _ = out_tx.send(ServerMessage::Error {
                    message: format!("Invalid message payload: {err}"),
                });
                continue;
            }
        };

        match client_msg {
            ClientMessage::Ping => {
                let _ = out_tx.send(ServerMessage::Pong);
            }
            ClientMessage::Join { username, room } => {
                let valid_user = match normalize_username(&username) {
                    Ok(u) => u,
                    Err(err) => {
                        let _ = out_tx.send(ServerMessage::Error {
                            message: err.to_string(),
                        });
                        continue;
                    }
                };
                let valid_room = match normalize_room(&room) {
                    Ok(r) => r,
                    Err(err) => {
                        let _ = out_tx.send(ServerMessage::Error {
                            message: err.to_string(),
                        });
                        continue;
                    }
                };

                if let Some(prev_room) = current_room.take() {
                    if let Some(task) = forward_task.take() {
                        task.abort();
                    }
                    state.leave_room(conn_id, &prev_room).await;
                }

                let joined = state.join_room(conn_id, &valid_user, &valid_room).await;
                current_user = Some(valid_user.clone());
                current_room = Some(joined.room.clone());

                let _ = out_tx.send(ServerMessage::Joined {
                    username: valid_user,
                    room: joined.room,
                    rooms: joined.rooms,
                    users: joined.users,
                    history: joined.history,
                });

                forward_task = Some(spawn_room_forwarder(joined.rx, out_tx.clone()));
            }
            ClientMessage::SwitchRoom { room } => {
                let Some(ref username) = current_user else {
                    let _ = out_tx.send(ServerMessage::Error {
                        message: "Join a room with a username first.".to_string(),
                    });
                    continue;
                };

                let valid_room = match normalize_room(&room) {
                    Ok(r) => r,
                    Err(err) => {
                        let _ = out_tx.send(ServerMessage::Error {
                            message: err.to_string(),
                        });
                        continue;
                    }
                };

                if current_room.as_deref() == Some(valid_room.as_str()) {
                    continue;
                }

                if let Some(task) = forward_task.take() {
                    task.abort();
                }
                if let Some(prev_room) = current_room.take() {
                    state.leave_room(conn_id, &prev_room).await;
                }

                let joined = state.join_room(conn_id, username, &valid_room).await;
                current_room = Some(joined.room.clone());

                let _ = out_tx.send(ServerMessage::Joined {
                    username: username.clone(),
                    room: joined.room,
                    rooms: joined.rooms,
                    users: joined.users,
                    history: joined.history,
                });

                forward_task = Some(spawn_room_forwarder(joined.rx, out_tx.clone()));
            }
            ClientMessage::SendMessage { content } => {
                let (Some(username), Some(room)) = (&current_user, &current_room) else {
                    let _ = out_tx.send(ServerMessage::Error {
                        message: "Join a room before sending messages.".to_string(),
                    });
                    continue;
                };

                match validate_message_content(&content) {
                    Ok(valid_content) => {
                        state.post_message(room, username, valid_content).await;
                    }
                    Err(err) => {
                        let _ = out_tx.send(ServerMessage::Error {
                            message: err.to_string(),
                        });
                    }
                }
            }
            ClientMessage::Typing { is_typing } => {
                if let (Some(username), Some(room)) = (&current_user, &current_room) {
                    state.broadcast_typing(room, username, is_typing).await;
                }
            }
        }
    }

    if let Some(task) = forward_task.take() {
        task.abort();
    }
    if let Some(room) = current_room.take() {
        state.leave_room(conn_id, &room).await;
    }

    drop(out_tx);
    if let Err(err) = writer_task.await {
        warn!(%conn_id, "WebSocket writer task ended abnormally: {err}");
    }
}

fn spawn_room_forwarder(
    mut rx: broadcast::Receiver<ServerMessage>,
    out_tx: mpsc::UnboundedSender<ServerMessage>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(msg) => {
                    if out_tx.send(msg).is_err() {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(skipped)) => {
                    warn!("WebSocket client lagged by {skipped} messages");
                }
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    })
}

