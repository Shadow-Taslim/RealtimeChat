import type { Attachment } from '@/types/chat'

export function initials(username: string): string {
  return username.replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase()
}

export function formatTime(value: string): string {
  return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(new Date(value))
}

export function formatConversationTime(value: string): string {
  const date = new Date(value)
  const now = new Date()
  const sameDay = date.toDateString() === now.toDateString()
  if (sameDay) return formatTime(value)
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  if (date.toDateString() === yesterday.toDateString()) return 'Yesterday'
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(date)
}

export function formatDay(value: string): string {
  const date = new Date(value)
  const today = new Date()
  if (date.toDateString() === today.toDateString()) return 'Today'
  const yesterday = new Date(today)
  yesterday.setDate(today.getDate() - 1)
  if (date.toDateString() === yesterday.toDateString()) return 'Yesterday'
  return new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric' }).format(date)
}

export function formatLastSeen(value: string): string {
  const date = new Date(value)
  const seconds = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000))
  if (seconds < 60) return 'Last seen just now'
  if (seconds < 3600) return `Last seen ${Math.floor(seconds / 60)}m ago`
  if (seconds < 86_400) return `Last seen ${Math.floor(seconds / 3600)}h ago`
  return `Last seen ${new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(date)}`
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function messagePreview(content: string, deletedAt: string | null, attachments?: Attachment[]): string {
  if (deletedAt) return 'Message deleted'
  if (content) return content
  if (attachments && attachments.length > 0) {
    if (attachments.length === 1) {
      return attachments[0].kind === 'image' ? `Image: ${attachments[0].filename}` : `File: ${attachments[0].filename}`
    }
    return `${attachments.length} attachments`
  }
  return ''
}
