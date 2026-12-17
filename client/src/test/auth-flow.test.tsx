import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import App from '@/App'
import { authApi } from '@/lib/api'
import { LoginPage } from '@/pages/login-page'
import { RegisterPage } from '@/pages/register-page'
import { useAuthStore } from '@/stores/auth-store'
import { user } from '@/test/factories'

function authRoutes(initial: string) {
  return render(
    <MemoryRouter initialEntries={[initial]}>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/register" element={<RegisterPage />} />
        <Route path="/" element={<div>Protected dashboard</div>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('authentication flows', () => {
  beforeEach(() => {
    localStorage.clear()
    useAuthStore.setState({ user: null, token: null, status: 'anonymous', error: null })
  })

  it('validates login fields before sending a request', async () => {
    const login = vi.spyOn(authApi, 'login')
    const actor = userEvent.setup()
    authRoutes('/login')
    await actor.type(screen.getByLabelText('Email address'), 'not-an-email')
    await actor.click(screen.getByRole('button', { name: 'Sign in' }))
    expect(await screen.findByText('Enter a valid email address.')).toBeInTheDocument()
    expect(login).not.toHaveBeenCalled()
  })

  it('logs in, persists the session, and enters the dashboard', async () => {
    vi.spyOn(authApi, 'login').mockResolvedValue({
      access_token: 'test-access-token',
      token_type: 'Bearer',
      expires_in: 900,
      user,
    })
    const actor = userEvent.setup()
    authRoutes('/login')
    await actor.type(screen.getByLabelText('Email address'), user.email)
    await actor.type(screen.getByLabelText('Password'), 'correct horse battery 1')
    await actor.click(screen.getByRole('button', { name: 'Sign in' }))
    expect(await screen.findByText('Protected dashboard')).toBeInTheDocument()
    await waitFor(() => expect(useAuthStore.getState().status).toBe('authenticated'))
    expect(localStorage.getItem('rustchat.auth.v1')).toContain('test-access-token')
  })

  it('shows matching-password validation during registration', async () => {
    const register = vi.spyOn(authApi, 'register')
    const actor = userEvent.setup()
    authRoutes('/register')
    await actor.type(screen.getByLabelText('Username'), 'new_user')
    await actor.type(screen.getByLabelText('Email address'), 'new@example.com')
    await actor.type(screen.getByLabelText('Password', { exact: true }), 'correct horse 1')
    await actor.type(screen.getByLabelText('Confirm password'), 'different horse 2')
    await actor.click(screen.getByRole('button', { name: 'Create account' }))
    expect(await screen.findByText('Passwords do not match.')).toBeInTheDocument()
    expect(register).not.toHaveBeenCalled()
  })

  it('registers through the API and returns to login', async () => {
    const register = vi.spyOn(authApi, 'register').mockResolvedValue(user)
    const actor = userEvent.setup()
    authRoutes('/register')
    await actor.type(screen.getByLabelText('Username'), user.username)
    await actor.type(screen.getByLabelText('Email address'), user.email)
    await actor.type(screen.getByLabelText('Password', { exact: true }), 'correct horse 1')
    await actor.type(screen.getByLabelText('Confirm password'), 'correct horse 1')
    await actor.click(screen.getByRole('button', { name: 'Create account' }))
    expect(await screen.findByRole('heading', { name: 'Sign in to RustChat' })).toBeInTheDocument()
    expect(register).toHaveBeenCalledWith(user.username, user.email, 'correct horse 1')
    expect(screen.getByText('Account created. Sign in with your new credentials.')).toBeInTheDocument()
  })

  it('redirects unauthenticated users away from protected pages', async () => {
    render(<MemoryRouter initialEntries={['/']}><App /></MemoryRouter>)
    expect(await screen.findByRole('heading', { name: 'Sign in to RustChat' })).toBeInTheDocument()
  })
})
