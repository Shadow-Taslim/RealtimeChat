use chat_shared::{ChatMessage, MessageKind, RoomSummary};
use leptos::prelude::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnectionStatus {
    Connecting,
    Connected,
    Reconnecting,
    Disconnected,
}

impl ConnectionStatus {
    pub fn label(self) -> &'static str {
        match self {
            Self::Connecting => "Connecting",
            Self::Connected => "Connected",
            Self::Reconnecting => "Reconnecting",
            Self::Disconnected => "Disconnected",
        }
    }

    pub fn css_class(self) -> &'static str {
        match self {
            Self::Connecting | Self::Reconnecting => "status-dot connecting",
            Self::Connected => "status-dot connected",
            Self::Disconnected => "status-dot disconnected",
        }
    }
}

#[component]
pub fn Sidebar(
    status: ReadSignal<ConnectionStatus>,
    rooms: ReadSignal<Vec<RoomSummary>>,
    active_room: ReadSignal<String>,
    online_users: ReadSignal<Vec<String>>,
    on_switch_room: Callback<String>,
) -> impl IntoView {
    let (new_room_input, set_new_room_input) = signal(String::new());

    let create_or_join_room = move |ev: leptos::ev::SubmitEvent| {
        ev.prevent_default();
        let raw = new_room_input.get();
        if let Ok(normalized) = chat_shared::normalize_room(&raw) {
            on_switch_room.run(normalized);
            set_new_room_input.set(String::new());
        }
    };

    view! {
        <aside class="sidebar">
            <div class="brand">
                <div class="brand-title">
                    <span>"PulseChat"</span>
                    <span class="brand-badge">"Leptos"</span>
                </div>
            </div>

            <div class="status-pill">
                <span class=move || status.get().css_class()></span>
                <span>{move || status.get().label()}</span>
            </div>

            <div>
                <div class="section-label">"Rooms"</div>
                <div class="room-list">
                    <For
                        each=move || rooms.get()
                        key=|r| r.name.clone()
                        let:room
                    >
                        {
                            let room_name = room.name.clone();
                            let click_name = room.name.clone();
                            let count = room.online_count;
                            view! {
                                <button
                                    type="button"
                                    class=move || {
                                        if active_room.get() == room_name {
                                            "room-btn active"
                                        } else {
                                            "room-btn"
                                        }
                                    }
                                    on:click=move |_| on_switch_room.run(click_name.clone())
                                >
                                    <span>{format!("# {}", room.name)}</span>
                                    <span class="room-count">{count}</span>
                                </button>
                            }
                        }
                    </For>
                </div>

                <form class="room-create-form" on:submit=create_or_join_room>
                    <input
                        type="text"
                        placeholder="Join or create #room"
                        prop:value=move || new_room_input.get()
                        on:input=move |ev| set_new_room_input.set(event_target_value(&ev))
                    />
                    <button type="submit">"+"</button>
                </form>
            </div>

            <div>
                <div class="section-label">
                    {move || format!("Online ({})", online_users.get().len())}
                </div>
                <div class="user-list">
                    <For
                        each=move || online_users.get()
                        key=|u| u.clone()
                        let:user
                    >
                        <div class="user-item">
                            <span class="user-dot"></span>
                            <span>{user}</span>
                        </div>
                    </For>
                </div>
            </div>
        </aside>
    }
}

#[component]
pub fn MessageFeed(
    messages: ReadSignal<Vec<ChatMessage>>,
    current_user: ReadSignal<String>,
    bottom_anchor: NodeRef<leptos::html::Div>,
) -> impl IntoView {
    view! {
        <div class="messages-scroll">
            <Show when=move || messages.get().is_empty()>
                <div class="empty-state">
                    "No messages yet. Say hello to start the conversation!"
                </div>
            </Show>

            <For
                each=move || messages.get()
                key=|m| m.id.clone()
                let:msg
            >
                {
                    if msg.kind == MessageKind::System {
                        view! {
                            <div class="msg-system">{msg.content.clone()}</div>
                        }.into_any()
                    } else {
                        let sender = msg.sender.clone();
                        let time_str = format_timestamp(msg.timestamp_ms);
                        let is_own = move || current_user.get() == sender;
                        view! {
                            <div class=move || if is_own() { "msg-row own" } else { "msg-row other" }>
                                <div class="msg-meta">
                                    <span class="msg-author">{msg.sender.clone()}</span>
                                    <span>{time_str}</span>
                                </div>
                                <div class="msg-bubble">{msg.content.clone()}</div>
                            </div>
                        }.into_any()
                    }
                }
            </For>

            <div node_ref=bottom_anchor></div>
        </div>
    }
}

#[component]
pub fn JoinModal(
    initial_username: ReadSignal<String>,
    on_submit_username: Callback<String>,
) -> impl IntoView {
    let (draft, set_draft) = signal(initial_username.get_untracked());
    let (validation_err, set_validation_err) = signal(None::<String>);

    let handle_submit = move |ev: leptos::ev::SubmitEvent| {
        ev.prevent_default();
        match chat_shared::normalize_username(&draft.get()) {
            Ok(valid) => {
                set_validation_err.set(None);
                on_submit_username.run(valid);
            }
            Err(err) => {
                set_validation_err.set(Some(err.to_string()));
            }
        }
    };

    view! {
        <div class="modal-backdrop">
            <form class="modal-card" on:submit=handle_submit>
                <h2>"Join PulseChat"</h2>
                <p>
                    "Choose a display name to connect over WebSockets to the Axum chat server."
                </p>
                <input
                    type="text"
                    placeholder="e.g. ferris"
                    maxlength=24
                    prop:value=move || draft.get()
                    on:input=move |ev| set_draft.set(event_target_value(&ev))
                    autofocus=true
                />
                <Show when=move || validation_err.get().is_some()>
                    <div class="error-banner" style="margin: 0;">
                        {move || validation_err.get().unwrap_or_default()}
                    </div>
                </Show>
                <button type="submit" class="modal-submit">"Enter Chat"</button>
            </form>
        </div>
    }
}

fn format_timestamp(timestamp_ms: u64) -> String {
    let date = js_sys::Date::new(&wasm_bindgen::JsValue::from_f64(timestamp_ms as f64));
    let hours = date.get_hours();
    let mins = date.get_minutes();
    format!("{hours:02}:{mins:02}")
}
