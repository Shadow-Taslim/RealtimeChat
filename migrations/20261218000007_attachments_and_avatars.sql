-- Week 8 Migration 2: File/image attachments and user avatars

CREATE TABLE IF NOT EXISTS attachments (
  id UUID PRIMARY KEY,
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  message_id UUID REFERENCES messages(id) ON DELETE SET NULL,
  uploader_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  storage_key TEXT NOT NULL UNIQUE,
  original_filename VARCHAR(255) NOT NULL,
  mime_type VARCHAR(128) NOT NULL,
  size_bytes BIGINT NOT NULL CHECK (size_bytes > 0),
  kind VARCHAR(16) NOT NULL CHECK (kind IN ('image', 'file')),
  width INTEGER,
  height INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_attachments_conversation_id
  ON attachments (conversation_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_attachments_message_id
  ON attachments (message_id)
  WHERE message_id IS NOT NULL;

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS avatar_storage_key TEXT,
  ADD COLUMN IF NOT EXISTS avatar_mime_type VARCHAR(64),
  ADD COLUMN IF NOT EXISTS avatar_updated_at TIMESTAMPTZ;
