import { useEffect, useRef, useState, type ChangeEvent, type FormEvent, type KeyboardEvent } from 'react'
import { CornerUpLeft, FileText, LoaderCircle, Paperclip, RotateCcw, SendHorizontal, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { ApiError, chatApi } from '@/lib/api'
import { formatFileSize } from '@/lib/format'
import { useChatStore } from '@/stores/chat-store'
import type { Attachment, ReplyPreview } from '@/types/chat'

const MAX_FILE_BYTES = 10 * 1024 * 1024
const MAX_FILES = 10
const BLOCKED_EXTENSIONS = new Set([
  '.html', '.htm', '.xhtml', '.svg', '.js', '.mjs', '.cjs', '.ts', '.jsx', '.tsx',
  '.exe', '.dll', '.bat', '.cmd', '.sh', '.bash', '.ps1', '.php', '.py', '.rb', '.pl',
  '.jar', '.msi', '.app', '.dmg', '.vbs', '.scr',
])

interface StagedAttachment {
  localId: string
  file: File
  previewUrl: string | null
  progress: number
  status: 'uploading' | 'uploaded' | 'error'
  error?: string
  attachment?: Attachment
  controller?: AbortController
}

interface MessageComposerProps {
  conversationId: string
  replyTo?: ReplyPreview | null
  onCancelReply?: () => void
}

function fileExtension(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot === -1 ? '' : name.slice(dot).toLowerCase()
}

export function MessageComposer({ conversationId, replyTo, onCancelReply }: MessageComposerProps) {
  const { sendMessage, sendTyping, connectionStatus } = useChatStore()
  const [value, setValue] = useState('')
  const [staged, setStaged] = useState<StagedAttachment[]>([])
  const [uploadError, setUploadError] = useState<string | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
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
    if (replyTo) textareaRef.current?.focus()
  }, [replyTo])

  useEffect(() => {
    lastTypingStart.current = 0
    return () => {
      if (stopTimer.current) clearTimeout(stopTimer.current)
      if (lastTypingStart.current > 0) sendTyping(conversationId, false)
    }
  }, [conversationId, sendTyping])

  useEffect(() => {
    return () => {
      staged.forEach((item) => {
        item.controller?.abort()
        if (item.previewUrl && typeof URL.revokeObjectURL === 'function') {
          URL.revokeObjectURL(item.previewUrl)
        }
      })
    }
    // Only clean up on conversation unmount/switch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId])

  const startUpload = async (localId: string, file: File) => {
    const controller = new AbortController()
    setStaged((current) =>
      current.map((item) =>
        item.localId === localId
          ? { ...item, status: 'uploading', progress: 0, error: undefined, controller }
          : item,
      ),
    )

    try {
      const uploaded = await chatApi.uploadAttachment(conversationId, file, {
        signal: controller.signal,
        onProgress: (percent) => {
          setStaged((current) =>
            current.map((item) => (item.localId === localId ? { ...item, progress: percent } : item)),
          )
        },
      })
      setStaged((current) =>
        current.map((item) =>
          item.localId === localId
            ? { ...item, status: 'uploaded', progress: 100, attachment: uploaded, controller: undefined }
            : item,
        ),
      )
    } catch (caught) {
      if (controller.signal.aborted) return
      const message = caught instanceof ApiError ? caught.message : `Failed to upload ${file.name}.`
      setStaged((current) =>
        current.map((item) =>
          item.localId === localId
            ? { ...item, status: 'error', error: message, controller: undefined }
            : item,
        ),
      )
    }
  }

  const handleFilesSelected = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files || [])
    event.target.value = ''
    if (files.length === 0) return
    setUploadError(null)

    const remainingSlots = MAX_FILES - staged.length
    if (remainingSlots <= 0) {
      setUploadError(`You can attach up to ${MAX_FILES} files per message.`)
      return
    }

    const accepted: StagedAttachment[] = []
    for (const file of files.slice(0, remainingSlots)) {
      const ext = fileExtension(file.name)
      if (BLOCKED_EXTENSIONS.has(ext)) {
        setUploadError(`File type "${ext}" is blocked for security reasons.`)
        continue
      }
      if (file.size === 0) {
        setUploadError(`"${file.name}" is empty and cannot be uploaded.`)
        continue
      }
      if (file.size > MAX_FILE_BYTES) {
        setUploadError(`"${file.name}" exceeds the 10 MB attachment limit.`)
        continue
      }
      const previewUrl =
        file.type.startsWith('image/') && typeof URL.createObjectURL === 'function'
          ? URL.createObjectURL(file)
          : null
      accepted.push({
        localId: crypto.randomUUID(),
        file,
        previewUrl,
        progress: 0,
        status: 'uploading',
      })
    }

    if (files.length > remainingSlots) {
      setUploadError(`Only the first ${remainingSlots} attachment${remainingSlots === 1 ? '' : 's'} were added (limit ${MAX_FILES}).`)
    }

    if (accepted.length > 0) {
      setStaged((current) => [...current, ...accepted])
      accepted.forEach((item) => {
        void startUpload(item.localId, item.file)
      })
    }
  }

  const removeStaged = (localId: string) => {
    setStaged((current) => {
      const target = current.find((item) => item.localId === localId)
      target?.controller?.abort()
      if (target?.previewUrl && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(target.previewUrl)
      }
      return current.filter((item) => item.localId !== localId)
    })
  }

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

  const uploadingCount = staged.filter((item) => item.status === 'uploading').length
  const failedCount = staged.filter((item) => item.status === 'error').length
  const readyAttachments = staged
    .filter((item): item is StagedAttachment & { attachment: Attachment } => item.status === 'uploaded' && Boolean(item.attachment))
    .map((item) => item.attachment)

  const canSend =
    uploadingCount === 0 &&
    failedCount === 0 &&
    value.trim().length <= 2000 &&
    (Boolean(value.trim()) || readyAttachments.length > 0)

  const submit = (event?: FormEvent) => {
    event?.preventDefault()
    if (!canSend) return
    if (
      sendMessage(conversationId, value, {
        replyTo: replyTo || undefined,
        attachments: readyAttachments,
      })
    ) {
      staged.forEach((item) => {
        if (item.previewUrl && typeof URL.revokeObjectURL === 'function') {
          URL.revokeObjectURL(item.previewUrl)
        }
      })
      setStaged([])
      setUploadError(null)
      changed('')
      sendTyping(conversationId, false)
      onCancelReply?.()
      textareaRef.current?.focus()
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Escape' && replyTo) {
      event.preventDefault()
      onCancelReply?.()
      return
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      submit()
    }
  }

  return (
    <div className="border-t bg-background px-3 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6 sm:pb-4">
      <div className="mx-auto max-w-5xl">
        {replyTo && (
          <div className="mb-2.5 flex items-center gap-3 rounded-md border-l-2 border-primary bg-secondary/70 px-3 py-2 text-xs" role="status">
            <CornerUpLeft className="size-4 shrink-0 text-primary" />
            <div className="min-w-0 flex-1">
              <p className="font-mono text-[10px] font-semibold text-primary">Replying to {replyTo.sender_username}</p>
              <p className="truncate text-muted-foreground">
                {replyTo.deleted_at
                  ? 'Original message deleted'
                  : replyTo.content || `${replyTo.attachment_count} attachment${replyTo.attachment_count === 1 ? '' : 's'}`}
              </p>
            </div>
            <Button type="button" variant="ghost" size="icon" className="size-8 shrink-0" onClick={onCancelReply} aria-label="Cancel reply">
              <X className="size-4" />
            </Button>
          </div>
        )}

        {uploadError && (
          <div className="form-alert mb-2.5 flex items-center justify-between gap-2 py-2" role="alert">
            <span>{uploadError}</span>
            <Button type="button" variant="ghost" size="icon" className="size-8 shrink-0" onClick={() => setUploadError(null)} aria-label="Dismiss upload error">
              <X className="size-4" />
            </Button>
          </div>
        )}

        {staged.length > 0 && (
          <div className="mb-2.5 flex flex-wrap gap-2" aria-label="Staged attachments">
            {staged.map((item) => (
              <div
                key={item.localId}
                className="flex max-w-72 items-center gap-2.5 rounded-md border bg-secondary/60 p-2 text-xs"
              >
                {item.previewUrl ? (
                  <img src={item.previewUrl} alt={item.file.name} className="size-10 shrink-0 rounded object-cover" />
                ) : (
                  <span className="grid size-10 shrink-0 place-items-center rounded bg-background">
                    <FileText className="size-4 text-muted-foreground" />
                  </span>
                )}
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium">{item.file.name}</p>
                  {item.status === 'uploading' ? (
                    <div className="mt-1 space-y-1">
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-border">
                        <div
                          className="h-full bg-primary transition-all duration-150"
                          style={{ width: `${item.progress}%` }}
                        />
                      </div>
                      <p className="font-mono text-[10px] text-muted-foreground">Uploading {item.progress}%</p>
                    </div>
                  ) : item.status === 'error' ? (
                    <p className="mt-0.5 truncate text-[11px] text-destructive" title={item.error}>
                      {item.error}
                    </p>
                  ) : (
                    <p className="font-mono text-[10px] text-muted-foreground">{formatFileSize(item.file.size)}</p>
                  )}
                </div>
                {item.status === 'error' && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-8 shrink-0"
                    onClick={() => void startUpload(item.localId, item.file)}
                    aria-label={`Retry ${item.file.name}`}
                    title="Retry upload"
                  >
                    <RotateCcw className="size-3.5" />
                  </Button>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-8 shrink-0"
                  onClick={() => removeStaged(item.localId)}
                  aria-label={`Remove ${item.file.name}`}
                >
                  <X className="size-3.5" />
                </Button>
              </div>
            ))}
          </div>
        )}

        <form onSubmit={submit} className="flex items-end gap-2">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept="image/png,image/jpeg,image/gif,image/webp,application/pdf,.txt,.md,.csv,.json"
            className="hidden"
            aria-label="Attach files"
            onChange={handleFilesSelected}
          />
          <Button
            type="button"
            variant="ghost"
            size="icon-lg"
            className="mb-5 shrink-0 rounded-lg"
            onClick={() => fileInputRef.current?.click()}
            disabled={staged.length >= MAX_FILES}
            aria-label="Attach file or image"
            title="Attach file or image"
          >
            {uploadingCount > 0 ? <LoaderCircle className="size-5 animate-spin" /> : <Paperclip className="size-5" />}
          </Button>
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
          <Button type="submit" size="icon-lg" className="mb-5 shrink-0 rounded-lg" disabled={!canSend} aria-label="Send message" title="Send message">
            <SendHorizontal className="size-5" />
          </Button>
        </form>
      </div>
    </div>
  )
}
