use std::{
    collections::{BTreeSet, HashMap, VecDeque},
    time::{SystemTime, UNIX_EPOCH},
};

use chat_shared::{ChatMessage, MessageKind, RoomSummary, ServerMessage, DEFAULT_ROOMS};
use tokio::sync::{broadcast, RwLock};
use uuid::Uuid;

use crate::{
    auth::{password, rate_limit::AuthRateLimiter},
    config::AuthConfig,
    database::Database,
    error::AppError,
};

/// Maximum number of recent messages retained per room in memory.
pub const MAX_ROOM_HISTORY: usize = 100;
const ROOM_CHANNEL_CAPACITY: usize = 256;

/// Snapshot returned when a client joins or switches into a room.
pub struct JoinRoomResult {
    pub room: String,
    pub rooms: Vec<RoomSummary>,
    pub users: Vec<String>,
    pub history: Vec<ChatMessage>,
    pub rx: broadcast::Receiver<ServerMessage>,
}

struct RoomData {
    tx: broadcast::Sender<ServerMessage>,
    history: VecDeque<ChatMessage>,
    /// Active WebSocket connection IDs mapped to display usernames.
    connections: HashMap<Uuid, String>,
}

impl RoomData {
    fn new() -> Self {
        let (tx, _) = broadcast::channel(ROOM_CHANNEL_CAPACITY);
        Self {
            tx,
            history: VecDeque::with_capacity(MAX_ROOM_HISTORY),
            connections: HashMap::new(),
        }
    }

    fn sorted_users(&self) -> Vec<String> {
        let unique: BTreeSet<String> = self.connections.values().cloned().collect();
        unique.into_iter().collect()
    }

    fn online_count(&self) -> usize {
        self.sorted_users().len()
    }

    fn push_history(&mut self, msg: ChatMessage) {
        if self.history.len() >= MAX_ROOM_HISTORY {
            self.history.pop_front();
        }
        self.history.push_back(msg);
    }
}

struct AuthState {
    config: AuthConfig,
    dummy_password_hash: String,
    rate_limiter: AuthRateLimiter,
}

/// Shared application state managing database access, authentication, and chat rooms.
pub struct AppState {
    database: Database,
    auth: AuthState,
    rooms: RwLock<HashMap<String, RoomData>>,
}

impl AppState {
    pub fn new(database: Database, auth_config: AuthConfig) -> Result<Self, AppError> {
        let mut initial_rooms = HashMap::new();
        for &room_name in DEFAULT_ROOMS {
            initial_rooms.insert(room_name.to_string(), RoomData::new());
        }
        let rate_limiter = AuthRateLimiter::new(
            auth_config.rate_limit_max_requests(),
            auth_config.rate_limit_window(),
        );
        let auth = AuthState {
            config: auth_config,
            dummy_password_hash: password::dummy_hash()?,
            rate_limiter,
        };
        Ok(Self {
            database,
            auth,
            rooms: RwLock::new(initial_rooms),
        })
    }

    pub fn database(&self) -> &Database {
        &self.database
    }

    pub(crate) fn auth_config(&self) -> &AuthConfig {
        &self.auth.config
    }

    pub(crate) fn dummy_password_hash(&self) -> &str {
        &self.auth.dummy_password_hash
    }

    pub(crate) fn auth_rate_limiter(&self) -> &AuthRateLimiter {
        &self.auth.rate_limiter
    }

    /// Joins a connection into `room_name`, creating the room on demand if it does not exist.
    pub async fn join_room(
        &self,
        conn_id: Uuid,
        username: &str,
        room_name: &str,
    ) -> JoinRoomResult {
        let mut rooms = self.rooms.write().await;

        let room = rooms
            .entry(room_name.to_string())
            .or_insert_with(RoomData::new);
        let already_present = room.connections.values().any(|u| u == username);
        room.connections.insert(conn_id, username.to_string());
        let rx = room.tx.subscribe();

        if !already_present {
            let sys_msg = system_message(room_name, format!("{username} joined #{room_name}"));
            room.push_history(sys_msg.clone());
            let _ = room.tx.send(ServerMessage::Message { message: sys_msg });
        }

        let history: Vec<ChatMessage> = room.history.iter().cloned().collect();
        let users = room.sorted_users();
        let summaries = build_room_summaries(&rooms);

        broadcast_room_states(&rooms, &summaries);

        JoinRoomResult {
            room: room_name.to_string(),
            rooms: summaries,
            users,
            history,
            rx,
        }
    }

    /// Removes a connection from `room_name` and notifies remaining participants.
    pub async fn leave_room(&self, conn_id: Uuid, room_name: &str) {
        let mut rooms = self.rooms.write().await;
        let Some(room) = rooms.get_mut(room_name) else {
            return;
        };

        let Some(username) = room.connections.remove(&conn_id) else {
            return;
        };

        let still_present = room.connections.values().any(|u| u == &username);
        if !still_present {
            let sys_msg = system_message(room_name, format!("{username} left #{room_name}"));
            room.push_history(sys_msg.clone());
            let _ = room.tx.send(ServerMessage::Message { message: sys_msg });
        }

        let summaries = build_room_summaries(&rooms);
        broadcast_room_states(&rooms, &summaries);
    }

    /// Appends a user chat message to the room's history and broadcasts it to all subscribers.
    pub async fn post_message(&self, room_name: &str, sender: &str, content: String) {
        let mut rooms = self.rooms.write().await;
        let Some(room) = rooms.get_mut(room_name) else {
            return;
        };

        let msg = ChatMessage {
            id: Uuid::new_v4().to_string(),
            room: room_name.to_string(),
            sender: sender.to_string(),
            content,
            timestamp_ms: now_millis(),
            kind: MessageKind::User,
        };

        room.push_history(msg.clone());
        let _ = room.tx.send(ServerMessage::Message { message: msg });
    }

    /// Broadcasts an ephemeral typing indicator to the active room.
    pub async fn broadcast_typing(&self, room_name: &str, username: &str, is_typing: bool) {
        let rooms = self.rooms.read().await;
        if let Some(room) = rooms.get(room_name) {
            let _ = room.tx.send(ServerMessage::UserTyping {
                username: username.to_string(),
                room: room_name.to_string(),
                is_typing,
            });
        }
    }
}

fn build_room_summaries(rooms: &HashMap<String, RoomData>) -> Vec<RoomSummary> {
    let mut summaries: Vec<RoomSummary> = rooms
        .iter()
        .map(|(name, data)| RoomSummary {
            name: name.clone(),
            online_count: data.online_count(),
        })
        .collect();

    summaries.sort_by(|a, b| {
        let a_default = DEFAULT_ROOMS.iter().position(|&r| r == a.name);
        let b_default = DEFAULT_ROOMS.iter().position(|&r| r == b.name);
        match (a_default, b_default) {
            (Some(ai), Some(bi)) => ai.cmp(&bi),
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => a.name.cmp(&b.name),
        }
    });

    summaries
}

fn broadcast_room_states(rooms: &HashMap<String, RoomData>, summaries: &[RoomSummary]) {
    for (name, data) in rooms {
        if data.tx.receiver_count() > 0 {
            let _ = data.tx.send(ServerMessage::RoomState {
                room: name.clone(),
                rooms: summaries.to_vec(),
                users: data.sorted_users(),
            });
        }
    }
}

fn system_message(room_name: &str, content: String) -> ChatMessage {
    ChatMessage {
        id: Uuid::new_v4().to_string(),
        room: room_name.to_string(),
        sender: "system".to_string(),
        content,
        timestamp_ms: now_millis(),
        kind: MessageKind::System,
    }
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
