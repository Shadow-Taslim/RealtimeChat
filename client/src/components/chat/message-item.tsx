import { Check, CheckCheck, MoreHorizontal, Pencil, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { formatTime } from '@/lib/format'
import { cn } from '@/lib/utils'
import type { ConversationMessage } from '@/types/chat'

interface MessageItemProps {
  message: ConversationMessage
  own: boolean
  showSender: boolean
  delivery?: 'sent' | 'delivered'
  read: boolean
  onEdit: () => void
  onDelete: () => void
}

export function MessageItem({ message, own, showSender, delivery, read, onEdit, onDelete }: MessageItemProps) {
  const deleted = Boolean(message.deleted_at)
  return (
    <li className={cn('message-line group flex gap-2 px-4 py-1 sm:px-6', own ? 'justify-end' : 'justify-start')} data-message-id={message.id}>
      <div className={cn('flex max-w-[min(78%,680px)] items-end gap-1', own && 'flex-row-reverse')}>
        <div className={cn('message-bubble min-w-0 px-3.5 py-2.5', own ? 'is-own rounded-br-sm' : 'is-peer rounded-bl-sm')}>
          {showSender && !own && <p className="mb-1 font-mono text-[10px] font-semibold tracking-wide text-primary">{message.sender_username}</p>}
          <p className={cn('text-[15px] leading-relaxed break-words whitespace-pre-wrap', deleted && 'opacity-60 italic')}>
            {deleted ? 'Message deleted' : message.content}
          </p>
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
        {own && !deleted && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" className="size-11 min-h-11 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 max-md:opacity-100" aria-label="Message actions">
                <MoreHorizontal className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem className="min-h-11 cursor-pointer" onSelect={onEdit}><Pencil /> Edit message</DropdownMenuItem>
              <DropdownMenuItem className="min-h-11 cursor-pointer" variant="destructive" onSelect={onDelete}><Trash2 /> Delete message</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
    </li>
  )
}
