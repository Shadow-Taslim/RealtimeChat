import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { WebSocket } from 'ws'
import { createChatServer, type ChatServerInstance } from './server.js'
import {
  InMemoryObjectStorage,
  inspectUploadBuffer,
  LocalS3ObjectStorage,
  validateStorageKey,
} from './server-storage.js'

// Minimal valid 1x1 PNG buffer
const VALID_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
)
const VALID_PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF', 'utf8')

async function startTestServer(options: Parameters<typeof createChatServer>[0] = {}) {
  const server = await createChatServer({
    enableFrontend: false,
    seedSampleUsers: false,
    storage: options.storage ?? new InMemoryObjectStorage(),
    authRateLimitMax: 200,
    ...options,
  })
  await new Promise<void>((resolve) => {
    server.httpServer.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.httpServer.address()
  if (!address || typeof address === 'string') throw new Error('Expected TCP address')
  return { server, baseUrl: `http://127.0.0.1:${address.port}`, wsUrl: `ws://127.0.0.1:${address.port}/ws` }
}

async function registerAndLogin(baseUrl: string, username: string, email: string) {
  const regRes = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, email, password: 'SecurePassword123' }),
  })
  assert.equal(regRes.status, 201)
  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'SecurePassword123' }),
  })
  assert.equal(loginRes.status, 200)
  const data = (await loginRes.json()) as { access_token: string; user: { id: string; username: string } }
  return { token: data.access_token, user: data.user }
}

function authHeaders(token: string) {
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
}

function connectWs(wsUrl: string, token: string): Promise<{ ws: WebSocket; events: Array<Record<string, unknown>> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsUrl}?access_token=${encodeURIComponent(token)}`)
    const events: Array<Record<string, unknown>> = []
    ws.on('message', (data) => {
      const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>
      events.push(parsed)
      if (parsed.type === 'ready') {
        resolve({ ws, events })
      }
    })
    ws.on('error', reject)
  })
}

async function waitForEvent(
  events: Array<Record<string, unknown>>,
  predicate: (event: Record<string, unknown>) => boolean,
  timeoutMs = 2000,
) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const match = events.find(predicate)
    if (match) return match
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error('Timed out waiting for WebSocket event')
}

describe('storage and upload security', () => {
  it('blocks path traversal keys and confines LocalS3ObjectStorage', async () => {
    assert.throws(() => validateStorageKey('../secret.txt'))
    assert.throws(() => validateStorageKey('/etc/passwd'))
    assert.throws(() => validateStorageKey('attachments\\evil.png'))
    assert.throws(() => validateStorageKey('attachments/a\0b.png'))

    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rustchat-storage-test-'))
    try {
      const storage = new LocalS3ObjectStorage(tmpRoot)
      await storage.putObject('attachments/c1/safe.png', VALID_PNG, 'image/png')
      const got = await storage.getObject('attachments/c1/safe.png')
      assert.ok(got)
      assert.equal(got.body.equals(VALID_PNG), true)
      await assert.rejects(() => storage.getObject('../../etc/passwd'))
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true })
    }
  })

  it('validates magic bytes and rejects dangerous or spoofed payloads', () => {
    const png = inspectUploadBuffer(VALID_PNG, 'photo.png')
    assert.ok(png)
    assert.equal(png.mimeType, 'image/png')
    assert.equal(png.kind, 'image')
    assert.equal(png.width, 1)
    assert.equal(png.height, 1)

    const pdf = inspectUploadBuffer(VALID_PDF, 'doc.pdf')
    assert.ok(pdf)
    assert.equal(pdf.mimeType, 'application/pdf')
    assert.equal(pdf.kind, 'file')

    // Reject PDF for imagesOnly (avatars)
    assert.equal(inspectUploadBuffer(VALID_PDF, 'doc.pdf', { imagesOnly: true }), null)

    // Reject spoofed HTML/XSS disguised as PNG
    assert.equal(inspectUploadBuffer(Buffer.from('<script>alert(1)</script>'), 'photo.png'), null)
    // Reject SVG
    assert.equal(inspectUploadBuffer(Buffer.from('<svg onload="alert(1)"></svg>'), 'icon.svg'), null)
    // Reject Windows PE/MZ executable
    assert.equal(inspectUploadBuffer(Buffer.from([0x4d, 0x5a, 0x90, 0x00]), 'app.bin'), null)
    // Reject ELF executable
    assert.equal(inspectUploadBuffer(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02]), 'elf.bin'), null)
    // Reject empty buffer
    assert.equal(inspectUploadBuffer(Buffer.alloc(0), 'empty.txt'), null)
  })
})

describe('Week 8 server operations, permissions, and failure cases', () => {
  const running: ChatServerInstance[] = []

  afterEach(async () => {
    while (running.length > 0) {
      const s = running.pop()
      if (s) await s.close()
    }
  })

  it('enforces reaction authorization, persistence, deletion, and WebSocket sync', async () => {
    const { server, baseUrl, wsUrl } = await startTestServer()
    running.push(server)

    const alice = await registerAndLogin(baseUrl, 'alice', 'alice@test.local')
    const bob = await registerAndLogin(baseUrl, 'bob', 'bob@test.local')
    const eve = await registerAndLogin(baseUrl, 'eve', 'eve@test.local')

    const convRes = await fetch(`${baseUrl}/api/conversations/direct`, {
      method: 'POST',
      headers: authHeaders(alice.token),
      body: JSON.stringify({ user_id: bob.user.id }),
    })
    assert.equal(convRes.status, 201)
    const conv = (await convRes.json()) as { id: string }

    const msgRes = await fetch(`${baseUrl}/api/conversations/${conv.id}/messages`, {
      method: 'POST',
      headers: authHeaders(alice.token),
      body: JSON.stringify({ content: 'Hello Bob' }),
    })
    assert.equal(msgRes.status, 201)
    const msg = (await msgRes.json()) as { id: string }

    const bobSocket = await connectWs(wsUrl, bob.token)

    // Add valid reaction
    const reactRes = await fetch(`${baseUrl}/api/conversations/${conv.id}/messages/${msg.id}/reactions`, {
      method: 'POST',
      headers: authHeaders(alice.token),
      body: JSON.stringify({ emoji: '👍' }),
    })
    assert.equal(reactRes.status, 200)
    const reactData = (await reactRes.json()) as { reactions: Array<{ emoji: string; count: number }> }
    assert.equal(reactData.reactions[0].emoji, '👍')
    assert.equal(reactData.reactions[0].count, 1)

    // Broadcast received by Bob via WS
    const wsEvent = await waitForEvent(bobSocket.events, (e) => e.type === 'message.reactions')
    assert.equal(wsEvent.message_id, msg.id)

    // Invalid emoji rejected
    const badEmoji = await fetch(`${baseUrl}/api/conversations/${conv.id}/messages/${msg.id}/reactions`, {
      method: 'POST',
      headers: authHeaders(alice.token),
      body: JSON.stringify({ emoji: 'not-an-emoji' }),
    })
    assert.equal(badEmoji.status, 422)

    // Unauthorized outsider rejected
    const eveReact = await fetch(`${baseUrl}/api/conversations/${conv.id}/messages/${msg.id}/reactions`, {
      method: 'POST',
      headers: authHeaders(eve.token),
      body: JSON.stringify({ emoji: '👍' }),
    })
    assert.equal(eveReact.status, 404)

    // Remove reaction
    const removeRes = await fetch(
      `${baseUrl}/api/conversations/${conv.id}/messages/${msg.id}/reactions?emoji=${encodeURIComponent('👍')}`,
      { method: 'DELETE', headers: authHeaders(alice.token) },
    )
    assert.equal(removeRes.status, 200)
    const removed = (await removeRes.json()) as { reactions: unknown[] }
    assert.equal(removed.reactions.length, 0)

    bobSocket.ws.close()
  })

  it('preserves replies, blocks cross-conversation replies, and enforces forwarding permissions', async () => {
    const { server, baseUrl } = await startTestServer()
    running.push(server)

    const alice = await registerAndLogin(baseUrl, 'alice', 'alice@test.local')
    const bob = await registerAndLogin(baseUrl, 'bob', 'bob@test.local')
    const charlie = await registerAndLogin(baseUrl, 'charlie', 'charlie@test.local')

    const c1 = (await (await fetch(`${baseUrl}/api/conversations/direct`, {
      method: 'POST',
      headers: authHeaders(alice.token),
      body: JSON.stringify({ user_id: bob.user.id }),
    })).json()) as { id: string }

    const c2 = (await (await fetch(`${baseUrl}/api/conversations/direct`, {
      method: 'POST',
      headers: authHeaders(alice.token),
      body: JSON.stringify({ user_id: charlie.user.id }),
    })).json()) as { id: string }

    const cBobCharlie = (await (await fetch(`${baseUrl}/api/conversations/direct`, {
      method: 'POST',
      headers: authHeaders(bob.token),
      body: JSON.stringify({ user_id: charlie.user.id }),
    })).json()) as { id: string }

    // Upload an image to c1
    const form = new FormData()
    form.append('file', new Blob([VALID_PNG], { type: 'image/png' }), 'diagram.png')
    const attRes = await fetch(`${baseUrl}/api/conversations/${c1.id}/attachments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${alice.token}` },
      body: form,
    })
    assert.equal(attRes.status, 201)
    const att = (await attRes.json()) as { id: string }

    const m1Res = await fetch(`${baseUrl}/api/conversations/${c1.id}/messages`, {
      method: 'POST',
      headers: authHeaders(alice.token),
      body: JSON.stringify({ content: 'Original note', attachment_ids: [att.id] }),
    })
    assert.equal(m1Res.status, 201)
    const m1 = (await m1Res.json()) as { id: string }

    // Valid reply in same conversation
    const replyRes = await fetch(`${baseUrl}/api/conversations/${c1.id}/messages`, {
      method: 'POST',
      headers: authHeaders(bob.token),
      body: JSON.stringify({ content: 'Reply note', reply_to_message_id: m1.id }),
    })
    assert.equal(replyRes.status, 201)
    const reply = (await replyRes.json()) as { reply_to: { id: string; content: string; attachment_count: number } }
    assert.equal(reply.reply_to.id, m1.id)
    assert.equal(reply.reply_to.content, 'Original note')
    assert.equal(reply.reply_to.attachment_count, 1)

    // Cross-conversation reply rejected
    const crossReply = await fetch(`${baseUrl}/api/conversations/${c2.id}/messages`, {
      method: 'POST',
      headers: authHeaders(alice.token),
      body: JSON.stringify({ content: 'Bad cross reply', reply_to_message_id: m1.id }),
    })
    assert.equal(crossReply.status, 422)

    // Forward from c1 to c2 succeeds and clones attachment safely for Charlie
    const fwdRes = await fetch(`${baseUrl}/api/conversations/${c1.id}/messages/${m1.id}/forward`, {
      method: 'POST',
      headers: authHeaders(alice.token),
      body: JSON.stringify({ target_conversation_id: c2.id }),
    })
    assert.equal(fwdRes.status, 201)
    const fwd = (await fwdRes.json()) as {
      forwarded_from: { sender_username: string }
      attachments: Array<{ id: string; url: string }>
    }
    assert.equal(fwd.forwarded_from.sender_username, 'alice')
    assert.equal(fwd.attachments.length, 1)

    // Charlie CAN download forwarded attachment in c2, CANNOT download original attachment in c1
    const charlieFwdDl = await fetch(`${baseUrl}${fwd.attachments[0].url}`, {
      headers: { Authorization: `Bearer ${charlie.token}` },
    })
    assert.equal(charlieFwdDl.status, 200)
    const charlieOrigDl = await fetch(`${baseUrl}/api/attachments/${att.id}`, {
      headers: { Authorization: `Bearer ${charlie.token}` },
    })
    assert.equal(charlieOrigDl.status, 403)

    // Alice cannot forward into cBobCharlie where she is not a member
    const badFwd = await fetch(`${baseUrl}/api/conversations/${c1.id}/messages/${m1.id}/forward`, {
      method: 'POST',
      headers: authHeaders(alice.token),
      body: JSON.stringify({ target_conversation_id: cBobCharlie.id }),
    })
    assert.equal(badFwd.status, 403)
  })

  it('enforces attachment size limits, magic-byte validation, private access, and avatars', async () => {
    const { server, baseUrl } = await startTestServer({ maxAttachmentBytes: 256, maxAvatarBytes: 256 })
    running.push(server)

    const alice = await registerAndLogin(baseUrl, 'alice', 'alice@test.local')
    const bob = await registerAndLogin(baseUrl, 'bob', 'bob@test.local')
    const outsider = await registerAndLogin(baseUrl, 'outsider', 'outsider@test.local')

    const conv = (await (await fetch(`${baseUrl}/api/conversations/direct`, {
      method: 'POST',
      headers: authHeaders(alice.token),
      body: JSON.stringify({ user_id: bob.user.id }),
    })).json()) as { id: string }

    // Oversized attachment -> 413
    const bigForm = new FormData()
    bigForm.append('file', new Blob([Buffer.alloc(300, 0x41)], { type: 'text/plain' }), 'big.txt')
    const bigRes = await fetch(`${baseUrl}/api/conversations/${conv.id}/attachments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${alice.token}` },
      body: bigForm,
    })
    assert.equal(bigRes.status, 413)

    // Dangerous HTML disguised as PNG -> 415
    const evilForm = new FormData()
    evilForm.append('file', new Blob(['<html><script>alert(1)</script></html>'], { type: 'image/png' }), 'evil.png')
    const evilRes = await fetch(`${baseUrl}/api/conversations/${conv.id}/attachments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${alice.token}` },
      body: evilForm,
    })
    assert.equal(evilRes.status, 415)

    // Valid PDF upload & secure download
    const pdfForm = new FormData()
    pdfForm.append('file', new Blob([VALID_PDF], { type: 'application/pdf' }), '../../secret.pdf')
    const pdfRes = await fetch(`${baseUrl}/api/conversations/${conv.id}/attachments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${alice.token}` },
      body: pdfForm,
    })
    assert.equal(pdfRes.status, 201)
    const pdfMeta = (await pdfRes.json()) as { id: string; filename: string; url: string }
    assert.equal(pdfMeta.filename, 'secret.pdf')
    assert.equal('storage_key' in pdfMeta, false)

    // Unauthenticated download blocked
    const anonDl = await fetch(`${baseUrl}${pdfMeta.url}`)
    assert.equal(anonDl.status, 401)

    // Outsider download blocked
    const outsiderDl = await fetch(`${baseUrl}${pdfMeta.url}`, {
      headers: { Authorization: `Bearer ${outsider.token}` },
    })
    assert.equal(outsiderDl.status, 403)

    // Member download succeeds with nosniff + attachment disposition
    const memberDl = await fetch(`${baseUrl}${pdfMeta.url}`, {
      headers: { Authorization: `Bearer ${bob.token}` },
    })
    assert.equal(memberDl.status, 200)
    assert.equal(memberDl.headers.get('x-content-type-options'), 'nosniff')
    assert.match(memberDl.headers.get('content-disposition') || '', /^attachment;/)

    // Avatar upload & authenticated retrieval
    const avatarForm = new FormData()
    avatarForm.append('file', new Blob([VALID_PNG], { type: 'image/png' }), 'avatar.png')
    const avatarRes = await fetch(`${baseUrl}/api/users/me/avatar`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${alice.token}` },
      body: avatarForm,
    })
    assert.equal(avatarRes.status, 200)
    const updatedUser = (await avatarRes.json()) as { avatar_url: string | null }
    assert.ok(updatedUser.avatar_url)

    const anonAvatar = await fetch(`${baseUrl}${updatedUser.avatar_url}`)
    assert.equal(anonAvatar.status, 401)
    const authAvatar = await fetch(`${baseUrl}${updatedUser.avatar_url}`, {
      headers: { Authorization: `Bearer ${bob.token}` },
    })
    assert.equal(authAvatar.status, 200)
    assert.equal(authAvatar.headers.get('content-type'), 'image/png')
  })

  it('returns only authorized message and conversation search results', async () => {
    const { server, baseUrl } = await startTestServer()
    running.push(server)

    const alice = await registerAndLogin(baseUrl, 'alice', 'alice@test.local')
    const bob = await registerAndLogin(baseUrl, 'bob', 'bob@test.local')
    const eve = await registerAndLogin(baseUrl, 'eve', 'eve@test.local')

    const cAliceBob = (await (await fetch(`${baseUrl}/api/conversations/direct`, {
      method: 'POST',
      headers: authHeaders(alice.token),
      body: JSON.stringify({ user_id: bob.user.id }),
    })).json()) as { id: string }

    const cBobEve = (await (await fetch(`${baseUrl}/api/conversations/direct`, {
      method: 'POST',
      headers: authHeaders(bob.token),
      body: JSON.stringify({ user_id: eve.user.id }),
    })).json()) as { id: string }

    await fetch(`${baseUrl}/api/conversations/${cAliceBob.id}/messages`, {
      method: 'POST',
      headers: authHeaders(alice.token),
      body: JSON.stringify({ content: 'Project phoenix kickoff agenda' }),
    })
    await fetch(`${baseUrl}/api/conversations/${cBobEve.id}/messages`, {
      method: 'POST',
      headers: authHeaders(eve.token),
      body: JSON.stringify({ content: 'Secret phoenix budget for Eve only' }),
    })

    // Alice searches 'phoenix' -> must ONLY see cAliceBob message, never cBobEve
    const aliceSearch = await fetch(`${baseUrl}/api/messages/search?q=phoenix`, {
      headers: authHeaders(alice.token),
    })
    assert.equal(aliceSearch.status, 200)
    const searchData = (await aliceSearch.json()) as {
      items: Array<{ conversation_id: string; message: { content: string } }>
    }
    assert.equal(searchData.items.length, 1)
    assert.equal(searchData.items[0].conversation_id, cAliceBob.id)

    // Alice searching inside cBobEve -> 404
    const scopedDenied = await fetch(
      `${baseUrl}/api/messages/search?q=phoenix&conversation_id=${cBobEve.id}`,
      { headers: authHeaders(alice.token) },
    )
    assert.equal(scopedDenied.status, 404)

    // Conversation search filters by peer username / name
    const convSearch = await fetch(`${baseUrl}/api/conversations?q=bob`, {
      headers: authHeaders(alice.token),
    })
    assert.equal(convSearch.status, 200)
    const convData = (await convSearch.json()) as { items: Array<{ id: string }> }
    assert.equal(convData.items.length, 1)
    assert.equal(convData.items[0].id, cAliceBob.id)
  })
})
