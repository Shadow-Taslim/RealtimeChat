import { useEffect, useState, type MouseEvent } from 'react'
import { Check, CheckCheck, Copy, CornerUpLeft, Forward, MoreHorizontal, Pencil, SmilePlus, Trash2 } from 'lucide-react'
import { AttachmentPreviewList } from '@/components/chat/attachment-preview'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { formatTime } from '@/lib/format'
import { cn } from '@/lib/utils'
import type { ConversationMessage } from '@/types/chat'

const QUICK_REACTIONS = ['👍', '❤️', '😂', '😮', '🎉', '🙏']

interface MessageItemProps {
  message: ConversationMessage
  own: boolean
  ownId: string
  showSender: boolean
  delivery?: 'sent' | 'delivered'
  read: boolean
  highlighted?: boolean
  onEdit: () => void
  onDelete: () => void
  onReply: () => void
  onForward: () => void
  onToggleReaction: (emoji: string) => void
  onJumpToMessage?: (messageId: string) => void
}

export function MessageItem({
  message,
  own,
  ownId,
  showSender,
  delivery,
  read,
  highlighted,
  onEdit,
  onDelete,
  onReply,
  onForward,
  onToggleReaction,
  onJumpToMessage,
}: MessageItemProps) {
  const deleted = Boolean(message.deleted_at)
  const [contextPos, setContextPos] = useState<{ x: number; y: number } | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)

  useEffect(() => {
    if (!contextPos) return
    const close = () => setContextPos(null)
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setContextPos(null)
    }
    window.addEventListener('click', close)
    window.addEventListener('keydown', onKey)
    window.addEventListener('scroll', close, true)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('scroll', close, true)
    }
  }, [contextPos])

  const handleContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    if (deleted) return
    event.preventDefault()
    const x = Math.min(event.clientX, window.innerWidth - 220)
    const y = Math.min(event.clientY, window.innerHeight - 280)
    setContextPos({ x: Math.max(8, x), y: Math.max(8, y) })
  }

  const copyContent = async () => {
    if (!message.content || !navigator.clipboard) return
    await navigator.clipboard.writeText(message.content).catch(() => {})
  }

  const reactions = message.reactions || []
  const attachments = message.attachments || []

  return (
    <li
      className={cn(
        'message-line group relative flex gap-2 px-4 py-1 transition-colors duration-300 sm:px-6',
        own ? 'justify-end' : 'justify-start',
        highlighted && 'bg-primary/10',
      )}
      data-message-id={message.id}
    >
      <div className={cn('flex max-w-[min(80%,680px)] items-end gap-1', own && 'flex-row-reverse')}>
        <div
          onContextMenu={handleContextMenu}
          className={cn(
            'message-bubble min-w-0 px-3.5 py-2.5',
            own ? 'is-own rounded-br-sm' : 'is-peer rounded-bl-sm',
            highlighted && 'ring-2 ring-primary ring-offset-2 ring-offset-background',
          )}
        >
          {showSender && !own && (
            <p className="mb-1 font-mono text-[10px] font-semibold tracking-wide text-primary">
              {message.sender_username}
            </p>
          )}

          {!deleted && message.forwarded_from && (
            <p
              className={cn(
                'mb-1.5 flex items-center gap-1 font-mono text-[10px] italic',
                own ? 'text-primary-foreground/80' : 'text-muted-foreground',
              )}
            >
              <Forward className="size-3 shrink-0" />
              Forwarded from {message.forwarded_from.sender_username}
            </p>
          )}

          {!deleted && message.reply_to && (
            <button
              type="button"
              onClick={() => message.reply_to && onJumpToMessage?.(message.reply_to.id)}
              className={cn(
                'mb-2 block w-full cursor-pointer rounded border-l-2 px-2.5 py-1.5 text-left text-xs transition-colors',
                own
                  ? 'border-primary-foreground/70 bg-black/15 text-primary-foreground hover:bg-black/25'
                  : 'border-primary bg-background/70 text-foreground hover:bg-background',
              )}
            >
              <span className="block font-mono text-[10px] font-semibold">
                {message.reply_to.sender_username}
              </span>
              <span className="mt-0.5 block truncate opacity-85">
                {message.reply_to.deleted_at
                  ? 'Original message deleted'
                  : message.reply_to.content || `${message.reply_to.attachment_count} attachment${message.reply_to.attachment_count === 1 ? '' : 's'}`}
              </span>
            </button>
          )}

          {(deleted || message.content) && (
            <p className={cn('text-[15px] leading-relaxed break-words whitespace-pre-wrap', deleted && 'opacity-60 italic')}>
              {deleted ? 'Message deleted' : message.content}
            </p>
          )}

          {!deleted && <AttachmentPreviewList attachments={attachments} own={own} />}

          {!deleted && reactions.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1" aria-label="Message reactions">
              {reactions.map((reaction) => {
                const mine = reaction.user_ids.includes(ownId)
                return (
                  <button
                    key={reaction.emoji}
                    type="button"
                    onClick={() => onToggleReaction(reaction.emoji)}
                    aria-pressed={mine}
                    aria-label={`${reaction.emoji} ${reaction.count} reaction${reaction.count === 1 ? '' : 's'}`}
                    className={cn(
                      'inline-flex min-h-7 cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                      own
                        ? mine
                          ? 'border-primary-foreground/70 bg-primary-foreground/20 text-primary-foreground'
                          : 'border-primary-foreground/30 bg-black/10 text-primary-foreground/90 hover:bg-black/20'
                        : mine
                          ? 'border-primary/50 bg-primary/15 text-foreground'
                          : 'border-border bg-background/70 text-foreground hover:bg-accent',
                    )}
                  >
                    <span>{reaction.emoji}</span>
                    <span className="font-mono text-[10px] font-semibold">{reaction.count}</span>
                  </button>
                )
              })}
            </div>
          )}

          <div className={cn('mt-1 flex items-center justify-end gap-1.5 font-mono text-[9px]', own ? 'text-primary-foreground/70' : 'text-muted-foreground')}>
            {message.edited_at && !deleted && <span>edited</span>}
            <time dateTime={message.created_at}>{formatTime(message.created_at)}</time>
            {own && !deleted && (
              <span className="inline-flex items-center gap-1" aria-label={read ? 'Read' : delivery === 'delivered' ? 'Delivered' : 'Sent'} title={read ? 'Read' : delivery === 'delivered' ? 'Delivered' : 'Sent'}>
                {delivery === 'delivered' || read ? <CheckCheck className={cn('size-3.5', read && 'text-read')} /> : <Check className="size-3.5" />}
                <span className="sr-only">{read ? 'Read' : delivery === 'delivered' ? 'Delivered' : 'Sent'}</span>
              </span>
            )}
          </div>
        </div>

        {!deleted && (
          <div className="flex shrink-0 items-center opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 focus-within:opacity-100 max-md:opacity-100">
            <DropdownMenu open={pickerOpen} onOpenChange={setPickerOpen}>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" className="size-9 min-h-9" aria-label="Add reaction" title="Add reaction">
                  <SmilePlus className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align={own ? 'end' : 'start'} className="flex min-w-0 gap-1 p-1.5">
                {QUICK_REACTIONS.map((emoji) => (
                  <button
                    key={emoji}
                    type="button"
                    onClick={() => {
                      onToggleReaction(emoji)
                      setPickerOpen(false)
                    }}
                    className="grid size-9 cursor-pointer place-items-center rounded-md text-base transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    aria-label={`React with ${emoji}`}
                  >
                    {emoji}
                  </button>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" className="size-9 min-h-9" aria-label="Message actions" title="Message actions">
                  <MoreHorizontal className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align={own ? 'end' : 'start'}>
                <DropdownMenuItem className="min-h-10 cursor-pointer" onSelect={onReply}>
                  <CornerUpLeft /> Reply
                </DropdownMenuItem>
                <DropdownMenuItem className="min-h-10 cursor-pointer" onSelect={onForward}>
                  <Forward /> Forward
                </DropdownMenuItem>
                {message.content && (
                  <DropdownMenuItem className="min-h-10 cursor-pointer" onSelect={() => void copyContent()}>
                    <Copy /> Copy text
                  </DropdownMenuItem>
                )}
                {own && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem className="min-h-10 cursor-pointer" onSelect={onEdit}>
                      <Pencil /> Edit message
                    </DropdownMenuItem>
                    <DropdownMenuItem className="min-h-10 cursor-pointer" variant="destructive" onSelect={onDelete}>
                      <Trash2 /> Delete message
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
      </div>

      {contextPos && !deleted && (
        <div
          role="menu"
          aria-label="Message context menu"
          style={{ left: contextPos.x, top: contextPos.y }}
          onClick={(event) => event.stopPropagation()}
          className="fixed z-50 w-52 rounded-md border bg-popover p-1.5 text-popover-foreground shadow-lg"
        >
          <div className="mb-1 flex items-center justify-between gap-0.5 border-b pb-1.5">
            {QUICK_REACTIONS.map((emoji) => (
              <button
                key={emoji}
                type="button"
                onClick={() => {
                  onToggleReaction(emoji)
                  setContextPos(null)
                }}
                className="grid size-7 cursor-pointer place-items-center rounded text-sm hover:bg-accent"
                aria-label={`React with ${emoji}`}
              >
                {emoji}
              </button>
            ))}
          </div>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setContextPos(null)
              onReply()
            }}
            className="flex min-h-9 w-full cursor-pointer items-center gap-2 rounded-sm px-2.5 text-sm hover:bg-accent"
          >
            <CornerUpLeft className="size-4 text-muted-foreground" /> Reply
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setContextPos(null)
              onForward()
            }}
            className="flex min-h-9 w-full cursor-pointer items-center gap-2 rounded-sm px-2.5 text-sm hover:bg-accent"
          >
            <Forward className="size-4 text-muted-foreground" /> Forward
          </button>
          {message.content && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setContextPos(null)
                void copyContent()
              }}
              className="flex min-h-9 w-full cursor-pointer items-center gap-2 rounded-sm px-2.5 text-sm hover:bg-accent"
            >
              <Copy className="size-4 text-muted-foreground" /> Copy text
            </button>
          )}
          {own && (
            <>
              <div className="my-1 h-px bg-border" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setContextPos(null)
                  onEdit()
                }}
                className="flex min-h-9 w-full cursor-pointer items-center gap-2 rounded-sm px-2.5 text-sm hover:bg-accent"
              >
                <Pencil className="size-4 text-muted-foreground" /> Edit message
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setContextPos(null)
                  onDelete()
                }}
                className="flex min-h-9 w-full cursor-pointer items-center gap-2 rounded-sm px-2.5 text-sm text-destructive hover:bg-destructive/10"
              >
                <Trash2 className="size-4" /> Delete message
              </button>
            </>
          )}
        </div>
      )}
    </li>
  )
}
