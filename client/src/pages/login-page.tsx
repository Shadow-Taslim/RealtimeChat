import { useState } from 'react'
import { useForm } from 'react-hook-form'
import { z } from 'zod'
import { zodResolver } from '@hookform/resolvers/zod'
import { LoaderCircle, LogIn } from 'lucide-react'
import { Link, useLocation, useNavigate } from 'react-router'
import { AuthLayout } from '@/components/auth/auth-layout'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ApiError, authApi } from '@/lib/api'
import { useAuthStore } from '@/stores/auth-store'

const loginSchema = z.object({
  email: z.email('Enter a valid email address.'),
  password: z.string().min(1, 'Enter your password.').max(128, 'Password is too long.'),
})

type LoginValues = z.infer<typeof loginSchema>

export function LoginPage() {
  const login = useAuthStore((state) => state.login)
  const navigate = useNavigate()
  const location = useLocation()
  const [serverError, setServerError] = useState<string | null>(null)
  const registered = Boolean((location.state as { registered?: boolean } | null)?.registered)
  const registeredEmail = (location.state as { email?: string } | null)?.email || ''
  const { register, handleSubmit, setError, formState: { errors, isSubmitting } } = useForm<LoginValues>({
    resolver: zodResolver(loginSchema),
    defaultValues: { email: registeredEmail, password: '' },
  })

  const submit = handleSubmit(async (values) => {
    setServerError(null)
    try {
      await login(values.email, values.password)
      navigate('/', { replace: true })
    } catch {
      setServerError('We could not sign you in. Check your details and try again.')
      setError('password', { message: ' ' })
    }
  })

  return (
    <AuthLayout mode="login">
      <div className="mb-8">
        <p className="section-label">Welcome back</p>
        <h2 className="mt-3 text-3xl font-semibold tracking-[-0.045em]">Sign in to RustChat</h2>
        <p className="mt-3 text-muted-foreground">Pick up every conversation where you left it.</p>
      </div>
      {registered && (
        <div className="mb-5 rounded-md border border-online/30 bg-online/10 px-4 py-3 text-sm" role="status">
          Account created. Sign in with your new credentials.
        </div>
      )}
      {serverError && <div className="form-alert" role="alert">{serverError}</div>}
      <form onSubmit={submit} className="space-y-5" noValidate>
        <div className="space-y-2">
          <Label htmlFor="email">Email address</Label>
          <Input id="email" type="email" autoComplete="email" placeholder="you@example.com" aria-invalid={Boolean(errors.email)} {...register('email')} />
          {errors.email?.message && errors.email.message.trim() && <p className="field-error">{errors.email.message}</p>}
        </div>
        <div className="space-y-2">
          <Label htmlFor="password">Password</Label>
          <Input id="password" type="password" autoComplete="current-password" placeholder="Your password" aria-invalid={Boolean(errors.password)} {...register('password')} />
          {errors.password?.message && errors.password.message.trim() && <p className="field-error">{errors.password.message}</p>}
        </div>
        <Button type="submit" size="lg" className="w-full" disabled={isSubmitting}>
          {isSubmitting ? <LoaderCircle className="animate-spin" /> : <LogIn />}
          {isSubmitting ? 'Signing in…' : 'Sign in'}
        </Button>
      </form>
      <p className="mt-7 text-center text-sm text-muted-foreground">
        New to RustChat? <Link to="/register" className="font-semibold text-primary underline-offset-4 hover:underline">Create an account</Link>
      </p>
    </AuthLayout>
  )
}
