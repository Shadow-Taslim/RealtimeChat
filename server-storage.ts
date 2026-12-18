import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024 // 10 MiB
export const MAX_AVATAR_BYTES = 2 * 1024 * 1024 // 2 MiB
export const MAX_ATTACHMENTS_PER_MESSAGE = 10

export interface StoredObject {
  key: string
  body: Buffer
  contentType: string
  sizeBytes: number
}

export interface ObjectStorage {
  putObject(key: string, body: Buffer, contentType: string): Promise<void>
  getObject(key: string): Promise<StoredObject | null>
  deleteObject(key: string): Promise<void>
}

const SAFE_KEY_REGEX = /^[a-z0-9/_-]+\.[a-z0-9]+$/i

export function validateStorageKey(key: string): string {
  if (!key || key.includes('..') || key.startsWith('/') || key.includes('\\') || key.includes('\0') || !SAFE_KEY_REGEX.test(key)) {
    throw new Error('Invalid object storage key')
  }
  return key
}

export class LocalS3ObjectStorage implements ObjectStorage {
  private readonly rootDir: string
  private readonly metadata = new Map<string, { contentType: string; sizeBytes: number }>()

  constructor(rootDir: string) {
    this.rootDir = path.resolve(rootDir)
  }

  private resolveSafePath(key: string): string {
    const validKey = validateStorageKey(key)
    const resolved = path.resolve(this.rootDir, validKey)
    const rootWithSep = this.rootDir.endsWith(path.sep) ? this.rootDir : `${this.rootDir}${path.sep}`
    if (!resolved.startsWith(rootWithSep)) {
      throw new Error('Storage path traversal blocked')
    }
    return resolved
  }

  async putObject(key: string, body: Buffer, contentType: string): Promise<void> {
    const target = this.resolveSafePath(key)
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, body)
    this.metadata.set(key, { contentType, sizeBytes: body.length })
  }

  async getObject(key: string): Promise<StoredObject | null> {
    const target = this.resolveSafePath(key)
    try {
      const body = await fs.readFile(target)
      const meta = this.metadata.get(key)
      return {
        key,
        body,
        contentType: meta?.contentType || 'application/octet-stream',
        sizeBytes: body.length,
      }
    } catch {
      return null
    }
  }

  async deleteObject(key: string): Promise<void> {
    const target = this.resolveSafePath(key)
    this.metadata.delete(key)
    await fs.rm(target, { force: true })
  }
}

export class InMemoryObjectStorage implements ObjectStorage {
  private readonly objects = new Map<string, StoredObject>()

  async putObject(key: string, body: Buffer, contentType: string): Promise<void> {
    const validKey = validateStorageKey(key)
    this.objects.set(validKey, {
      key: validKey,
      body: Buffer.from(body),
      contentType,
      sizeBytes: body.length,
    })
  }

  async getObject(key: string): Promise<StoredObject | null> {
    const validKey = validateStorageKey(key)
    return this.objects.get(validKey) || null
  }

  async deleteObject(key: string): Promise<void> {
    const validKey = validateStorageKey(key)
    this.objects.delete(validKey)
  }
}

export interface DetectedUploadType {
  mimeType: string
  extension: string
  kind: 'image' | 'file'
  width: number | null
  height: number | null
}

function isDangerousBinary(buf: Buffer): boolean {
  if (buf.length >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) return true // PE/MZ executable
  if (buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return true // ELF
  if (buf.length >= 4 && buf[0] === 0xca && buf[1] === 0xfe && buf[2] === 0xba && buf[3] === 0xbe) return true // Mach-O fat
  if (buf.length >= 4 && ((buf[0] === 0xcf || buf[0] === 0xce) && buf[1] === 0xfa && buf[2] === 0xed && buf[3] === 0xfe)) return true // Mach-O
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) return true // ZIP/JAR/DOCX
  return false
}

function parsePngDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24) return null
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
}

function parseGifDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 10) return null
  return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) }
}

function parseJpegDimensions(buf: Buffer): { width: number; height: number } | null {
  let offset = 2
  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff) break
    const marker = buf[offset + 1]
    offset += 2
    if (marker === 0xd8 || marker === 0xd9) continue
    if (offset + 2 > buf.length) break
    const segmentLength = buf.readUInt16BE(offset)
    if (segmentLength < 2 || offset + segmentLength > buf.length) break
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    if (isSof && offset + 7 <= buf.length) {
      return {
        height: buf.readUInt16BE(offset + 3),
        width: buf.readUInt16BE(offset + 5),
      }
    }
    offset += segmentLength
  }
  return null
}

function parseWebpDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 30) return null
  const chunk = buf.toString('ascii', 12, 16)
  if (chunk === 'VP8 ' && buf.length >= 30) {
    return {
      width: buf.readUInt16LE(26) & 0x3fff,
      height: buf.readUInt16LE(28) & 0x3fff,
    }
  }
  if (chunk === 'VP8L' && buf.length >= 25) {
    const bits = buf.readUInt32LE(21)
    return {
      width: (bits & 0x3fff) + 1,
      height: ((bits >> 14) & 0x3fff) + 1,
    }
  }
  if (chunk === 'VP8X' && buf.length >= 30) {
    const width = 1 + buf[24] + (buf[25] << 8) + (buf[26] << 16)
    const height = 1 + buf[27] + (buf[28] << 8) + (buf[29] << 16)
    return { width, height }
  }
  return null
}

function looksLikeSafeUtf8Text(buf: Buffer): string | null {
  // Reject NUL bytes or disallowed control characters (allow \t, \n, \r).
  for (let i = 0; i < buf.length; i += 1) {
    const byte = buf[i]
    if (byte === 0) return null
    if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d) {
      return null
    }
  }
  let text: string
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true })
    text = decoder.decode(buf)
  } catch {
    return null
  }
  const head = text.trimStart().slice(0, 512).toLowerCase()
  const dangerousSnippets = [
    '<html',
    '<!doctype',
    '<script',
    '<svg',
    '<iframe',
    '<object',
    '<embed',
    '<?php',
    '#!/',
  ]
  if (dangerousSnippets.some((snippet) => head.includes(snippet))) {
    return null
  }
  if (/<script[\s>]/i.test(text) || /<svg[\s>]/i.test(text)) {
    return null
  }
  return text
}

const SAFE_TEXT_EXTENSIONS: Record<string, { mimeType: string; extension: string }> = {
  '.txt': { mimeType: 'text/plain', extension: 'txt' },
  '.md': { mimeType: 'text/markdown', extension: 'md' },
  '.csv': { mimeType: 'text/csv', extension: 'csv' },
  '.json': { mimeType: 'application/json', extension: 'json' },
}

const BLOCKED_EXTENSIONS = new Set([
  '.html', '.htm', '.xhtml', '.svg', '.js', '.mjs', '.cjs', '.ts', '.jsx', '.tsx',
  '.exe', '.dll', '.bat', '.cmd', '.sh', '.bash', '.ps1', '.php', '.py', '.rb', '.pl',
  '.jar', '.msi', '.app', '.dmg', '.vbs', '.scr',
])

export function inspectUploadBuffer(
  buf: Buffer,
  originalFilename: string,
  options: { imagesOnly?: boolean } = {},
): DetectedUploadType | null {
  if (!buf || buf.length === 0) return null
  if (isDangerousBinary(buf)) return null

  const ext = path.extname(originalFilename || '').toLowerCase()
  if (BLOCKED_EXTENSIONS.has(ext)) {
    return null
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    const dims = parsePngDimensions(buf)
    if (!dims || dims.width <= 0 || dims.height <= 0) return null
    return { mimeType: 'image/png', extension: 'png', kind: 'image', width: dims.width, height: dims.height }
  }

  // JPEG: FF D8 FF
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    const dims = parseJpegDimensions(buf)
    return {
      mimeType: 'image/jpeg',
      extension: 'jpg',
      kind: 'image',
      width: dims?.width ?? null,
      height: dims?.height ?? null,
    }
  }

  // GIF: GIF87a / GIF89a
  if (buf.length >= 6) {
    const sig = buf.toString('ascii', 0, 6)
    if (sig === 'GIF87a' || sig === 'GIF89a') {
      const dims = parseGifDimensions(buf)
      if (!dims || dims.width <= 0 || dims.height <= 0) return null
      return { mimeType: 'image/gif', extension: 'gif', kind: 'image', width: dims.width, height: dims.height }
    }
  }

  // WebP: RIFF....WEBP
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const dims = parseWebpDimensions(buf)
    return {
      mimeType: 'image/webp',
      extension: 'webp',
      kind: 'image',
      width: dims?.width ?? null,
      height: dims?.height ?? null,
    }
  }

  if (options.imagesOnly) {
    return null
  }

  // PDF: %PDF-
  if (buf.length >= 5 && buf.toString('ascii', 0, 5) === '%PDF-') {
    return { mimeType: 'application/pdf', extension: 'pdf', kind: 'file', width: null, height: null }
  }

  // Safe UTF-8 plain text / markdown / csv / json
  const safeText = looksLikeSafeUtf8Text(buf)
  if (safeText !== null) {
    const textType = SAFE_TEXT_EXTENSIONS[ext] || { mimeType: 'text/plain', extension: 'txt' }
    if (textType.extension === 'json') {
      try {
        JSON.parse(safeText)
      } catch {
        return null
      }
    }
    return {
      mimeType: textType.mimeType,
      extension: textType.extension,
      kind: 'file',
      width: null,
      height: null,
    }
  }

  return null
}

export function sanitizeOriginalFilename(raw: string): string {
  const base = path.basename(raw || '').replace(/[\u0000-\u001f\u007f"\\/;<>|:*?]/g, '_').trim()
  if (!base || base === '.' || base === '..') return 'attachment'
  return base.slice(0, 160)
}

export function generateAttachmentStorageKey(conversationId: string, extension: string): string {
  const safeConv = conversationId.replace(/[^a-z0-9-]/gi, '')
  const safeExt = extension.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'bin'
  return validateStorageKey(`attachments/${safeConv}/${crypto.randomUUID()}.${safeExt}`)
}

export function generateAvatarStorageKey(userId: string, extension: string): string {
  const safeUser = userId.replace(/[^a-z0-9-]/gi, '')
  const safeExt = extension.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'png'
  return validateStorageKey(`avatars/${safeUser}/${crypto.randomUUID()}.${safeExt}`)
}
