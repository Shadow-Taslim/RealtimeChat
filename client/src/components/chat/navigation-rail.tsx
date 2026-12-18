import { MessageSquareText, Plus, Search, TextSearch, UsersRound } from 'lucide-react'
import { Link } from 'react-router'
import { ProfileMenu } from '@/components/chat/profile-menu'
import { ThemeToggle } from '@/components/chat/theme-toggle'
import { Button } from '@/components/ui/button'

interface NavigationRailProps {
  onSearch: () => void
  onSearchMessages: () => void
  onNewGroup: () => void
}

export function NavigationRail({ onSearch, onSearchMessages, onNewGroup }: NavigationRailProps) {
  return (
    <nav className="hidden h-dvh flex-col items-center border-r bg-rail px-3 py-5 md:flex" aria-label="Primary navigation">
      <Link to="/" aria-label="RustChat home" className="grid size-11 place-items-center rounded-md bg-primary text-primary-foreground transition-transform hover:scale-[1.03] focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
        <MessageSquareText className="size-5" />
      </Link>
      <div className="mt-8 flex flex-col gap-2">
        <Link to="/" aria-label="Conversations" title="Conversations" className="rail-button is-active">
          <UsersRound />
        </Link>
        <Button variant="ghost" size="icon" onClick={onSearch} aria-label="Search users" title="Search users">
          <Search />
        </Button>
        <Button variant="ghost" size="icon" onClick={onSearchMessages} aria-label="Search messages" title="Search messages (Ctrl+K)">
          <TextSearch />
        </Button>
        <Button variant="ghost" size="icon" onClick={onNewGroup} aria-label="Create group" title="Create group">
          <Plus />
        </Button>
      </div>
      <div className="mt-auto flex flex-col items-center gap-2">
        <ThemeToggle />
        <ProfileMenu />
      </div>
    </nav>
  )
}
