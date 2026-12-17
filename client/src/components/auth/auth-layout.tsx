import type { ReactNode } from 'react'
import { ArrowLeft, Check, Radio } from 'lucide-react'
import { Link } from 'react-router'
import { Brand } from '@/components/chat/brand'
import { ThemeToggle } from '@/components/chat/theme-toggle'

export function AuthLayout({ children, mode }: { children: ReactNode; mode: 'login' | 'register' }) {
  return (
    <main className="grid min-h-dvh bg-background lg:grid-cols-[minmax(0,0.9fr)_minmax(480px,1.1fr)]">
      <section className="relative hidden overflow-hidden bg-auth p-12 text-auth-foreground lg:flex lg:flex-col lg:justify-between xl:p-16">
        <Brand inverse />
        <div className="relative max-w-lg">
          <div className="mb-8 flex items-center gap-3 font-mono text-[10px] tracking-[0.22em] uppercase opacity-70">
            <Radio className="size-4" />
            Realtime workspace
          </div>
          <h1 className="max-w-md text-5xl leading-[1.04] font-semibold tracking-[-0.055em] xl:text-6xl">
            Stay close to the conversation.
          </h1>
          <p className="mt-6 max-w-md text-lg leading-relaxed opacity-75">
            Direct messages and focused group spaces, synchronized across every device.
          </p>
          <ul className="mt-10 space-y-4 text-sm">
            {['Live presence and typing', 'Reliable delivery after reconnect', 'Your history, available anywhere'].map((item) => (
              <li key={item} className="flex items-center gap-3">
                <Check className="size-4 opacity-75" /> {item}
              </li>
            ))}
          </ul>
        </div>
        <p className="font-mono text-[10px] tracking-[0.16em] uppercase opacity-50">Rust backend · React client</p>
        <div className="auth-orbit" aria-hidden="true" />
      </section>

      <section className="relative flex min-h-dvh flex-col px-5 py-5 sm:px-10 lg:px-16">
        <div className="flex items-center justify-between">
          <div className="lg:hidden"><Brand /></div>
          <Link
            to={mode === 'login' ? '/register' : '/login'}
            className="ml-auto inline-flex min-h-11 items-center gap-2 rounded-md px-3 text-sm font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            {mode === 'login' ? 'Create account' : <><ArrowLeft className="size-4" /> Back to login</>}
          </Link>
          <ThemeToggle className="ml-1" />
        </div>
        <div className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center py-10">
          {children}
        </div>
        <p className="text-center text-xs leading-relaxed text-muted-foreground">
          Secure sessions · No advertising · Your conversations stay yours
        </p>
      </section>
    </main>
  )
}
