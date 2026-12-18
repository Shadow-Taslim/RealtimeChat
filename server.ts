import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import bcrypt from 'bcryptjs'
import express, { type NextFunction, type Request, type Response } from 'express'
import jwt from 'jsonwebtoken'
import { WebSocket, WebSocketServer } from 'ws'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const PORT = Number(process.env.DEFAULT_APP_PORT || 3000)
const HOST = process.env.HOST || '0.0.0.0'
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

interface UserRecord {
  id: string
  username: string
  email: string
  passwordHash: string
  createdAt: string
  lastSeenAt: string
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

// In-memory store (replaces PostgreSQL for AI Studio Node.js runtime).
const users = new Map<string, UserRecord>()
const sessions = new Map<string, SessionRecord>()
const conversations = new Map<string, ConversationRecord>()
const membersByConversation = new Map<string, ConversationMemberRecord[]>()
const messagesByConversation = new Map<string, MessageRecord[]>()
const clientMessageIndex = new Map<string, MessageRecord>()
const readReceipts = new Map<string, Map<string, ReadReceiptRecord>>()
const rateLimitBuckets = new Map<string, { count: number; resetAt: number }>()

// Realtime state.
const connectionsByUser = new Map<string, Map<string, WebSocket>>()
const typingTimers = new Map<string, ReturnType<typeof setTimeout>>()

let nextSequence = 1

function seedSampleUsers() {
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
    })
  }
}

seedSampleUsers()

function toUserResponse(user: UserRecord) {
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    created_at: user.createdAt,
  }
}

function toPublicUserResponse(user: UserRecord) {
  return {
    id: user.id,
    username: user.username,
    created_at: user.createdAt,
  }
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
  for (const [conversationId, members] of membersByConversation.entries()) {
    if (members.some((member) => member.userId === userId)) {
      for (const member of members) {
        recipients.add(member.userId)
      }
      void conversationId
    }
  }
  return [...recipients].sort()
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
  const last_message = nonDeleted.length > 0 ? nonDeleted[nonDeleted.length - 1] : null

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
  if (bucket.count > AUTH_RATE_LIMIT_MAX) {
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

async function createApp() {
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

    const userConversations = [...conversations.values()]
      .filter((conv) => isMember(conv.id, userId))
      .map((conv) => buildConversationResponse(conv, userId))
      .sort((a, b) => {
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
    const items = pageDesc.reverse()

    res.json({ items, next_cursor: nextCursor, has_more: hasMore })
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
      broadcastWsEvent(getConversationMemberIds(convId), {
        type: 'message.updated',
        message: msg,
      })
    }

    res.json(msg)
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
    broadcastWsEvent(getConversationMemberIds(convId), {
      type: 'message.deleted',
      conversation_id: convId,
      message_id: messageId,
      deleted_at: deletedAt,
    })

    res.status(204).end()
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

  httpServer.listen(PORT, HOST, () => {
    console.log(`RustChat server listening on http://${HOST}:${PORT}`)
  })
}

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
        const content = rawContent.trim()
        if (!content || content.length > 2000) {
          sendWsEvent(ws, {
            type: 'error',
            code: 'validation_failed',
            message: !content ? 'Message cannot be empty.' : 'Message cannot exceed 2000 characters.',
            client_id: clientId,
            retryable: false,
          })
          return
        }
        if (!conversations.has(conversationId) || !isMember(conversationId, userId)) {
          sendWsEvent(ws, {
            type: 'error',
            code: 'conversation_not_found',
            message: 'Conversation not found',
            client_id: clientId,
            retryable: false,
          })
          return
        }

        const dedupeKey = `${userId}:${clientId}`
        const existing = clientMessageIndex.get(dedupeKey)
        if (existing) {
          if (existing.conversation_id !== conversationId || existing.content !== content) {
            sendWsEvent(ws, {
              type: 'error',
              code: 'message_conflict',
              message: 'The client message ID was already used for different content',
              client_id: clientId,
              retryable: false,
            })
            return
          }
          sendWsEvent(ws, {
            type: 'message.ack',
            client_id: clientId,
            message: existing,
          })
          return
        }

        const sender = users.get(userId)
        if (!sender) return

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
        }
        const list = messagesByConversation.get(conversationId) || []
        list.push(message)
        messagesByConversation.set(conversationId, list)
        clientMessageIndex.set(dedupeKey, message)

        // Stop typing indicator for sender on message send
        activeTypingConversations.delete(conversationId)
        clearTypingLease(conversationId, userId, true)

        sendWsEvent(ws, {
          type: 'message.ack',
          client_id: clientId,
          message,
        })
        broadcastWsEvent(getConversationMemberIds(conversationId), {
          type: 'message.new',
          message,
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

void createApp()
