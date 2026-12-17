import { useEffect } from 'react'
import { LoaderCircle, WifiOff } from 'lucide-react'
import { Navigate, Outlet, Route, Routes } from 'react-router'
import { Brand } from '@/components/chat/brand'
import { Button } from '@/components/ui/button'
import { ChatDashboard } from '@/pages/chat-dashboard'
import { LoginPage } from '@/pages/login-page'
import { RegisterPage } from '@/pages/register-page'
import { useAuthStore } from '@/stores/auth-store'

function SessionLoading() {
  return <main className="grid min-h-dvh place-items-center bg-background"><div className="text-center"><Brand /><LoaderCircle className="mx-auto mt-6 size-5 animate-spin text-primary" /><p className="mt-3 text-sm text-muted-foreground">Restoring your workspace…</p></div></main>
}

function ProtectedRoutes() {
  const { status, error, hydrate, logout } = useAuthStore()
  if (status === 'checking') return <SessionLoading />
  if (status === 'anonymous') return <Navigate to="/login" replace />
  if (status === 'unavailable') {
    return (
      <main className="grid min-h-dvh place-items-center bg-background p-6">
        <div className="max-w-sm text-center"><WifiOff className="mx-auto size-7 text-muted-foreground" /><h1 className="mt-4 text-2xl font-semibold">We could not verify your session</h1><p className="mt-3 text-sm leading-relaxed text-muted-foreground">{error || 'Check your connection and try again. Your login is still saved on this device.'}</p><Button className="mt-6" onClick={() => void hydrate()}>Try again</Button><Button variant="ghost" className="mt-2" onClick={() => void logout()}>Sign out on this device</Button></div>
      </main>
    )
  }
  return <Outlet />
}

function PublicRoutes() {
  const status = useAuthStore((state) => state.status)
  if (status === 'checking') return <SessionLoading />
  if (status === 'authenticated') return <Navigate to="/" replace />
  return <Outlet />
}

export default function App() {
  const hydrate = useAuthStore((state) => state.hydrate)
  useEffect(() => {
    void hydrate()
  }, [hydrate])

  return (
    <Routes>
      <Route element={<PublicRoutes />}>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/register" element={<RegisterPage />} />
      </Route>
      <Route element={<ProtectedRoutes />}>
        <Route path="/" element={<ChatDashboard />} />
        <Route path="/c/:conversationId" element={<ChatDashboard />} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  )
}
