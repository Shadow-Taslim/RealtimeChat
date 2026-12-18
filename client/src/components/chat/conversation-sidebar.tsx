import { useEffect, useMemo, useState } from 'react'
import { LoaderCircle, MessageSquarePlus, Plus, Search, TextSearch, UsersRound, X } from 'lucide-react'
import { Link } from 'react-router'
import { Brand } from '@/components/chat/brand'
import { ChatAvatar } from '@/components/chat/chat-avatar'
import { ProfileMenu } from '@/components/chat/profile-menu'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { chatApi } from '@/lib/api'
import { formatConversationTime, messagePreview } from '@/lib/format'
import { useAuthStore } from '@/stores/auth-store'
import { conversationPeer, conversationTitle, useChatStore } from '@/stores/chat-store'
import type { Conversation } from '@/types/chat'

interface ConversationSidebarProps {
  selectedId?: string
  onSearch: () => void
  onSearchMessages: () => void
  onNew: () => void
}

export function ConversationSidebar({ selectedId, onSearch, onSearchMessages, onNew }: ConversationSidebarProps) {
  const userId = useAuthStore((state) => state.user?.id || '')
  const {
    conversations,
    conversationsLoading,
    conversationsError,
    conversationPage,
    conversationTotalPages,
    presence,
    fetchConversations,
  } = useChatStore()
  const [filter, setFilter] = useState('')
  const [remoteResults, setRemoteResults] = useState<Conversation[] | null>(null)
  const [remoteSearching, setRemoteSearching] = useState(false)

  useEffect(() => {
    const trimmed = filter.trim()
    if (!trimmed) return
    let cancelled = false
    const timer = setTimeout(async () => {
      try {
        const res = await chatApi.conversations(1, 100, trimmed)
        if (!cancelled) setRemoteResults(res.items)
      } catch {
        if (!cancelled) setRemoteResults(null)
      } finally {
        if (!cancelled) setRemoteSearching(false)
      }
    }, 220)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [filter])

  const updateFilter = (next: string) => {
    setFilter(next)
    if (next.trim()) {
      setRemoteSearching(true)
    } else {
      setRemoteResults(null)
      setRemoteSearching(false)
    }
  }

  const visible = useMemo(() => {
    const query = filter.trim().toLowerCase()
    if (!query) return conversations
    if (remoteResults) return remoteResults
    return conversations.filter((conversation) => {
      const title = conversationTitle(conversation, userId).toLowerCase()
      const members = conversation.members.map((m) => m.user.username.toLowerCase()).join(' ')
      const last = conversation.last_message?.content?.toLowerCase() || ''
      return title.includes(query) || members.includes(query) || last.includes(query)
    })
  }, [conversations, filter, remoteResults, userId])

  return (
    <aside className="flex min-h-0 flex-1 flex-col bg-sidebar-panel md:h-dvh" aria-label="Conversations">
      <div className="border-b px-5 py-4">
        <div className="flex items-center justify-between md:hidden">
          <Brand />
          <div className="flex items-center gap-1">
            <Button variant="ghost" size="icon" onClick={onSearchMessages} aria-label="Search messages" title="Search messages">
              <TextSearch />
            </Button>
            <ProfileMenu />
          </div>
        </div>
        <div className="mt-5 flex items-center justify-between md:mt-2">
          <div>
            <p className="section-label">Your inbox</p>
            <h1 className="mt-1 text-2xl font-semibold tracking-[-0.04em]">Messages</h1>
          </div>
          <Button variant="default" size="icon" onClick={onNew} aria-label="New conversation" title="New conversation">
            <Plus />
          </Button>
        </div>
        <button type="button" onClick={onSearch} className="mt-5 flex min-h-11 w-full items-center gap-3 rounded-md border bg-background px-3 text-left text-sm text-muted-foreground transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
          <Search className="size-4" />
          Find people or start a chat
          <kbd className="ml-auto hidden rounded border px-1.5 py-0.5 font-mono text-[10px] sm:inline">/</kbd>
        </button>
        <div className="mt-3 flex items-center gap-1">
          <div className="relative flex-1">
            <label htmlFor="conversation-filter" className="sr-only">Filter conversations</label>
            <Input
              id="conversation-filter"
              value={filter}
              onChange={(event) => updateFilter(event.target.value)}
              placeholder="Search conversations"
              className="border-0 bg-transparent px-0 pr-8 shadow-none focus-visible:ring-0"
            />
            {filter && (
              <button
                type="button"
                onClick={() => updateFilter('')}
                className="absolute top-1/2 right-0 grid size-8 -translate-y-1/2 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                aria-label="Clear conversation search"
              >
                {remoteSearching ? <LoaderCircle className="size-3.5 animate-spin" /> : <X className="size-3.5" />}
              </button>
            )}
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="hidden shrink-0 gap-1.5 text-xs text-muted-foreground md:inline-flex"
            onClick={onSearchMessages}
            title="Search messages (Ctrl+K)"
          >
            <TextSearch className="size-3.5" />
            Messages
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 py-2" aria-live="polite">
        {conversationsLoading && conversations.length === 0 ? (
          <div className="space-y-2 p-2" aria-label="Loading conversations">
            {[0, 1, 2, 3, 4].map((item) => <ConversationSkeleton key={item} />)}
          </div>
        ) : conversationsError && conversations.length === 0 ? (
          <div className="grid h-full place-items-center p-6 text-center">
            <div>
              <p className="font-medium">Could not load conversations</p>
              <p className="mt-2 text-sm text-muted-foreground">{conversationsError}</p>
              <Button variant="outline" className="mt-4" onClick={() => void fetchConversations()}>Try again</Button>
            </div>
          </div>
        ) : visible.length === 0 ? (
          <div className="grid h-full min-h-72 place-items-center p-6 text-center">
            <div className="max-w-64">
              <span className="mx-auto grid size-12 place-items-center rounded-full border border-dashed"><MessageSquarePlus className="size-5 text-muted-foreground" /></span>
              <p className="mt-4 font-semibold">{filter ? 'No matching conversations' : 'Start your first conversation'}</p>
              <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{filter ? 'Try another name or clear the search.' : 'Find someone you know and send a message.'}</p>
              {!filter && <Button className="mt-5" onClick={onSearch}><Search /> Find people</Button>}
            </div>
          </div>
        ) : (
          <ul className="space-y-1">
            {visible.map((conversation) => {
              const title = conversationTitle(conversation, userId)
              const peer = conversationPeer(conversation, userId)
              const online = peer ? presence[peer.id]?.online : undefined
              const preview = conversation.last_message
                ? `${conversation.last_message.sender_id === userId ? 'You: ' : ''}${messagePreview(conversation.last_message.content, conversation.last_message.deleted_at, conversation.last_message.attachments)}`
                : conversation.kind === 'group' ? `${conversation.members.length} members` : 'No messages yet'
              return (
                <li key={conversation.id}>
                  <Link
                    to={`/c/${conversation.id}`}
                    className={`conversation-row group ${selectedId === conversation.id ? 'is-selected' : ''}`}
                    aria-current={selectedId === conversation.id ? 'page' : undefined}
                  >
                    <ChatAvatar
                      username={title}
                      avatarUrl={conversation.kind === 'direct' ? peer?.avatar_url : null}
                      online={conversation.kind === 'direct' ? online : undefined}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-baseline gap-2">
                        <span className="truncate text-sm font-semibold">{title}</span>
                        {conversation.last_message && <span className="ml-auto shrink-0 font-mono text-[9px] text-muted-foreground">{formatConversationTime(conversation.last_message.created_at)}</span>}
                      </span>
                      <span className="mt-1 flex items-center gap-2">
                        <span className="truncate text-xs text-muted-foreground">{preview}</span>
                        {conversation.unread_count > 0 && <span className="ml-auto grid min-w-5 place-items-center rounded-full bg-primary px-1.5 py-0.5 font-mono text-[9px] font-bold text-primary-foreground">{conversation.unread_count > 99 ? '99+' : conversation.unread_count}</span>}
                      </span>
                    </span>
                  </Link>
                </li>
              )
            })}
          </ul>
        )}
        {conversationPage < conversationTotalPages && !filter.trim() && (
          <Button variant="ghost" className="mt-2 w-full" disabled={conversationsLoading} onClick={() => void fetchConversations(conversationPage + 1, true)}>
            {conversationsLoading ? <LoaderCircle className="animate-spin" /> : <UsersRound />}
            Load more conversations
          </Button>
        )}
      </div>
    </aside>
  )
}

function ConversationSkeleton() {
  return (
    <div className="flex items-center gap-3 p-3">
      <Skeleton className="size-11 rounded-full" />
      <div className="flex-1 space-y-2"><Skeleton className="h-3 w-2/5" /><Skeleton className="h-3 w-4/5" /></div>
    </div>
  )
}
