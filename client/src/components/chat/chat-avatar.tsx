import { cn } from '@/lib/utils'
import { initials } from '@/lib/format'

interface ChatAvatarProps {
  username: string
  online?: boolean
  size?: 'sm' | 'md' | 'lg'
  className?: string
}

export function ChatAvatar({ username, online, size = 'md', className }: ChatAvatarProps) {
  return (
    <span
      className={cn(
        'avatar relative inline-flex shrink-0 items-center justify-center rounded-full font-semibold',
        size === 'sm' && 'size-8 text-[11px]',
        size === 'md' && 'size-11 text-xs',
        size === 'lg' && 'size-16 text-base',
        className,
      )}
      aria-hidden="true"
    >
      {initials(username)}
      {online !== undefined && (
        <span
          className={cn(
            'absolute right-0 bottom-0 size-3 rounded-full border-2 border-background',
            online ? 'bg-online' : 'bg-offline',
          )}
        />
      )}
    </span>
  )
}
