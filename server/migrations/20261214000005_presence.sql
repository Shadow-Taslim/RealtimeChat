-- Durable last-seen metadata; online status and typing remain transient connection state.
ALTER TABLE users
    ADD COLUMN last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
