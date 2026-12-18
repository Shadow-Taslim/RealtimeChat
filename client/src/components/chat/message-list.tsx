import { Fragment, useEffect, useMemo, useRef } from 'react'
import { ArrowDown, LoaderCircle, MessageSquareText, Paperclip, RotateCcw, X } from 'lucide-react'
import { MessageItem } from '@/components/chat/message-item'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { formatDay } from '@/lib/format'
import { useAuthStore } from '@/stores/auth-store'
import { useChatStore } from '@/stores/chat-store'
import type { ConversationMessage } from '@/types/chat'

interface MessageListProps {
  conversationId: string
  onEdit: (message: ConversationMessage) => void
  onDelete: (message: ConversationMessage) => void
  onReply: (message: ConversationMessage) => void
  onForward: (message: ConversationMessage) => void
}

export function MessageList({ conversationId, onEdit, onDelete, onReply, onForward }: MessageListProps) {
  const ownId = useAuthStore((state) => state.user?.id || '')
  const {
    messages,
    history,
    outbox,
    receipts,
    delivery,
    highlightedMessageId,
    loadHistory,
    retryPending,
    dismissPending,
    toggleReaction,
    setHighlightedMessage,
  } = useChatStore()
  const items = useMemo(() => messages[conversationId] || [], [messages, conversationId])
  const pending = outbox[conversationId] || []
  const state = history[conversationId]
  const scrollRef = useRef<HTMLDivElement>(null)
  const previousLast = useRef<string | null>(null)
  const lastId = items.at(-1)?.id || null
  const lastPending = pending.at(-1)?.client_id || null

  useEffect(() => {
    if (previousLast.current !== lastId || lastPending) {
      scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: previousLast.current ? 'smooth' : 'auto' })
    }
    previousLast.current = lastId
  }, [lastId, lastPending])

  useEffect(() => {
    if (!highlightedMessageId || !scrollRef.current) return
    const target = scrollRef.current.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(highlightedMessageId)}"]`)
    if (target && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
  }, [highlightedMessageId, items.length])

  const jumpToMessage = (messageId: string) => {
    setHighlightedMessage(messageId)
  }

  const readThrough = useMemo(() => {
    const sequences = Object.values(receipts[conversationId] || {})
      .filter((receipt) => receipt.reader_id !== ownId)
      .map((receipt) => items.find((message) => message.id === receipt.last_read_message_id)?.sequence || 0)
    return Math.max(0, ...sequences)
  }, [receipts, conversationId, items, ownId])

  if (state?.loading && !state.loaded && items.length === 0) {
    return <div className="flex-1 space-y-5 overflow-hidden p-6" aria-label="Loading messages"><Skeleton className="ml-auto h-20 w-2/5" /><Skeleton className="h-16 w-3/5" /><Skeleton className="ml-auto h-24 w-1/2" /><Skeleton className="h-16 w-2/5" /></div>
  }

  return (
    <div ref={scrollRef} className="message-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain" aria-live="polite">
      {state?.hasMore && (
        <div className="sticky top-0 z-10 flex justify-center bg-background/90 py-3 backdrop-blur-sm">
          <Button variant="outline" size="sm" disabled={state.loading} onClick={() => void loadHistory(conversationId, true)}>
            {state.loading ? <LoaderCircle className="animate-spin" /> : <ArrowDown className="rotate-180" />}
            Load earlier messages
          </Button>
        </div>
      )}
      {state?.error && items.length === 0 ? (
        <div className="grid min-h-full place-items-center p-6 text-center">
          <div><p className="font-semibold">Could not load this conversation</p><p className="mt-2 text-sm text-muted-foreground">{state.error}</p><Button className="mt-4" variant="outline" onClick={() => void loadHistory(conversationId)}>Try again</Button></div>
        </div>
      ) : items.length === 0 && pending.length === 0 ? (
        <div className="grid min-h-full place-items-center p-6 text-center">
          <div className="max-w-xs"><MessageSquareText className="mx-auto size-7 text-muted-foreground" strokeWidth={1.4} /><p className="mt-4 font-semibold">No messages yet</p><p className="mt-2 text-sm leading-relaxed text-muted-foreground">Send a note below to get the conversation started.</p></div>
        </div>
      ) : (
        <ul className="mx-auto max-w-5xl py-4" aria-label="Message history">
          {items.map((message, index) => {
            const previous = items[index - 1]
            const newDay = !previous || new Date(previous.created_at).toDateString() !== new Date(message.created_at).toDateString()
            const next = items[index + 1]
            const showSender = !next || next.sender_id !== message.sender_id || new Date(next.created_at).getTime() - new Date(message.created_at).getTime() > 5 * 60_000
            return (
              <Fragment key={message.id}>
                {newDay && <li className="my-5 flex items-center gap-4 px-6" aria-label={formatDay(message.created_at)}><span className="h-px flex-1 bg-border" /><span className="font-mono text-[9px] tracking-[0.16em] text-muted-foreground uppercase">{formatDay(message.created_at)}</span><span className="h-px flex-1 bg-border" /></li>}
                <MessageItem
                  message={message}
                  own={message.sender_id === ownId}
                  ownId={ownId}
                  showSender={showSender}
                  delivery={delivery[message.id]}
                  read={message.sequence <= readThrough}
                  highlighted={highlightedMessageId === message.id}
                  onEdit={() => onEdit(message)}
                  onDelete={() => onDelete(message)}
                  onReply={() => onReply(message)}
                  onForward={() => onForward(message)}
                  onToggleReaction={(emoji) => void toggleReaction(conversationId, message.id, emoji)}
                  onJumpToMessage={jumpToMessage}
                />
              </Fragment>
            )
          })}
          {pending.map((message) => (
            <li key={message.client_id} className="flex justify-end px-4 py-1 sm:px-6">
              <div className="max-w-[min(78%,680px)]">
                <div className="message-bubble is-own is-pending rounded-br-sm px-3.5 py-2.5">
                  {message.reply_to && (
                    <div className="mb-2 rounded border-l-2 border-primary-foreground/70 bg-black/15 px-2.5 py-1 text-xs">
                      <span className="block font-mono text-[10px] font-semibold">{message.reply_to.sender_username}</span>
                      <span className="block truncate opacity-85">{message.reply_to.content || 'Attachment'}</span>
                    </div>
                  )}
                  {message.content && (
                    <p className="text-[15px] leading-relaxed break-words whitespace-pre-wrap">{message.content}</p>
                  )}
                  {message.attachments && message.attachments.length > 0 && (
                    <p className="mt-1 flex items-center gap-1 text-xs opacity-90">
                      <Paperclip className="size-3.5" />
                      {message.attachments.length} attachment{message.attachments.length === 1 ? '' : 's'}
                    </p>
                  )}
                  <div className="mt-1 flex items-center justify-end gap-2 font-mono text-[9px] text-primary-foreground/70">
                    {message.status === 'failed' || message.status === 'retryable' ? 'Not sent' : message.status === 'queued' ? 'Waiting to reconnect' : 'Sending…'}
                  </div>
                </div>
                {(message.status === 'failed' || message.status === 'retryable') && (
                  <div className="mt-1 flex items-center justify-end gap-1 text-xs text-destructive">
                    <span className="mr-1 max-w-64 truncate" title={message.error}>{message.error}</span>
                    {message.status === 'retryable' && <Button variant="ghost" size="sm" className="h-11 min-h-11 px-3" onClick={() => retryPending(conversationId, message.client_id)}><RotateCcw /> Retry</Button>}
                    <Button variant="ghost" size="icon" className="size-11 min-h-11" onClick={() => dismissPending(conversationId, message.client_id)} aria-label="Dismiss unsent message"><X /></Button>
                  </div>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
