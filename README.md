# RustChat — Real-Time Chat Application

A full-stack direct and group chat application built in Rust. The Axum backend uses Tokio, SQLx, and PostgreSQL; the **PulseChat** browser client uses Leptos.

## Features

- Argon2id password hashing, short-lived JWTs, revocable sessions, and authentication rate limiting.
- Direct and group conversations with owner-controlled group membership.
- Durable messages with idempotent retries and stable sequence-cursor history.
- Author-only editing, tombstone deletion, and monotonic read receipts.
- Per-conversation unread counts and last-message previews.
- Multi-device online/offline presence with private snapshots and durable last-seen timestamps.
- Per-device typing indicators with refresh, automatic expiry, and disconnect cleanup.
- Bounded socket queues, stale-connection eviction, and ping/pong heartbeats.
- Membership-scoped real-time events and safe, sanitized errors.

PostgreSQL stores durable data. Online status, active connections, and typing leases remain in memory. The legacy Leptos room UI is still present, but the browser UI has not yet migrated to the authenticated conversation protocol.

## Quick Start

### Prerequisites

- Stable Rust toolchain
- Docker with Docker Compose
- Optional: Trunk and the `wasm32-unknown-unknown` Rust target for frontend development

### Backend

```bash
cp .env.example .env
# Set DATABASE_URL, POSTGRES_PASSWORD, and a random JWT_SECRET of at least 32 bytes.
docker compose up -d postgres
cargo run -p chat-server
```

The server runs pending migrations automatically and listens on `http://127.0.0.1:3000` by default.

```bash
curl http://127.0.0.1:3000/health
# {"status":"ok","database":"connected"}
```

Never commit `.env` or reuse signing secrets across environments.

### Frontend

```bash
cd client
trunk serve --open
```

Trunk serves the legacy UI at `http://127.0.0.1:8080` and proxies `/ws` and `/health` to the backend.

## Main HTTP Routes

All `/api` routes except registration and login require `Authorization: Bearer <jwt>`.

| Area | Routes |
| --- | --- |
| Authentication | `POST /api/auth/register`, `POST /api/auth/login`, `GET /api/auth/me`, `POST /api/auth/logout` |
| Users | `GET /api/users/{id}`, `PATCH /api/users/me`, `GET /api/users/search` |
| Conversations | `GET /api/conversations`, `POST /api/conversations/direct`, `POST /api/conversations/group`, `GET /api/conversations/{id}` |
| Group members | `POST /api/conversations/{id}/members`, `DELETE /api/conversations/{id}/members/{user_id}` |
| Messages | `GET /api/conversations/{id}/messages`, `PATCH /api/conversations/{id}/messages/{message_id}`, `DELETE /api/conversations/{id}/messages/{message_id}` |
| Read receipts | `POST /api/conversations/{id}/read` |
| Health | `GET /health` |

Message history accepts `limit=1..100` and an optional `before=<sequence>` cursor. Missing or unauthorized private conversations return `404 conversation_not_found` to avoid disclosing their existence.

## WebSocket Protocol

Connect to `/ws` using `Authorization: Bearer <jwt>`. Clients unable to set upgrade headers may use `/ws?access_token=<jwt>`; use `wss://` outside local development because query credentials are sensitive.

Events are JSON text frames with a `type` field. Protocol models live in `shared/src/lib.rs`.

### Client → Server

| Event | Purpose |
| --- | --- |
| `message.send` | Send a durable message with a unique `client_id` |
| `message.read` | Advance the caller's monotonic read position |
| `typing.start` | Start or refresh a six-second typing lease |
| `typing.stop` | Stop typing in a conversation |
| `ping` | Application heartbeat with an optional nonce |

```json
{
  "type": "message.send",
  "conversation_id": "<uuid>",
  "client_id": "<uuid>",
  "content": "Hello!"
}
```

### Server → Client

| Event | Purpose |
| --- | --- |
| `ready`, `presence.snapshot` | Initial connection state and authorized contacts |
| `message.ack`, `message.new` | Send acknowledgement and committed message delivery |
| `message.updated`, `message.deleted` | Author edit and tombstone notifications |
| `message.read` | Updated read receipt |
| `presence.changed` | First-device online or final-device offline transition |
| `typing.start`, `typing.stop` | Member-scoped typing state and expiry |
| `pong`, `error` | Heartbeat response and sanitized protocol errors |

A user remains online while any authenticated device is connected. Presence is visible only to the subject and users sharing a conversation. Last-seen updates are monotonic.

Typing leases are tracked per device, expire after six seconds, and are cleared on stop, expiry, disconnect, heartbeat timeout, or stale-socket eviction. They never create message rows and must not be replayed after reconnect.

The server sends protocol pings every 30 seconds and closes connections after 90 seconds without inbound activity. After reconnecting, use the new presence snapshot, reload message history, deduplicate by message ID, and retry only unacknowledged durable sends with their original `client_id`.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | Required | PostgreSQL connection URL |
| `JWT_SECRET` | Required | HS256 secret; at least 32 random bytes |
| `CHAT_HOST` / `CHAT_PORT` | `127.0.0.1` / `3000` | Server bind address |
| `DB_MAX_CONNECTIONS` | `5` | PostgreSQL pool size |
| `AUTH_TOKEN_TTL_SECS` | `900` | Access-token lifetime |
| `AUTH_RATE_LIMIT_MAX_REQUESTS` | `10` | Authentication requests per window and IP |
| `AUTH_RATE_LIMIT_WINDOW_SECS` | `60` | Rate-limit window in seconds |
| `STATIC_DIR` | `client/dist` | Optional production SPA assets |
| `TEST_DATABASE_URL` | `DATABASE_URL` | Disposable integration-test database |

See `.env.example` for the complete safe template.

## Project Structure

```text
client/   Leptos browser client
server/   Axum API, WebSocket lifecycle, repositories, migrations, and tests
shared/   Shared protocol types and reconnect/deduplication helpers
```

## Verification

Use a disposable PostgreSQL database for integration tests:

```bash
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo build --workspace
```

Tests cover authentication, authorization, conversations, pagination, concurrent reads and writes, message mutations, receipts, presence privacy, multiple devices, reconnects, typing expiry, heartbeats, and stale-connection cleanup. Database-backed tests use `TEST_DATABASE_URL` or `DATABASE_URL` and otherwise print a skip message.

## Production Build

```bash
cd client
trunk build --release
cd ..
cargo run --release -p chat-server
```

When `client/dist` exists, Axum serves the SPA alongside `/health`, `/ws`, and the API.

## License

MIT
