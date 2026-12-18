import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { SendHorizontal } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { useChatStore } from '@/stores/chat-store'

export function MessageComposer({ conversationId }: { conversationId: string }) {
  const { sendMessage, sendTyping, connectionStatus } = useChatStore()
  const [value, setValue] = useState('')
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const lastTypingStart = useRef(0)
  const stopTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    const textarea = textareaRef.current
    if (textarea) {
      textarea.style.height = 'auto'
      textarea.style.height = `${Math.min(textarea.scrollHeight, 144)}px`
    }
  }, [value])

  useEffect(() => {
    lastTypingStart.current = 0
    return () => {
      if (stopTimer.current) clearTimeout(stopTimer.current)
      if (lastTypingStart.current > 0) sendTyping(conversationId, false)
    }
  }, [conversationId, sendTyping])

  const changed = (next: string) => {
    setValue(next)
    if (stopTimer.current) clearTimeout(stopTimer.current)
    if (next.trim()) {
      const now = Date.now()
      if (now - lastTypingStart.current > 3000) {
        sendTyping(conversationId, true)
        lastTypingStart.current = now
      }
      stopTimer.current = setTimeout(() => sendTyping(conversationId, false), 3000)
    } else {
      sendTyping(conversationId, false)
      lastTypingStart.current = 0
    }
  }

  const submit = (event?: FormEvent) => {
    event?.preventDefault()
    if (!value.trim() || value.trim().length > 2000) return
    if (sendMessage(conversationId, value)) {
      changed('')
      sendTyping(conversationId, false)
      textareaRef.current?.focus()
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      submit()
    }
  }

  return (
    <div className="border-t bg-background px-3 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6 sm:pb-4">
      <form onSubmit={submit} className="mx-auto flex max-w-5xl items-end gap-2">
        <div className="min-w-0 flex-1">
          <label htmlFor="message-composer" className="sr-only">Write a message</label>
          <Textarea
            ref={textareaRef}
            id="message-composer"
            value={value}
            onChange={(event) => changed(event.target.value)}
            onKeyDown={onKeyDown}
            maxLength={2000}
            rows={1}
            placeholder={connectionStatus === 'offline' ? 'Message will send when you reconnect…' : 'Write a message…'}
            className="composer max-h-36 min-h-12 resize-none overflow-y-auto rounded-lg px-4 py-3 text-base leading-relaxed md:text-[15px]"
            aria-describedby="composer-hint"
          />
          <div id="composer-hint" className="mt-1.5 flex justify-between px-1 font-mono text-[9px] tracking-wide text-muted-foreground">
            <span>Enter to send · Shift + Enter for a new line</span>
            {value.length > 1800 && <span className={value.length === 2000 ? 'text-destructive' : ''}>{value.length}/2000</span>}
          </div>
        </div>
        <Button type="submit" size="icon-lg" className="mb-5 shrink-0 rounded-lg" disabled={!value.trim() || value.trim().length > 2000} aria-label="Send message" title="Send message">
          <SendHorizontal className="size-5" />
        </Button>
      </form>
    </div>
  )
}
