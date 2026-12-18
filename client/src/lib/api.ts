import axios, { AxiosError } from 'axios'
import { clearStoredAuth, loadStoredAuth } from '@/lib/auth-storage'
import type {
  ApiErrorBody,
  Attachment,
  AuthResponse,
  Conversation,
  ConversationMessage,
  MessageHistory,
  MessageSearchResult,
  Paginated,
  PublicUser,
  ReactionSummary,
  ReadReceipt,
  User,
} from '@/types/chat'

export const UNAUTHORIZED_EVENT = 'rustchat:unauthorized'

export const http = axios.create({
  baseURL: import.meta.env.VITE_API_URL || '',
  timeout: 20_000,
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
  uploadAvatar: (file: File, onProgress?: (percent: number) => void) => {
    const formData = new FormData()
    formData.append('file', file)
    return request<User>(
      http.post('/api/users/me/avatar', formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
        onUploadProgress: (event) => {
          if (!onProgress || !event.total) return
          onProgress(Math.min(100, Math.round((event.loaded / event.total) * 100)))
        },
      }),
    )
  },
  deleteAvatar: () => request<User>(http.delete('/api/users/me/avatar')),
}

export const chatApi = {
  conversations: (page = 1, perPage = 100, query?: string) =>
    request<Paginated<Conversation>>(http.get('/api/conversations', {
      params: { page, per_page: perPage, ...(query?.trim() ? { q: query.trim() } : {}) },
    })),
  conversation: (id: string) =>
    request<Conversation>(http.get(`/api/conversations/${id}`)),
  searchUsers: (query: string, page = 1) =>
    request<Paginated<PublicUser>>(http.get('/api/users/search', { params: { q: query, page, per_page: 20 } })),
  searchMessages: (query: string, options?: { conversationId?: string; page?: number; perPage?: number }) =>
    request<Paginated<MessageSearchResult>>(http.get('/api/messages/search', {
      params: {
        q: query,
        ...(options?.conversationId ? { conversation_id: options.conversationId } : {}),
        page: options?.page || 1,
        per_page: options?.perPage || 20,
      },
    })),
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
  addReaction: (conversationId: string, messageId: string, emoji: string) =>
    request<{ message_id: string; reactions: ReactionSummary[] }>(
      http.post(`/api/conversations/${conversationId}/messages/${messageId}/reactions`, { emoji }),
    ),
  removeReaction: (conversationId: string, messageId: string, emoji: string) =>
    request<{ message_id: string; reactions: ReactionSummary[] }>(
      http.delete(`/api/conversations/${conversationId}/messages/${messageId}/reactions`, { params: { emoji } }),
    ),
  forwardMessage: (conversationId: string, messageId: string, targetConversationId: string) =>
    request<ConversationMessage>(
      http.post(`/api/conversations/${conversationId}/messages/${messageId}/forward`, {
        target_conversation_id: targetConversationId,
      }),
    ),
  uploadAttachment: (
    conversationId: string,
    file: File,
    options?: { onProgress?: (percent: number) => void; signal?: AbortSignal },
  ) => {
    const formData = new FormData()
    formData.append('file', file)
    return request<Attachment>(
      http.post(`/api/conversations/${conversationId}/attachments`, formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
        signal: options?.signal,
        onUploadProgress: (event) => {
          if (!options?.onProgress || !event.total) return
          options.onProgress(Math.min(100, Math.round((event.loaded / event.total) * 100)))
        },
      }),
    )
  },
  markRead: (conversationId: string, messageId: string) =>
    request<ReadReceipt>(http.post(`/api/conversations/${conversationId}/read`, { message_id: messageId })),
  addMembers: (conversationId: string, memberIds: string[]) =>
    request<Conversation>(http.post(`/api/conversations/${conversationId}/members`, { member_ids: memberIds })),
  removeMember: (conversationId: string, userId: string) =>
    request<void>(http.delete(`/api/conversations/${conversationId}/members/${userId}`)),
}
