use serde::{Deserialize, Serialize};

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
    Ok(trimmed.to_string())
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
