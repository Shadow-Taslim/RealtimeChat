import { useEffect, useState } from 'react'
import { http } from '@/lib/api'

interface CacheEntry {
  blobUrl: string
  refs: number
}

const blobCache = new Map<string, CacheEntry>()

export function useProtectedBlobUrl(url: string | null | undefined, enabled = true) {
  const [resolved, setResolved] = useState<{ url: string; blobUrl: string | null; error: boolean } | null>(null)

  const canLoad = Boolean(url && enabled && typeof URL.createObjectURL === 'function')
  const cachedUrl = canLoad && url ? blobCache.get(url)?.blobUrl || null : null

  useEffect(() => {
    if (!url || !canLoad) return

    const existing = blobCache.get(url)
    if (existing) {
      existing.refs += 1
      return () => {
        existing.refs -= 1
        if (existing.refs <= 0) {
          URL.revokeObjectURL(existing.blobUrl)
          blobCache.delete(url)
        }
      }
    }

    let cancelled = false
    let ownedEntry: CacheEntry | null = null

    http
      .get<Blob>(url, { responseType: 'blob' })
      .then((response) => {
        if (cancelled) return
        const cached = blobCache.get(url)
        if (cached) {
          cached.refs += 1
          ownedEntry = cached
          setResolved({ url, blobUrl: cached.blobUrl, error: false })
          return
        }
        const blobUrl = URL.createObjectURL(response.data)
        ownedEntry = { blobUrl, refs: 1 }
        blobCache.set(url, ownedEntry)
        setResolved({ url, blobUrl, error: false })
      })
      .catch(() => {
        if (!cancelled) {
          setResolved({ url, blobUrl: null, error: true })
        }
      })

    return () => {
      cancelled = true
      if (ownedEntry) {
        ownedEntry.refs -= 1
        if (ownedEntry.refs <= 0) {
          URL.revokeObjectURL(ownedEntry.blobUrl)
          blobCache.delete(url)
        }
      }
    }
  }, [url, canLoad])

  if (!canLoad || !url) {
    return { blobUrl: null, loading: false, error: false }
  }
  if (cachedUrl) {
    return { blobUrl: cachedUrl, loading: false, error: false }
  }
  if (resolved && resolved.url === url) {
    return { blobUrl: resolved.blobUrl, loading: false, error: resolved.error }
  }
  return { blobUrl: null, loading: true, error: false }
}

export async function downloadProtectedAttachment(url: string, filename: string): Promise<void> {
  const separator = url.includes('?') ? '&' : '?'
  const response = await http.get<Blob>(`${url}${separator}download=1`, { responseType: 'blob' })
  if (typeof URL.createObjectURL !== 'function') return
  const blobUrl = URL.createObjectURL(response.data)
  try {
    const link = document.createElement('a')
    link.href = blobUrl
    link.download = filename
    document.body.appendChild(link)
    link.click()
    link.remove()
  } finally {
    setTimeout(() => URL.revokeObjectURL(blobUrl), 1000)
  }
}
