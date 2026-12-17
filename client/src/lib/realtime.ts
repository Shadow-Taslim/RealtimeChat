import type { ClientEvent, ConnectionStatus, ServerEvent } from '@/types/chat'

interface RealtimeHandlers {
  onEvent: (event: ServerEvent) => void
  onReady: () => void
  onStatus: (status: ConnectionStatus) => void
}

const HEARTBEAT_MS = 25_000
const MAX_BACKOFF_MS = 15_000

function socketUrl(token: string): string {
  const configured = import.meta.env.VITE_WS_URL as string | undefined
  const api = import.meta.env.VITE_API_URL as string | undefined
  const base = configured || api || window.location.origin
  const url = new URL(base, window.location.origin)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  if (!configured) url.pathname = '/ws'
  url.search = ''
  url.hash = ''
  url.searchParams.set('access_token', token)
  return url.toString()
}

export class RealtimeClient {
  private socket: WebSocket | null = null
  private token: string | null = null
  private socketToken: string | null = null
  private listeners = new Set<RealtimeHandlers>()
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private attempts = 0
  private manualClose = true
  private status: ConnectionStatus = 'idle'
  private browserListenersInstalled = false

  subscribe(handlers: RealtimeHandlers): () => void {
    this.listeners.add(handlers)
    return () => this.listeners.delete(handlers)
  }

  connect(token: string) {
    if (this.token === token && this.socket && this.socket.readyState <= WebSocket.OPEN) return
    this.installBrowserListeners()
    this.clearRetry()
    this.closeSocket()
    this.token = token
    this.manualClose = false
    this.attempts = 0
    this.open()
  }

  disconnect() {
    this.manualClose = true
    this.token = null
    this.clearRetry()
    this.closeSocket()
    this.setStatus('idle')
  }

  retryNow() {
    if (!this.token) return
    this.clearRetry()
    this.closeSocket()
    this.manualClose = false
    this.attempts = 0
    this.open()
  }

  send(event: ClientEvent): boolean {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return false
    this.socket.send(JSON.stringify(event))
    return true
  }

  private open() {
    if (!this.token || this.manualClose) return
    if (!navigator.onLine) {
      this.setStatus('offline')
      return
    }
    this.setStatus(this.attempts > 0 ? 'reconnecting' : 'connecting')
    this.socketToken = this.token
    const socket = new WebSocket(socketUrl(this.socketToken))
    this.socket = socket

    socket.onopen = () => {
      if (socket !== this.socket) return
      this.attempts = 0
      this.setStatus('connected')
      this.startHeartbeat()
    }
    socket.onmessage = (message) => {
      if (socket !== this.socket || typeof message.data !== 'string') return
      try {
        const event = JSON.parse(message.data) as ServerEvent
        this.listeners.forEach((listener) => listener.onEvent(event))
        if (event.type === 'ready') this.listeners.forEach((listener) => listener.onReady())
      } catch {
        // Ignore malformed transport frames; the server protocol remains the source of truth.
      }
    }
    socket.onclose = () => {
      if (socket !== this.socket) return
      this.socket = null
      this.stopHeartbeat()
      if (!this.manualClose) this.scheduleReconnect()
    }
    socket.onerror = () => {
      // onclose owns reconnect behavior; never log the credential-bearing URL.
    }
  }

  private scheduleReconnect() {
    if (!this.token || this.retryTimer) return
    if (!navigator.onLine) {
      this.setStatus('offline')
      return
    }
    const delay = Math.min(1000 * 2 ** this.attempts, MAX_BACKOFF_MS)
    this.attempts += 1
    this.setStatus('reconnecting')
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.open()
    }, delay)
  }

  private startHeartbeat() {
    this.stopHeartbeat()
    this.heartbeatTimer = setInterval(() => {
      this.send({ type: 'ping', nonce: crypto.randomUUID() })
    }, HEARTBEAT_MS)
  }

  private stopHeartbeat() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = null
  }

  private closeSocket() {
    this.stopHeartbeat()
    if (!this.socket) return
    const socket = this.socket
    this.socket = null
    socket.onclose = null
    socket.onerror = null
    socket.onmessage = null
    socket.onopen = null
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close()
  }

  private clearRetry() {
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
  }

  private setStatus(status: ConnectionStatus) {
    if (this.status === status) return
    this.status = status
    this.listeners.forEach((listener) => listener.onStatus(status))
  }

  private installBrowserListeners() {
    if (this.browserListenersInstalled) return
    this.browserListenersInstalled = true
    window.addEventListener('offline', () => {
      this.clearRetry()
      this.closeSocket()
      if (!this.manualClose) this.setStatus('offline')
    })
    window.addEventListener('online', () => {
      if (!this.manualClose && this.token) this.retryNow()
    })
  }
}

export const realtime = new RealtimeClient()
