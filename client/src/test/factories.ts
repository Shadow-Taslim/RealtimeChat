import type { Conversation, ConversationMessage, User } from '@/types/chat'

export const user: User = {
  id: '11111111-1111-4111-8111-111111111111',
  username: 'alice_1',
  email: 'alice@example.com',
  created_at: '2026-01-01T00:00:00Z',
}

export const peer: User = {
  id: '22222222-2222-4222-8222-222222222222',
  username: 'bob_1',
  email: 'bob@example.com',
  created_at: '2026-01-01T00:00:00Z',
}

export const conversation: Conversation = {
  id: '33333333-3333-4333-8333-333333333333',
  kind: 'direct',
  name: null,
  created_at: '2026-01-01T00:00:00Z',
  members: [
    { user: { id: user.id, username: user.username, created_at: user.created_at }, role: 'member', joined_at: user.created_at },
    { user: { id: peer.id, username: peer.username, created_at: peer.created_at }, role: 'member', joined_at: peer.created_at },
  ],
  last_message: null,
  unread_count: 0,
}

export function message(patch: Partial<ConversationMessage> = {}): ConversationMessage {
  return {
    id: '44444444-4444-4444-8444-444444444444',
    sequence: 1,
    conversation_id: conversation.id,
    sender_id: peer.id,
    sender_username: peer.username,
    client_id: '55555555-5555-4555-8555-555555555555',
    content: 'Hello Alice',
    created_at: '2026-01-01T12:00:00Z',
    edited_at: null,
    deleted_at: null,
    ...patch,
  }
}
