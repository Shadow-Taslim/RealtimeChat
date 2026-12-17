import { useState } from 'react'
import { useForm } from 'react-hook-form'
import { z } from 'zod'
import { zodResolver } from '@hookform/resolvers/zod'
import { LoaderCircle, UserPlus } from 'lucide-react'
import { Link, useNavigate } from 'react-router'
import { AuthLayout } from '@/components/auth/auth-layout'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ApiError, authApi } from '@/lib/api'

const registerSchema = z.object({
  username: z.string().trim().min(3, 'Use at least 3 characters.').max(32, 'Use at most 32 characters.').regex(/^[A-Za-z0-9_]+$/, 'Use letters, numbers, or underscores only.'),
  email: z.email('Enter a valid email address.').max(254, 'Email address is too long.'),
  password: z.string().min(12, 'Use at least 12 characters.').max(128, 'Use at most 128 characters.').regex(/[A-Za-z]/, 'Include at least one letter.').regex(/[0-9]/, 'Include at least one number.'),
  confirmPassword: z.string(),
}).refine((values) => values.password === values.confirmPassword, {
  path: ['confirmPassword'],
  message: 'Passwords do not match.',
})

type RegisterValues = z.infer<typeof registerSchema>

export function RegisterPage() {
  const navigate = useNavigate()
  const [serverError, setServerError] = useState<string | null>(null)
  const { register, handleSubmit, formState: { errors, isSubmitting } } = useForm<RegisterValues>({
    resolver: zodResolver(registerSchema),
    defaultValues: { username: '', email: '', password: '', confirmPassword: '' },
  })

  const submit = handleSubmit(async (values) => {
    setServerError(null)
    try {
      await authApi.register(values.username, values.email, values.password)
      navigate('/login', { state: { registered: true, email: values.email } })
    } catch (error) {
      setServerError(error instanceof ApiError ? error.message : 'Could not create your account. Try again.')
    }
  })

  return (
    <AuthLayout mode="register">
      <div className="mb-7">
        <p className="section-label">Your space awaits</p>
        <h2 className="mt-3 text-3xl font-semibold tracking-[-0.045em]">Create your account</h2>
        <p className="mt-3 text-muted-foreground">One identity for every conversation and device.</p>
      </div>
      {serverError && <div className="form-alert" role="alert">{serverError}</div>}
      <form onSubmit={submit} className="space-y-4" noValidate>
        <div className="space-y-2">
          <Label htmlFor="username">Username</Label>
          <Input id="username" autoComplete="username" placeholder="ferris_1" aria-invalid={Boolean(errors.username)} {...register('username')} />
          {errors.username && <p className="field-error">{errors.username.message}</p>}
        </div>
        <div className="space-y-2">
          <Label htmlFor="register-email">Email address</Label>
          <Input id="register-email" type="email" autoComplete="email" placeholder="you@example.com" aria-invalid={Boolean(errors.email)} {...register('email')} />
          {errors.email && <p className="field-error">{errors.email.message}</p>}
        </div>
        <div className="space-y-2">
          <Label htmlFor="register-password">Password</Label>
          <Input id="register-password" type="password" autoComplete="new-password" placeholder="12+ characters, with a letter and number" aria-invalid={Boolean(errors.password)} {...register('password')} />
          {errors.password && <p className="field-error">{errors.password.message}</p>}
        </div>
        <div className="space-y-2">
          <Label htmlFor="confirm-password">Confirm password</Label>
          <Input id="confirm-password" type="password" autoComplete="new-password" placeholder="Repeat your password" aria-invalid={Boolean(errors.confirmPassword)} {...register('confirmPassword')} />
          {errors.confirmPassword && <p className="field-error">{errors.confirmPassword.message}</p>}
        </div>
        <Button type="submit" size="lg" className="w-full" disabled={isSubmitting}>
          {isSubmitting ? <LoaderCircle className="animate-spin" /> : <UserPlus />}
          {isSubmitting ? 'Creating account…' : 'Create account'}
        </Button>
      </form>
      <p className="mt-6 text-center text-sm text-muted-foreground">
        Already registered? <Link to="/login" className="font-semibold text-primary underline-offset-4 hover:underline">Sign in</Link>
      </p>
    </AuthLayout>
  )
}
