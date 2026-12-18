import { create } from 'zustand'
import { authApi, ApiError, UNAUTHORIZED_EVENT } from '@/lib/api'
import {
  clearStoredAuth,
  loadStoredAuth,
  storeAuth,
  updateStoredUser,
} from '@/lib/auth-storage'
import type { User } from '@/types/chat'

export type AuthStatus = 'checking' | 'authenticated' | 'anonymous' | 'unavailable'

interface AuthState {
  user: User | null
  token: string | null
  status: AuthStatus
  error: string | null
  hydrate: () => Promise<void>
  login: (email: string, password: string) => Promise<void>
  logout: () => Promise<void>
  updateProfile: (payload: { username?: string; email?: string }) => Promise<void>
  uploadAvatar: (file: File, onProgress?: (percent: number) => void) => Promise<void>
  deleteAvatar: () => Promise<void>
  clearError: () => void
}

const stored = typeof window === 'undefined' ? null : loadStoredAuth()

export const useAuthStore = create<AuthState>((set, get) => ({
  user: stored?.user || null,
  token: stored?.token || null,
  status: stored ? 'checking' : 'anonymous',
  error: null,

  hydrate: async () => {
    const current = loadStoredAuth()
    if (!current) {
      clearStoredAuth()
      set({ user: null, token: null, status: 'anonymous', error: null })
      return
    }
    set({ status: 'checking', error: null, token: current.token, user: current.user })
    try {
      const user = await authApi.me()
      updateStoredUser(user)
      set({ user, token: current.token, status: 'authenticated', error: null })
    } catch (error) {
      if (!loadStoredAuth()) {
        set({ user: null, token: null, status: 'anonymous', error: null })
      } else {
        set({
          status: 'unavailable',
          error: error instanceof ApiError ? error.message : 'Could not verify your session.',
        })
      }
    }
  },

  login: async (email, password) => {
    set({ error: null })
    try {
      const response = await authApi.login(email.trim(), password)
      const value = storeAuth(response)
      set({ user: value.user, token: value.token, status: 'authenticated', error: null })
    } catch (error) {
      const message = error instanceof ApiError ? error.message : 'Login failed. Try again.'
      set({ error: message })
      throw error
    }
  },

  logout: async () => {
    try {
      if (get().token) await authApi.logout()
    } catch {
      // Local logout must still succeed if the network is unavailable.
    } finally {
      clearStoredAuth()
      set({ user: null, token: null, status: 'anonymous', error: null })
    }
  },

  updateProfile: async (payload) => {
    const user = await authApi.updateProfile(payload)
    updateStoredUser(user)
    set({ user })
  },

  uploadAvatar: async (file, onProgress) => {
    const user = await authApi.uploadAvatar(file, onProgress)
    updateStoredUser(user)
    set({ user })
  },

  deleteAvatar: async () => {
    const user = await authApi.deleteAvatar()
    updateStoredUser(user)
    set({ user })
  },

  clearError: () => set({ error: null }),
}))

if (typeof window !== 'undefined') {
  window.addEventListener(UNAUTHORIZED_EVENT, () => {
    useAuthStore.setState({ user: null, token: null, status: 'anonymous', error: null })
  })
}
