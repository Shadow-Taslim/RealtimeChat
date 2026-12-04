use std::collections::BTreeSet;

use chat_shared::{ChatMessage, ClientMessage, RoomSummary, ServerMessage, validate_message_content};
use futures::{
    SinkExt, StreamExt,
    channel::mpsc::{UnboundedSender, unbounded},
};
use gloo_net::websocket::{Message as WsMessage, futures::WebSocket};
use gloo_timers::future::TimeoutFuture;
use leptos::{prelude::*, task::spawn_local};
use web_sys::HtmlElement;

use crate::components::{ConnectionStatus, JoinModal, MessageFeed, Sidebar};

const STORAGE_USER_KEY: &str = "pulsechat_username";

#[component]
pub fn ChatApp() -> impl IntoView {
    let saved_user = load_saved_username();
    let (username, set_username) = signal(saved_user.clone());
    let (show_join_modal, set_show_join_modal) = signal(saved_user.is_empty());

    let (status, set_status) = signal(ConnectionStatus::Disconnected);
    let (active_room, set_active_room) = signal("general".to_string());
    let (rooms, set_rooms) = signal(Vec::<RoomSummary>::new());
    let (online_users, set_online_users) = signal(Vec::<String>::new());
    let (messages, set_messages) = signal(Vec::<ChatMessage>::new());
    let (typing_users, set_typing_users) = signal(BTreeSet::<String>::new());
    let (error_msg, set_error_msg) = signal(None::<String>);

    let (draft_message, set_draft_message) = signal(String::new());
    let (is_typing_local, set_is_typing_local) = signal(false);

    // Send + Sync channel to forward outbound ClientMessages into the active WebSocket task.
    let (outbound_tx, set_outbound_tx) = signal(None::<UnboundedSender<ClientMessage>>);

    let bottom_anchor = NodeRef::<leptos::html::Div>::new();

    // Auto-scroll to newest message whenever the message list updates.
    Effect::new(move |_| {
        let _ = messages.get().len();
        if let Some(el) = bottom_anchor.get() {
            let html_el: &HtmlElement = &el;
            html_el.scroll_into_view();
        }
    });

    // Establish and maintain a WebSocket connection once the user has chosen a username.
    Effect::new(move |_| {
        let current_user = username.get();
        if current_user.is_empty() {
            return;
        }

        set_status.set(ConnectionStatus::Connecting);

        spawn_local(async move {
            let mut backoff_ms: u32 = 1_000;

            loop {
                // Stop reconnect loop if username was cleared or switched to another session.
                if username.get_untracked() != current_user {
                    break;
                }

                let ws_url = resolve_ws_url();
                match WebSocket::open(&ws_url) {
                    Ok(ws) => {
                        backoff_ms = 1_000;
                        set_status.set(ConnectionStatus::Connected);
                        set_error_msg.set(None);

                        let (mut ws_writer, mut ws_reader) = ws.split();
                        let (tx, mut rx) = unbounded::<ClientMessage>();

                        // Send initial Join command immediately on connect.
                        let _ = tx.unbounded_send(ClientMessage::Join {
                            username: current_user.clone(),
                            room: active_room.get_untracked(),
                        });
                        set_outbound_tx.set(Some(tx));

                        // Spawn outbound writer loop.
                        spawn_local(async move {
                            while let Some(client_msg) = rx.next().await {
                                let Ok(json) = serde_json::to_string(&client_msg) else {
                                    continue;
                                };
                                if ws_writer.send(WsMessage::Text(json)).await.is_err() {
                                    break;
                                }
                            }
                        });

                        // Inbound reader loop.
                        while let Some(frame) = ws_reader.next().await {
                            if username.get_untracked() != current_user {
                                break;
                            }
                            match frame {
                                Ok(WsMessage::Text(text)) => {
                                    if let Ok(server_msg) =
                                        serde_json::from_str::<ServerMessage>(&text)
                                    {
                                        handle_server_message(
                                            server_msg,
                                            &current_user,
                                            set_active_room,
                                            set_rooms,
                                            set_online_users,
                                            set_messages,
                                            set_typing_users,
                                            set_error_msg,
                                        );
                                    }
                                }
                                Ok(WsMessage::Bytes(_)) => {}
                                Err(err) => {
                                    set_error_msg
                                        .set(Some(format!("WebSocket error: {err}")));
                                    break;
                                }
                            }
                        }

                        set_outbound_tx.set(None);
                        if username.get_untracked() != current_user {
                            break;
                        }
                        set_status.set(ConnectionStatus::Reconnecting);
                    }
                    Err(err) => {
                        set_status.set(ConnectionStatus::Reconnecting);
                        set_error_msg.set(Some(format!(
                            "Unable to reach {ws_url} ({err}). Retrying..."
                        )));
                    }
                }

                TimeoutFuture::new(backoff_ms).await;
                backoff_ms = (backoff_ms * 2).min(10_000);
            }
        });
    });

    let switch_room = Callback::new(move |new_room: String| {
        if new_room == active_room.get_untracked() {
            return;
        }
        set_typing_users.set(BTreeSet::new());
        if let Some(tx) = outbound_tx.get_untracked() {
            let _ = tx.unbounded_send(ClientMessage::SwitchRoom { room: new_room });
        } else {
            set_active_room.set(new_room);
        }
    });

    let on_submit_username = Callback::new(move |new_name: String| {
        save_username(&new_name);
        set_username.set(new_name);
        set_show_join_modal.set(false);
    });

    let send_chat_message = move |ev: leptos::ev::SubmitEvent| {
        ev.prevent_default();
        let raw = draft_message.get();
        match validate_message_content(&raw) {
            Ok(valid) => {
                if let Some(tx) = outbound_tx.get_untracked() {
                    let _ = tx.unbounded_send(ClientMessage::SendMessage { content: valid });
                    if is_typing_local.get_untracked() {
                        let _ = tx.unbounded_send(ClientMessage::Typing { is_typing: false });
                        set_is_typing_local.set(false);
                    }
                    set_draft_message.set(String::new());
                    set_error_msg.set(None);
                } else {
                    set_error_msg.set(Some("Not connected to server yet.".to_string()));
                }
            }
            Err(err) => {
                set_error_msg.set(Some(err.to_string()));
            }
        }
    };

    let on_composer_input = move |ev: leptos::ev::Event| {
        let value = event_target_value(&ev);
        let now_typing = !value.trim().is_empty();
        set_draft_message.set(value);

        if now_typing != is_typing_local.get_untracked() {
            set_is_typing_local.set(now_typing);
            if let Some(tx) = outbound_tx.get_untracked() {
                let _ = tx.unbounded_send(ClientMessage::Typing {
                    is_typing: now_typing,
                });
            }
        }
    };

    let typing_text = move || {
        let typers = typing_users.get();
        if typers.is_empty() {
            String::new()
        } else {
            let names: Vec<String> = typers.into_iter().collect();
            match names.len() {
                1 => format!("{} is typing...", names[0]),
                2 => format!("{} and {} are typing...", names[0], names[1]),
                _ => format!("{} people are typing...", names.len()),
            }
        }
    };

    view! {
        <Show when=move || show_join_modal.get()>
            <JoinModal
                initial_username=username
                on_submit_username=on_submit_username
            />
        </Show>

        <div class="app-shell">
            <Sidebar
                status=status
                rooms=rooms
                active_room=active_room
                online_users=online_users
                on_switch_room=switch_room
            />

            <main class="chat-main">
                <header class="chat-header">
                    <div class="chat-header-room">
                        <h1>{move || format!("# {}", active_room.get())}</h1>
                        <div class="chat-header-sub">
                            {move || format!("{} online in this room", online_users.get().len())}
                        </div>
                    </div>

                    <button
                        type="button"
                        class="user-badge-btn"
                        on:click=move |_| set_show_join_modal.set(true)
                        title="Change display name"
                    >
                        <span class="user-dot"></span>
                        <span>{move || {
                            let u = username.get();
                            if u.is_empty() { "Guest".to_string() } else { u }
                        }}</span>
                    </button>
                </header>

                <Show when=move || error_msg.get().is_some()>
                    <div class="error-banner">
                        <span>{move || error_msg.get().unwrap_or_default()}</span>
                        <button
                            type="button"
                            style="background:none;border:none;color:inherit;cursor:pointer;font-weight:700;"
                            on:click=move |_| set_error_msg.set(None)
                        >
                            "✕"
                        </button>
                    </div>
                </Show>

                <MessageFeed
                    messages=messages
                    current_user=username
                    bottom_anchor=bottom_anchor
                />

                <div class="typing-bar">{typing_text}</div>

                <form class="composer-form" on:submit=send_chat_message>
                    <input
                        class="composer-input"
                        type="text"
                        placeholder=move || format!("Message #{}...", active_room.get())
                        prop:value=move || draft_message.get()
                        on:input=on_composer_input
                        disabled=move || status.get() != ConnectionStatus::Connected
                    />
                    <button
                        type="submit"
                        class="composer-send"
                        disabled=move || {
                            status.get() != ConnectionStatus::Connected
                                || draft_message.get().trim().is_empty()
                        }
                    >
                        "Send"
                    </button>
                </form>
            </main>
        </div>
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_server_message(
    msg: ServerMessage,
    current_user: &str,
    set_active_room: WriteSignal<String>,
    set_rooms: WriteSignal<Vec<RoomSummary>>,
    set_online_users: WriteSignal<Vec<String>>,
    set_messages: WriteSignal<Vec<ChatMessage>>,
    set_typing_users: WriteSignal<BTreeSet<String>>,
    set_error_msg: WriteSignal<Option<String>>,
) {
    match msg {
        ServerMessage::Joined {
            room,
            rooms,
            users,
            history,
            ..
        } => {
            set_active_room.set(room);
            set_rooms.set(rooms);
            set_online_users.set(users);
            set_messages.set(history);
            set_typing_users.set(BTreeSet::new());
        }
        ServerMessage::Message { message } => {
            set_typing_users.update(|set| {
                set.remove(&message.sender);
            });
            set_messages.update(|list| list.push(message));
        }
        ServerMessage::RoomState { rooms, users, .. } => {
            set_rooms.set(rooms);
            set_online_users.set(users);
        }
        ServerMessage::UserTyping {
            username,
            is_typing,
            ..
        } => {
            if username != current_user {
                set_typing_users.update(|set| {
                    if is_typing {
                        set.insert(username);
                    } else {
                        set.remove(&username);
                    }
                });
            }
        }
        ServerMessage::Error { message } => {
            set_error_msg.set(Some(message));
        }
        ServerMessage::Pong => {}
    }
}

fn resolve_ws_url() -> String {
    let Some(window) = web_sys::window() else {
        return "ws://127.0.0.1:3000/ws".to_string();
    };
    let location = window.location();
    let protocol = location.protocol().unwrap_or_else(|_| "http:".to_string());
    let host = location
        .host()
        .unwrap_or_else(|_| "127.0.0.1:3000".to_string());
    let ws_scheme = if protocol == "https:" { "wss" } else { "ws" };
    format!("{ws_scheme}://{host}/ws")
}

fn load_saved_username() -> String {
    web_sys::window()
        .and_then(|w| w.local_storage().ok().flatten())
        .and_then(|s| s.get_item(STORAGE_USER_KEY).ok().flatten())
        .unwrap_or_default()
}

fn save_username(username: &str) {
    if let Some(storage) = web_sys::window().and_then(|w| w.local_storage().ok().flatten()) {
        let _ = storage.set_item(STORAGE_USER_KEY, username);
    }
}
