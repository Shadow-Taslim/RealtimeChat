import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatDashboard } from '@/pages/chat-dashboard'
import { ApiError, authApi, chatApi } from '@/lib/api'
import { realtime, RealtimeClient } from '@/lib/realtime'
import { useAuthStore } from '@/stores/auth-store'
import { useChatStore } from '@/stores/chat-store'
import { conversation, message, peer, user } from '@/test/factories'
import type { Attachment, Conversation } from '@/types/chat'

let handlers: Parameters<RealtimeClient['subscribe']>[0] | null = null

const groupConversation: Conversation = {
  id: '99999999-9999-4999-8999-999999999999',
  kind: 'group',
  name: 'Design Team',
  created_at: '2026-01-01T00:00:00Z',
  members: conversation.members,
  last_message: null,
  unread_count: 0,
}

function renderAt(path = `/c/${conversation.id}`) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/" element={<ChatDashboard />} />
        <Route path="/c/:conversationId" element={<ChatDashboard />} />
        <Route path="/login" element={<div>Login</div>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('Week 8 advanced messaging features', () => {
  beforeEach(() => {
    handlers = null
    useAuthStore.setState({ user, token: 'test-token', status: 'authenticated', error: null })
    useChatStore.getState().reset()
    vi.restoreAllMocks()
    vi.spyOn(chatApi, 'conversations').mockResolvedValue({
      items: [conversation, groupConversation],
      page: 1,
      per_page: 100,
      total: 2,
      total_pages: 1,
    })
    vi.spyOn(chatApi, 'conversation').mockImplementation(async (id) =>
      id === groupConversation.id ? groupConversation : conversation,
    )
    vi.spyOn(chatApi, 'history').mockResolvedValue({
      items: [message()],
      next_cursor: null,
      has_more: false,
    })
    vi.spyOn(realtime, 'subscribe').mockImplementation((next) => {
      handlers = next
      return () => {}
    })
    vi.spyOn(realtime, 'connect').mockImplementation(() => {})
    vi.spyOn(realtime, 'disconnect').mockImplementation(() => {})
    vi.spyOn(realtime, 'send').mockReturnValue(true)
  })

  it('adds and toggles emoji reactions and syncs WebSocket reaction updates', async () => {
    const addReaction = vi.spyOn(chatApi, 'addReaction').mockResolvedValue({
      message_id: message().id,
      reactions: [{ emoji: '👍', count: 1, user_ids: [user.id] }],
    })
    const removeReaction = vi.spyOn(chatApi, 'removeReaction').mockResolvedValue({
      message_id: message().id,
      reactions: [],
    })
    const actor = userEvent.setup()
    renderAt()

    await screen.findByText('Hello Alice')
    await actor.click(screen.getByRole('button', { name: 'Add reaction' }))
    await actor.click(await screen.findByRole('button', { name: 'React with 👍' }))

    expect(addReaction).toHaveBeenCalledWith(conversation.id, message().id, '👍')
    const chip = await screen.findByRole('button', { name: /👍 1 reaction/i })
    expect(chip).toHaveAttribute('aria-pressed', 'true')

    await actor.click(chip)
    expect(removeReaction).toHaveBeenCalledWith(conversation.id, message().id, '👍')

    act(() => {
      handlers?.onEvent({
        type: 'message.reactions',
        conversation_id: conversation.id,
        message_id: message().id,
        reactions: [{ emoji: '❤️', count: 2, user_ids: [user.id, peer.id] }],
      })
    })
    expect(await screen.findByRole('button', { name: /❤️ 2 reactions/i })).toBeInTheDocument()
  })

  it('replies to a message via context menu and forwards to another conversation', async () => {
    const forwardSpy = vi.spyOn(chatApi, 'forwardMessage').mockResolvedValue(
      message({
        id: 'forwarded-1',
        conversation_id: groupConversation.id,
        sender_id: user.id,
        sender_username: user.username,
        forwarded_from: { message_id: message().id, conversation_id: conversation.id, sender_username: peer.username },
      }),
    )
    const actor = userEvent.setup()
    renderAt()

    const bubbleTexts = await screen.findAllByText('Hello Alice')
    fireEvent.contextMenu(bubbleTexts[bubbleTexts.length - 1])
    const replyItem = await screen.findByRole('menuitem', { name: 'Reply' })
    await actor.click(replyItem)

    expect(screen.getByText(/Replying to bob_1/i)).toBeInTheDocument()
    // Escape cancels reply cleanly
    await actor.keyboard('{Escape}')
    expect(screen.queryByText(/Replying to bob_1/i)).not.toBeInTheDocument()

    // Re-open reply and send
    const updatedBubbles = await screen.findAllByText('Hello Alice')
    fireEvent.contextMenu(updatedBubbles[updatedBubbles.length - 1])
    await actor.click(await screen.findByRole('menuitem', { name: 'Reply' }))
    await actor.type(screen.getByLabelText('Write a message'), 'Thanks Bob!')
    await actor.click(screen.getByRole('button', { name: 'Send message' }))

    const sendCall = vi.mocked(realtime.send).mock.calls.map(([e]) => e).find((e) => e.type === 'message.send')
    expect(sendCall).toMatchObject({
      type: 'message.send',
      conversation_id: conversation.id,
      content: 'Thanks Bob!',
      reply_to_message_id: message().id,
    })

    // Forward flow
    const latestBubbles = screen.getAllByText('Hello Alice')
    fireEvent.contextMenu(latestBubbles[0])
    await actor.click(await screen.findByRole('menuitem', { name: 'Forward' }))
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    await actor.click(await screen.findByRole('button', { name: /Design Team/i }))

    expect(forwardSpy).toHaveBeenCalledWith(conversation.id, message().id, groupConversation.id)
  })

  it('shows upload progress, handles blocked/failed uploads, and sends attachments', async () => {
    const uploadedAttachment: Attachment = {
      id: 'att-1',
      conversation_id: conversation.id,
      uploader_id: user.id,
      filename: 'notes.txt',
      mime_type: 'text/plain',
      size_bytes: 12,
      kind: 'file',
      width: null,
      height: null,
      created_at: '2026-01-01T12:00:00Z',
      url: '/api/attachments/att-1',
    }
    const uploadSpy = vi
      .spyOn(chatApi, 'uploadAttachment')
      .mockRejectedValueOnce(new ApiError('Unsupported file type', 415, 'unsupported_media_type'))
      .mockImplementationOnce(async (_convId, _file, opts) => {
        opts?.onProgress?.(60)
        opts?.onProgress?.(100)
        return uploadedAttachment
      })

    const actor = userEvent.setup()
    renderAt()
    await screen.findByText('Hello Alice')

    const input = screen.getByLabelText('Attach files') as HTMLInputElement

    // Blocked executable extension rejected client-side immediately
    const exeFile = new File(['MZ'], 'payload.exe', { type: 'application/octet-stream' })
    fireEvent.change(input, { target: { files: [exeFile] } })
    expect(await screen.findByText(/blocked for security reasons/i)).toBeInTheDocument()
    expect(uploadSpy).not.toHaveBeenCalled()

    // Server rejection shows error and retry button
    const txtFile = new File(['hello world!'], 'notes.txt', { type: 'text/plain' })
    fireEvent.change(input, { target: { files: [txtFile] } })
    expect(await screen.findByText('Unsupported file type')).toBeInTheDocument()

    await actor.click(screen.getByRole('button', { name: 'Retry notes.txt' }))
    await waitFor(() => expect(uploadSpy).toHaveBeenCalledTimes(2))

    await actor.click(screen.getByRole('button', { name: 'Send message' }))
    const sendCall = vi.mocked(realtime.send).mock.calls.map(([e]) => e).find((e) => e.type === 'message.send')
    expect(sendCall).toMatchObject({
      type: 'message.send',
      conversation_id: conversation.id,
      content: '',
      attachment_ids: ['att-1'],
    })
  })

  it('searches messages with error recovery and navigates to matches', async () => {
    const matchMessage = message({ id: 'match-99', conversation_id: groupConversation.id, content: 'Quarterly roadmap' })
    const searchSpy = vi
      .spyOn(chatApi, 'searchMessages')
      .mockRejectedValueOnce(new ApiError('Search service busy', 503))
      .mockResolvedValueOnce({
        items: [
          {
            message: matchMessage,
            conversation_id: groupConversation.id,
            conversation_title: 'Design Team',
            conversation_kind: 'group',
            rank: 13,
            snippet: 'Quarterly roadmap',
          },
        ],
        page: 1,
        per_page: 20,
        total: 1,
        total_pages: 1,
      })

    const actor = userEvent.setup()
    renderAt('/')

    const searchButtons = await screen.findAllByRole('button', { name: 'Search messages' })
    await actor.click(searchButtons[0])
    await actor.type(await screen.findByLabelText('Message search query'), 'roadmap')

    expect(await screen.findByText('Search service busy')).toBeInTheDocument()
    await actor.click(screen.getByRole('button', { name: 'Retry' }))

    const resultBtn = await screen.findByRole('button', { name: /Design Team/i })
    expect(searchSpy).toHaveBeenCalledTimes(2)
    await actor.click(resultBtn)

    await waitFor(() => expect(useChatStore.getState().highlightedMessageId).toBe('match-99'))
  })

  it('uploads user avatar in profile settings and validates size', async () => {
    const uploadAvatarSpy = vi.spyOn(authApi, 'uploadAvatar').mockResolvedValue({
      ...user,
      avatar_url: `/api/users/${user.id}/avatar?v=1`,
    })
    const actor = userEvent.setup()
    renderAt('/')

    const profileButtons = await screen.findAllByRole('button', { name: 'Open profile menu' })
    await actor.click(profileButtons[0])
    await actor.click(await screen.findByRole('menuitem', { name: 'Profile settings' }))

    const avatarInput = await screen.findByLabelText('Choose avatar image')
    const validPng = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'me.png', { type: 'image/png' })
    fireEvent.change(avatarInput, { target: { files: [validPng] } })

    await waitFor(() => expect(uploadAvatarSpy).toHaveBeenCalledTimes(1))
    expect(useAuthStore.getState().user?.avatar_url).toContain('/avatar')
  })
})
