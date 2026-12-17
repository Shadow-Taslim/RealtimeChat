import { useEffect, useMemo, useState } from 'react'
import { ArrowLeft, CircleAlert, LoaderCircle, UsersRound } from 'lucide-react'
import { Link } from 'react-router'
import { ChatAvatar } from '@/components/chat/chat-avatar'
import { MessageComposer } from '@/components/chat/message-composer'
import { MessageList } from '@/components/chat/message-list'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Textarea } from '@/components/ui/textarea'
import { formatLastSeen } from '@/lib/format'
import { useAuthStore } from '@/stores/auth-store'
import { conversationPeer, conversationTitle, useChatStore } from '@/stores/chat-store'
import type { ConversationMessage } from '@/types/chat'

export function ChatView({ conversationId }: { conversationId: string }) {
  const ownId = useAuthStore((state) => state.user?.id || '')
  const {
    conversations,
    conversationErrors,
    presence,
    typing,
    loadConversation,
    loadHistory,
    markRead,
    editMessage,
    deleteMessage,
  } = useChatStore()
  const lastMessageId = useChatStore((state) => state.messages[conversationId]?.at(-1)?.id)
  const conversation = conversations.find((item) => item.id === conversationId)
  const [editing, setEditing] = useState<ConversationMessage | null>(null)
  const [editContent, setEditContent] = useState('')
  const [deleting, setDeleting] = useState<ConversationMessage | null>(null)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [mutationError, setMutationError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    void loadConversation(conversationId)
    void loadHistory(conversationId)
  }, [conversationId, loadConversation, loadHistory])

  useEffect(() => {
    if (lastMessageId && document.visibilityState === 'visible') void markRead(conversationId)
  }, [conversationId, lastMessageId, markRead])

  useEffect(() => {
    const visible = () => {
      if (document.visibilityState === 'visible') void markRead(conversationId)
    }
    document.addEventListener('visibilitychange', visible)
    return () => document.removeEventListener('visibilitychange', visible)
  }, [conversationId, markRead])

  const typingNames = useMemo(() => {
    if (!conversation) return []
    return Object.keys(typing[conversationId] || {})
      .filter((id) => id !== ownId)
      .map((id) => conversation.members.find((member) => member.user.id === id)?.user.username)
      .filter((name): name is string => Boolean(name))
  }, [conversation, typing, conversationId, ownId])

  if (!conversation) {
    const conversationError = conversationErrors[conversationId]
    return (
      <section className="grid min-h-0 flex-1 place-items-center bg-background p-6" aria-label={conversationError ? 'Conversation unavailable' : 'Loading conversation'}>
        <div className="max-w-sm text-center">
          {conversationError ? (
            <>
              <CircleAlert className="mx-auto size-7 text-destructive" strokeWidth={1.5} />
              <h2 className="mt-4 text-lg font-semibold">Could not open this conversation</h2>
              <p className="mt-2 text-sm leading-relaxed text-muted-foreground" role="alert">{conversationError}</p>
              <Button className="mt-5" variant="outline" onClick={() => { void loadConversation(conversationId); void loadHistory(conversationId) }}>Try again</Button>
            </>
          ) : (
            <><LoaderCircle className="mx-auto size-6 animate-spin text-primary" /><p className="mt-3 text-sm text-muted-foreground">Opening conversation…</p></>
          )}
          <Link to="/" className="mt-4 inline-flex min-h-11 items-center text-sm text-primary hover:underline md:hidden">Back to conversations</Link>
        </div>
      </section>
    )
  }

  const title = conversationTitle(conversation, ownId)
  const peer = conversationPeer(conversation, ownId)
  const peerPresence = peer ? presence[peer.id] : undefined
  const subtitle = conversation.kind === 'group'
    ? `${conversation.members.length} members`
    : peerPresence?.online
      ? 'Online'
      : peerPresence
        ? formatLastSeen(peerPresence.last_seen_at)
        : 'Offline'

  const openEdit = (message: ConversationMessage) => {
    setMutationError(null)
    setEditContent(message.content)
    setEditing(message)
  }

  const saveEdit = async () => {
    if (!editing || !editContent.trim() || editContent.trim().length > 2000) return
    setSaving(true)
    setMutationError(null)
    try {
      await editMessage(conversationId, editing.id, editContent.trim())
      setEditing(null)
    } catch (error) {
      setMutationError(error instanceof Error ? error.message : 'Could not edit this message.')
    } finally {
      setSaving(false)
    }
  }

  const confirmDelete = async () => {
    if (!deleting) return
    setSaving(true)
    setMutationError(null)
    try {
      await deleteMessage(conversationId, deleting.id)
      setDeleting(null)
    } catch (error) {
      setMutationError(error instanceof Error ? error.message : 'Could not delete this message.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-background" aria-label={`Conversation with ${title}`}>
      <header className="flex min-h-[73px] shrink-0 items-center gap-3 border-b px-3 py-3 sm:px-5">
        <Link to="/" className="grid size-11 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:hidden" aria-label="Back to conversations"><ArrowLeft /></Link>
        <ChatAvatar username={title} online={conversation.kind === 'direct' ? peerPresence?.online : undefined} />
        <button type="button" onClick={() => setDetailsOpen(true)} className="min-w-0 flex-1 cursor-pointer rounded-md py-1 text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
          <span className="block truncate text-[15px] font-semibold">{title}</span>
          <span className="mt-0.5 block truncate text-xs text-muted-foreground">
            {typingNames.length > 0 ? <span className="text-primary">{typingNames.length === 1 ? `${typingNames[0]} is typing…` : `${typingNames.length} people are typing…`}</span> : subtitle}
          </span>
        </button>
        <Button variant="ghost" size="icon" onClick={() => setDetailsOpen(true)} aria-label="Conversation details" title="Conversation details"><UsersRound /></Button>
      </header>

      <MessageList conversationId={conversationId} onEdit={openEdit} onDelete={(message) => { setMutationError(null); setDeleting(message) }} />
      {typingNames.length > 0 && (
        <div className="flex h-7 items-center gap-2 px-6 text-xs text-muted-foreground" role="status">
          <span className="typing-dots" aria-hidden="true"><i /><i /><i /></span>
          {typingNames.join(', ')} {typingNames.length === 1 ? 'is' : 'are'} typing
        </div>
      )}
      <MessageComposer conversationId={conversationId} />

      <Dialog open={detailsOpen} onOpenChange={setDetailsOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{conversation.kind === 'group' ? 'Group conversation' : 'Direct conversation'} · Created {new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(conversation.created_at))}</DialogDescription>
          </DialogHeader>
          <div>
            <p className="section-label mb-3">Members · {conversation.members.length}</p>
            <ul className="max-h-80 space-y-1 overflow-y-auto">
              {conversation.members.map((member) => (
                <li key={member.user.id} className="flex min-h-14 items-center gap-3 rounded-md px-2 py-2">
                  <ChatAvatar username={member.user.username} size="sm" online={presence[member.user.id]?.online} />
                  <div className="min-w-0 flex-1"><p className="truncate text-sm font-semibold">{member.user.username}{member.user.id === ownId ? ' (you)' : ''}</p><p className="text-xs text-muted-foreground">{presence[member.user.id]?.online ? 'Online' : 'Offline'}</p></div>
                  {conversation.kind === 'group' && <span className="font-mono text-[9px] tracking-wider text-muted-foreground uppercase">{member.role}</span>}
                </li>
              ))}
            </ul>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(editing)} onOpenChange={(open) => !open && setEditing(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>Edit message</DialogTitle><DialogDescription>Your edit will be shared with everyone in this conversation.</DialogDescription></DialogHeader>
          {mutationError && <div className="form-alert" role="alert">{mutationError}</div>}
          <Textarea value={editContent} onChange={(event) => setEditContent(event.target.value)} maxLength={2000} rows={5} aria-label="Edited message" autoFocus />
          <DialogFooter><Button variant="outline" onClick={() => setEditing(null)}>Cancel</Button><Button disabled={saving || !editContent.trim() || editContent.trim().length > 2000} onClick={() => void saveEdit()}>{saving ? 'Saving…' : 'Save edit'}</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(deleting)} onOpenChange={(open) => !open && setDeleting(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>Delete this message?</DialogTitle><DialogDescription>The content will be removed for everyone. A deletion tombstone will remain in the history.</DialogDescription></DialogHeader>
          {mutationError && <div className="form-alert" role="alert">{mutationError}</div>}
          <DialogFooter><Button variant="outline" onClick={() => setDeleting(null)}>Cancel</Button><Button variant="destructive" disabled={saving} onClick={() => void confirmDelete()}>{saving ? 'Deleting…' : 'Delete message'}</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  )
}
