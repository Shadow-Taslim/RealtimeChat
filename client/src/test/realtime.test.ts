import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RealtimeClient } from '@/lib/realtime'
import type { ConnectionStatus, ServerEvent } from '@/types/chat'

class FakeWebSocket {
  static instances: FakeWebSocket[] = []
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  readyState = 0
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  send = vi.fn()
  close = vi.fn()
  url: string

  constructor(url: string) {
    this.url = url
    FakeWebSocket.instances.push(this)
  }

  open() {
    this.readyState = 1
    this.onopen?.()
  }

  emit(event: ServerEvent) {
    this.onmessage?.({ data: JSON.stringify(event) })
  }

  serverClose() {
    this.readyState = 3
    this.onclose?.()
  }
}

describe('native WebSocket transport', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    FakeWebSocket.instances = []
    vi.stubGlobal('WebSocket', FakeWebSocket)
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('opens, handles ready events, and sends typed JSON frames', () => {
    const client = new RealtimeClient()
    const ready = vi.fn()
    const events = vi.fn()
    client.subscribe({ onReady: ready, onEvent: events, onStatus: vi.fn() })
    client.connect('test-token')
    const socket = FakeWebSocket.instances[0]
    expect(socket.url).toContain('/ws?access_token=test-token')
    socket.open()
    const event: ServerEvent = { type: 'ready', user_id: 'user', heartbeat_interval_secs: 30 }
    socket.emit(event)
    expect(ready).toHaveBeenCalledOnce()
    expect(events).toHaveBeenCalledWith(event)
    expect(client.send({ type: 'typing.start', conversation_id: 'conversation' })).toBe(true)
    expect(JSON.parse(socket.send.mock.calls[0][0])).toEqual({ type: 'typing.start', conversation_id: 'conversation' })
    client.disconnect()
  })

  it('backs off and reconnects after an unexpected close', () => {
    const client = new RealtimeClient()
    const statuses: ConnectionStatus[] = []
    client.subscribe({ onReady: vi.fn(), onEvent: vi.fn(), onStatus: (status) => statuses.push(status) })
    client.connect('test-token')
    FakeWebSocket.instances[0].open()
    FakeWebSocket.instances[0].serverClose()
    expect(statuses).toContain('reconnecting')
    expect(FakeWebSocket.instances).toHaveLength(1)
    vi.advanceTimersByTime(999)
    expect(FakeWebSocket.instances).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(FakeWebSocket.instances).toHaveLength(2)
    FakeWebSocket.instances[1].open()
    expect(statuses.at(-1)).toBe('connected')
    client.disconnect()
    vi.runOnlyPendingTimers()
    expect(FakeWebSocket.instances).toHaveLength(2)
  })
})
