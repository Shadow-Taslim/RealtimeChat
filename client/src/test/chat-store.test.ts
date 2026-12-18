import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, chatApi } from '@/lib/api'
import { realtime } from '@/lib/realtime'
import { useAuthStore } from '@/stores/auth-store'
import { useChatStore } from '@/stores/chat-store'
import { conversation, message, peer, user } from '@/test/factories'

describe('chat state and realtime events', () => {
  beforeEach(() => {
    useAuthStore.setState({ user, token: 'token', status: 'authenticated', error: null })
    useChatStore.getState().reset()
    vi.spyOn(chatApi, 'conversations').mockResolvedValue({ items: [], page: 1, per_page: 100, total: 0, total_pages: 0 })
  })

  afterEach(() => {
    useChatStore.getState().reset()
    vi.useRealTimers()
  })

  it('loads conversations and merges chronological history', async () => {
    const older = message({ id: 'older', sequence: 1, content: 'Earlier' })
    const newer = message({ id: 'newer', sequence: 2, content: 'Later' })
    vi.mocked(chatApi.conversations).mockResolvedValue({ items: [conversation], page: 1, per_page: 100, total: 1, total_pages: 1 })
    vi.spyOn(chatApi, 'history').mockResolvedValue({ items: [newer, older], next_cursor: '1', has_more: false })
    await useChatStore.getState().fetchConversations()
    await useChatStore.getState().loadHistory(conversation.id)
    const state = useChatStore.getState()
    expect(state.conversations[0].id).toBe(conversation.id)
    expect(state.messages[conversation.id].map((item) => item.content)).toEqual(['Earlier', 'Later'])
    expect(state.history[conversation.id].loaded).toBe(true)
  })

  it('exposes conversation loading failures and supports retry', async () => {
    const request = vi.spyOn(chatApi, 'conversation').mockRejectedValue(
      new ApiError('Conversation not found.', 404, 'conversation_not_found'),
    )
    await useChatStore.getState().loadConversation('missing')
    expect(useChatStore.getState().conversationErrors.missing).toBe('Conversation not found.')
    expect(useChatStore.getState().conversationLoading.missing).toBe(false)

    request.mockResolvedValue(conversation)
    await useChatStore.getState().loadConversation('missing')
    expect(useChatStore.getState().conversationErrors.missing).toBeNull()
    expect(useChatStore.getState().conversations[0].id).toBe(conversation.id)
  })

  it('queues while disconnected and replays the same client ID', () => {
    const transport = vi.spyOn(realtime, 'send').mockReturnValueOnce(false).mockReturnValue(true)
    expect(useChatStore.getState().sendMessage(conversation.id, '  Retry safely  ')).toBe(true)
    const queued = useChatStore.getState().outbox[conversation.id][0]
    expect(queued.status).toBe('queued')
    expect(queued.content).toBe('Retry safely')
    useChatStore.getState().flushOutbox()
    expect(useChatStore.getState().outbox[conversation.id][0].status).toBe('sending')
    const firstEvent = transport.mock.calls[0][0]
    const retryEvent = transport.mock.calls[1][0]
    expect(firstEvent).toMatchObject({ type: 'message.send', client_id: queued.client_id })
    expect(retryEvent).toMatchObject({ type: 'message.send', client_id: queued.client_id })
  })

  it('acknowledges sends, deduplicates delivery, and records read receipts', () => {
    vi.spyOn(realtime, 'send').mockReturnValue(true)
    useChatStore.setState({ conversations: [conversation] })
    useChatStore.getState().sendMessage(conversation.id, 'Hello Bob')
    const clientId = useChatStore.getState().outbox[conversation.id][0].client_id
    const sent = message({ id: 'own-message', sequence: 8, sender_id: user.id, sender_username: user.username, client_id: clientId, content: 'Hello Bob' })
    useChatStore.getState().handleServerEvent({ type: 'message.ack', client_id: clientId, message: sent })
    expect(useChatStore.getState().outbox[conversation.id]).toEqual([])
    useChatStore.getState().handleServerEvent({ type: 'message.new', message: sent })
    useChatStore.getState().handleServerEvent({ type: 'message.new', message: sent })
    expect(useChatStore.getState().messages[conversation.id]).toHaveLength(1)
    expect(useChatStore.getState().delivery[sent.id]).toBe('delivered')
    const receipt = { conversation_id: conversation.id, reader_id: peer.id, last_read_message_id: sent.id, last_read_at: new Date().toISOString() }
    useChatStore.getState().handleServerEvent({ type: 'message.read', receipt })
    expect(useChatStore.getState().receipts[conversation.id][peer.id]).toEqual(receipt)
  })

  it('increments unread only once for a new incoming message', () => {
    useChatStore.setState({ conversations: [conversation] })
    const incoming = message({ id: 'incoming', sequence: 4 })
    useChatStore.getState().handleServerEvent({ type: 'message.new', message: incoming })
    useChatStore.getState().handleServerEvent({ type: 'message.new', message: incoming })
    expect(useChatStore.getState().conversations[0].unread_count).toBe(1)
  })

  it('applies private presence and expires typing locally', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T12:00:00Z'))
    const presence = { user_id: peer.id, online: true, last_seen_at: new Date().toISOString() }
    useChatStore.getState().handleServerEvent({ type: 'presence.snapshot', users: [presence] })
    useChatStore.getState().handleServerEvent({ type: 'typing.start', conversation_id: conversation.id, user_id: peer.id, expires_at: new Date(Date.now() + 100).toISOString() })
    expect(useChatStore.getState().presence[peer.id].online).toBe(true)
    expect(useChatStore.getState().typing[conversation.id][peer.id]).toBeDefined()
    vi.advanceTimersByTime(150)
    expect(useChatStore.getState().typing[conversation.id][peer.id]).toBeUndefined()
  })

  it('syncs last_message on message update/delete and loads unknown conversations', async () => {
    const initial = message({ id: 'm1', sequence: 1, content: 'Initial' })
    useChatStore.setState({
      conversations: [{ ...conversation, last_message: initial }],
      messages: { [conversation.id]: [initial] },
    })

    useChatStore.getState().handleServerEvent({
      type: 'message.updated',
      message: { ...initial, content: 'Edited', edited_at: new Date().toISOString() },
    })
    expect(useChatStore.getState().conversations[0].last_message?.content).toBe('Edited')

    useChatStore.getState().handleServerEvent({
      type: 'message.deleted',
      conversation_id: conversation.id,
      message_id: initial.id,
      deleted_at: new Date().toISOString(),
    })
    expect(useChatStore.getState().conversations[0].last_message).toBeNull()

    const otherConversation = { ...conversation, id: 'conv-2' }
    const loadSpy = vi.spyOn(chatApi, 'conversation').mockResolvedValue(otherConversation)
    useChatStore.getState().handleServerEvent({
      type: 'message.new',
      message: message({ id: 'm-new', conversation_id: 'conv-2', sequence: 1 }),
    })
    expect(loadSpy).toHaveBeenCalledWith('conv-2')
  })

  it('adds and removes group members in store state', async () => {
    const group = {
      ...conversation,
      id: 'group-1',
      kind: 'group' as const,
      name: 'Core',
      members: [{ user: { id: user.id, username: user.username, created_at: user.created_at }, role: 'owner', joined_at: user.created_at }],
    }
    const updated = {
      ...group,
      members: [
        ...group.members,
        { user: peer, role: 'member', joined_at: peer.created_at },
      ],
    }
    useChatStore.setState({ conversations: [group] })
    vi.spyOn(chatApi, 'addMembers').mockResolvedValue(updated)
    vi.spyOn(chatApi, 'removeMember').mockResolvedValue(undefined)

    await useChatStore.getState().addMembers('group-1', [peer.id])
    expect(useChatStore.getState().conversations[0].members).toHaveLength(2)

    await useChatStore.getState().removeMember('group-1', peer.id)
    expect(useChatStore.getState().conversations[0].members).toHaveLength(1)
  })
})
