import { useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import { Camera, LoaderCircle, LogOut, Moon, Settings2, Sun, Trash2 } from 'lucide-react'
import { useNavigate } from 'react-router'
import { ChatAvatar } from '@/components/chat/chat-avatar'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ApiError } from '@/lib/api'
import { useAuthStore } from '@/stores/auth-store'
import { useThemeStore } from '@/stores/theme-store'

const MAX_AVATAR_BYTES = 2 * 1024 * 1024

export function ProfileMenu() {
  const { user, logout, updateProfile, uploadAvatar, deleteAvatar } = useAuthStore()
  const { theme, toggle } = useThemeStore()
  const navigate = useNavigate()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [username, setUsername] = useState('')
  const [email, setEmail] = useState('')
  const [saving, setSaving] = useState(false)
  const [avatarBusy, setAvatarBusy] = useState(false)
  const [avatarProgress, setAvatarProgress] = useState(0)
  const [error, setError] = useState<string | null>(null)

  if (!user) return null

  const openSettings = () => {
    setUsername(user.username)
    setEmail(user.email)
    setError(null)
    setAvatarProgress(0)
    setSettingsOpen(true)
  }

  const handleAvatarSelected = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setError(null)

    if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(file.type)) {
      setError('Choose a PNG, JPEG, GIF, or WebP image for your avatar.')
      return
    }
    if (file.size > MAX_AVATAR_BYTES) {
      setError('Avatar image must be 2 MB or smaller.')
      return
    }

    setAvatarBusy(true)
    setAvatarProgress(0)
    try {
      await uploadAvatar(file, setAvatarProgress)
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Could not upload your avatar.')
    } finally {
      setAvatarBusy(false)
    }
  }

  const handleRemoveAvatar = async () => {
    setError(null)
    setAvatarBusy(true)
    try {
      await deleteAvatar()
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Could not remove your avatar.')
    } finally {
      setAvatarBusy(false)
    }
  }

  const save = async (event: FormEvent) => {
    event.preventDefault()
    setError(null)
    if (!/^[A-Za-z0-9_]{3,32}$/.test(username.trim())) {
      setError('Username must use 3–32 letters, numbers, or underscores.')
      return
    }
    if (!/^\S+@\S+\.\S+$/.test(email.trim())) {
      setError('Enter a valid email address.')
      return
    }
    setSaving(true)
    try {
      await updateProfile({ username: username.trim(), email: email.trim() })
      setSettingsOpen(false)
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Could not save your profile.')
    } finally {
      setSaving(false)
    }
  }

  const signOut = async () => {
    await logout()
    navigate('/login', { replace: true })
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon" className="rounded-full" aria-label="Open profile menu">
            <ChatAvatar username={user.username} avatarUrl={user.avatar_url} size="sm" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-64">
          <DropdownMenuLabel className="py-3">
            <span className="block truncate text-sm font-semibold">{user.username}</span>
            <span className="mt-1 block truncate text-xs font-normal text-muted-foreground">{user.email}</span>
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
          <DropdownMenuItem className="min-h-11 cursor-pointer" onSelect={openSettings}>
            <Settings2 /> Profile settings
          </DropdownMenuItem>
          <DropdownMenuItem className="min-h-11 cursor-pointer" onSelect={toggle}>
            {theme === 'dark' ? <Sun /> : <Moon />}
            {theme === 'dark' ? 'Light theme' : 'Dark theme'}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem className="min-h-11 cursor-pointer" variant="destructive" onSelect={() => void signOut()}>
            <LogOut /> Sign out
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog open={settingsOpen} onOpenChange={setSettingsOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Profile settings</DialogTitle>
            <DialogDescription>Update how other RustChat members find and recognize you.</DialogDescription>
          </DialogHeader>
          <form onSubmit={save} className="space-y-4">
            {error && <div className="form-alert" role="alert">{error}</div>}
            <div className="flex items-center gap-4 rounded-md border bg-secondary/40 p-3">
              <ChatAvatar username={user.username} avatarUrl={user.avatar_url} size="lg" />
              <div className="min-w-0 flex-1 space-y-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/gif,image/webp"
                  className="hidden"
                  aria-label="Choose avatar image"
                  onChange={(event) => void handleAvatarSelected(event)}
                />
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={avatarBusy}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    {avatarBusy ? <LoaderCircle className="animate-spin" /> : <Camera />}
                    {avatarBusy ? `Uploading ${avatarProgress}%` : 'Upload photo'}
                  </Button>
                  {user.avatar_url && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={avatarBusy}
                      onClick={() => void handleRemoveAvatar()}
                    >
                      <Trash2 /> Remove
                    </Button>
                  )}
                </div>
                <p className="text-[11px] text-muted-foreground">PNG, JPEG, GIF, or WebP up to 2 MB.</p>
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="profile-username">Username</Label>
              <Input id="profile-username" value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="username" />
            </div>
            <div className="space-y-2">
              <Label htmlFor="profile-email">Email address</Label>
              <Input id="profile-email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} autoComplete="email" />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setSettingsOpen(false)}>Cancel</Button>
              <Button type="submit" disabled={saving || avatarBusy}>{saving ? 'Saving…' : 'Save changes'}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  )
}
