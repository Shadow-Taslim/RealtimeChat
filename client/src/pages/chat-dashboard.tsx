import { useEffect, useRef, useState } from 'react'
import { MessageSquarePlus, RefreshCw, WifiOff, X } from 'lucide-react'
import { useParams } from 'react-router'
import { ChatView } from '@/components/chat/chat-view'
import { ConversationSidebar } from '@/components/chat/conversation-sidebar'
import { MessageSearchDialog } from '@/components/chat/message-search-dialog'
import { NavigationRail } from '@/components/chat/navigation-rail'
import { NewConversationDialog } from '@/components/chat/new-conversation-dialog'
import { Button } from '@/components/ui/button'
import { realtime } from '@/lib/realtime'
import { useAuthStore } from '@/stores/auth-store'
import { useChatStore } from '@/stores/chat-store'

export function ChatDashboard() {
  const { conversationId } = useParams()
  const token = useAuthStore((state) => state.token)
  const selectedRef = useRef(conversationId)
  useEffect(() => {
    selectedRef.current = conversationId
  }, [conversationId])
  const [dialogOpen, setDialogOpen] = useState(false)
  const [dialogTab, setDialogTab] = useState<'direct' | 'group'>('direct')
  const [messageSearchOpen, setMessageSearchOpen] = useState(false)
  const {
    connectionStatus,
    realtimeError,
    fetchConversations,
    handleServerEvent,
    setConnectionStatus,
    flushOutbox,
    loadHistory,
    reset,
  } = useChatStore()

  const openDialog = (tab: 'direct' | 'group') => {
    setDialogTab(tab)
    setDialogOpen(true)
  }

  useEffect(() => {
    void fetchConversations()
  }, [fetchConversations])

  useEffect(() => {
    if (!token) return
    const unsubscribe = realtime.subscribe({
      onEvent: handleServerEvent,
      onStatus: setConnectionStatus,
      onReady: () => {
        flushOutbox()
        if (selectedRef.current) void loadHistory(selectedRef.current)
      },
    })
    realtime.connect(token)
    return () => {
      unsubscribe()
      realtime.disconnect()
      reset()
    }
  }, [token, handleServerEvent, setConnectionStatus, flushOutbox, loadHistory, reset])

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const typing = target?.matches('input, textarea, [contenteditable="true"]')
      if (event.key === '/' && !typing && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault()
        openDialog('direct')
      } else if (event.key.toLowerCase() === 'k' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        setMessageSearchOpen(true)
      }
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  }, [])

  return (
    <main className={`chat-app ${conversationId ? 'has-selection' : ''}`}>
      <NavigationRail
        onSearch={() => openDialog('direct')}
        onSearchMessages={() => setMessageSearchOpen(true)}
        onNewGroup={() => openDialog('group')}
      />
      <div className="chat-sidebar min-w-0">
        <ConversationSidebar
          selectedId={conversationId}
          onSearch={() => openDialog('direct')}
          onSearchMessages={() => setMessageSearchOpen(true)}
          onNew={() => openDialog('direct')}
        />
      </div>
      <div className="chat-main min-w-0">
        {(connectionStatus === 'reconnecting' || connectionStatus === 'offline' || connectionStatus === 'connecting') && (
          <div className="connection-banner" role="status">
            {connectionStatus === 'offline' ? <WifiOff /> : <RefreshCw className="animate-spin" />}
            <span>{connectionStatus === 'offline' ? 'You are offline. Messages will be queued.' : connectionStatus === 'connecting' ? 'Connecting to live updates…' : 'Reconnecting to live updates…'}</span>
            <Button variant="ghost" size="sm" className="ml-auto h-11 min-h-11 px-3" onClick={() => realtime.retryNow()}>Retry now</Button>
          </div>
        )}
        {realtimeError && connectionStatus === 'connected' && (
          <div className="connection-banner is-error" role="alert">
            <span>{realtimeError}</span>
            <Button variant="ghost" size="icon" className="ml-auto size-11 min-h-11" onClick={() => useChatStore.setState({ realtimeError: null })} aria-label="Dismiss realtime error"><X /></Button>
          </div>
        )}
        {conversationId ? (
          <ChatView key={conversationId} conversationId={conversationId} />
        ) : (
          <section className="hidden min-h-0 flex-1 place-items-center bg-background p-8 md:grid">
            <div className="max-w-sm text-center">
              <span className="mx-auto grid size-14 place-items-center rounded-full border border-dashed"><MessageSquarePlus className="size-6 text-muted-foreground" strokeWidth={1.5} /></span>
              <p className="section-label mt-6">Your conversations</p>
              <h2 className="mt-2 text-2xl font-semibold tracking-[-0.04em]">Choose a conversation</h2>
              <p className="mt-3 text-sm leading-relaxed text-muted-foreground">Select a thread from the sidebar, or find someone new to start talking.</p>
              <Button className="mt-6" onClick={() => openDialog('direct')}><MessageSquarePlus /> New conversation</Button>
              <p className="mt-5 font-mono text-[10px] text-muted-foreground">Press <kbd className="rounded border px-1.5 py-0.5">/</kbd> to find people · <kbd className="rounded border px-1.5 py-0.5">Ctrl+K</kbd> to search messages</p>
            </div>
          </section>
        )}
      </div>
      {dialogOpen && <NewConversationDialog open onOpenChange={setDialogOpen} initialTab={dialogTab} />}
      {messageSearchOpen && (
        <MessageSearchDialog
          open
          onOpenChange={setMessageSearchOpen}
          currentConversationId={conversationId}
          defaultScope="all"
        />
      )}
    </main>
  )
}
