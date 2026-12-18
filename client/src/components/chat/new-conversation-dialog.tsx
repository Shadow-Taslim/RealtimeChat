import { useEffect, useState } from 'react'
import { LoaderCircle, Search, UserPlus, UsersRound, X } from 'lucide-react'
import { useNavigate } from 'react-router'
import { ChatAvatar } from '@/components/chat/chat-avatar'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ApiError, chatApi } from '@/lib/api'
import { useAuthStore } from '@/stores/auth-store'
import { useChatStore } from '@/stores/chat-store'
import type { PublicUser } from '@/types/chat'

interface NewConversationDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  initialTab?: 'direct' | 'group'
}

export function NewConversationDialog({ open, onOpenChange, initialTab = 'direct' }: NewConversationDialogProps) {
  const currentUser = useAuthStore((state) => state.user)
  const { createDirect, createGroup } = useChatStore()
  const navigate = useNavigate()
  const [tab, setTab] = useState(initialTab)
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<PublicUser[]>([])
  const [page, setPage] = useState(0)
  const [totalPages, setTotalPages] = useState(0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<PublicUser[]>([])
  const [groupName, setGroupName] = useState('')
  const [creating, setCreating] = useState(false)

  useEffect(() => {
    if (!open || !query.trim()) return
    let cancelled = false
    const timer = setTimeout(async () => {
      try {
        const response = await chatApi.searchUsers(query.trim())
        if (cancelled) return
        setResults(response.items)
        setPage(response.page)
        setTotalPages(response.total_pages)
      } catch (caught) {
        if (!cancelled) setError(caught instanceof ApiError ? caught.message : 'Search failed. Try again.')
      } finally {
        if (!cancelled) setLoading(false)
      }
    }, 250)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [query, open])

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

  const finish = (id: string) => {
    onOpenChange(false)
    navigate(`/c/${id}`)
  }

  const startDirect = async (userId: string) => {
    setCreating(true)
    setError(null)
    try {
      finish((await createDirect(userId)).id)
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Could not create the conversation.')
    } finally {
      setCreating(false)
    }
  }

  const startGroup = async () => {
    if (!groupName.trim() || groupName.trim().length > 100) {
      setError('Group name must contain 1–100 characters.')
      return
    }
    setCreating(true)
    setError(null)
    try {
      finish((await createGroup(groupName.trim(), selected.map((user) => user.id))).id)
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Could not create the group.')
    } finally {
      setCreating(false)
    }
  }

  const loadMore = async () => {
    setLoading(true)
    try {
      const response = await chatApi.searchUsers(query.trim(), page + 1)
      setResults((current) => [...current, ...response.items.filter((item) => !current.some((existing) => existing.id === item.id))])
      setPage(response.page)
      setTotalPages(response.total_pages)
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Could not load more people.')
    } finally {
      setLoading(false)
    }
  }

  const available = results.filter((user) => user.id !== currentUser?.id)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[min(720px,calc(100dvh-2rem))] flex-col overflow-hidden p-0">
        <DialogHeader className="border-b px-6 py-5 pr-14">
          <DialogTitle>New conversation</DialogTitle>
          <DialogDescription>Search by username, then start a direct chat or bring people together.</DialogDescription>
        </DialogHeader>
        <Tabs value={tab} onValueChange={(value) => setTab(value as 'direct' | 'group')} className="min-h-0 flex-1 gap-0">
          <div className="px-6 pt-4">
            <TabsList className="grid h-11 w-full grid-cols-2">
              <TabsTrigger value="direct" className="cursor-pointer"><UserPlus /> Direct</TabsTrigger>
              <TabsTrigger value="group" className="cursor-pointer"><UsersRound /> Group</TabsTrigger>
            </TabsList>
          </div>
          <div className="space-y-4 px-6 py-5">
            {tab === 'group' && (
              <div className="space-y-2">
                <Label htmlFor="group-name">Group name</Label>
                <Input id="group-name" value={groupName} maxLength={100} onChange={(event) => setGroupName(event.target.value)} placeholder="Weekend plans" />
              </div>
            )}
            <div className="space-y-2">
              <Label htmlFor="people-search">Find people</Label>
              <div className="relative">
                <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input id="people-search" autoFocus value={query} onChange={(event) => updateQuery(event.target.value)} maxLength={32} placeholder="Type a username" className="pl-10" />
              </div>
            </div>
            {tab === 'group' && selected.length > 0 && (
              <div className="flex flex-wrap gap-2" aria-label="Selected group members">
                {selected.map((user) => (
                  <span key={user.id} className="inline-flex min-h-11 items-center gap-1 rounded-full bg-secondary pr-0 pl-3 text-xs font-medium">
                    {user.username}
                    <Button type="button" variant="ghost" size="icon" className="size-11 min-h-11" onClick={() => setSelected((current) => current.filter((item) => item.id !== user.id))} aria-label={`Remove ${user.username}`}><X className="size-3" /></Button>
                  </span>
                ))}
              </div>
            )}
          </div>
          <div className="min-h-48 flex-1 overflow-y-auto border-t px-3 py-3">
            {error && <div className="form-alert mx-3 mb-3" role="alert">{error}</div>}
            {!query.trim() ? (
              <div className="grid min-h-44 place-items-center p-6 text-center text-sm text-muted-foreground">
                <div><Search className="mx-auto mb-3 size-5" />Start typing to search registered users.</div>
              </div>
            ) : loading && results.length === 0 ? (
              <div className="grid min-h-44 place-items-center text-sm text-muted-foreground"><LoaderCircle className="mr-2 animate-spin" /> Searching…</div>
            ) : available.length === 0 ? (
              <div className="grid min-h-44 place-items-center p-6 text-center text-sm text-muted-foreground">No users matched “{query.trim()}”.</div>
            ) : (
              <ul className="space-y-1">
                {available.map((user) => {
                  const isSelected = selected.some((item) => item.id === user.id)
                  return (
                    <li key={user.id}>
                      <button
                        type="button"
                        disabled={creating}
                        onClick={() => tab === 'direct'
                          ? void startDirect(user.id)
                          : setSelected((current) => isSelected ? current.filter((item) => item.id !== user.id) : [...current, user])}
                        className="flex min-h-14 w-full cursor-pointer items-center gap-3 rounded-md px-3 text-left transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50"
                      >
                        <ChatAvatar username={user.username} avatarUrl={user.avatar_url} size="sm" />
                        <span className="min-w-0 flex-1"><span className="block truncate text-sm font-semibold">{user.username}</span><span className="text-xs text-muted-foreground">{tab === 'direct' ? 'Start a direct conversation' : isSelected ? 'Selected' : 'Add to group'}</span></span>
                        {creating && tab === 'direct' ? <LoaderCircle className="size-4 animate-spin" /> : isSelected ? <span className="font-mono text-[10px] text-primary">ADDED</span> : <UserPlus className="size-4 text-muted-foreground" />}
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
            {page < totalPages && <Button variant="ghost" className="mt-2 w-full" disabled={loading} onClick={() => void loadMore()}>Load more results</Button>}
          </div>
        </Tabs>
        {tab === 'group' && (
          <div className="flex items-center justify-between border-t px-6 py-4">
            <span className="text-xs text-muted-foreground">{selected.length} {selected.length === 1 ? 'member' : 'members'} selected</span>
            <Button disabled={creating || selected.length === 0} onClick={() => void startGroup()}>
              {creating ? <LoaderCircle className="animate-spin" /> : <UsersRound />}
              {creating ? 'Creating…' : 'Create group'}
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
