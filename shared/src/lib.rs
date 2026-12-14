use std::collections::{BTreeMap, HashSet, VecDeque};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Default chat rooms available when the server starts.
pub const DEFAULT_ROOMS: &[&str] = &["general", "rust", "leptos", "random"];

pub const MAX_USERNAME_LEN: usize = 24;
pub const MAX_ROOM_LEN: usize = 32;
pub const MAX_MESSAGE_LEN: usize = 2000;

/// Distinguishes user-authored messages from server-generated lifecycle events.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MessageKind {
    User,
    System,
}

/// A single chat entry stored in room history and broadcast to clients.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatMessage {
    pub id: String,
    pub room: String,
    pub sender: String,
    pub content: String,
    pub timestamp_ms: u64,
    pub kind: MessageKind,
}

/// Summary metadata for a chat room displayed in the sidebar.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RoomSummary {
    pub name: String,
    pub online_count: usize,
}

/// Messages sent from a Leptos WebSocket client to the Axum server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientMessage {
    Join { username: String, room: String },
    SwitchRoom { room: String },
    SendMessage { content: String },
    Typing { is_typing: bool },
    Ping,
}

/// Messages pushed from the Axum server to connected WebSocket clients.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerMessage {
    Joined {
        username: String,
        room: String,
        rooms: Vec<RoomSummary>,
        users: Vec<String>,
        history: Vec<ChatMessage>,
    },
    Message {
        message: ChatMessage,
    },
    RoomState {
        room: String,
        rooms: Vec<RoomSummary>,
        users: Vec<String>,
    },
    UserTyping {
        username: String,
        room: String,
        is_typing: bool,
    },
    Error {
        message: String,
    },
    Pong,
}

/// A durable conversation message. `client_id` is stable across reconnect retries.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConversationMessage {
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

/// A member's monotonic read position within one conversation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReadReceipt {
    pub conversation_id: Uuid,
    pub reader_id: Uuid,
    pub last_read_message_id: Uuid,
    pub last_read_at: DateTime<Utc>,
}

/// Presence visible only to the user and members who share a conversation with them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PresenceState {
    pub user_id: Uuid,
    pub online: bool,
    pub last_seen_at: DateTime<Utc>,
}

/// Authenticated conversation events accepted by the WebSocket endpoint.
///
/// Clients must generate one UUID per logical send and retain it until `message.ack`.
/// Retrying the same event after reconnect is safe; the server acknowledges the existing
/// row instead of inserting or broadcasting a duplicate. Typing events are transient and
/// are never queued for reconnect replay.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum ClientEvent {
    #[serde(rename = "message.send")]
    MessageSend {
        conversation_id: Uuid,
        client_id: Uuid,
        content: String,
    },
    #[serde(rename = "message.read")]
    MessageRead {
        conversation_id: Uuid,
        message_id: Uuid,
    },
    #[serde(rename = "typing.start")]
    TypingStart { conversation_id: Uuid },
    #[serde(rename = "typing.stop")]
    TypingStop { conversation_id: Uuid },
    #[serde(rename = "ping")]
    Ping { nonce: Option<String> },
}

/// Events emitted by the authenticated conversation WebSocket endpoint.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum ServerEvent {
    #[serde(rename = "ready")]
    Ready {
        user_id: Uuid,
        heartbeat_interval_secs: u64,
    },
    #[serde(rename = "message.ack")]
    MessageAck {
        client_id: Uuid,
        message: ConversationMessage,
    },
    #[serde(rename = "message.new")]
    MessageNew { message: ConversationMessage },
    #[serde(rename = "message.updated")]
    MessageUpdated { message: ConversationMessage },
    #[serde(rename = "message.deleted")]
    MessageDeleted {
        conversation_id: Uuid,
        message_id: Uuid,
        deleted_at: DateTime<Utc>,
    },
    #[serde(rename = "message.read")]
    MessageRead { receipt: ReadReceipt },
    #[serde(rename = "presence.snapshot")]
    PresenceSnapshot { users: Vec<PresenceState> },
    #[serde(rename = "presence.changed")]
    PresenceChanged { presence: PresenceState },
    #[serde(rename = "typing.start")]
    TypingStart {
        conversation_id: Uuid,
        user_id: Uuid,
        expires_at: DateTime<Utc>,
    },
    #[serde(rename = "typing.stop")]
    TypingStop {
        conversation_id: Uuid,
        user_id: Uuid,
    },
    #[serde(rename = "error")]
    Error {
        code: String,
        message: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        client_id: Option<Uuid>,
        retryable: bool,
    },
    #[serde(rename = "pong")]
    Pong { nonce: Option<String> },
}

impl ServerEvent {
    pub fn error(
        code: impl Into<String>,
        message: impl Into<String>,
        client_id: Option<Uuid>,
        retryable: bool,
    ) -> Self {
        Self::Error {
            code: code.into(),
            message: message.into(),
            client_id,
            retryable,
        }
    }
}

const MAX_REMEMBERED_MESSAGE_IDS: usize = 1024;

/// Client-side state for safe reconnect retries and `message.new` deduplication.
///
/// Call `track_send` before the first send, replay `pending_events` after reconnecting,
/// remove entries with `acknowledge`, and display a `message.new` only when
/// `should_deliver` returns true.
#[derive(Debug, Default)]
pub struct ReconnectState {
    pending: BTreeMap<Uuid, ClientEvent>,
    remembered_ids: HashSet<Uuid>,
    remembered_order: VecDeque<Uuid>,
}

impl ReconnectState {
    /// Retains message sends until acknowledged; heartbeats are not queued.
    pub fn track_send(&mut self, event: ClientEvent) {
        if let ClientEvent::MessageSend { client_id, .. } = &event {
            self.pending.insert(*client_id, event);
        }
    }

    /// Stable events to resend after reconnect, ordered by their client IDs.
    pub fn pending_events(&self) -> Vec<ClientEvent> {
        self.pending.values().cloned().collect()
    }

    pub fn acknowledge(&mut self, client_id: Uuid) -> bool {
        self.pending.remove(&client_id).is_some()
    }

    /// Returns true once per remembered message ID, suppressing reconnect duplicates.
    pub fn should_deliver(&mut self, message_id: Uuid) -> bool {
        if self.remembered_ids.contains(&message_id) {
            return false;
        }
        if self.remembered_order.len() == MAX_REMEMBERED_MESSAGE_IDS {
            if let Some(oldest) = self.remembered_order.pop_front() {
                self.remembered_ids.remove(&oldest);
            }
        }
        self.remembered_order.push_back(message_id);
        self.remembered_ids.insert(message_id);
        true
    }
}

/// Trims and validates a display username.
pub fn normalize_username(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Username cannot be empty.");
    }
    if trimmed.chars().count() > MAX_USERNAME_LEN {
        return Err("Username cannot exceed 24 characters.");
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err("Username cannot contain control characters.");
    }
    Ok(trimmed.to_string())
}

/// Normalizes a room name to lowercase slug characters (`a-z`, `0-9`, `-`, `_`).
pub fn normalize_room(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim().trim_start_matches('#').to_lowercase();
    if trimmed.is_empty() {
        return Err("Room name cannot be empty.");
    }
    if trimmed.chars().count() > MAX_ROOM_LEN {
        return Err("Room name cannot exceed 32 characters.");
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
    {
        return Err("Room name may only contain letters, numbers, '-' and '_'.");
    }
    Ok(trimmed)
}

/// Trims and validates an outgoing chat message body.
pub fn validate_message_content(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Message cannot be empty.");
    }
    if trimmed.chars().count() > MAX_MESSAGE_LEN {
        return Err("Message cannot exceed 2000 characters.");
    }
    Ok(trimmed.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn username_validation_handles_whitespace_and_bounds() {
        assert_eq!(normalize_username("  Alice  "), Ok("Alice".to_string()));
        assert!(normalize_username("   ").is_err());
        assert!(normalize_username("a\nb").is_err());
        assert!(normalize_username(&"x".repeat(MAX_USERNAME_LEN + 1)).is_err());
    }

    #[test]
    fn room_normalization_lowercases_and_strips_hash() {
        assert_eq!(normalize_room(" #Rust-Lang "), Ok("rust-lang".to_string()));
        assert!(normalize_room("bad room!").is_err());
        assert!(normalize_room("").is_err());
    }

    #[test]
    fn message_validation_rejects_empty_and_oversized() {
        assert_eq!(
            validate_message_content("  hello world "),
            Ok("hello world".to_string())
        );
        assert!(validate_message_content("   \t  ").is_err());
        assert!(validate_message_content(&"a".repeat(MAX_MESSAGE_LEN + 1)).is_err());
    }

    #[test]
    fn conversation_protocol_uses_stable_dotted_event_names() {
        let conversation_id = Uuid::new_v4();
        let client_id = Uuid::new_v4();
        let event = ClientEvent::MessageSend {
            conversation_id,
            client_id,
            content: "hello".to_string(),
        };
        let json = serde_json::to_value(&event).expect("serialize message.send");
        assert_eq!(json["type"], "message.send");
        assert_eq!(json["conversation_id"], conversation_id.to_string());
        assert_eq!(json["client_id"], client_id.to_string());
        assert_eq!(
            serde_json::from_value::<ClientEvent>(json).expect("deserialize message.send"),
            event
        );

        let ack = ServerEvent::MessageAck {
            client_id,
            message: ConversationMessage {
                id: Uuid::new_v4(),
                sequence: 1,
                conversation_id,
                sender_id: Uuid::new_v4(),
                sender_username: "ferris".to_string(),
                client_id,
                content: "hello".to_string(),
                created_at: Utc::now(),
                edited_at: None,
                deleted_at: None,
            },
        };
        let json = serde_json::to_value(&ack).expect("serialize message.ack");
        assert_eq!(json["type"], "message.ack");
        assert_eq!(
            serde_json::from_value::<ServerEvent>(json).expect("deserialize message.ack"),
            ack
        );
    }

    #[test]
    fn presence_and_typing_protocol_round_trips_dotted_events() {
        let user_id = Uuid::new_v4();
        let conversation_id = Uuid::new_v4();
        for event in [
            ClientEvent::TypingStart { conversation_id },
            ClientEvent::TypingStop { conversation_id },
        ] {
            let json = serde_json::to_value(&event).expect("serialize typing client event");
            assert!(json["type"]
                .as_str()
                .is_some_and(|name| name.starts_with("typing.")));
            assert_eq!(
                serde_json::from_value::<ClientEvent>(json).expect("deserialize typing event"),
                event
            );
        }

        let presence = PresenceState {
            user_id,
            online: true,
            last_seen_at: Utc::now(),
        };
        for event in [
            ServerEvent::PresenceSnapshot {
                users: vec![presence.clone()],
            },
            ServerEvent::PresenceChanged {
                presence: presence.clone(),
            },
            ServerEvent::TypingStart {
                conversation_id,
                user_id,
                expires_at: Utc::now(),
            },
            ServerEvent::TypingStop {
                conversation_id,
                user_id,
            },
        ] {
            let json = serde_json::to_value(&event).expect("serialize realtime server event");
            assert!(json["type"].as_str().is_some_and(|name| {
                name.starts_with("presence.") || name.starts_with("typing.")
            }));
            assert_eq!(
                serde_json::from_value::<ServerEvent>(json).expect("deserialize server event"),
                event
            );
        }
    }

    #[test]
    fn reconnect_state_replays_pending_ids_and_suppresses_duplicates() {
        let client_id = Uuid::new_v4();
        let message_id = Uuid::new_v4();
        let event = ClientEvent::MessageSend {
            conversation_id: Uuid::new_v4(),
            client_id,
            content: "retry me".to_string(),
        };
        let mut state = ReconnectState::default();
        state.track_send(event.clone());
        assert_eq!(state.pending_events(), vec![event]);
        assert!(state.acknowledge(client_id));
        assert!(state.pending_events().is_empty());
        assert!(state.should_deliver(message_id));
        assert!(!state.should_deliver(message_id));
    }

    #[test]
    fn protocol_round_trip_serialization() {
        let client_msg = ClientMessage::Join {
            username: "ferris".to_string(),
            room: "rust".to_string(),
        };
        let json = serde_json::to_string(&client_msg).expect("serialize client message");
        let parsed: ClientMessage =
            serde_json::from_str(&json).expect("deserialize client message");
        assert_eq!(parsed, client_msg);

        let server_msg = ServerMessage::Message {
            message: ChatMessage {
                id: "1".to_string(),
                room: "rust".to_string(),
                sender: "ferris".to_string(),
                content: "Hello Leptos!".to_string(),
                timestamp_ms: 1_700_000_000_000,
                kind: MessageKind::User,
            },
        };
        let json = serde_json::to_string(&server_msg).expect("serialize server message");
        let parsed: ServerMessage =
            serde_json::from_str(&json).expect("deserialize server message");
        assert_eq!(parsed, server_msg);
    }
}
