import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import bcrypt from 'bcryptjs'
import express, { type NextFunction, type Request, type Response } from 'express'
import jwt from 'jsonwebtoken'
import multer from 'multer'
import { WebSocket, WebSocketServer } from 'ws'
import {
  generateAttachmentStorageKey,
  generateAvatarStorageKey,
  inspectUploadBuffer,
  LocalS3ObjectStorage,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_AVATAR_BYTES,
  sanitizeOriginalFilename,
  type ObjectStorage,
} from './server-storage.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const DEFAULT_PORT = Number(process.env.DEFAULT_APP_PORT || 3000)
const DEFAULT_HOST = process.env.HOST || '0.0.0.0'
const JWT_SECRET = process.env.JWT_SECRET || 'rustchat-local-dev-secret-change-me'
const AUTH_TOKEN_TTL_SECS = Number(process.env.AUTH_TOKEN_TTL_SECS || 86_400)
const AUTH_RATE_LIMIT_MAX = Number(process.env.AUTH_RATE_LIMIT_MAX_REQUESTS || 60)
const AUTH_RATE_LIMIT_WINDOW_MS = Number(process.env.AUTH_RATE_LIMIT_WINDOW_SECS || 60) * 1000
const TYPING_TTL_MS = 6_000
const HEARTBEAT_INTERVAL_MS = 30_000
const MAX_WS_PAYLOAD_BYTES = 16 * 1024

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const USERNAME_REGEX = /^[A-Za-z0-9_]{3,32}$/
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const EMOJI_REGEX = /^[\p{Emoji_Presentation}\p{Extended_Pictographic}\uFE0F\u200D]{1,16}$/u

export interface UserRecord {
  id: string
  username: string
  email: string
  passwordHash: string
  createdAt: string
  lastSeenAt: string
  avatarStorageKey: string | null
  avatarMimeType: string | null
  avatarUpdatedAt: string | null
}

interface SessionRecord {
  sessionId: string
  userId: string
  expiresAt: number
}

interface ConversationMemberRecord {
  userId: string
  role: 'owner' | 'member'
  joinedAt: string
}

interface ConversationRecord {
  id: string
  kind: 'direct' | 'group'
  name: string | null
  createdAt: string
  directKey?: string
}

interface ReactionRecord {
  id: string
  message_id: string
  conversation_id: string
  user_id: string
  emoji: string
  created_at: string
}

export interface ReactionSummary {
  emoji: string
  count: number
  user_ids: string[]
}

interface AttachmentRecord {
  id: string
  conversation_id: string
  message_id: string | null
  uploader_id: string
  storage_key: string
  filename: string
  mime_type: string
  size_bytes: number
  kind: 'image' | 'file'
  width: number | null
  height: number | null
  created_at: string
}

export interface AttachmentResponse {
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

interface MessageRecord {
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
  reply_to_message_id: string | null
  forwarded_from: ForwardedPreview | null
  attachment_ids: string[]
}

export interface MessageResponse {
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
  reply_to_message_id: string | null
  reply_to: ReplyPreview | null
  forwarded_from: ForwardedPreview | null
  attachments: AttachmentResponse[]
  reactions: ReactionSummary[]
}

interface ReadReceiptRecord {
  conversation_id: string
  reader_id: string
  last_read_message_id: string
  last_read_at: string
}

interface ValidationIssue {
  field: string
  code: string
}

interface AuthedRequest extends Request {
  auth?: {
    user: UserRecord
    sessionId: string
  }
}

export interface CreateServerOptions {
  enableFrontend?: boolean
  storage?: ObjectStorage
  seedSampleUsers?: boolean
  maxAttachmentBytes?: number
  maxAvatarBytes?: number
  authRateLimitMax?: number
}

export interface ChatServerInstance {
  app: express.Express
  httpServer: http.Server
  wss: WebSocketServer
  storage: ObjectStorage
  close: () => Promise<void>
}

function sendError(
  res: Response,
  status: number,
  code: string,
  message: string,
  details?: ValidationIssue[],
) {
  res.status(status).json({
    error: {
      code,
      message,
      ...(details ? { details } : {}),
    },
  })
}

function validateEmoji(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 16) return null
  if (!EMOJI_REGEX.test(trimmed)) return null
  return trimmed
}

function tokenizeSearchQuery(query: string): string[] {
  return query
    .toLowerCase()
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0)
}

function buildSearchSnippet(text: string, tokens: string[]): string {
  if (!text) return ''
  const lower = text.toLowerCase()
  let firstMatch = -1
  for (const token of tokens) {
    const idx = lower.indexOf(token)
    if (idx !== -1 && (firstMatch === -1 || idx < firstMatch)) {
      firstMatch = idx
    }
  }
  if (firstMatch === -1 || text.length <= 160) {
    return text.slice(0, 160)
  }
  const start = Math.max(0, firstMatch - 40)
  const end = Math.min(text.length, start + 160)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < text.length ? '…' : ''
  return `${prefix}${text.slice(start, end)}${suffix}`
}

export async function createChatServer(options: CreateServerOptions = {}): Promise<ChatServerInstance> {
  const enableFrontend = options.enableFrontend ?? true
  const maxAttachmentBytes = options.maxAttachmentBytes ?? MAX_ATTACHMENT_BYTES
  const maxAvatarBytes = options.maxAvatarBytes ?? MAX_AVATAR_BYTES
  const authRateLimitMax = options.authRateLimitMax ?? AUTH_RATE_LIMIT_MAX
  const storage: ObjectStorage =
    options.storage ??
    new LocalS3ObjectStorage(
      process.env.OBJECT_STORAGE_DIR || path.join(os.tmpdir(), 'rustchat-objects'),
    )

  // State containers (scoped per server instance for clean test isolation).
  const users = new Map<string, UserRecord>()
  const sessions = new Map<string, SessionRecord>()
  const conversations = new Map<string, ConversationRecord>()
  const membersByConversation = new Map<string, ConversationMemberRecord[]>()
  const messagesByConversation = new Map<string, MessageRecord[]>()
  const clientMessageIndex = new Map<string, MessageRecord>()
  const attachmentsById = new Map<string, AttachmentRecord>()
  const reactionsByMessage = new Map<string, ReactionRecord[]>()
  const readReceipts = new Map<string, Map<string, ReadReceiptRecord>>()
  const rateLimitBuckets = new Map<string, { count: number; resetAt: number }>()

  const connectionsByUser = new Map<string, Map<string, WebSocket>>()
  const typingTimers = new Map<string, ReturnType<typeof setTimeout>>()

  let nextSequence = 1

  if (options.seedSampleUsers !== false) {
    const now = new Date().toISOString()
    const samples = [
      { id: '11111111-1111-4111-8111-111111111111', username: 'ferris', email: 'ferris@rustchat.local' },
      { id: '22222222-2222-4222-8222-222222222222', username: 'ada_lovelace', email: 'ada@rustchat.local' },
      { id: '33333333-3333-4333-8333-333333333333', username: 'grace_hopper', email: 'grace@rustchat.local' },
    ]
    const defaultHash = bcrypt.hashSync('rustchat_seed_1234', 10)
    for (const sample of samples) {
      users.set(sample.id, {
        id: sample.id,
        username: sample.username,
        email: sample.email,
        passwordHash: defaultHash,
        createdAt: now,
        lastSeenAt: now,
        avatarStorageKey: null,
        avatarMimeType: null,
        avatarUpdatedAt: null,
      })
    }
  }

  function avatarUrlFor(user: UserRecord): string | null {
    if (!user.avatarStorageKey || !user.avatarUpdatedAt) return null
    return `/api/users/${user.id}/avatar?v=${encodeURIComponent(user.avatarUpdatedAt)}`
  }

  function toUserResponse(user: UserRecord) {
    return {
      id: user.id,
      username: user.username,
      email: user.email,
      created_at: user.createdAt,
      avatar_url: avatarUrlFor(user),
    }
  }

  function toPublicUserResponse(user: UserRecord) {
    return {
      id: user.id,
      username: user.username,
      created_at: user.createdAt,
      avatar_url: avatarUrlFor(user),
    }
  }

  function toAttachmentResponse(record: AttachmentRecord): AttachmentResponse {
    return {
      id: record.id,
      conversation_id: record.conversation_id,
      uploader_id: record.uploader_id,
      filename: record.filename,
      mime_type: record.mime_type,
      size_bytes: record.size_bytes,
      kind: record.kind,
      width: record.width,
      height: record.height,
      created_at: record.created_at,
      url: `/api/attachments/${record.id}`,
    }
  }

  function getReactionSummaries(messageId: string): ReactionSummary[] {
    const records = reactionsByMessage.get(messageId) || []
    const byEmoji = new Map<string, string[]>()
    for (const rec of records) {
      const list = byEmoji.get(rec.emoji) || []
      list.push(rec.user_id)
      byEmoji.set(rec.emoji, list)
    }
    return [...byEmoji.entries()].map(([emoji, user_ids]) => ({
      emoji,
      count: user_ids.length,
      user_ids,
    }))
  }

  function buildMessageResponse(msg: MessageRecord): MessageResponse {
    const convMessages = messagesByConversation.get(msg.conversation_id) || []
    let reply_to: ReplyPreview | null = null
    if (msg.reply_to_message_id) {
      const target = convMessages.find((item) => item.id === msg.reply_to_message_id)
      if (target) {
        reply_to = {
          id: target.id,
          sender_id: target.sender_id,
          sender_username: target.sender_username,
          content: target.deleted_at ? '' : target.content,
          deleted_at: target.deleted_at,
          attachment_count: target.deleted_at ? 0 : target.attachment_ids.length,
        }
      }
    }

    const attachments = msg.deleted_at
      ? []
      : msg.attachment_ids
          .map((id) => attachmentsById.get(id))
          .filter((item): item is AttachmentRecord => Boolean(item))
          .map(toAttachmentResponse)

    return {
      id: msg.id,
      sequence: msg.sequence,
      conversation_id: msg.conversation_id,
      sender_id: msg.sender_id,
      sender_username: msg.sender_username,
      client_id: msg.client_id,
      content: msg.content,
      created_at: msg.created_at,
      edited_at: msg.edited_at,
      deleted_at: msg.deleted_at,
      reply_to_message_id: msg.reply_to_message_id,
      reply_to,
      forwarded_from: msg.deleted_at ? null : msg.forwarded_from,
      attachments,
      reactions: msg.deleted_at ? [] : getReactionSummaries(msg.id),
    }
  }

  function isUserOnline(userId: string): boolean {
    const userConnections = connectionsByUser.get(userId)
    return Boolean(userConnections && userConnections.size > 0)
  }

  function getConversationMembers(conversationId: string): ConversationMemberRecord[] {
    return membersByConversation.get(conversationId) || []
  }

  function isMember(conversationId: string, userId: string): boolean {
    return getConversationMembers(conversationId).some((member) => member.userId === userId)
  }

  function getConversationMemberIds(conversationId: string): string[] {
    return getConversationMembers(conversationId).map((member) => member.userId)
  }

  function getPresenceRecipients(userId: string): string[] {
    const recipients = new Set<string>([userId])
    for (const members of membersByConversation.values()) {
      if (members.some((member) => member.userId === userId)) {
        for (const member of members) {
          recipients.add(member.userId)
        }
      }
    }
    return [...recipients].sort()
  }

  function getConversationTitleForViewer(conversation: ConversationRecord, viewerId: string): string {
    if (conversation.kind === 'group') return conversation.name || 'Untitled group'
    const members = getConversationMembers(conversation.id)
    const peerMember = members.find((m) => m.userId !== viewerId)
    if (!peerMember) return 'Saved messages'
    return users.get(peerMember.userId)?.username || 'Conversation'
  }

  function buildConversationResponse(conversation: ConversationRecord, viewerId: string) {
    const rawMembers = getConversationMembers(conversation.id)
    const members = rawMembers
      .map((member) => {
        const user = users.get(member.userId)
        if (!user) return null
        return {
          user: toPublicUserResponse(user),
          role: member.role,
          joined_at: member.joinedAt,
        }
      })
      .filter((member): member is NonNullable<typeof member> => member !== null)
      .sort((a, b) => {
        const timeDiff = Date.parse(a.joined_at) - Date.parse(b.joined_at)
        if (timeDiff !== 0) return timeDiff
        const nameDiff = a.user.username.localeCompare(b.user.username)
        if (nameDiff !== 0) return nameDiff
        return a.user.id.localeCompare(b.user.id)
      })

    const msgs = messagesByConversation.get(conversation.id) || []
    const nonDeleted = msgs.filter((msg) => msg.deleted_at === null)
    const last_message = nonDeleted.length > 0 ? buildMessageResponse(nonDeleted[nonDeleted.length - 1]) : null

    const convReceipts = readReceipts.get(conversation.id)
    const viewerReceipt = convReceipts?.get(viewerId)
    let lastReadSequence = 0
    if (viewerReceipt) {
      const readMsg = msgs.find((msg) => msg.id === viewerReceipt.last_read_message_id)
      if (readMsg) lastReadSequence = readMsg.sequence
    }

    const unread_count = nonDeleted.filter(
      (msg) => msg.sender_id !== viewerId && msg.sequence > lastReadSequence,
    ).length

    return {
      id: conversation.id,
      kind: conversation.kind,
      name: conversation.name,
      created_at: conversation.createdAt,
      members,
      last_message,
      unread_count,
    }
  }

  function sendWsEvent(socket: WebSocket, event: unknown) {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(event))
    }
  }

  function broadcastWsEvent(recipientIds: string[], event: unknown) {
    const payload = JSON.stringify(event)
    for (const recipientId of recipientIds) {
      const sockets = connectionsByUser.get(recipientId)
      if (!sockets) continue
      for (const socket of sockets.values()) {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(payload)
        }
      }
    }
  }

  function clearTypingLease(conversationId: string, userId: string, broadcastStop: boolean) {
    const key = `${conversationId}:${userId}`
    const existing = typingTimers.get(key)
    if (existing) {
      clearTimeout(existing)
      typingTimers.delete(key)
      if (broadcastStop) {
        broadcastWsEvent(getConversationMemberIds(conversationId), {
          type: 'typing.stop',
          conversation_id: conversationId,
          user_id: userId,
        })
      }
    }
  }

  function verifyAuthToken(token: string): { user: UserRecord; sessionId: string } | null {
    try {
      const decoded = jwt.verify(token, JWT_SECRET)
      if (typeof decoded !== 'object' || decoded === null) return null
      const userId = typeof decoded.sub === 'string' ? decoded.sub : ''
      const sessionId = typeof (decoded as { sid?: unknown }).sid === 'string' ? (decoded as { sid: string }).sid : ''
      if (!userId || !sessionId) return null
      const session = sessions.get(sessionId)
      if (!session || session.userId !== userId || session.expiresAt <= Date.now()) {
        return null
      }
      const user = users.get(userId)
      if (!user) return null
      return { user, sessionId }
    } catch {
      return null
    }
  }

  function rateLimitAuth(req: Request, res: Response, next: NextFunction) {
    const ip = req.ip || req.socket.remoteAddress || 'unknown'
    const now = Date.now()
    let bucket = rateLimitBuckets.get(ip)
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + AUTH_RATE_LIMIT_WINDOW_MS }
      rateLimitBuckets.set(ip, bucket)
    }
    bucket.count += 1
    if (bucket.count > authRateLimitMax) {
      const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))
      res.setHeader('Retry-After', String(retryAfter))
      sendError(res, 429, 'rate_limited', 'Too many authentication attempts; try again later')
      return
    }
    next()
  }

  function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
    const authHeader = req.header('authorization')
    if (!authHeader) {
      sendError(res, 401, 'unauthorized', 'Authentication is invalid, expired, or revoked')
      return
    }
    const spaceIndex = authHeader.indexOf(' ')
    if (spaceIndex === -1) {
      sendError(res, 401, 'unauthorized', 'Authentication is invalid, expired, or revoked')
      return
    }
    const scheme = authHeader.slice(0, spaceIndex)
    const token = authHeader.slice(spaceIndex + 1).trim()
    if (scheme.toLowerCase() !== 'bearer' || !token) {
      sendError(res, 401, 'unauthorized', 'Authentication is invalid, expired, or revoked')
      return
    }
    const auth = verifyAuthToken(token)
    if (!auth) {
      sendError(res, 401, 'unauthorized', 'Authentication is invalid, expired, or revoked')
      return
    }
    req.auth = auth
    next()
  }

  function advanceReadReceipt(conversationId: string, userId: string, messageId: string) {
    if (!isMember(conversationId, userId)) {
      return { error: { status: 404, code: 'conversation_not_found', message: 'Conversation not found' } }
    }
    const msgs = messagesByConversation.get(conversationId) || []
    const targetMessage = msgs.find((msg) => msg.id === messageId)
    if (!targetMessage) {
      return { error: { status: 404, code: 'message_not_found', message: 'Message not found' } }
    }

    let convReceipts = readReceipts.get(conversationId)
    if (!convReceipts) {
      convReceipts = new Map()
      readReceipts.set(conversationId, convReceipts)
    }
    const existing = convReceipts.get(userId)
    const existingSequence = existing
      ? msgs.find((msg) => msg.id === existing.last_read_message_id)?.sequence ?? 0
      : 0

    if (!existing || targetMessage.sequence > existingSequence) {
      const receipt: ReadReceiptRecord = {
        conversation_id: conversationId,
        reader_id: userId,
        last_read_message_id: messageId,
        last_read_at: new Date().toISOString(),
      }
      convReceipts.set(userId, receipt)
      return { receipt, changed: true }
    }

    return { receipt: existing, changed: false }
  }

  function createAndPersistMessage(params: {
    conversationId: string
    userId: string
    clientId: string
    rawContent: string
    replyToMessageId?: unknown
    attachmentIds?: unknown
  }):
    | { ok: true; deduplicated: boolean; message: MessageResponse }
    | { ok: false; status: number; code: string; message: string; retryable?: boolean } {
    const { conversationId, userId, clientId, rawContent, replyToMessageId, attachmentIds } = params
    if (!UUID_REGEX.test(conversationId) || !UUID_REGEX.test(clientId)) {
      return { ok: false, status: 400, code: 'invalid_event', message: 'Invalid conversation or client message ID' }
    }
    if (!conversations.has(conversationId) || !isMember(conversationId, userId)) {
      return { ok: false, status: 404, code: 'conversation_not_found', message: 'Conversation not found' }
    }

    const content = typeof rawContent === 'string' ? rawContent.trim() : ''
    if (content.length > 2000) {
      return { ok: false, status: 422, code: 'validation_failed', message: 'Message cannot exceed 2000 characters.' }
    }

    const parsedAttachmentIds: string[] = []
    if (attachmentIds !== undefined && attachmentIds !== null) {
      if (!Array.isArray(attachmentIds) || attachmentIds.length > MAX_ATTACHMENTS_PER_MESSAGE) {
        return { ok: false, status: 422, code: 'validation_failed', message: 'Invalid attachment list.' }
      }
      for (const id of attachmentIds) {
        if (typeof id !== 'string' || !UUID_REGEX.test(id)) {
          return { ok: false, status: 422, code: 'validation_failed', message: 'Invalid attachment identifier.' }
        }
        if (!parsedAttachmentIds.includes(id)) {
          parsedAttachmentIds.push(id)
        }
      }
    }

    if (!content && parsedAttachmentIds.length === 0) {
      return { ok: false, status: 422, code: 'validation_failed', message: 'Message cannot be empty.' }
    }

    let validatedReplyId: string | null = null
    if (replyToMessageId !== undefined && replyToMessageId !== null && replyToMessageId !== '') {
      if (typeof replyToMessageId !== 'string' || !UUID_REGEX.test(replyToMessageId)) {
        return { ok: false, status: 422, code: 'validation_failed', message: 'Invalid reply message identifier.' }
      }
      const convMsgs = messagesByConversation.get(conversationId) || []
      const target = convMsgs.find((item) => item.id === replyToMessageId)
      if (!target) {
        return { ok: false, status: 422, code: 'invalid_reply_target', message: 'Reply target does not exist in this conversation.' }
      }
      validatedReplyId = target.id
    }

    const dedupeKey = `${userId}:${clientId}`
    const existing = clientMessageIndex.get(dedupeKey)
    if (existing) {
      const sameAttachments =
        existing.attachment_ids.length === parsedAttachmentIds.length &&
        existing.attachment_ids.every((id, index) => id === parsedAttachmentIds[index])
      if (
        existing.conversation_id !== conversationId ||
        existing.content !== content ||
        existing.reply_to_message_id !== validatedReplyId ||
        !sameAttachments
      ) {
        return {
          ok: false,
          status: 409,
          code: 'message_conflict',
          message: 'The client message ID was already used for different content',
        }
      }
      return { ok: true, deduplicated: true, message: buildMessageResponse(existing) }
    }

    for (const attId of parsedAttachmentIds) {
      const att = attachmentsById.get(attId)
      if (!att || att.conversation_id !== conversationId || att.uploader_id !== userId) {
        return { ok: false, status: 403, code: 'forbidden', message: 'Attachment is not accessible for this conversation.' }
      }
      if (att.message_id !== null) {
        return { ok: false, status: 409, code: 'attachment_in_use', message: 'Attachment is already attached to another message.' }
      }
    }

    const sender = users.get(userId)
    if (!sender) {
      return { ok: false, status: 401, code: 'unauthorized', message: 'User not found' }
    }

    const message: MessageRecord = {
      id: crypto.randomUUID(),
      sequence: nextSequence++,
      conversation_id: conversationId,
      sender_id: userId,
      sender_username: sender.username,
      client_id: clientId,
      content,
      created_at: new Date().toISOString(),
      edited_at: null,
      deleted_at: null,
      reply_to_message_id: validatedReplyId,
      forwarded_from: null,
      attachment_ids: parsedAttachmentIds,
    }

    for (const attId of parsedAttachmentIds) {
      const att = attachmentsById.get(attId)
      if (att) att.message_id = message.id
    }

    const list = messagesByConversation.get(conversationId) || []
    list.push(message)
    messagesByConversation.set(conversationId, list)
    clientMessageIndex.set(dedupeKey, message)

    return { ok: true, deduplicated: false, message: buildMessageResponse(message) }
  }

  function applyReactionMutation(params: {
    conversationId: string
    messageId: string
    userId: string
    emojiRaw: unknown
    action: 'add' | 'remove'
  }):
    | { ok: true; reactions: ReactionSummary[] }
    | { ok: false; status: number; code: string; message: string } {
    const { conversationId, messageId, userId, emojiRaw, action } = params
    if (!conversations.has(conversationId) || !isMember(conversationId, userId)) {
      return { ok: false, status: 404, code: 'conversation_not_found', message: 'Conversation not found' }
    }
    const msgs = messagesByConversation.get(conversationId) || []
    const msg = msgs.find((item) => item.id === messageId)
    if (!msg || msg.deleted_at !== null) {
      return { ok: false, status: 404, code: 'message_not_found', message: 'Message not found' }
    }
    const emoji = validateEmoji(emojiRaw)
    if (!emoji) {
      return { ok: false, status: 422, code: 'validation_failed', message: 'Choose a valid emoji reaction.' }
    }

    const list = reactionsByMessage.get(messageId) || []
    const existingIndex = list.findIndex((item) => item.user_id === userId && item.emoji === emoji)

    let changed = false
    if (action === 'add') {
      if (existingIndex === -1) {
        list.push({
          id: crypto.randomUUID(),
          message_id: messageId,
          conversation_id: conversationId,
          user_id: userId,
          emoji,
          created_at: new Date().toISOString(),
        })
        reactionsByMessage.set(messageId, list)
        changed = true
      }
    } else if (existingIndex !== -1) {
      list.splice(existingIndex, 1)
      reactionsByMessage.set(messageId, list)
      changed = true
    }

    const reactions = getReactionSummaries(messageId)
    if (changed) {
      broadcastWsEvent(getConversationMemberIds(conversationId), {
        type: 'message.reactions',
        conversation_id: conversationId,
        message_id: messageId,
        reactions,
      })
    }

    return { ok: true, reactions }
  }

  const app = express()
  app.set('trust proxy', 1)
  app.use(express.json({ limit: '256kb' }))

  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (err instanceof SyntaxError && 'body' in err) {
      sendError(res, 400, 'invalid_json', 'Request body must be valid JSON')
      return
    }
    next(err)
  })

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', database: 'connected' })
  })

  // Public auth endpoints
  app.post('/api/auth/register', rateLimitAuth, async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    const rawUsername = typeof body.username === 'string' ? body.username.trim().toLowerCase() : ''
    const rawEmail = typeof body.email === 'string' ? body.email.trim().toLowerCase() : ''
    const password = typeof body.password === 'string' ? body.password : ''

    const issues: ValidationIssue[] = []
    if (!USERNAME_REGEX.test(rawUsername)) {
      issues.push({ field: 'username', code: 'username_invalid' })
    }
    if (!rawEmail || rawEmail.length > 254 || !EMAIL_REGEX.test(rawEmail)) {
      issues.push({ field: 'email', code: 'email_invalid' })
    }
    if (password.length < 12 || password.length > 128 || !/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
      issues.push({ field: 'password', code: 'password_invalid' })
    }
    if (issues.length > 0) {
      sendError(res, 422, 'validation_failed', 'Check the submitted fields', issues)
      return
    }

    for (const existing of users.values()) {
      if (existing.email === rawEmail || existing.username === rawUsername) {
        sendError(res, 409, 'account_exists', 'An account with this email or username already exists')
        return
      }
    }

    const now = new Date().toISOString()
    const user: UserRecord = {
      id: crypto.randomUUID(),
      username: rawUsername,
      email: rawEmail,
      passwordHash: await bcrypt.hash(password, 10),
      createdAt: now,
      lastSeenAt: now,
      avatarStorageKey: null,
      avatarMimeType: null,
      avatarUpdatedAt: null,
    }
    users.set(user.id, user)
    res.status(201).json(toUserResponse(user))
  })

  app.post('/api/auth/login', rateLimitAuth, async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : ''
    const password = typeof body.password === 'string' ? body.password : ''

    const issues: ValidationIssue[] = []
    if (!email || email.length > 254 || !EMAIL_REGEX.test(email)) {
      issues.push({ field: 'email', code: 'email_invalid' })
    }
    if (!password || password.length > 128) {
      issues.push({ field: 'password', code: 'password_invalid' })
    }
    if (issues.length > 0) {
      sendError(res, 422, 'validation_failed', 'Check the submitted fields', issues)
      return
    }

    let matched: UserRecord | undefined
    for (const user of users.values()) {
      if (user.email === email) {
        matched = user
        break
      }
    }

    if (!matched || !(await bcrypt.compare(password, matched.passwordHash))) {
      sendError(res, 401, 'invalid_credentials', 'Invalid email or password')
      return
    }

    const sessionId = crypto.randomUUID()
    const expiresIn = Math.max(1, AUTH_TOKEN_TTL_SECS)
    const token = jwt.sign({ sub: matched.id, sid: sessionId }, JWT_SECRET, {
      expiresIn,
    })
    sessions.set(sessionId, {
      sessionId,
      userId: matched.id,
      expiresAt: Date.now() + expiresIn * 1000,
    })

    res.json({
      access_token: token,
      token_type: 'Bearer',
      expires_in: expiresIn,
      user: toUserResponse(matched),
    })
  })

  // Protected endpoints
  app.get('/api/auth/me', requireAuth, (req: AuthedRequest, res) => {
    res.json(toUserResponse(req.auth!.user))
  })

  app.post('/api/auth/logout', requireAuth, (req: AuthedRequest, res) => {
    sessions.delete(req.auth!.sessionId)
    res.status(204).end()
  })

  app.patch('/api/users/me', requireAuth, (req: AuthedRequest, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    const hasUsername = typeof body.username === 'string'
    const hasEmail = typeof body.email === 'string'
    const nextUsername = hasUsername ? (body.username as string).trim().toLowerCase() : undefined
    const nextEmail = hasEmail ? (body.email as string).trim().toLowerCase() : undefined

    const issues: ValidationIssue[] = []
    if (!hasUsername && !hasEmail) {
      issues.push({ field: 'profile', code: 'profile_update_required' })
    }
    if (nextUsername !== undefined && !USERNAME_REGEX.test(nextUsername)) {
      issues.push({ field: 'username', code: 'username_invalid' })
    }
    if (nextEmail !== undefined && (!nextEmail || nextEmail.length > 254 || !EMAIL_REGEX.test(nextEmail))) {
      issues.push({ field: 'email', code: 'email_invalid' })
    }
    if (issues.length > 0) {
      sendError(res, 422, 'validation_failed', 'Check the submitted fields', issues)
      return
    }

    const current = req.auth!.user
    for (const existing of users.values()) {
      if (existing.id === current.id) continue
      if ((nextUsername && existing.username === nextUsername) || (nextEmail && existing.email === nextEmail)) {
        sendError(res, 409, 'account_exists', 'An account with this email or username already exists')
        return
      }
    }

    if (nextUsername) {
      current.username = nextUsername
      for (const msgs of messagesByConversation.values()) {
        for (const msg of msgs) {
          if (msg.sender_id === current.id) {
            msg.sender_username = nextUsername
          }
        }
      }
    }
    if (nextEmail) current.email = nextEmail

    res.json(toUserResponse(current))
  })

  const avatarUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxAvatarBytes, files: 1 },
  })

  app.post('/api/users/me/avatar', requireAuth, (req: AuthedRequest, res) => {
    avatarUpload.single('file')(req, res, async (uploadErr) => {
      if (uploadErr instanceof multer.MulterError) {
        if (uploadErr.code === 'LIMIT_FILE_SIZE') {
          sendError(res, 413, 'file_too_large', `Avatar must be ${Math.floor(maxAvatarBytes / (1024 * 1024))} MB or smaller`)
          return
        }
        sendError(res, 422, 'validation_failed', 'Invalid avatar upload')
        return
      }
      if (uploadErr || !req.file) {
        sendError(res, 422, 'validation_failed', 'Choose an image file to upload')
        return
      }

      const detected = inspectUploadBuffer(req.file.buffer, req.file.originalname, { imagesOnly: true })
      if (!detected) {
        sendError(res, 415, 'unsupported_media_type', 'Only valid PNG, JPEG, GIF, or WebP images are allowed for avatars')
        return
      }

      const user = req.auth!.user
      const previousKey = user.avatarStorageKey
      const newKey = generateAvatarStorageKey(user.id, detected.extension)
      await storage.putObject(newKey, req.file.buffer, detected.mimeType)
      user.avatarStorageKey = newKey
      user.avatarMimeType = detected.mimeType
      user.avatarUpdatedAt = new Date().toISOString()

      if (previousKey) {
        await storage.deleteObject(previousKey).catch(() => {})
      }

      res.json(toUserResponse(user))
    })
  })

  app.delete('/api/users/me/avatar', requireAuth, async (req: AuthedRequest, res) => {
    const user = req.auth!.user
    const previousKey = user.avatarStorageKey
    user.avatarStorageKey = null
    user.avatarMimeType = null
    user.avatarUpdatedAt = new Date().toISOString()
    if (previousKey) {
      await storage.deleteObject(previousKey).catch(() => {})
    }
    res.json(toUserResponse(user))
  })

  app.get('/api/users/:user_id/avatar', requireAuth, async (req: AuthedRequest, res) => {
    const user = users.get(String(req.params.user_id))
    if (!user || !user.avatarStorageKey) {
      sendError(res, 404, 'avatar_not_found', 'Avatar not found')
      return
    }
    const stored = await storage.getObject(user.avatarStorageKey)
    if (!stored) {
      sendError(res, 404, 'avatar_not_found', 'Avatar not found')
      return
    }
    res.setHeader('Content-Type', user.avatarMimeType || stored.contentType)
    res.setHeader('Content-Length', String(stored.body.length))
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox")
    res.setHeader('Cache-Control', 'private, max-age=300')
    res.send(stored.body)
  })

  app.get('/api/users/search', requireAuth, (req: AuthedRequest, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : ''
    const page = Math.max(1, Number(req.query.page || 1) || 1)
    const perPage = Math.min(100, Math.max(1, Number(req.query.per_page || 20) || 20))

    if (!q || q.length > 32) {
      sendError(res, 422, 'validation_failed', 'Check the submitted fields', [{ field: 'q', code: 'length' }])
      return
    }

    const matching = [...users.values()]
      .filter((user) => user.username.includes(q))
      .sort((a, b) => a.username.localeCompare(b.username) || a.id.localeCompare(b.id))

    const total = matching.length
    const totalPages = total === 0 ? 0 : Math.ceil(total / perPage)
    const offset = (page - 1) * perPage
    const items = matching.slice(offset, offset + perPage).map(toPublicUserResponse)

    res.json({ items, page, per_page: perPage, total, total_pages: totalPages })
  })

  app.get('/api/users/:user_id', requireAuth, (req: AuthedRequest, res) => {
    const user = users.get(String(req.params.user_id))
    if (!user) {
      sendError(res, 404, 'user_not_found', 'User not found')
      return
    }
    res.json(toPublicUserResponse(user))
  })

  app.get('/api/conversations', requireAuth, (req: AuthedRequest, res) => {
    const userId = req.auth!.user.id
    const page = Math.max(1, Number(req.query.page || 1) || 1)
    const perPage = Math.min(100, Math.max(1, Number(req.query.per_page || 20) || 20))
    const rawQuery = typeof req.query.q === 'string' ? req.query.q.trim() : ''
    if (rawQuery.length > 100) {
      sendError(res, 422, 'validation_failed', 'Search query is too long', [{ field: 'q', code: 'length' }])
      return
    }
    const tokens = rawQuery ? tokenizeSearchQuery(rawQuery) : []

    let userConversations = [...conversations.values()]
      .filter((conv) => isMember(conv.id, userId))
      .map((conv) => buildConversationResponse(conv, userId))

    if (tokens.length > 0) {
      userConversations = userConversations.filter((conv) => {
        const title = (conv.kind === 'group'
          ? conv.name || ''
          : conv.members.find((m) => m.user.id !== userId)?.user.username || 'Saved messages'
        ).toLowerCase()
        const memberNames = conv.members.map((m) => m.user.username.toLowerCase()).join(' ')
        const lastMsg = conv.last_message?.deleted_at ? '' : (conv.last_message?.content || '').toLowerCase()
        const haystack = `${title} ${memberNames} ${lastMsg}`
        return tokens.every((token) => haystack.includes(token))
      })
    }

    userConversations.sort((a, b) => {
      const aTime = a.last_message?.created_at || a.created_at
      const bTime = b.last_message?.created_at || b.created_at
      return Date.parse(bTime) - Date.parse(aTime) || b.id.localeCompare(a.id)
    })

    const total = userConversations.length
    const totalPages = total === 0 ? 0 : Math.ceil(total / perPage)
    const offset = (page - 1) * perPage
    const items = userConversations.slice(offset, offset + perPage)

    res.json({ items, page, per_page: perPage, total, total_pages: totalPages })
  })

  app.get('/api/messages/search', requireAuth, (req: AuthedRequest, res) => {
    const userId = req.auth!.user.id
    const rawQuery = typeof req.query.q === 'string' ? req.query.q.trim() : ''
    const conversationId = typeof req.query.conversation_id === 'string' && req.query.conversation_id.trim()
      ? req.query.conversation_id.trim()
      : undefined
    const page = Math.max(1, Number(req.query.page || 1) || 1)
    const perPage = Math.min(50, Math.max(1, Number(req.query.per_page || 20) || 20))

    if (!rawQuery || rawQuery.length > 100) {
      sendError(res, 422, 'validation_failed', 'Search query must be 1–100 characters', [{ field: 'q', code: 'length' }])
      return
    }
    if (conversationId) {
      if (!UUID_REGEX.test(conversationId) || !conversations.has(conversationId) || !isMember(conversationId, userId)) {
        sendError(res, 404, 'conversation_not_found', 'Conversation not found')
        return
      }
    }

    const tokens = tokenizeSearchQuery(rawQuery)
    const lowerPhrase = rawQuery.toLowerCase()
    const targetConvIds = conversationId
      ? [conversationId]
      : [...conversations.keys()].filter((convId) => isMember(convId, userId))

    const matches: Array<{
      message: MessageResponse
      conversation_id: string
      conversation_title: string
      conversation_kind: 'direct' | 'group'
      rank: number
      snippet: string
    }> = []

    for (const convId of targetConvIds) {
      const conv = conversations.get(convId)
      if (!conv) continue
      const convTitle = getConversationTitleForViewer(conv, userId)
      const msgs = messagesByConversation.get(convId) || []
      for (const msg of msgs) {
        if (msg.deleted_at !== null) continue
        const attachmentNames = msg.attachment_ids
          .map((id) => attachmentsById.get(id)?.filename || '')
          .filter(Boolean)
          .join(' ')
        const combined = `${msg.content} ${attachmentNames}`.toLowerCase()
        if (!tokens.every((token) => combined.includes(token))) continue

        let rank = 0
        const contentLower = msg.content.toLowerCase()
        if (contentLower.includes(lowerPhrase)) rank += 10
        for (const token of tokens) {
          if (contentLower.includes(token)) rank += 3
          else rank += 1
        }
        const sourceText = msg.content || attachmentNames
        matches.push({
          message: buildMessageResponse(msg),
          conversation_id: convId,
          conversation_title: convTitle,
          conversation_kind: conv.kind,
          rank,
          snippet: buildSearchSnippet(sourceText, tokens),
        })
      }
    }

    matches.sort((a, b) => b.rank - a.rank || b.message.sequence - a.message.sequence)

    const total = matches.length
    const totalPages = total === 0 ? 0 : Math.ceil(total / perPage)
    const offset = (page - 1) * perPage
    const items = matches.slice(offset, offset + perPage)

    res.json({ items, page, per_page: perPage, total, total_pages: totalPages })
  })

  app.post('/api/conversations/direct', requireAuth, (req: AuthedRequest, res) => {
    const actorId = req.auth!.user.id
    const body = (req.body ?? {}) as Record<string, unknown>
    const targetUserId = typeof body.user_id === 'string' ? body.user_id : ''

    if (!UUID_REGEX.test(targetUserId)) {
      sendError(res, 400, 'invalid_json', 'Request body must be valid JSON')
      return
    }
    if (actorId === targetUserId) {
      sendError(res, 400, 'invalid_conversation_operation', 'The requested conversation operation is not supported')
      return
    }
    if (!users.has(targetUserId)) {
      sendError(res, 404, 'user_not_found', 'User not found')
      return
    }

    const [low, high] = actorId < targetUserId ? [actorId, targetUserId] : [targetUserId, actorId]
    const directKey = `${low}:${high}`
    for (const conv of conversations.values()) {
      if (conv.kind === 'direct' && conv.directKey === directKey) {
        res.status(200).json(buildConversationResponse(conv, actorId))
        return
      }
    }

    const now = new Date().toISOString()
    const conv: ConversationRecord = {
      id: crypto.randomUUID(),
      kind: 'direct',
      name: null,
      createdAt: now,
      directKey,
    }
    conversations.set(conv.id, conv)
    membersByConversation.set(conv.id, [
      { userId: low, role: 'member', joinedAt: now },
      { userId: high, role: 'member', joinedAt: now },
    ])
    messagesByConversation.set(conv.id, [])

    const actorUser = users.get(actorId)
    const targetUser = users.get(targetUserId)
    if (actorUser && targetUser) {
      broadcastWsEvent([actorId], {
        type: 'presence.snapshot',
        users: [{ user_id: targetUserId, online: isUserOnline(targetUserId), last_seen_at: targetUser.lastSeenAt }],
      })
      broadcastWsEvent([targetUserId], {
        type: 'presence.snapshot',
        users: [{ user_id: actorId, online: isUserOnline(actorId), last_seen_at: actorUser.lastSeenAt }],
      })
    }

    res.status(201).json(buildConversationResponse(conv, actorId))
  })

  app.post('/api/conversations/group', requireAuth, (req: AuthedRequest, res) => {
    const ownerId = req.auth!.user.id
    const body = (req.body ?? {}) as Record<string, unknown>
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    const memberIds = Array.isArray(body.member_ids) ? body.member_ids.filter((id): id is string => typeof id === 'string') : []

    if (!name || name.length > 100 || memberIds.length > 50 || new Set(memberIds).size !== memberIds.length) {
      sendError(res, 422, 'validation_failed', 'Check the submitted fields')
      return
    }
    if (memberIds.includes(ownerId) || memberIds.some((id) => !users.has(id))) {
      sendError(res, 422, 'invalid_membership', 'One or more membership changes are invalid')
      return
    }

    const now = new Date().toISOString()
    const conv: ConversationRecord = {
      id: crypto.randomUUID(),
      kind: 'group',
      name,
      createdAt: now,
    }
    conversations.set(conv.id, conv)
    membersByConversation.set(conv.id, [
      { userId: ownerId, role: 'owner', joinedAt: now },
      ...memberIds.map((userId) => ({ userId, role: 'member' as const, joinedAt: now })),
    ])
    messagesByConversation.set(conv.id, [])

    const allMemberIds = [ownerId, ...memberIds]
    const snapshot = allMemberIds
      .map((id) => {
        const user = users.get(id)
        return user ? { user_id: id, online: isUserOnline(id), last_seen_at: user.lastSeenAt } : null
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    broadcastWsEvent(allMemberIds, {
      type: 'presence.snapshot',
      users: snapshot,
    })

    res.status(201).json(buildConversationResponse(conv, ownerId))
  })

  app.get('/api/conversations/:conversation_id', requireAuth, (req: AuthedRequest, res) => {
    const convId = String(req.params.conversation_id)
    const userId = req.auth!.user.id
    const conv = conversations.get(convId)
    if (!conv || !isMember(convId, userId)) {
      sendError(res, 404, 'conversation_not_found', 'Conversation not found')
      return
    }
    res.json(buildConversationResponse(conv, userId))
  })

  app.get('/api/conversations/:conversation_id/messages', requireAuth, (req: AuthedRequest, res) => {
    const convId = String(req.params.conversation_id)
    const userId = req.auth!.user.id
    if (!conversations.has(convId) || !isMember(convId, userId)) {
      sendError(res, 404, 'conversation_not_found', 'Conversation not found')
      return
    }

    const limit = Math.min(100, Math.max(1, Number(req.query.limit || 50) || 50))
    const rawBefore = typeof req.query.before === 'string' ? req.query.before : undefined
    let beforeSequence: number | null = null
    if (rawBefore !== undefined) {
      const parsed = Number(rawBefore)
      if (!Number.isInteger(parsed) || parsed <= 0) {
        sendError(res, 400, 'invalid_cursor', 'The message history cursor is invalid')
        return
      }
      beforeSequence = parsed
    }

    const all = messagesByConversation.get(convId) || []
    const filtered = beforeSequence !== null ? all.filter((msg) => msg.sequence < beforeSequence) : all
    const descending = [...filtered].reverse()
    const hasMore = descending.length > limit
    const pageDesc = descending.slice(0, limit)
    const nextCursor = hasMore && pageDesc.length > 0 ? String(pageDesc[pageDesc.length - 1].sequence) : null
    const items = pageDesc.reverse().map(buildMessageResponse)

    res.json({ items, next_cursor: nextCursor, has_more: hasMore })
  })

  app.post('/api/conversations/:conversation_id/messages', requireAuth, (req: AuthedRequest, res) => {
    const convId = String(req.params.conversation_id)
    const actorId = req.auth!.user.id
    const body = (req.body ?? {}) as Record<string, unknown>
    const clientId = typeof body.client_id === 'string' && UUID_REGEX.test(body.client_id)
      ? body.client_id
      : crypto.randomUUID()
    const result = createAndPersistMessage({
      conversationId: convId,
      userId: actorId,
      clientId,
      rawContent: typeof body.content === 'string' ? body.content : '',
      replyToMessageId: body.reply_to_message_id,
      attachmentIds: body.attachment_ids,
    })

    if (!result.ok) {
      sendError(res, result.status, result.code, result.message)
      return
    }

    if (!result.deduplicated) {
      clearTypingLease(convId, actorId, true)
      broadcastWsEvent(getConversationMemberIds(convId), {
        type: 'message.new',
        message: result.message,
      })
    }

    res.status(result.deduplicated ? 200 : 201).json(result.message)
  })

  app.patch('/api/conversations/:conversation_id/messages/:message_id', requireAuth, (req: AuthedRequest, res) => {
    const convId = String(req.params.conversation_id)
    const messageId = String(req.params.message_id)
    const actorId = req.auth!.user.id
    const body = (req.body ?? {}) as Record<string, unknown>
    const content = typeof body.content === 'string' ? body.content.trim() : ''

    if (!content || content.length > 2000) {
      sendError(res, 422, 'validation_failed', 'Check the submitted fields', [{ field: 'content', code: 'length' }])
      return
    }
    if (!conversations.has(convId) || !isMember(convId, actorId)) {
      sendError(res, 404, 'conversation_not_found', 'Conversation not found')
      return
    }
    const msgs = messagesByConversation.get(convId) || []
    const msg = msgs.find((item) => item.id === messageId)
    if (!msg) {
      sendError(res, 404, 'message_not_found', 'Message not found')
      return
    }
    if (msg.sender_id !== actorId) {
      sendError(res, 403, 'forbidden', 'You are not allowed to perform this operation')
      return
    }
    if (msg.deleted_at !== null) {
      sendError(res, 404, 'message_not_found', 'Message not found')
      return
    }

    if (msg.content !== content) {
      msg.content = content
      msg.edited_at = new Date().toISOString()
      const response = buildMessageResponse(msg)
      broadcastWsEvent(getConversationMemberIds(convId), {
        type: 'message.updated',
        message: response,
      })
      res.json(response)
      return
    }

    res.json(buildMessageResponse(msg))
  })

  app.delete('/api/conversations/:conversation_id/messages/:message_id', requireAuth, (req: AuthedRequest, res) => {
    const convId = String(req.params.conversation_id)
    const messageId = String(req.params.message_id)
    const actorId = req.auth!.user.id

    if (!conversations.has(convId) || !isMember(convId, actorId)) {
      sendError(res, 404, 'conversation_not_found', 'Conversation not found')
      return
    }
    const msgs = messagesByConversation.get(convId) || []
    const msg = msgs.find((item) => item.id === messageId)
    if (!msg) {
      sendError(res, 404, 'message_not_found', 'Message not found')
      return
    }
    if (msg.sender_id !== actorId) {
      sendError(res, 403, 'forbidden', 'You are not allowed to perform this operation')
      return
    }
    if (msg.deleted_at !== null) {
      sendError(res, 404, 'message_not_found', 'Message not found')
      return
    }

    const deletedAt = new Date().toISOString()
    msg.content = ''
    msg.deleted_at = deletedAt
    reactionsByMessage.delete(messageId)
    broadcastWsEvent(getConversationMemberIds(convId), {
      type: 'message.deleted',
      conversation_id: convId,
      message_id: messageId,
      deleted_at: deletedAt,
    })

    res.status(204).end()
  })

  app.post('/api/conversations/:conversation_id/messages/:message_id/reactions', requireAuth, (req: AuthedRequest, res) => {
    const convId = String(req.params.conversation_id)
    const messageId = String(req.params.message_id)
    const actorId = req.auth!.user.id
    const body = (req.body ?? {}) as Record<string, unknown>

    const result = applyReactionMutation({
      conversationId: convId,
      messageId,
      userId: actorId,
      emojiRaw: body.emoji,
      action: 'add',
    })
    if (!result.ok) {
      sendError(res, result.status, result.code, result.message)
      return
    }
    res.json({ message_id: messageId, reactions: result.reactions })
  })

  app.delete('/api/conversations/:conversation_id/messages/:message_id/reactions', requireAuth, (req: AuthedRequest, res) => {
    const convId = String(req.params.conversation_id)
    const messageId = String(req.params.message_id)
    const actorId = req.auth!.user.id
    const body = (req.body ?? {}) as Record<string, unknown>
    const emojiRaw = typeof req.query.emoji === 'string' ? req.query.emoji : body.emoji

    const result = applyReactionMutation({
      conversationId: convId,
      messageId,
      userId: actorId,
      emojiRaw,
      action: 'remove',
    })
    if (!result.ok) {
      sendError(res, result.status, result.code, result.message)
      return
    }
    res.json({ message_id: messageId, reactions: result.reactions })
  })

  app.post('/api/conversations/:conversation_id/messages/:message_id/forward', requireAuth, (req: AuthedRequest, res) => {
    const sourceConvId = String(req.params.conversation_id)
    const sourceMsgId = String(req.params.message_id)
    const actorId = req.auth!.user.id
    const body = (req.body ?? {}) as Record<string, unknown>
    const targetConvId = typeof body.target_conversation_id === 'string' ? body.target_conversation_id : ''

    if (!UUID_REGEX.test(targetConvId)) {
      sendError(res, 422, 'validation_failed', 'Choose a valid target conversation')
      return
    }
    if (!conversations.has(sourceConvId) || !isMember(sourceConvId, actorId)) {
      sendError(res, 404, 'conversation_not_found', 'Conversation not found')
      return
    }
    if (!conversations.has(targetConvId) || !isMember(targetConvId, actorId)) {
      sendError(res, 403, 'forbidden', 'You cannot forward messages to that conversation')
      return
    }

    const sourceMsgs = messagesByConversation.get(sourceConvId) || []
    const sourceMsg = sourceMsgs.find((item) => item.id === sourceMsgId)
    if (!sourceMsg || sourceMsg.deleted_at !== null) {
      sendError(res, 404, 'message_not_found', 'Message not found')
      return
    }

    const actor = users.get(actorId)
    if (!actor) {
      sendError(res, 401, 'unauthorized', 'Authentication is invalid, expired, or revoked')
      return
    }

    const now = new Date().toISOString()
    const newMsgId = crypto.randomUUID()
    const clonedAttachmentIds: string[] = []
    for (const attId of sourceMsg.attachment_ids) {
      const orig = attachmentsById.get(attId)
      if (!orig) continue
      const cloned: AttachmentRecord = {
        ...orig,
        id: crypto.randomUUID(),
        conversation_id: targetConvId,
        message_id: newMsgId,
        uploader_id: actorId,
        created_at: now,
      }
      attachmentsById.set(cloned.id, cloned)
      clonedAttachmentIds.push(cloned.id)
    }

    const forwardedMsg: MessageRecord = {
      id: newMsgId,
      sequence: nextSequence++,
      conversation_id: targetConvId,
      sender_id: actorId,
      sender_username: actor.username,
      client_id: crypto.randomUUID(),
      content: sourceMsg.content,
      created_at: now,
      edited_at: null,
      deleted_at: null,
      reply_to_message_id: null,
      forwarded_from: {
        message_id: sourceMsg.id,
        conversation_id: sourceConvId,
        sender_username: sourceMsg.forwarded_from?.sender_username || sourceMsg.sender_username,
      },
      attachment_ids: clonedAttachmentIds,
    }

    const targetList = messagesByConversation.get(targetConvId) || []
    targetList.push(forwardedMsg)
    messagesByConversation.set(targetConvId, targetList)

    const response = buildMessageResponse(forwardedMsg)
    broadcastWsEvent(getConversationMemberIds(targetConvId), {
      type: 'message.new',
      message: response,
    })

    res.status(201).json(response)
  })

  const attachmentUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxAttachmentBytes, files: 1 },
  })

  app.post('/api/conversations/:conversation_id/attachments', requireAuth, (req: AuthedRequest, res) => {
    const convId = String(req.params.conversation_id)
    const userId = req.auth!.user.id
    if (!conversations.has(convId) || !isMember(convId, userId)) {
      sendError(res, 404, 'conversation_not_found', 'Conversation not found')
      return
    }

    attachmentUpload.single('file')(req, res, async (uploadErr) => {
      if (uploadErr instanceof multer.MulterError) {
        if (uploadErr.code === 'LIMIT_FILE_SIZE') {
          sendError(res, 413, 'file_too_large', `Attachment exceeds the ${Math.floor(maxAttachmentBytes / (1024 * 1024))} MB limit`)
          return
        }
        sendError(res, 422, 'validation_failed', 'Invalid attachment upload')
        return
      }
      if (uploadErr || !req.file) {
        sendError(res, 422, 'validation_failed', 'Select a file to upload')
        return
      }

      const detected = inspectUploadBuffer(req.file.buffer, req.file.originalname)
      if (!detected) {
        sendError(
          res,
          415,
          'unsupported_media_type',
          'File type is not allowed or failed content verification (allowed: PNG, JPEG, GIF, WebP, PDF, TXT, MD, CSV, JSON)',
        )
        return
      }

      const storageKey = generateAttachmentStorageKey(convId, detected.extension)
      await storage.putObject(storageKey, req.file.buffer, detected.mimeType)

      const record: AttachmentRecord = {
        id: crypto.randomUUID(),
        conversation_id: convId,
        message_id: null,
        uploader_id: userId,
        storage_key: storageKey,
        filename: sanitizeOriginalFilename(req.file.originalname),
        mime_type: detected.mimeType,
        size_bytes: req.file.buffer.length,
        kind: detected.kind,
        width: detected.width,
        height: detected.height,
        created_at: new Date().toISOString(),
      }
      attachmentsById.set(record.id, record)

      res.status(201).json(toAttachmentResponse(record))
    })
  })

  app.get('/api/attachments/:attachment_id', requireAuth, async (req: AuthedRequest, res) => {
    const attachmentId = String(req.params.attachment_id)
    const userId = req.auth!.user.id
    const record = attachmentsById.get(attachmentId)
    if (!record) {
      sendError(res, 404, 'attachment_not_found', 'Attachment not found')
      return
    }
    if (!isMember(record.conversation_id, userId)) {
      sendError(res, 403, 'forbidden', 'You do not have permission to access this attachment')
      return
    }

    const stored = await storage.getObject(record.storage_key)
    if (!stored) {
      sendError(res, 404, 'attachment_not_found', 'Attachment content not found')
      return
    }

    const forceDownload = req.query.download === '1' || record.kind !== 'image'
    const safeDisposition = forceDownload ? 'attachment' : 'inline'
    res.setHeader('Content-Type', record.mime_type)
    res.setHeader('Content-Length', String(stored.body.length))
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox")
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('Content-Disposition', `${safeDisposition}; filename="${record.filename}"`)
    res.send(stored.body)
  })

  app.post('/api/conversations/:conversation_id/read', requireAuth, (req: AuthedRequest, res) => {
    const convId = String(req.params.conversation_id)
    const userId = req.auth!.user.id
    const body = (req.body ?? {}) as Record<string, unknown>
    const messageId = typeof body.message_id === 'string' ? body.message_id : ''

    if (!UUID_REGEX.test(messageId)) {
      sendError(res, 400, 'invalid_json', 'Request body must be valid JSON')
      return
    }

    const result = advanceReadReceipt(convId, userId, messageId)
    if ('error' in result && result.error) {
      sendError(res, result.error.status, result.error.code, result.error.message)
      return
    }

    if (result.changed) {
      broadcastWsEvent(getConversationMemberIds(convId), {
        type: 'message.read',
        receipt: result.receipt,
      })
    }
    res.json(result.receipt)
  })

  app.post('/api/conversations/:conversation_id/members', requireAuth, (req: AuthedRequest, res) => {
    const convId = String(req.params.conversation_id)
    const actorId = req.auth!.user.id
    const conv = conversations.get(convId)
    if (!conv || !isMember(convId, actorId)) {
      sendError(res, 404, 'conversation_not_found', 'Conversation not found')
      return
    }
    if (conv.kind !== 'group') {
      sendError(res, 400, 'invalid_conversation_operation', 'The requested conversation operation is not supported')
      return
    }
    const members = getConversationMembers(convId)
    const actor = members.find((m) => m.userId === actorId)
    if (actor?.role !== 'owner') {
      sendError(res, 403, 'forbidden', 'You are not allowed to perform this operation')
      return
    }

    const body = (req.body ?? {}) as Record<string, unknown>
    const memberIds = Array.isArray(body.member_ids) ? body.member_ids.filter((id): id is string => typeof id === 'string') : []
    if (memberIds.length === 0 || memberIds.length > 50 || new Set(memberIds).size !== memberIds.length) {
      sendError(res, 422, 'validation_failed', 'Check the submitted fields')
      return
    }
    if (memberIds.some((id) => !users.has(id))) {
      sendError(res, 422, 'invalid_membership', 'One or more membership changes are invalid')
      return
    }
    if (memberIds.some((id) => members.some((m) => m.userId === id))) {
      sendError(res, 409, 'membership_conflict', 'One or more users are already conversation members')
      return
    }

    const now = new Date().toISOString()
    for (const id of memberIds) {
      members.push({ userId: id, role: 'member', joinedAt: now })
    }
    const allMemberIds = members.map((m) => m.userId)
    const snapshot = allMemberIds
      .map((id) => {
        const user = users.get(id)
        return user ? { user_id: id, online: isUserOnline(id), last_seen_at: user.lastSeenAt } : null
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    broadcastWsEvent(allMemberIds, {
      type: 'presence.snapshot',
      users: snapshot,
    })
    res.json(buildConversationResponse(conv, actorId))
  })

  app.delete('/api/conversations/:conversation_id/members/:user_id', requireAuth, (req: AuthedRequest, res) => {
    const convId = String(req.params.conversation_id)
    const targetId = String(req.params.user_id)
    const actorId = req.auth!.user.id
    const conv = conversations.get(convId)
    if (!conv || !isMember(convId, actorId)) {
      sendError(res, 404, 'conversation_not_found', 'Conversation not found')
      return
    }
    if (conv.kind !== 'group') {
      sendError(res, 400, 'invalid_conversation_operation', 'The requested conversation operation is not supported')
      return
    }
    const members = getConversationMembers(convId)
    const actor = members.find((m) => m.userId === actorId)
    if (actor?.role !== 'owner') {
      sendError(res, 403, 'forbidden', 'You are not allowed to perform this operation')
      return
    }
    const targetIndex = members.findIndex((m) => m.userId === targetId)
    if (targetIndex === -1) {
      sendError(res, 422, 'invalid_membership', 'One or more membership changes are invalid')
      return
    }
    if (members[targetIndex].role === 'owner') {
      sendError(res, 400, 'invalid_conversation_operation', 'The requested conversation operation is not supported')
      return
    }
    members.splice(targetIndex, 1)
    res.status(204).end()
  })

  // Frontend middleware / static serving
  if (enableFrontend) {
    const isProd = process.env.NODE_ENV === 'production'
    const distDir = path.resolve(__dirname, 'client/dist')

    if (isProd && fs.existsSync(distDir)) {
      app.use(express.static(distDir))
      app.use((_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'))
      })
    } else {
      const { createServer: createViteServer } = await import('vite')
      const vite = await createViteServer({
        configFile: path.resolve(__dirname, 'client/vite.config.ts'),
        root: path.resolve(__dirname, 'client'),
        server: {
          middlewareMode: true,
          hmr: false,
          ws: false,
        },
        appType: 'spa',
      })
      app.use(vite.middlewares)
    }
  }

  const httpServer = http.createServer(app)
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD_BYTES })

  httpServer.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url || '/', 'http://localhost')
    if (url.pathname !== '/ws') {
      socket.destroy()
      return
    }

    let token: string | null = null
    const authHeader = request.headers.authorization
    if (typeof authHeader === 'string') {
      const spaceIdx = authHeader.indexOf(' ')
      if (spaceIdx !== -1 && authHeader.slice(0, spaceIdx).toLowerCase() === 'bearer') {
        token = authHeader.slice(spaceIdx + 1).trim()
      }
    }
    if (!token) {
      token = url.searchParams.get('access_token')
    }

    const auth = token ? verifyAuthToken(token) : null
    if (!auth) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
      socket.destroy()
      return
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      handleWsConnection(ws, auth.user.id)
    })
  })

  function handleWsConnection(ws: WebSocket, userId: string) {
    const connectionId = crypto.randomUUID()
    let userConns = connectionsByUser.get(userId)
    const firstConnection = !userConns || userConns.size === 0
    if (!userConns) {
      userConns = new Map()
      connectionsByUser.set(userId, userConns)
    }
    userConns.set(connectionId, ws)

    const activeTypingConversations = new Set<string>()

    sendWsEvent(ws, {
      type: 'ready',
      user_id: userId,
      heartbeat_interval_secs: Math.floor(HEARTBEAT_INTERVAL_MS / 1000),
    })

    const contactIds = getPresenceRecipients(userId)
    const snapshotUsers = contactIds
      .map((id) => {
        const user = users.get(id)
        if (!user) return null
        return {
          user_id: id,
          online: isUserOnline(id),
          last_seen_at: user.lastSeenAt,
        }
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null)

    sendWsEvent(ws, {
      type: 'presence.snapshot',
      users: snapshotUsers,
    })

    if (firstConnection) {
      const user = users.get(userId)
      if (user) {
        broadcastWsEvent(contactIds, {
          type: 'presence.changed',
          presence: {
            user_id: userId,
            online: true,
            last_seen_at: user.lastSeenAt,
          },
        })
      }
    }

    let isAlive = true
    ws.on('pong', () => {
      isAlive = true
    })

    const heartbeat = setInterval(() => {
      if (!isAlive) {
        ws.terminate()
        return
      }
      isAlive = false
      if (ws.readyState === WebSocket.OPEN) {
        ws.ping()
      }
    }, HEARTBEAT_INTERVAL_MS)

    ws.on('message', (data, isBinary) => {
      isAlive = true
      if (isBinary) {
        sendWsEvent(ws, {
          type: 'error',
          code: 'unsupported_frame',
          message: 'Use JSON text frames for application events',
          retryable: false,
        })
        return
      }

      let parsed: Record<string, unknown>
      try {
        parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>
      } catch {
        sendWsEvent(ws, {
          type: 'error',
          code: 'invalid_json',
          message: 'The event must be a valid JSON object',
          retryable: false,
        })
        return
      }

      const eventType = parsed.type
      const clientId = typeof parsed.client_id === 'string' && UUID_REGEX.test(parsed.client_id) ? parsed.client_id : undefined

      switch (eventType) {
        case 'ping': {
          sendWsEvent(ws, {
            type: 'pong',
            nonce: typeof parsed.nonce === 'string' ? parsed.nonce : null,
          })
          break
        }

        case 'typing.start': {
          const conversationId = typeof parsed.conversation_id === 'string' ? parsed.conversation_id : ''
          if (!conversations.has(conversationId) || !isMember(conversationId, userId)) {
            sendWsEvent(ws, {
              type: 'error',
              code: 'conversation_not_found',
              message: 'Conversation not found',
              retryable: false,
            })
            return
          }
          activeTypingConversations.add(conversationId)
          clearTypingLease(conversationId, userId, false)
          const expiresAt = new Date(Date.now() + TYPING_TTL_MS).toISOString()
          const key = `${conversationId}:${userId}`
          typingTimers.set(
            key,
            setTimeout(() => {
              typingTimers.delete(key)
              broadcastWsEvent(getConversationMemberIds(conversationId), {
                type: 'typing.stop',
                conversation_id: conversationId,
                user_id: userId,
              })
            }, TYPING_TTL_MS),
          )
          broadcastWsEvent(getConversationMemberIds(conversationId), {
            type: 'typing.start',
            conversation_id: conversationId,
            user_id: userId,
            expires_at: expiresAt,
          })
          break
        }

        case 'typing.stop': {
          const conversationId = typeof parsed.conversation_id === 'string' ? parsed.conversation_id : ''
          if (!conversations.has(conversationId) || !isMember(conversationId, userId)) {
            sendWsEvent(ws, {
              type: 'error',
              code: 'conversation_not_found',
              message: 'Conversation not found',
              retryable: false,
            })
            return
          }
          activeTypingConversations.delete(conversationId)
          clearTypingLease(conversationId, userId, true)
          break
        }

        case 'message.read': {
          const conversationId = typeof parsed.conversation_id === 'string' ? parsed.conversation_id : ''
          const messageId = typeof parsed.message_id === 'string' ? parsed.message_id : ''
          if (!UUID_REGEX.test(conversationId) || !UUID_REGEX.test(messageId)) {
            sendWsEvent(ws, {
              type: 'error',
              code: 'invalid_event',
              message: 'Unknown event type or invalid event fields',
              retryable: false,
            })
            return
          }
          const result = advanceReadReceipt(conversationId, userId, messageId)
          if ('error' in result && result.error) {
            sendWsEvent(ws, {
              type: 'error',
              code: result.error.code,
              message: result.error.message,
              retryable: false,
            })
            return
          }
          if (result.changed) {
            broadcastWsEvent(getConversationMemberIds(conversationId), {
              type: 'message.read',
              receipt: result.receipt,
            })
          } else {
            sendWsEvent(ws, {
              type: 'message.read',
              receipt: result.receipt,
            })
          }
          break
        }

        case 'reaction.add':
        case 'reaction.remove': {
          const conversationId = typeof parsed.conversation_id === 'string' ? parsed.conversation_id : ''
          const messageId = typeof parsed.message_id === 'string' ? parsed.message_id : ''
          if (!UUID_REGEX.test(conversationId) || !UUID_REGEX.test(messageId)) {
            sendWsEvent(ws, {
              type: 'error',
              code: 'invalid_event',
              message: 'Unknown event type or invalid event fields',
              retryable: false,
            })
            return
          }
          const result = applyReactionMutation({
            conversationId,
            messageId,
            userId,
            emojiRaw: parsed.emoji,
            action: eventType === 'reaction.add' ? 'add' : 'remove',
          })
          if (!result.ok) {
            sendWsEvent(ws, {
              type: 'error',
              code: result.code,
              message: result.message,
              retryable: false,
            })
          }
          break
        }

        case 'message.send': {
          const conversationId = typeof parsed.conversation_id === 'string' ? parsed.conversation_id : ''
          const rawContent = typeof parsed.content === 'string' ? parsed.content : ''
          if (!UUID_REGEX.test(conversationId) || !clientId) {
            sendWsEvent(ws, {
              type: 'error',
              code: 'invalid_event',
              message: 'Unknown event type or invalid event fields',
              ...(clientId ? { client_id: clientId } : {}),
              retryable: false,
            })
            return
          }

          const result = createAndPersistMessage({
            conversationId,
            userId,
            clientId,
            rawContent,
            replyToMessageId: parsed.reply_to_message_id,
            attachmentIds: parsed.attachment_ids,
          })

          if (!result.ok) {
            sendWsEvent(ws, {
              type: 'error',
              code: result.code,
              message: result.message,
              client_id: clientId,
              retryable: false,
            })
            return
          }

          if (result.deduplicated) {
            sendWsEvent(ws, {
              type: 'message.ack',
              client_id: clientId,
              message: result.message,
            })
            return
          }

          activeTypingConversations.delete(conversationId)
          clearTypingLease(conversationId, userId, true)

          sendWsEvent(ws, {
            type: 'message.ack',
            client_id: clientId,
            message: result.message,
          })
          broadcastWsEvent(getConversationMemberIds(conversationId), {
            type: 'message.new',
            message: result.message,
          })
          break
        }

        default: {
          sendWsEvent(ws, {
            type: 'error',
            code: 'invalid_event',
            message: 'Unknown event type or invalid event fields',
            ...(clientId ? { client_id: clientId } : {}),
            retryable: false,
          })
        }
      }
    })

    ws.on('close', () => {
      clearInterval(heartbeat)
      const conns = connectionsByUser.get(userId)
      if (conns) {
        conns.delete(connectionId)
        if (conns.size === 0) {
          connectionsByUser.delete(userId)
        }
      }

      for (const conversationId of activeTypingConversations) {
        clearTypingLease(conversationId, userId, true)
      }
      activeTypingConversations.clear()

      if (!isUserOnline(userId)) {
        const user = users.get(userId)
        if (user) {
          user.lastSeenAt = new Date().toISOString()
          broadcastWsEvent(getPresenceRecipients(userId), {
            type: 'presence.changed',
            presence: {
              user_id: userId,
              online: false,
              last_seen_at: user.lastSeenAt,
            },
          })
        }
      }
    })
  }

  return {
    app,
    httpServer,
    wss,
    storage,
    close: async () => {
      for (const timer of typingTimers.values()) {
        clearTimeout(timer)
      }
      typingTimers.clear()
      for (const client of wss.clients) {
        client.terminate()
      }
      await new Promise<void>((resolve) => {
        wss.close(() => resolve())
      })
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve())
      })
    },
  }
}

const isEntrypoint = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href

if (isEntrypoint) {
  createChatServer().then(({ httpServer }) => {
    httpServer.listen(DEFAULT_PORT, DEFAULT_HOST, () => {
      console.log(`RustChat server listening on http://${DEFAULT_HOST}:${DEFAULT_PORT}`)
    })
  })
}
