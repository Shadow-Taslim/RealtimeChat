# RustChat — Real-Time Chat Application

A full-stack, real-time direct and group chat application built in Rust. The **PulseChat** browser client uses Leptos 0.8, and the backend uses Axum 0.8, Tokio, SQLx, and PostgreSQL.

## Current Features

- Authenticated Axum WebSocket messaging for direct and group conversations.
- PostgreSQL-backed durable messages with membership-checked inserts.
- Idempotent `message.send` retries using per-user client UUIDs and `message.ack` responses.
- Membership-scoped `message.new` fan-out to every active socket belonging to conversation members.
- Bounded per-connection queues, stale/backlogged connection eviction, and ping/pong heartbeats.
- Shared type-safe events and reconnect/deduplication state in `chat-shared`.
- Validated environment configuration and structured tracing.
- SQLx PostgreSQL connection pooling and startup migrations.
- Database-backed `GET /health` endpoint with safe error responses.
- Validated registration and login with Argon2id password hashing.
- Short-lived JWT access tokens backed by revocable PostgreSQL sessions.
- Protected `me` and immediately effective `logout` endpoints.
- Sanitized validation errors, generic credential failures, and per-client authentication rate limiting.
- Public user profiles, self-service username/email updates, and paginated user search.
- Idempotent direct conversations with race-safe duplicate prevention.
- Transactional group creation and owner-controlled membership management.
- Paginated, membership-scoped conversation lists and public-only member details.
- Conversation foreign keys, role constraints, uniqueness rules, and lookup indexes.

PostgreSQL is the source of truth for messages; active in-memory connections are used only for delivery. The legacy Leptos room UI and its old protocol types remain in the workspace, but the browser UI has not yet been migrated to the authenticated conversation endpoint.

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
│   │   ├── auth/                # Argon2, JWT, session middleware, rate limiting
│   │   ├── repositories/        # SQLx user, session, conversation, and message persistence
│   │   ├── config.rs            # Typed environment configuration
│   │   ├── connection_manager.rs # User-scoped bounded socket fan-out
│   │   ├── database.rs          # PostgreSQL pool, pings, migrations, shutdown
│   │   ├── error.rs             # Startup and sanitized HTTP error handling
│   │   ├── handlers.rs          # Health, auth, user, and conversation handlers
│   │   ├── models.rs            # Validated requests and safe response models
│   │   ├── routes.rs            # Public and protected route composition
│   │   ├── services.rs          # Authentication, profile, conversation, and message logic
│   │   ├── state.rs             # Shared database, auth, and connection-manager state
│   │   ├── ws.rs                # Authenticated protocol, heartbeat, and error handling
│   │   ├── lib.rs               # Router assembly and middleware
│   │   └── main.rs              # Async startup and resource lifecycle
│   └── tests/                   # Auth, conversation, health, and WebSocket tests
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

`DATABASE_URL` is required. `JWT_SECRET` is also required and must contain at least 32 bytes; generate a separate random value, for example with `openssl rand -hex 48`. Missing, short, or invalid security configuration causes a clear startup error instead of silently falling back. Never commit `.env` or reuse the JWT secret across environments.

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
- `GET /ws` — authenticated conversation WebSocket endpoint.
- `POST /api/auth/register` — creates an account.
- `POST /api/auth/login` — creates a session and returns an access token.
- `GET /api/auth/me` — returns the authenticated user.
- `POST /api/auth/logout` — revokes the current session.
- `GET /api/users/{id}` — returns a user's public profile.
- `PATCH /api/users/me` — updates the authenticated user's username and/or email.
- `GET /api/users/search` — searches public usernames with pagination.
- `POST /api/conversations/direct` — creates or retrieves a direct conversation.
- `POST /api/conversations/group` — creates a group conversation.
- `GET /api/conversations` — lists only the authenticated user's conversations.
- `GET /api/conversations/{id}` — returns conversation details and public members.
- `POST /api/conversations/{id}/members` — adds group members as the owner.
- `DELETE /api/conversations/{id}/members/{user_id}` — removes a group member as the owner.

```bash
curl http://127.0.0.1:3000/health
# {"status":"ok","database":"connected"}
```

A failed database check returns HTTP `503` with a sanitized `database_unavailable` error; database details and credentials are not exposed.

## Authentication API

All endpoints use JSON. Registration accepts:

```json
{
  "username": "ferris_1",
  "email": "ferris@example.com",
  "password": "correct horse battery 1"
}
```

Usernames contain 3–32 ASCII letters, numbers, or underscores. Passwords contain 12–128 characters and at least one letter and one number. Email addresses and usernames are trimmed and lowercased before validation and storage. Registration returns HTTP `201` with only the public user fields: `id`, `username`, `email`, and `created_at`.

Login accepts `email` and `password`, then returns HTTP `200`:

```json
{
  "access_token": "<jwt>",
  "token_type": "Bearer",
  "expires_in": 900,
  "user": {
    "id": "<uuid>",
    "username": "ferris_1",
    "email": "ferris@example.com",
    "created_at": "<timestamp>"
  }
}
```

Send the token as `Authorization: Bearer <jwt>` to `GET /api/auth/me` and `POST /api/auth/logout`. Logout returns HTTP `204`. Errors share this shape:

```json
{
  "error": {
    "code": "validation_failed",
    "message": "Check the submitted fields",
    "details": [{ "field": "username", "code": "length" }]
  }
}
```

Validation failures return `422`, malformed JSON returns `400`, invalid login credentials return `401`, duplicate email/username registration returns `409`, and throttled requests return `429` with `Retry-After`. Validation details contain only field names and error codes, never submitted values. Missing, invalid, expired, and revoked authentication all return the same `401 unauthorized` contract.

### Passwords, tokens, and logout

Passwords are hashed with Argon2id and a fresh random salt on blocking worker threads. Argon2's verifier performs the supported constant-time comparison. Passwords and hashes are never included in API responses or application logs. Unknown-account login verifies against a generated dummy hash to reduce timing differences, and wrong-password/unknown-email responses are identical.

Each login creates a PostgreSQL `auth_sessions` row. The HS256 JWT contains `sub` (user ID), `sid` (session ID), issuer, audience, issue time, and expiration. Protected middleware validates the signature and claims, then checks that the session is still active and belongs to the user. Logout sets `revoked_at`, so the current token stops working immediately; other login sessions remain independent. There are no refresh tokens in this stage. Expired or revoked session rows are retained in this project stage.

### Rate limiting and deployment

Registration and login share a per-IP fixed-window limiter. The default is 10 requests per 60 seconds. The limiter uses the immediate socket peer address and does not trust spoofable forwarding headers. If deploying behind a reverse proxy, add a trusted proxy-address integration so clients do not share one backend-visible limit; do not enable arbitrary `X-Forwarded-For` trust.

## Users and Conversations API

Every user and conversation endpoint requires the same `Authorization: Bearer <jwt>` authentication as `GET /api/auth/me`. Public profile, search, and conversation-member responses contain only `id`, `username`, and `created_at` for each user; email addresses and password data are never exposed to other users. `PATCH /api/users/me` accepts at least one of `username` or `email`, applies the same normalization and validation as registration, and returns the caller's own full safe user response.

User search requires a 1–32 character `q` substring matched against usernames. Conversation lists and user search accept `page` (default `1`) and `per_page` (default `20`, maximum `100`). Their response shape is:

```json
{
  "items": [],
  "page": 1,
  "per_page": 20,
  "total": 0,
  "total_pages": 0
}
```

Create a direct conversation with `{ "user_id": "<uuid>" }`. The first request returns `201`; an existing conversation in either user direction returns `200` and the same conversation. A canonical ordered UUID pair and partial unique index prevent duplicates even under concurrent requests. Direct membership is immutable in this project stage.

Create a group with:

```json
{
  "name": "Rust study group",
  "member_ids": ["<uuid>"]
}
```

The creator automatically becomes the `owner`; supplied users become `member`s. `member_ids` may be empty, may contain at most 50 distinct users, must not contain the creator, and must reference existing accounts. Only the owner can add or remove members. Add one or more members with `{ "member_ids": ["<uuid>"] }`. Duplicate or unknown users are rejected, and multi-user changes are transactional so a failed batch adds nobody. The owner cannot be removed through the member-removal endpoint. Direct conversations cannot be modified through group membership endpoints.

Conversation details include `id`, `kind`, `name`, `created_at`, and `members` (each with a public `user`, `role`, and `joined_at`). Missing conversations and conversations the caller does not belong to both return `404 conversation_not_found`; authenticated non-owners receive `403 forbidden` for group management. Conversation lists include only memberships belonging to the caller.

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `DATABASE_URL` | **Required** | SQLx PostgreSQL connection URL |
| `CHAT_HOST` | `127.0.0.1` | Server bind IP address |
| `CHAT_PORT` | `3000` | Server bind port |
| `STATIC_DIR` | `client/dist` | Optional SPA assets served when the directory exists |
| `DB_MAX_CONNECTIONS` | `5` | Maximum PostgreSQL pool connections; must be positive |
| `DB_ACQUIRE_TIMEOUT_SECS` | `5` | Pool acquisition timeout; must be positive |
| `JWT_SECRET` | **Required** | HS256 signing secret; at least 32 random bytes |
| `AUTH_TOKEN_TTL_SECS` | `900` | Access-token/session lifetime; 60–86400 seconds |
| `AUTH_RATE_LIMIT_MAX_REQUESTS` | `10` | Registration/login requests allowed per window and client IP |
| `AUTH_RATE_LIMIT_WINDOW_SECS` | `60` | Rate-limit window; 1–3600 seconds |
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

Trunk serves the legacy room UI at `http://127.0.0.1:8080` and proxies `/ws` and `/health` to `127.0.0.1:3000`. Use an authenticated WebSocket client and the Week 4 protocol below to test durable conversation messaging until the browser UI is migrated.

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

Configuration and unauthenticated-upgrade tests do not need a running database. Health, authentication, conversation, and database-backed WebSocket tests run when `DATABASE_URL` or `TEST_DATABASE_URL` is set; otherwise they print a skip message. Use a disposable test database when setting `TEST_DATABASE_URL`. Authentication coverage includes registration, login, invalid credentials, duplicate identities, expired and invalid tokens, protected routes, logout revocation, password storage, validation, and rate limiting. Week 3 coverage includes public-field privacy, profile updates, search and conversation pagination, concurrent direct-chat deduplication, member-only visibility, owner/member authorization, unknown and duplicate users, transactional batch behavior, member removal, and schema indexes/foreign keys. Week 4 tests use real PostgreSQL and WebSocket connections to verify bidirectional delivery, durable rows, nonmember isolation, idempotent retries, client-ID conflicts, malformed/unknown events, application and protocol heartbeats, reconnect behavior, and stale-connection cleanup.

## Authenticated WebSocket Protocol (`chat-shared`)

Connect to `/ws` with the same `Authorization: Bearer <jwt>` header used by protected APIs. Browser clients that cannot set an upgrade header may use `/ws?access_token=<jwt>`; always use `wss://` outside local development because query credentials are sensitive. Missing, invalid, expired, or revoked authentication rejects the upgrade with HTTP `401` before any socket is registered.

Application events are JSON text frames with a `type` discriminator. On connection, the server sends:

```json
{ "type": "ready", "user_id": "<uuid>", "heartbeat_interval_secs": 30 }
```

### Client → Server

Send one durable message with a fresh random `client_id` per logical message:

```json
{
  "type": "message.send",
  "conversation_id": "<uuid>",
  "client_id": "<uuid>",
  "content": "Hello!"
}
```

Content is trimmed and must contain 1–2000 characters. The server checks conversation membership and inserts the row in one SQL operation. A unique `(sender_id, client_id)` constraint makes retries idempotent. Reusing the same client ID for different content or a different conversation returns `message_conflict`.

Application heartbeats use `{ "type": "ping", "nonce": "optional" }`. The server also emits WebSocket protocol pings every 30 seconds and closes connections with no inbound activity for 90 seconds. Malformed JSON, unknown events, invalid fields, and binary application frames receive errors without terminating an otherwise healthy connection.

### Server → Client

A successful first send returns `message.ack` to the sending socket and `message.new` to every active socket whose authenticated user is a conversation member:

```json
{
  "type": "message.ack",
  "client_id": "<uuid>",
  "message": {
    "id": "<uuid>",
    "conversation_id": "<uuid>",
    "sender_id": "<uuid>",
    "sender_username": "ferris_1",
    "client_id": "<uuid>",
    "content": "Hello!",
    "created_at": "<rfc3339-timestamp>"
  }
}
```

`message.new` contains the same `message` object. The sender also receives it, so clients should deduplicate by message `id`. A retry of an already persisted event returns the original `message.ack` without another database insert or `message.new` broadcast.

Other events are `pong` and structured `error`. Errors contain `code`, a safe `message`, optional `client_id`, and `retryable`. Codes include `invalid_json`, `invalid_event`, `unsupported_frame`, `validation_failed`, `conversation_not_found`, `message_conflict`, `database_unavailable`, and `internal_error`. For nonmembers, `conversation_not_found` avoids revealing private conversation existence. Retryable persistence failures require the same `client_id` on retry.

`ReconnectState` in `chat-shared` implements the client-side contract: `track_send` retains pending events, `pending_events` replays them after reconnect, `acknowledge` removes confirmed sends, and `should_deliver` suppresses duplicate message IDs. Delivery is an in-memory optimization only; fan-out occurs after PostgreSQL commits. Bounded queues disconnect stale or backlogged sockets, and no connection-manager lock is held across database operations or socket writes.

## License

MIT
