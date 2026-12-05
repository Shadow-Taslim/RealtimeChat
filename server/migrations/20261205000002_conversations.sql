CREATE TABLE conversations (
    id UUID PRIMARY KEY,
    kind VARCHAR(10) NOT NULL,
    name VARCHAR(100),
    direct_user_low UUID REFERENCES users (id) ON DELETE CASCADE,
    direct_user_high UUID REFERENCES users (id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT conversations_kind_valid CHECK (kind IN ('direct', 'group')),
    CONSTRAINT conversations_direct_shape CHECK (
        kind <> 'direct'
        OR (
            name IS NULL
            AND direct_user_low IS NOT NULL
            AND direct_user_high IS NOT NULL
            AND direct_user_low < direct_user_high
        )
    ),
    CONSTRAINT conversations_group_shape CHECK (
        kind <> 'group'
        OR (
            name IS NOT NULL
            AND name = btrim(name)
            AND length(name) BETWEEN 1 AND 100
            AND direct_user_low IS NULL
            AND direct_user_high IS NULL
        )
    )
);

CREATE UNIQUE INDEX conversations_direct_pair_unique
    ON conversations (direct_user_low, direct_user_high)
    WHERE kind = 'direct';
CREATE INDEX conversations_created_at_idx ON conversations (created_at DESC, id DESC);

CREATE TABLE conversation_members (
    conversation_id UUID NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    role VARCHAR(10) NOT NULL DEFAULT 'member',
    joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (conversation_id, user_id),
    CONSTRAINT conversation_members_role_valid CHECK (role IN ('owner', 'member'))
);

CREATE INDEX conversation_members_user_conversation_idx
    ON conversation_members (user_id, conversation_id);
CREATE UNIQUE INDEX conversation_members_single_owner_idx
    ON conversation_members (conversation_id)
    WHERE role = 'owner';
