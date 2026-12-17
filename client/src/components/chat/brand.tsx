import { MessageSquareText } from 'lucide-react'
import { cn } from '@/lib/utils'

export function Brand({ compact = false, inverse = false }: { compact?: boolean; inverse?: boolean }) {
  return (
    <div className={cn('flex items-center gap-3', inverse && 'text-auth-foreground')}>
      <span className={cn('grid size-10 place-items-center rounded-md', inverse ? 'bg-auth-foreground text-auth' : 'bg-primary text-primary-foreground')}>
        <MessageSquareText className="size-5" strokeWidth={1.8} />
      </span>
      {!compact && (
        <span className="leading-none">
          <span className="block text-xl font-bold tracking-[-0.04em]">RustChat</span>
          <span className="mt-1 block font-mono text-[9px] tracking-[0.2em] uppercase opacity-65">Private by design</span>
        </span>
      )}
    </div>
  )
}
