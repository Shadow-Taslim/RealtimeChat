import { useMemo, useState } from 'react'
import { Forward, LoaderCircle, Search } from 'lucide-react'
import { ChatAvatar } from '@/components/chat/chat-avatar'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { messagePreview } from '@/lib/format'
import { useAuthStore } from '@/stores/auth-store'
import { conversationPeer, conversationTitle, useChatStore } from '@/stores/chat-store'
import type { ConversationMessage } from '@/types/chat'

interface ForwardMessageDialogProps {
  message: ConversationMessage | null
  onOpenChange: (open: boolean) => void
  onForwarded?: (targetConversationId: string) => void
}

export function ForwardMessageDialog({ message, onOpenChange, onForwarded }: ForwardMessageDialogProps) {
  const ownId = useAuthStore((state) => state.user?.id || '')
  const { conversations, forwardMessage } = useChatStore()
  const [query, setQuery] = useState('')
  const [forwardingTo, setForwardingTo] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const filtered = useMemo(() => {
    const trimmed = query.trim().toLowerCase()
    if (!trimmed) return conversations
    return conversations.filter((conv) => conversationTitle(conv, ownId).toLowerCase().includes(trimmed))
  }, [conversations, ownId, query])

  const handleForward = async (targetConversationId: string) => {
    if (!message) return
    setForwardingTo(targetConversationId)
    setError(null)
    try {
      await forwardMessage(message.conversation_id, message.id, targetConversationId)
      setQuery('')
      onOpenChange(false)
      onForwarded?.(targetConversationId)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not forward this message.')
    } finally {
      setForwardingTo(null)
    }
  }

  return (
    <Dialog
      open={Boolean(message)}
      onOpenChange={(open) => {
        if (!open) {
          setQuery('')
          setError(null)
        }
        onOpenChange(open)
      }}
    >
      <DialogContent className="flex max-h-[min(640px,calc(100dvh-2rem))] flex-col overflow-hidden p-0">
        <DialogHeader className="border-b px-6 py-4 pr-14">
          <DialogTitle>Forward message</DialogTitle>
          <DialogDescription>Choose a conversation to share this message with.</DialogDescription>
        </DialogHeader>

        {message && (
          <div className="border-b bg-secondary/40 px-6 py-3 text-xs">
            <p className="font-mono text-[10px] font-semibold text-primary uppercase">
              From {message.sender_username}
            </p>
            <p className="mt-1 line-clamp-2 text-foreground">
              {messagePreview(message.content, message.deleted_at, message.attachments)}
            </p>
          </div>
        )}

        <div className="px-6 pt-4 pb-2">
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Filter conversations"
              aria-label="Filter target conversations"
              className="pl-10"
              autoFocus
            />
          </div>
        </div>

        <div className="min-h-40 flex-1 overflow-y-auto px-3 pb-4">
          {error && <div className="form-alert mx-3 mb-2" role="alert">{error}</div>}
          {filtered.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">No matching conversations found.</p>
          ) : (
            <ul className="space-y-1">
              {filtered.map((conv) => {
                const title = conversationTitle(conv, ownId)
                const peer = conversationPeer(conv, ownId)
                const isSending = forwardingTo === conv.id
                return (
                  <li key={conv.id}>
                    <button
                      type="button"
                      disabled={Boolean(forwardingTo)}
                      onClick={() => void handleForward(conv.id)}
                      className="flex min-h-14 w-full cursor-pointer items-center gap-3 rounded-md px-3 text-left transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50"
                    >
                      <ChatAvatar username={title} avatarUrl={conv.kind === 'direct' ? peer?.avatar_url : null} size="sm" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-semibold">{title}</span>
                        <span className="text-xs text-muted-foreground">
                          {conv.kind === 'group' ? `${conv.members.length} members` : 'Direct conversation'}
                        </span>
                      </span>
                      {isSending ? <LoaderCircle className="size-4 animate-spin" /> : <Forward className="size-4 text-muted-foreground" />}
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>

        <div className="flex justify-end border-t px-6 py-3">
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
