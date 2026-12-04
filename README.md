# RustChat — Real-Time Chat Application

A full-stack, real-time multi-room chat application built in Rust. The **PulseChat** browser client uses Leptos 0.8, and the backend uses Axum 0.8, Tokio, SQLx, and PostgreSQL.

## Current Features

- Real-time bidirectional WebSocket messaging.
- Pre-seeded rooms (`#general`, `#rust`, `#leptos`, `#random`) and on-demand room creation.
- In-memory replay of up to 100 recent messages per room.
- Online users, live room counts, join/leave notices, and typing indicators.
- Shared type-safe client/server protocol and validation in `chat-shared`.
- Automatic client reconnection with exponential backoff.
- Validated environment configuration and structured tracing.
- SQLx PostgreSQL connection pooling and startup migrations.
- Database-backed `GET /health` endpoint with safe error responses.

Chat messages remain in memory in this project stage; PostgreSQL persistence and authentication are not implemented.

## Workspace Architecture

```text
.
├── compose.yaml                 # PostgreSQL service, health check, persistent volume
├── .env.example                 # Safe configuration template; no real credentials
├── Cargo.toml                   # Rust workspace
├── shared/                      # chat-shared protocol and validation
│   └── src/lib.rs
├── server/                      # chat-server Axum backend
│   ├── migrations/              # Versioned SQLx migrations
│   ├── src/
│   │   ├── config.rs            # Typed environment configuration
│   │   ├── database.rs          # PostgreSQL pool, pings, migrations, shutdown
│   │   ├── error.rs             # Startup and HTTP error handling
│   │   ├── handlers.rs          # Request handlers
│   │   ├── models.rs            # HTTP response models
│   │   ├── routes.rs            # HTTP route definitions
│   │   ├── services.rs          # Health service logic
│   │   ├── state.rs             # Application state and in-memory rooms
│   │   ├── ws.rs                # Existing WebSocket behavior
│   │   ├── lib.rs               # Router assembly and middleware
│   │   └── main.rs              # Async startup and resource lifecycle
│   └── tests/                   # Health, database, and WebSocket integration tests
└── client/                      # Leptos CSR browser client
    ├── Trunk.toml               # Development server and backend proxies
    ├── index.html
    ├── styles/main.css
    └── src/                     # UI, components, and WebSocket lifecycle
```

## Prerequisites

- Stable Rust toolchain (Rust 1.88+ recommended for Leptos 0.8).
- Docker with Docker Compose for the PostgreSQL service.
- Optional frontend tools:
  - `rustup target add wasm32-unknown-unknown`
  - `cargo install trunk`

## Backend Setup

### 1. Configure the environment

```bash
cp .env.example .env
```

Replace `replace_with_a_local_password` in both `POSTGRES_PASSWORD` and `DATABASE_URL`. Use a local development password, and URL-encode special characters in the URL. Never commit `.env`; it is ignored by Git.

`DATABASE_URL` is required. Missing or invalid configuration causes a clear startup error instead of silently falling back.

### 2. Start PostgreSQL

```bash
docker compose up -d postgres
docker compose ps
```

PostgreSQL data is stored in the `postgres_data` named volume. Stop services with `docker compose down`; add `--volumes` only if you intentionally want to delete the local database.

### 3. Run migrations and the server

The server automatically runs pending migrations from `server/migrations/` during startup:

```bash
cargo run -p chat-server
```

To run migrations manually instead, install `sqlx-cli`, ensure `DATABASE_URL` is exported, then run:

```bash
sqlx migrate run --source server/migrations
```

The server listens on `http://127.0.0.1:3000` by default and exposes:

- `GET /health` — checks the PostgreSQL connection.
- `GET /ws` — existing chat WebSocket endpoint.

```bash
curl http://127.0.0.1:3000/health
# {"status":"ok","database":"connected"}
```

A failed database check returns HTTP `503` with a sanitized `database_unavailable` error; database details and credentials are not exposed.

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `DATABASE_URL` | **Required** | SQLx PostgreSQL connection URL |
| `CHAT_HOST` | `127.0.0.1` | Server bind IP address |
| `CHAT_PORT` | `3000` | Server bind port |
| `STATIC_DIR` | `client/dist` | Optional SPA assets served when the directory exists |
| `DB_MAX_CONNECTIONS` | `5` | Maximum PostgreSQL pool connections; must be positive |
| `DB_ACQUIRE_TIMEOUT_SECS` | `5` | Pool acquisition timeout; must be positive |
| `RUST_LOG` | `chat_server=info,tower_http=info` | Structured tracing filter |
| `POSTGRES_USER` | None | Compose PostgreSQL username |
| `POSTGRES_PASSWORD` | None | Compose PostgreSQL password |
| `POSTGRES_DB` | None | Compose PostgreSQL database name |
| `POSTGRES_PORT` | `5432` | Host port mapped to PostgreSQL |
| `TEST_DATABASE_URL` | `DATABASE_URL` | Optional separate database for integration tests |

## Frontend Development

Keep the backend running, then start Trunk in another terminal:

```bash
cd client
trunk serve --open
```

Trunk serves the client at `http://127.0.0.1:8080` and proxies `/ws` and `/health` to `127.0.0.1:3000`. Open multiple browser tabs to test real-time rooms and presence.

## Single-Binary Production Build

Build the browser assets, then run the release backend from the repository root:

```bash
cd client
trunk build --release
cd ..
cargo run --release -p chat-server
```

When `client/dist` exists, Axum serves the SPA, `/health`, and `/ws` from `http://127.0.0.1:3000`.

## Verification

```bash
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo build --workspace
```

Configuration and WebSocket tests do not need a running database. The live health/migration integration test runs when `DATABASE_URL` or `TEST_DATABASE_URL` is set; otherwise it prints a skip message. Use a disposable test database when setting `TEST_DATABASE_URL`.

## WebSocket Protocol (`chat-shared`)

Messages are JSON-encoded with a `type` discriminator using `snake_case`.

### Client → Server

- `join`: `{ "type": "join", "username": "ferris", "room": "general" }`
- `switch_room`: `{ "type": "switch_room", "room": "rust" }`
- `send_message`: `{ "type": "send_message", "content": "Hello!" }`
- `typing`: `{ "type": "typing", "is_typing": true }`
- `ping`: `{ "type": "ping" }`

### Server → Client

- `joined`: Room snapshot with username, room summaries, users, and history.
- `message`: User or system chat message.
- `room_state`: Updated room summaries and active users.
- `user_typing`: Ephemeral typing event.
- `error`: Validation or protocol error.
- `pong`: Heartbeat response.

## License

MIT
