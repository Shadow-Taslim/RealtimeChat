# PulseChat — Real-Time Chat Application with Leptos & Rust

A full-stack, real-time multi-room chat application built entirely in Rust using **Leptos 0.8** (Client-Side Rendered WebAssembly frontend) and **Axum 0.8** (async WebSocket backend powered by Tokio).

## Features

- **Real-time WebSocket messaging**: Instant bidirectional message delivery using `axum::extract::ws` on the backend and `gloo-net` WebSocket streams on the frontend.
- **Multi-room support**: Pre-seeded rooms (`#general`, `#rust`, `#leptos`, `#random`) plus on-demand creation of custom rooms (`#room-name`) with live online user counts across the sidebar.
- **Room history replay**: Each room keeps up to 100 recent messages in memory (`MAX_ROOM_HISTORY`) and replays them when a user joins or switches rooms.
- **Live presence & typing indicators**: Real-time online user lists per room, system join/leave notices, and ephemeral typing indicators.
- **Shared type-safe protocol**: All `ClientMessage` and `ServerMessage` frames, validation rules, and normalization helpers live in a shared Rust crate (`chat-shared`) compiled for both native and `wasm32` targets.
- **Automatic reconnection**: The Leptos client automatically reconnects with exponential backoff (`1s` to `10s`) and persists the chosen display name in browser `localStorage`.

---

## Workspace Architecture

```text
.
├── Cargo.toml                  # Cargo workspace manifest
├── README.md                   # Project documentation
├── shared/                     # `chat-shared` — shared protocol & validation
│   ├── Cargo.toml
│   └── src/
│       └── lib.rs              # ClientMessage, ServerMessage, ChatMessage, validators & unit tests
├── server/                     # `chat-server` — Axum + Tokio WebSocket backend
│   ├── Cargo.toml
│   ├── src/
│   │   ├── lib.rs              # Router builder (`/health`, `/ws`, optional static SPA fallback)
│   │   ├── main.rs             # Server binary entrypoint & env configuration
│   │   ├── state.rs            # Thread-safe room registry, broadcast channels, & history buffer
│   │   └── ws.rs               # WebSocket upgrade handler & bidirectional read/write tasks
│   └── tests/
│       └── ws_integration.rs   # End-to-end WebSocket integration tests
└── client/                     # `chat-client` — Leptos 0.8 CSR WebAssembly frontend
    ├── Cargo.toml
    ├── Trunk.toml              # Trunk dev server & `/ws` WebSocket proxy config
    ├── index.html              # HTML entry shell
    ├── styles/
    │   └── main.css            # Responsive dark-mode UI styling
    └── src/
        ├── main.rs             # WASM entrypoint (`mount_to_body`)
        ├── app.rs              # WebSocket lifecycle, reconnect loop, & reactive state
        └── components.rs       # Sidebar, MessageFeed, & JoinModal components
```

---

## Prerequisites

1. **Rust toolchain** (1.88+ recommended for Leptos 0.8):
   ```bash
   rustup update stable
   ```
2. **WebAssembly target** (for building the Leptos client):
   ```bash
   rustup target add wasm32-unknown-unknown
   ```
3. **Trunk** (WASM bundler & dev server for Leptos CSR):
   ```bash
   cargo install trunk
   ```

---

## Running Locally (Development)

Run the Axum backend and the Trunk frontend dev server in two terminals.

### 1. Start the Axum WebSocket Server

```bash
cargo run -p chat-server
```

The server listens on `http://127.0.0.1:3000` by default and exposes:
- `GET /health` — JSON health check (`{"status":"ok"}`)
- `GET /ws` — WebSocket endpoint

### 2. Start the Leptos Frontend

In a second terminal:

```bash
cd client
trunk serve --open
```

Trunk serves the WASM app at `http://127.0.0.1:8080` and proxies `/ws` and `/health` to `127.0.0.1:3000` (configured in `client/Trunk.toml`).

Open multiple browser tabs at `http://127.0.0.1:8080` to chat across users and rooms in real time.

---

## Single-Binary Production Build

You can bundle the Leptos frontend into `client/dist/` and let `chat-server` serve both the static assets and the `/ws` WebSocket endpoint from a single origin:

```bash
cd client
trunk build --release
cd ..
cargo run --release -p chat-server
```

Then visit `http://127.0.0.1:3000`.

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `CHAT_HOST` | `127.0.0.1` | Bind IP address for `chat-server` |
| `CHAT_PORT` | `3000` | Bind port for `chat-server` |
| `STATIC_DIR` | `client/dist` | Directory served as SPA static assets if present |
| `RUST_LOG` | `chat_server=info,tower_http=info` | Tracing log filter |

---

## WebSocket Protocol (`chat-shared`)

Messages are JSON-encoded with a `type` discriminator (`snake_case`).

### Client → Server (`ClientMessage`)

- `join`: `{ "type": "join", "username": "ferris", "room": "general" }`
- `switch_room`: `{ "type": "switch_room", "room": "rust" }`
- `send_message`: `{ "type": "send_message", "content": "Hello!" }`
- `typing`: `{ "type": "typing", "is_typing": true }`
- `ping`: `{ "type": "ping" }`

### Server → Client (`ServerMessage`)

- `joined`: Initial room snapshot with `username`, `room`, `rooms` summaries, active `users`, and recent `history`
- `message`: New `ChatMessage` (`user` or `system`) broadcast to the room
- `room_state`: Updated `rooms` online counts and active `users` list when participants join, switch, or disconnect
- `user_typing`: Typing indicator event (`username`, `room`, `is_typing`)
- `error`: Validation or protocol error message
- `pong`: Heartbeat response

---

## Running Tests

Run unit tests (shared validation & serialization) and WebSocket integration tests (Axum server + `tokio-tungstenite`):

```bash
cargo test --workspace
```

Or run tests for individual crates:

```bash
cargo test -p chat-shared
cargo test -p chat-server
```

---

## License

MIT

