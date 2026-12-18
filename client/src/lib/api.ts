import axios, { AxiosError } from 'axios'
import { clearStoredAuth, loadStoredAuth } from '@/lib/auth-storage'
import type {
  ApiErrorBody,
  AuthResponse,
  Conversation,
  ConversationMessage,
  MessageHistory,
  Paginated,
  PublicUser,
  ReadReceipt,
  User,
} from '@/types/chat'

export const UNAUTHORIZED_EVENT = 'rustchat:unauthorized'

export const http = axios.create({
  baseURL: import.meta.env.VITE_API_URL || '',
  timeout: 12_000,
  headers: { 'Content-Type': 'application/json' },
})

http.interceptors.request.use((config) => {
  const token = loadStoredAuth()?.token
  if (token) config.headers.Authorization = `Bearer ${token}`
  return config
})

http.interceptors.response.use(
  (response) => response,
  (error: AxiosError<{ error: ApiErrorBody }>) => {
    const requestUrl = error.config?.url || ''
    const isLogin = requestUrl.includes('/api/auth/login')
    if (error.response?.status === 401 && !isLogin) {
      clearStoredAuth()
      window.dispatchEvent(new Event(UNAUTHORIZED_EVENT))
    }
    return Promise.reject(toApiError(error))
  },
)

export class ApiError extends Error {
  status: number
  code: string
  details?: ApiErrorBody['details']

  constructor(message: string, status = 0, code = 'network_error', details?: ApiErrorBody['details']) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.details = details
  }
}

export function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error
  if (axios.isAxiosError<{ error: ApiErrorBody }>(error)) {
    const body = error.response?.data?.error
    return new ApiError(
      body?.message || (error.code === 'ECONNABORTED' ? 'The request timed out. Try again.' : 'Could not reach the chat server.'),
      error.response?.status || 0,
      body?.code || 'network_error',
      body?.details,
    )
  }
  return new ApiError('Something went wrong. Try again.')
}

async function request<T>(call: Promise<{ data: T }>): Promise<T> {
  return (await call).data
}

export const authApi = {
  login: (email: string, password: string) =>
    request<AuthResponse>(http.post('/api/auth/login', { email, password })),
  register: (username: string, email: string, password: string) =>
    request<User>(http.post('/api/auth/register', { username, email, password })),
  me: () => request<User>(http.get('/api/auth/me')),
  logout: () => request<void>(http.post('/api/auth/logout')),
  updateProfile: (payload: { username?: string; email?: string }) =>
    request<User>(http.patch('/api/users/me', payload)),
}

export const chatApi = {
  conversations: (page = 1, perPage = 100) =>
    request<Paginated<Conversation>>(http.get('/api/conversations', { params: { page, per_page: perPage } })),
  conversation: (id: string) =>
    request<Conversation>(http.get(`/api/conversations/${id}`)),
  searchUsers: (query: string, page = 1) =>
    request<Paginated<PublicUser>>(http.get('/api/users/search', { params: { q: query, page, per_page: 20 } })),
  createDirect: (userId: string) =>
    request<Conversation>(http.post('/api/conversations/direct', { user_id: userId })),
  createGroup: (name: string, memberIds: string[]) =>
    request<Conversation>(http.post('/api/conversations/group', { name, member_ids: memberIds })),
  history: (conversationId: string, before?: string) =>
    request<MessageHistory>(http.get(`/api/conversations/${conversationId}/messages`, {
      params: { limit: 50, ...(before ? { before } : {}) },
    })),
  editMessage: (conversationId: string, messageId: string, content: string) =>
    request<ConversationMessage>(http.patch(`/api/conversations/${conversationId}/messages/${messageId}`, { content })),
  deleteMessage: (conversationId: string, messageId: string) =>
    request<void>(http.delete(`/api/conversations/${conversationId}/messages/${messageId}`)),
  markRead: (conversationId: string, messageId: string) =>
    request<ReadReceipt>(http.post(`/api/conversations/${conversationId}/read`, { message_id: messageId })),
  addMembers: (conversationId: string, memberIds: string[]) =>
    request<Conversation>(http.post(`/api/conversations/${conversationId}/members`, { member_ids: memberIds })),
  removeMember: (conversationId: string, userId: string) =>
    request<void>(http.delete(`/api/conversations/${conversationId}/members/${userId}`)),
}
