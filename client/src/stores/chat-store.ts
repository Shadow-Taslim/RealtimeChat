import { create } from 'zustand'
import { ApiError, chatApi } from '@/lib/api'
import { realtime } from '@/lib/realtime'
import { useAuthStore } from '@/stores/auth-store'
import type {
  Attachment,
  ConnectionStatus,
  Conversation,
  ConversationMessage,
  MessageHistory,
  PendingMessage,
  PresenceState,
  ReactionSummary,
  ReadReceipt,
  ReplyPreview,
  ServerEvent,
} from '@/types/chat'

export interface HistoryState {
  loaded: boolean
  loading: boolean
  error: string | null
  nextCursor: string | null
  hasMore: boolean
}

export interface SendMessageOptions {
  replyTo?: ReplyPreview | null
  attachments?: Attachment[]
}

interface ChatState {
  conversations: Conversation[]
  conversationsLoading: boolean
  conversationsError: string | null
  conversationErrors: Record<string, string | null>
  conversationLoading: Record<string, boolean>
  conversationPage: number
  conversationTotalPages: number
  messages: Record<string, ConversationMessage[]>
  history: Record<string, HistoryState>
  outbox: Record<string, PendingMessage[]>
  presence: Record<string, PresenceState>
  typing: Record<string, Record<string, string>>
  receipts: Record<string, Record<string, ReadReceipt>>
  delivery: Record<string, 'sent' | 'delivered'>
  connectionStatus: ConnectionStatus
  realtimeError: string | null
  highlightedMessageId: string | null
  fetchConversations: (page?: number, append?: boolean, query?: string) => Promise<void>
  loadConversation: (id: string) => Promise<Conversation | null>
  loadHistory: (id: string, older?: boolean) => Promise<void>
  createDirect: (userId: string) => Promise<Conversation>
  createGroup: (name: string, memberIds: string[]) => Promise<Conversation>
  addMembers: (conversationId: string, memberIds: string[]) => Promise<Conversation>
  removeMember: (conversationId: string, userId: string) => Promise<void>
  sendMessage: (conversationId: string, content: string, options?: SendMessageOptions) => boolean
  retryPending: (conversationId: string, clientId: string) => void
  dismissPending: (conversationId: string, clientId: string) => void
  sendTyping: (conversationId: string, start: boolean) => void
  handleServerEvent: (event: ServerEvent) => void
  setConnectionStatus: (status: ConnectionStatus) => void
  flushOutbox: () => void
  editMessage: (conversationId: string, messageId: string, content: string) => Promise<void>
  deleteMessage: (conversationId: string, messageId: string) => Promise<void>
  toggleReaction: (conversationId: string, messageId: string, emoji: string) => Promise<void>
  forwardMessage: (conversationId: string, messageId: string, targetConversationId: string) => Promise<ConversationMessage>
  setHighlightedMessage: (messageId: string | null) => void
  markRead: (conversationId: string) => Promise<void>
  reset: () => void
}

const blankHistory = (): HistoryState => ({
  loaded: false,
  loading: false,
  error: null,
  nextCursor: null,
  hasMore: false,
})

const initialState = {
  conversations: [],
  conversationsLoading: false,
  conversationsError: null,
  conversationErrors: {},
  conversationLoading: {},
  conversationPage: 0,
  conversationTotalPages: 0,
  messages: {},
  history: {},
  outbox: {},
  presence: {},
  typing: {},
  receipts: {},
  delivery: {},
  connectionStatus: 'idle' as ConnectionStatus,
  realtimeError: null,
  highlightedMessageId: null,
}

const typingTimers = new Map<string, ReturnType<typeof setTimeout>>()
const readRequests = new Set<string>()
let highlightTimer: ReturnType<typeof setTimeout> | null = null

function errorMessage(error: unknown): string {
  return error instanceof ApiError ? error.message : 'The request failed. Try again.'
}

function bySequence(a: ConversationMessage, b: ConversationMessage): number {
  return a.sequence - b.sequence
}

function mergeMessages(
  current: ConversationMessage[] = [],
  incoming: ConversationMessage | ConversationMessage[],
): ConversationMessage[] {
  const values = Array.isArray(incoming) ? incoming : [incoming]
  const merged = new Map(current.map((message) => [message.id, message]))
  values.forEach((message) => merged.set(message.id, message))
  return [...merged.values()].sort(bySequence)
}

function sortConversations(conversations: Conversation[]): Conversation[] {
  return [...conversations].sort((a, b) => {
    const aTime = a.last_message?.created_at || a.created_at
    const bTime = b.last_message?.created_at || b.created_at
    return Date.parse(bTime) - Date.parse(aTime)
  })
}

function upsertConversation(conversations: Conversation[], conversation: Conversation): Conversation[] {
  const exists = conversations.some((item) => item.id === conversation.id)
  return sortConversations(
    exists
      ? conversations.map((item) => (item.id === conversation.id ? conversation : item))
      : [conversation, ...conversations],
  )
}

function withMessage(conversation: Conversation, message: ConversationMessage, ownMessage: boolean): Conversation {
  const isNew = conversation.last_message
    ? message.sequence > conversation.last_message.sequence
    : true
  return {
    ...conversation,
    last_message: isNew ? message : conversation.last_message,
    unread_count: isNew && !ownMessage ? conversation.unread_count + 1 : conversation.unread_count,
  }
}

function applyReactionList(
  messages: ConversationMessage[],
  messageId: string,
  reactions: ReactionSummary[],
): ConversationMessage[] {
  return messages.map((message) =>
    message.id === messageId ? { ...message, reactions } : message,
  )
}

export function conversationTitle(conversation: Conversation, userId: string): string {
  if (conversation.kind === 'group') return conversation.name || 'Untitled group'
  return conversation.members.find((member) => member.user.id !== userId)?.user.username || 'Saved messages'
}

export function conversationPeer(conversation: Conversation, userId: string) {
  return conversation.members.find((member) => member.user.id !== userId)?.user
}

export const useChatStore = create<ChatState>((set, get) => {
  const applyHistory = (id: string, patch: Partial<HistoryState>) => {
    set((state) => ({
      history: { ...state.history, [id]: { ...blankHistory(), ...state.history[id], ...patch } },
    }))
  }

  const syncLastMessage = (
    conversations: Conversation[],
    conversationId: string,
    messages: ConversationMessage[],
  ): Conversation[] =>
    conversations.map((conversation) => {
      if (conversation.id !== conversationId) return conversation
      const latestActive = [...messages].reverse().find((item) => !item.deleted_at) || null
      return { ...conversation, last_message: latestActive }
    })

  const receiveMessage = (message: ConversationMessage, delivered: boolean) => {
    const knownConversation = get().conversations.some((item) => item.id === message.conversation_id)
    set((state) => {
      const existing = state.messages[message.conversation_id] || []
      const isDuplicate = existing.some((item) => item.id === message.id)
      const ownMessage = message.sender_id === useAuthStore.getState().user?.id
      const conversations = state.conversations.map((conversation) =>
        conversation.id === message.conversation_id && !isDuplicate
          ? withMessage(conversation, message, ownMessage)
          : conversation,
      )
      return {
        messages: {
          ...state.messages,
          [message.conversation_id]: mergeMessages(existing, message),
        },
        conversations: sortConversations(conversations),
        delivery: { ...state.delivery, [message.id]: delivered ? 'delivered' : 'sent' },
      }
    })
    if (!knownConversation && !get().conversationLoading[message.conversation_id]) {
      void get().loadConversation(message.conversation_id)
    }
  }

  const setTyping = (conversationId: string, userId: string, expiresAt: string | null) => {
    const key = `${conversationId}:${userId}`
    const timer = typingTimers.get(key)
    if (timer) clearTimeout(timer)
    typingTimers.delete(key)
    set((state) => {
      const conversationTyping = { ...state.typing[conversationId] }
      if (expiresAt) conversationTyping[userId] = expiresAt
      else delete conversationTyping[userId]
      return { typing: { ...state.typing, [conversationId]: conversationTyping } }
    })
    if (expiresAt) {
      typingTimers.set(key, setTimeout(() => {
        typingTimers.delete(key)
        setTyping(conversationId, userId, null)
      }, Math.max(0, Date.parse(expiresAt) - Date.now())))
    }
  }

  return {
    ...initialState,

    fetchConversations: async (page = 1, append = false, query?: string) => {
      if (get().conversationsLoading) return
      set({ conversationsLoading: true, conversationsError: null })
      try {
        const response = await chatApi.conversations(page, 100, query)
        set((state) => ({
          conversations: append
            ? sortConversations([...state.conversations, ...response.items.filter((item) => !state.conversations.some((existing) => existing.id === item.id))])
            : response.items,
          conversationPage: response.page,
          conversationTotalPages: response.total_pages,
          conversationsLoading: false,
        }))
      } catch (error) {
        set({ conversationsLoading: false, conversationsError: errorMessage(error) })
      }
    },

    loadConversation: async (id) => {
      set((state) => ({
        conversationErrors: { ...state.conversationErrors, [id]: null },
        conversationLoading: { ...state.conversationLoading, [id]: true },
      }))
      try {
        const conversation = await chatApi.conversation(id)
        set((state) => ({
          conversations: upsertConversation(state.conversations, conversation),
          conversationLoading: { ...state.conversationLoading, [id]: false },
        }))
        return conversation
      } catch (error) {
        set((state) => ({
          conversationErrors: { ...state.conversationErrors, [id]: errorMessage(error) },
          conversationLoading: { ...state.conversationLoading, [id]: false },
        }))
        return null
      }
    },

    loadHistory: async (id, older = false) => {
      const current = get().history[id] || blankHistory()
      if (current.loading || (older && !current.hasMore)) return
      applyHistory(id, { loading: true, error: null })
      try {
        const response: MessageHistory = await chatApi.history(id, older ? current.nextCursor || undefined : undefined)
        set((state) => ({
          messages: {
            ...state.messages,
            [id]: mergeMessages(state.messages[id], response.items),
          },
        }))
        applyHistory(id, {
          loaded: true,
          loading: false,
          nextCursor: response.next_cursor,
          hasMore: response.has_more,
        })
      } catch (error) {
        applyHistory(id, { loading: false, error: errorMessage(error) })
      }
    },

    createDirect: async (userId) => {
      const conversation = await chatApi.createDirect(userId)
      set((state) => ({ conversations: upsertConversation(state.conversations, conversation) }))
      return conversation
    },

    createGroup: async (name, memberIds) => {
      const conversation = await chatApi.createGroup(name, memberIds)
      set((state) => ({ conversations: upsertConversation(state.conversations, conversation) }))
      return conversation
    },

    addMembers: async (conversationId, memberIds) => {
      const conversation = await chatApi.addMembers(conversationId, memberIds)
      set((state) => ({ conversations: upsertConversation(state.conversations, conversation) }))
      return conversation
    },

    removeMember: async (conversationId, userId) => {
      await chatApi.removeMember(conversationId, userId)
      set((state) => ({
        conversations: state.conversations.map((conversation) =>
          conversation.id === conversationId
            ? { ...conversation, members: conversation.members.filter((member) => member.user.id !== userId) }
            : conversation,
        ),
      }))
    },

    sendMessage: (conversationId, rawContent, options) => {
      const content = rawContent.trim()
      const attachments = options?.attachments || []
      if ((!content && attachments.length === 0) || content.length > 2000) return false
      const replyToId = options?.replyTo?.id || null
      const pending: PendingMessage = {
        client_id: crypto.randomUUID(),
        conversation_id: conversationId,
        content,
        created_at: new Date().toISOString(),
        status: 'queued',
        ...(replyToId ? { reply_to_message_id: replyToId, reply_to: options?.replyTo || null } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      }
      set((state) => ({
        outbox: {
          ...state.outbox,
          [conversationId]: [...(state.outbox[conversationId] || []), pending],
        },
      }))
      const attachmentIds = attachments.map((item) => item.id)
      const sent = realtime.send({
        type: 'message.send',
        conversation_id: conversationId,
        client_id: pending.client_id,
        content,
        ...(replyToId ? { reply_to_message_id: replyToId } : {}),
        ...(attachmentIds.length > 0 ? { attachment_ids: attachmentIds } : {}),
      })
      set((state) => ({
        outbox: {
          ...state.outbox,
          [conversationId]: (state.outbox[conversationId] || []).map((item) =>
            item.client_id === pending.client_id ? { ...item, status: sent ? 'sending' : 'queued' } : item,
          ),
        },
      }))
      return true
    },

    retryPending: (conversationId, clientId) => {
      const pending = get().outbox[conversationId]?.find((item) => item.client_id === clientId)
      if (!pending) return
      const attachmentIds = (pending.attachments || []).map((item) => item.id)
      const sent = realtime.send({
        type: 'message.send',
        conversation_id: conversationId,
        client_id: pending.client_id,
        content: pending.content,
        ...(pending.reply_to_message_id ? { reply_to_message_id: pending.reply_to_message_id } : {}),
        ...(attachmentIds.length > 0 ? { attachment_ids: attachmentIds } : {}),
      })
      set((state) => ({
        outbox: {
          ...state.outbox,
          [conversationId]: (state.outbox[conversationId] || []).map((item) =>
            item.client_id === clientId
              ? { ...item, status: sent ? 'sending' : 'queued', error: undefined }
              : item,
          ),
        },
      }))
    },

    dismissPending: (conversationId, clientId) => {
      set((state) => ({
        outbox: {
          ...state.outbox,
          [conversationId]: (state.outbox[conversationId] || []).filter((item) => item.client_id !== clientId),
        },
      }))
    },

    sendTyping: (conversationId, start) => {
      realtime.send({ type: start ? 'typing.start' : 'typing.stop', conversation_id: conversationId })
    },

    setConnectionStatus: (status) => {
      set((state) => {
        const outbox = status === 'connected'
          ? state.outbox
          : Object.fromEntries(Object.entries(state.outbox).map(([id, pending]) => [
              id,
              pending.map((item) => item.status === 'sending' ? { ...item, status: 'queued' as const } : item),
            ]))
        return { connectionStatus: status, outbox }
      })
    },

    flushOutbox: () => {
      Object.values(get().outbox).flat().forEach((pending) => {
        if (pending.status !== 'failed') get().retryPending(pending.conversation_id, pending.client_id)
      })
      void get().fetchConversations()
    },

    handleServerEvent: (event) => {
      switch (event.type) {
        case 'message.ack': {
          set((state) => ({
            outbox: {
              ...state.outbox,
              [event.message.conversation_id]: (state.outbox[event.message.conversation_id] || [])
                .filter((item) => item.client_id !== event.client_id),
            },
          }))
          receiveMessage(event.message, false)
          break
        }
        case 'message.new':
          receiveMessage(event.message, true)
          break
        case 'message.updated':
          set((state) => {
            const updatedMessages = mergeMessages(
              state.messages[event.message.conversation_id],
              event.message,
            )
            return {
              messages: {
                ...state.messages,
                [event.message.conversation_id]: updatedMessages,
              },
              conversations: syncLastMessage(
                state.conversations,
                event.message.conversation_id,
                updatedMessages,
              ),
            }
          })
          break
        case 'message.deleted':
          set((state) => {
            const updatedMessages = (state.messages[event.conversation_id] || []).map((message) =>
              message.id === event.message_id
                ? { ...message, content: '', deleted_at: event.deleted_at, reactions: [], attachments: [] }
                : message,
            )
            return {
              messages: {
                ...state.messages,
                [event.conversation_id]: updatedMessages,
              },
              conversations: syncLastMessage(
                state.conversations,
                event.conversation_id,
                updatedMessages,
              ),
            }
          })
          break
        case 'message.reactions':
          set((state) => ({
            messages: {
              ...state.messages,
              [event.conversation_id]: applyReactionList(
                state.messages[event.conversation_id] || [],
                event.message_id,
                event.reactions,
              ),
            },
          }))
          break
        case 'message.read': {
          const { receipt } = event
          readRequests.add(`${receipt.conversation_id}:${receipt.last_read_message_id}`)
          set((state) => ({
            receipts: {
              ...state.receipts,
              [receipt.conversation_id]: {
                ...state.receipts[receipt.conversation_id],
                [receipt.reader_id]: receipt,
              },
            },
            conversations: state.conversations.map((conversation) =>
              conversation.id === receipt.conversation_id && receipt.reader_id === useAuthStore.getState().user?.id
                ? { ...conversation, unread_count: 0 }
                : conversation,
            ),
          }))
          break
        }
        case 'presence.snapshot':
          set((state) => ({
            presence: {
              ...state.presence,
              ...Object.fromEntries(event.users.map((presence) => [presence.user_id, presence])),
            },
          }))
          break
        case 'presence.changed':
          set((state) => ({ presence: { ...state.presence, [event.presence.user_id]: event.presence } }))
          break
        case 'typing.start':
          setTyping(event.conversation_id, event.user_id, event.expires_at)
          break
        case 'typing.stop':
          setTyping(event.conversation_id, event.user_id, null)
          break
        case 'error':
          set({ realtimeError: event.message })
          if (event.client_id) {
            set((state) => {
              const entry = Object.entries(state.outbox).find(([, pending]) =>
                pending.some((item) => item.client_id === event.client_id),
              )
              if (!entry) return state
              const [conversationId, pending] = entry
              return {
                outbox: {
                  ...state.outbox,
                  [conversationId]: pending.map((item) =>
                    item.client_id === event.client_id
                      ? {
                          ...item,
                          status: event.retryable ? 'retryable' : 'failed',
                          error: event.message,
                        }
                      : item,
                  ),
                },
              }
            })
          }
          break
        case 'ready':
        case 'pong':
          set({ realtimeError: null })
          break
      }
    },

    editMessage: async (conversationId, messageId, content) => {
      const message = await chatApi.editMessage(conversationId, messageId, content)
      set((state) => {
        const updatedMessages = mergeMessages(state.messages[conversationId], message)
        return {
          messages: {
            ...state.messages,
            [conversationId]: updatedMessages,
          },
          conversations: syncLastMessage(state.conversations, conversationId, updatedMessages),
        }
      })
    },

    deleteMessage: async (conversationId, messageId) => {
      await chatApi.deleteMessage(conversationId, messageId)
      const deletedAt = new Date().toISOString()
      set((state) => {
        const updatedMessages = (state.messages[conversationId] || []).map((message) =>
          message.id === messageId
            ? { ...message, content: '', deleted_at: deletedAt, reactions: [], attachments: [] }
            : message,
        )
        return {
          messages: {
            ...state.messages,
            [conversationId]: updatedMessages,
          },
          conversations: syncLastMessage(state.conversations, conversationId, updatedMessages),
        }
      })
    },

    toggleReaction: async (conversationId, messageId, emoji) => {
      const ownId = useAuthStore.getState().user?.id
      if (!ownId) return
      const existing = (get().messages[conversationId] || []).find((m) => m.id === messageId)
      const hasReacted = Boolean(
        existing?.reactions?.some((r) => r.emoji === emoji && r.user_ids.includes(ownId)),
      )
      const result = hasReacted
        ? await chatApi.removeReaction(conversationId, messageId, emoji)
        : await chatApi.addReaction(conversationId, messageId, emoji)
      set((state) => ({
        messages: {
          ...state.messages,
          [conversationId]: applyReactionList(state.messages[conversationId] || [], messageId, result.reactions),
        },
      }))
    },

    forwardMessage: async (conversationId, messageId, targetConversationId) => {
      const forwarded = await chatApi.forwardMessage(conversationId, messageId, targetConversationId)
      receiveMessage(forwarded, false)
      return forwarded
    },

    setHighlightedMessage: (messageId) => {
      if (highlightTimer) clearTimeout(highlightTimer)
      highlightTimer = null
      set({ highlightedMessageId: messageId })
      if (messageId) {
        highlightTimer = setTimeout(() => {
          highlightTimer = null
          set({ highlightedMessageId: null })
        }, 2500)
      }
    },

    markRead: async (conversationId) => {
      const ownId = useAuthStore.getState().user?.id
      const latest = [...(get().messages[conversationId] || [])]
        .reverse()
        .find((message) => !message.deleted_at && message.sender_id !== ownId)
      if (!latest) return
      const requestKey = `${conversationId}:${latest.id}`
      if (readRequests.has(requestKey)) return
      readRequests.add(requestKey)
      set((state) => ({
        conversations: state.conversations.map((conversation) =>
          conversation.id === conversationId ? { ...conversation, unread_count: 0 } : conversation,
        ),
      }))
      const sent = realtime.send({
        type: 'message.read',
        conversation_id: conversationId,
        message_id: latest.id,
      })
      if (sent) return
      try {
        const receipt = await chatApi.markRead(conversationId, latest.id)
        get().handleServerEvent({ type: 'message.read', receipt })
      } catch {
        readRequests.delete(requestKey)
      }
    },

    reset: () => {
      typingTimers.forEach(clearTimeout)
      typingTimers.clear()
      readRequests.clear()
      if (highlightTimer) clearTimeout(highlightTimer)
      highlightTimer = null
      set({ ...initialState })
    },
  }
})
