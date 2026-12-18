import { useEffect, useState } from 'react'
import { LoaderCircle, Paperclip, Search, X } from 'lucide-react'
import { useNavigate } from 'react-router'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { ApiError, chatApi } from '@/lib/api'
import { formatConversationTime } from '@/lib/format'
import { useChatStore } from '@/stores/chat-store'
import type { MessageSearchResult } from '@/types/chat'

interface MessageSearchDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  currentConversationId?: string
  defaultScope?: 'all' | 'current'
}

export function MessageSearchDialog({
  open,
  onOpenChange,
  currentConversationId,
  defaultScope = 'all',
}: MessageSearchDialogProps) {
  const navigate = useNavigate()
  const { setHighlightedMessage, loadHistory } = useChatStore()
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState<'all' | 'current'>(currentConversationId ? defaultScope : 'all')
  const [results, setResults] = useState<MessageSearchResult[]>([])
  const [page, setPage] = useState(0)
  const [totalPages, setTotalPages] = useState(0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reloadTick, setReloadTick] = useState(0)

  useEffect(() => {
    if (!open || !query.trim()) return
    let cancelled = false
    const timer = setTimeout(async () => {
      try {
        const response = await chatApi.searchMessages(query.trim(), {
          conversationId: scope === 'current' ? currentConversationId : undefined,
          page: 1,
        })
        if (cancelled) return
        setResults(response.items)
        setPage(response.page)
        setTotalPages(response.total_pages)
        setError(null)
      } catch (caught) {
        if (!cancelled) {
          setError(caught instanceof ApiError ? caught.message : 'Message search failed. Try again.')
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    }, 250)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [open, query, scope, currentConversationId, reloadTick])

  const updateQuery = (value: string) => {
    setQuery(value)
    setError(null)
    if (value.trim()) {
      setLoading(true)
    } else {
      setResults([])
      setPage(0)
      setTotalPages(0)
      setLoading(false)
    }
  }

  const loadMore = async () => {
    if (!query.trim()) return
    setLoading(true)
    setError(null)
    try {
      const response = await chatApi.searchMessages(query.trim(), {
        conversationId: scope === 'current' ? currentConversationId : undefined,
        page: page + 1,
      })
      setResults((current) => [
        ...current,
        ...response.items.filter((item) => !current.some((existing) => existing.message.id === item.message.id)),
      ])
      setPage(response.page)
      setTotalPages(response.total_pages)
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Could not load more results.')
    } finally {
      setLoading(false)
    }
  }

  const openMatch = async (result: MessageSearchResult) => {
    onOpenChange(false)
    navigate(`/c/${result.conversation_id}`)
    await loadHistory(result.conversation_id)
    setHighlightedMessage(result.message.id)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[min(720px,calc(100dvh-2rem))] flex-col overflow-hidden p-0">
        <DialogHeader className="border-b px-6 py-5 pr-14">
          <DialogTitle>Search messages</DialogTitle>
          <DialogDescription>Find messages and attachments across your conversations.</DialogDescription>
        </DialogHeader>

        <div className="space-y-3 px-6 py-4">
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              aria-label="Message search query"
              value={query}
              onChange={(event) => updateQuery(event.target.value)}
              maxLength={100}
              placeholder="Search keywords or filenames…"
              className="pr-10 pl-10"
              autoFocus
            />
            {query && (
              <button
                type="button"
                onClick={() => updateQuery('')}
                className="absolute top-1/2 right-2 grid size-8 -translate-y-1/2 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                aria-label="Clear search query"
              >
                <X className="size-4" />
              </button>
            )}
          </div>

          {currentConversationId && (
            <div className="flex gap-2" role="group" aria-label="Search scope">
              <Button
                type="button"
                size="sm"
                variant={scope === 'current' ? 'default' : 'outline'}
                onClick={() => {
                  setScope('current')
                  if (query.trim()) setLoading(true)
                }}
              >
                This conversation
              </Button>
              <Button
                type="button"
                size="sm"
                variant={scope === 'all' ? 'default' : 'outline'}
                onClick={() => {
                  setScope('all')
                  if (query.trim()) setLoading(true)
                }}
              >
                All conversations
              </Button>
            </div>
          )}
        </div>

        <div className="min-h-52 flex-1 overflow-y-auto border-t px-3 py-3">
          {error && (
            <div className="form-alert mx-3 mb-3 flex items-center justify-between gap-2" role="alert">
              <span>{error}</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setError(null)
                  setLoading(true)
                  setReloadTick((n) => n + 1)
                }}
              >
                Retry
              </Button>
            </div>
          )}

          {!query.trim() ? (
            <div className="grid min-h-44 place-items-center p-6 text-center text-sm text-muted-foreground">
              <div>
                <Search className="mx-auto mb-3 size-5" />
                Type keywords to search your authorized message history.
              </div>
            </div>
          ) : loading && results.length === 0 ? (
            <div className="grid min-h-44 place-items-center text-sm text-muted-foreground">
              <span className="inline-flex items-center gap-2">
                <LoaderCircle className="size-4 animate-spin" /> Searching messages…
              </span>
            </div>
          ) : results.length === 0 && !error ? (
            <div className="grid min-h-44 place-items-center p-6 text-center text-sm text-muted-foreground">
              No messages matched “{query.trim()}”.
            </div>
          ) : (
            <ul className="space-y-1">
              {results.map((result) => (
                <li key={result.message.id}>
                  <button
                    type="button"
                    onClick={() => void openMatch(result)}
                    className="flex w-full cursor-pointer flex-col gap-1 rounded-md px-3 py-2.5 text-left transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  >
                    <div className="flex items-center gap-2 text-xs">
                      <span className="font-semibold text-foreground">{result.conversation_title}</span>
                      <span className="text-muted-foreground">·</span>
                      <span className="font-mono text-[11px] text-primary">{result.message.sender_username}</span>
                      <span className="ml-auto font-mono text-[10px] text-muted-foreground">
                        {formatConversationTime(result.message.created_at)}
                      </span>
                    </div>
                    <p className="line-clamp-2 text-sm text-muted-foreground">{result.snippet}</p>
                    {(result.message.attachments?.length || 0) > 0 && (
                      <span className="inline-flex items-center gap-1 font-mono text-[10px] text-muted-foreground">
                        <Paperclip className="size-3" />
                        {result.message.attachments!.length} attachment{result.message.attachments!.length === 1 ? '' : 's'}
                      </span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )}

          {page < totalPages && (
            <Button variant="ghost" className="mt-2 w-full" disabled={loading} onClick={() => void loadMore()}>
              Load more matches
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
