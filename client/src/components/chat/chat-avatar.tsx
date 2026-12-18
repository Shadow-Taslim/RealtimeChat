import { useState } from 'react'
import { initials } from '@/lib/format'
import { useProtectedBlobUrl } from '@/lib/protected-media'
import { cn } from '@/lib/utils'

interface ChatAvatarProps {
  username: string
  avatarUrl?: string | null
  online?: boolean
  size?: 'sm' | 'md' | 'lg'
  className?: string
}

export function ChatAvatar({ username, avatarUrl, online, size = 'md', className }: ChatAvatarProps) {
  const { blobUrl } = useProtectedBlobUrl(avatarUrl, Boolean(avatarUrl))
  const [imgFailed, setImgFailed] = useState(false)
  const showImage = Boolean(blobUrl && !imgFailed)

  return (
    <span
      className={cn(
        'avatar relative inline-flex shrink-0 items-center justify-center overflow-visible rounded-full font-semibold',
        size === 'sm' && 'size-8 text-[11px]',
        size === 'md' && 'size-11 text-xs',
        size === 'lg' && 'size-16 text-base',
        className,
      )}
      aria-hidden="true"
    >
      {showImage ? (
        <img
          src={blobUrl!}
          alt=""
          onError={() => setImgFailed(true)}
          className="size-full rounded-full object-cover"
        />
      ) : (
        initials(username)
      )}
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
