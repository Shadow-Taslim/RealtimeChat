CREATE TABLE messages (
    id UUID PRIMARY KEY,
    conversation_id UUID NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
    sender_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    client_id UUID NOT NULL,
    content TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT messages_content_valid CHECK (
        content = btrim(content)
        AND char_length(content) BETWEEN 1 AND 2000
    ),
    CONSTRAINT messages_sender_client_unique UNIQUE (sender_id, client_id)
);

CREATE INDEX messages_conversation_history_idx
    ON messages (conversation_id, created_at, id);
CREATE INDEX messages_sender_idx ON messages (sender_id);
