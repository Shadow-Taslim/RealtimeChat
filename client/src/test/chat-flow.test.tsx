import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatDashboard } from '@/pages/chat-dashboard'
import { ApiError, chatApi } from '@/lib/api'
import { realtime, RealtimeClient } from '@/lib/realtime'
import { useAuthStore } from '@/stores/auth-store'
import { useChatStore } from '@/stores/chat-store'
import { conversation, message, peer, user } from '@/test/factories'

let handlers: Parameters<RealtimeClient['subscribe']>[0] | null = null

function renderConversation() {
  return render(
    <MemoryRouter initialEntries={[`/c/${conversation.id}`]}>
      <Routes>
        <Route path="/c/:conversationId" element={<ChatDashboard />} />
        <Route path="/" element={<div>Conversation list</div>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('chat dashboard critical flows', () => {
  beforeEach(() => {
    handlers = null
    useAuthStore.setState({ user, token: 'test-token', status: 'authenticated', error: null })
    useChatStore.getState().reset()
    vi.spyOn(chatApi, 'conversations').mockResolvedValue({ items: [conversation], page: 1, per_page: 100, total: 1, total_pages: 1 })
    vi.spyOn(chatApi, 'conversation').mockResolvedValue(conversation)
    vi.spyOn(chatApi, 'history').mockResolvedValue({ items: [message()], next_cursor: null, has_more: false })
    vi.spyOn(realtime, 'subscribe').mockImplementation((next) => {
      handlers = next
      return () => {}
    })
    vi.spyOn(realtime, 'connect').mockImplementation(() => {})
    vi.spyOn(realtime, 'disconnect').mockImplementation(() => {})
  })

  it('loads history and sends, delivers, and marks a live message read', async () => {
    const transport = vi.spyOn(realtime, 'send').mockReturnValue(true)
    const actor = userEvent.setup()
    renderConversation()
    expect(await screen.findByText('Hello Alice')).toBeInTheDocument()
    expect(screen.getAllByText(peer.username).length).toBeGreaterThan(0)
    await actor.type(screen.getByLabelText('Write a message'), 'Live hello')
    await actor.click(screen.getByRole('button', { name: 'Send message' }))
    expect(screen.getByText('Live hello')).toBeInTheDocument()
    const send = transport.mock.calls.map(([event]) => event).find((event) => event.type === 'message.send')
    expect(send).toMatchObject({ type: 'message.send', conversation_id: conversation.id, content: 'Live hello' })
    if (!send || send.type !== 'message.send') throw new Error('Missing send event')
    const sent = message({ id: 'own-live', sequence: 2, sender_id: user.id, sender_username: user.username, client_id: send.client_id, content: 'Live hello' })
    act(() => {
      handlers?.onEvent({ type: 'message.ack', client_id: send.client_id, message: sent })
      handlers?.onEvent({ type: 'message.new', message: sent })
    })
    expect(await screen.findByLabelText('Delivered')).toBeInTheDocument()
    act(() => handlers?.onEvent({
      type: 'message.read',
      receipt: { conversation_id: conversation.id, reader_id: peer.id, last_read_message_id: sent.id, last_read_at: new Date().toISOString() },
    }))
    expect(await screen.findByLabelText('Read')).toBeInTheDocument()
  })

  it('renders live presence and typing from WebSocket events', async () => {
    vi.spyOn(realtime, 'send').mockReturnValue(true)
    renderConversation()
    await screen.findByText('Hello Alice')
    act(() => handlers?.onEvent({
      type: 'presence.snapshot',
      users: [{ user_id: peer.id, online: true, last_seen_at: new Date().toISOString() }],
    }))
    expect(await screen.findByText('Online')).toBeInTheDocument()
    act(() => handlers?.onEvent({
      type: 'typing.start',
      conversation_id: conversation.id,
      user_id: peer.id,
      expires_at: new Date(Date.now() + 6000).toISOString(),
    }))
    expect((await screen.findAllByText(/bob_1 is typing/)).length).toBeGreaterThan(0)
  })

  it('shows a retryable error when history cannot load', async () => {
    vi.mocked(chatApi.history).mockRejectedValue(new ApiError('Server unavailable'))
    vi.spyOn(realtime, 'send').mockReturnValue(false)
    renderConversation()
    expect(await screen.findByText('Could not load this conversation')).toBeInTheDocument()
    expect(screen.getByText('Server unavailable')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
  })

  it('searches users and opens a direct conversation', async () => {
    vi.spyOn(chatApi, 'searchUsers').mockResolvedValue({
      items: [peer],
      page: 1,
      per_page: 20,
      total: 1,
      total_pages: 1,
    })
    const createDirect = vi.spyOn(chatApi, 'createDirect').mockResolvedValue(conversation)
    const actor = userEvent.setup()
    render(
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<ChatDashboard />} />
          <Route path="/c/:conversationId" element={<ChatDashboard />} />
        </Routes>
      </MemoryRouter>,
    )
    await actor.click(await screen.findByRole('button', { name: 'Search users' }))
    await actor.type(await screen.findByLabelText('Find people'), 'bob')
    const peerResult = await screen.findByRole('button', { name: /bob_1/i })
    await actor.click(peerResult)
    expect(createDirect).toHaveBeenCalledWith(peer.id)
    expect(await screen.findByText('Hello Alice')).toBeInTheDocument()
  })
})
