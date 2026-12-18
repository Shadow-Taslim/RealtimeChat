export interface User {
  id: string
  username: string
  email: string
  created_at: string
  avatar_url?: string | null
}

export interface PublicUser {
  id: string
  username: string
  created_at: string
  avatar_url?: string | null
}

export interface AuthResponse {
  access_token: string
  token_type: 'Bearer'
  expires_in: number
  user: User
}

export interface ReactionSummary {
  emoji: string
  count: number
  user_ids: string[]
}

export interface Attachment {
  id: string
  conversation_id: string
  uploader_id: string
  filename: string
  mime_type: string
  size_bytes: number
  kind: 'image' | 'file'
  width: number | null
  height: number | null
  created_at: string
  url: string
}

export interface ReplyPreview {
  id: string
  sender_id: string
  sender_username: string
  content: string
  deleted_at: string | null
  attachment_count: number
}

export interface ForwardedPreview {
  message_id: string
  conversation_id: string
  sender_username: string
}

export interface ConversationMessage {
  id: string
  sequence: number
  conversation_id: string
  sender_id: string
  sender_username: string
  client_id: string
  content: string
  created_at: string
  edited_at: string | null
  deleted_at: string | null
  reply_to_message_id?: string | null
  reply_to?: ReplyPreview | null
  forwarded_from?: ForwardedPreview | null
  attachments?: Attachment[]
  reactions?: ReactionSummary[]
}

export interface MessageSearchResult {
  message: ConversationMessage
  conversation_id: string
  conversation_title: string
  conversation_kind: 'direct' | 'group' | string
  rank: number
  snippet: string
}

export interface ReadReceipt {
  conversation_id: string
  reader_id: string
  last_read_message_id: string
  last_read_at: string
}

export interface ConversationMember {
  user: PublicUser
  role: 'owner' | 'member' | string
  joined_at: string
}

export interface Conversation {
  id: string
  kind: 'direct' | 'group' | string
  name: string | null
  created_at: string
  members: ConversationMember[]
  last_message: ConversationMessage | null
  unread_count: number
}

export interface Paginated<T> {
  items: T[]
  page: number
  per_page: number
  total: number
  total_pages: number
}

export interface MessageHistory {
  items: ConversationMessage[]
  next_cursor: string | null
  has_more: boolean
}

export interface PresenceState {
  user_id: string
  online: boolean
  last_seen_at: string
}

export type ClientEvent =
  | {
      type: 'message.send'
      conversation_id: string
      client_id: string
      content: string
      reply_to_message_id?: string | null
      attachment_ids?: string[]
    }
  | { type: 'message.read'; conversation_id: string; message_id: string }
  | { type: 'reaction.add' | 'reaction.remove'; conversation_id: string; message_id: string; emoji: string }
  | { type: 'typing.start' | 'typing.stop'; conversation_id: string }
  | { type: 'ping'; nonce: string | null }

export type ServerEvent =
  | { type: 'ready'; user_id: string; heartbeat_interval_secs: number }
  | { type: 'message.ack'; client_id: string; message: ConversationMessage }
  | { type: 'message.new' | 'message.updated'; message: ConversationMessage }
  | {
      type: 'message.deleted'
      conversation_id: string
      message_id: string
      deleted_at: string
    }
  | {
      type: 'message.reactions'
      conversation_id: string
      message_id: string
      reactions: ReactionSummary[]
    }
  | { type: 'message.read'; receipt: ReadReceipt }
  | { type: 'presence.snapshot'; users: PresenceState[] }
  | { type: 'presence.changed'; presence: PresenceState }
  | {
      type: 'typing.start'
      conversation_id: string
      user_id: string
      expires_at: string
    }
  | { type: 'typing.stop'; conversation_id: string; user_id: string }
  | {
      type: 'error'
      code: string
      message: string
      client_id?: string
      retryable: boolean
    }
  | { type: 'pong'; nonce: string | null }

export type ConnectionStatus =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'offline'

export interface PendingMessage {
  client_id: string
  conversation_id: string
  content: string
  created_at: string
  status: 'queued' | 'sending' | 'retryable' | 'failed'
  error?: string
  reply_to_message_id?: string | null
  reply_to?: ReplyPreview | null
  attachments?: Attachment[]
}

export interface ValidationIssue {
  field: string
  code: string
}

export interface ApiErrorBody {
  code: string
  message: string
  details?: ValidationIssue[]
}
