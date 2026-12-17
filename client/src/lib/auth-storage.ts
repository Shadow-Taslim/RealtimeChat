import type { AuthResponse, User } from '@/types/chat'

const STORAGE_KEY = 'rustchat.auth.v1'

export interface StoredAuth {
  token: string
  user: User
  expiresAt: number
}

export function loadStoredAuth(): StoredAuth | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    const value = JSON.parse(raw) as StoredAuth
    if (!value.token || !value.user?.id || !value.expiresAt) {
      localStorage.removeItem(STORAGE_KEY)
      return null
    }
    return value
  } catch {
    localStorage.removeItem(STORAGE_KEY)
    return null
  }
}

export function storeAuth(response: AuthResponse): StoredAuth {
  const value = {
    token: response.access_token,
    user: response.user,
    expiresAt: Date.now() + response.expires_in * 1000,
  }
  localStorage.setItem(STORAGE_KEY, JSON.stringify(value))
  return value
}

export function updateStoredUser(user: User) {
  const current = loadStoredAuth()
  if (current) storeAuth({ ...current, access_token: current.token, expires_in: Math.max(1, Math.floor((current.expiresAt - Date.now()) / 1000)), token_type: 'Bearer', user })
}

export function clearStoredAuth() {
  localStorage.removeItem(STORAGE_KEY)
}
