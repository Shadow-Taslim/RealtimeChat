import { useState } from 'react'
import { Download, FileText, ImageOff, LoaderCircle, Maximize2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { formatFileSize } from '@/lib/format'
import { downloadProtectedAttachment, useProtectedBlobUrl } from '@/lib/protected-media'
import { cn } from '@/lib/utils'
import type { Attachment } from '@/types/chat'

interface AttachmentPreviewListProps {
  attachments: Attachment[]
  own: boolean
}

export function AttachmentPreviewList({ attachments, own }: AttachmentPreviewListProps) {
  const [lightbox, setLightbox] = useState<{ attachment: Attachment; blobUrl: string } | null>(null)
  const [downloadError, setDownloadError] = useState<string | null>(null)

  if (attachments.length === 0) return null

  const triggerDownload = async (attachment: Attachment) => {
    setDownloadError(null)
    try {
      await downloadProtectedAttachment(attachment.url, attachment.filename)
    } catch {
      setDownloadError(`Could not download ${attachment.filename}.`)
    }
  }

  return (
    <div className="mt-2 space-y-2">
      {attachments.map((attachment) =>
        attachment.kind === 'image' ? (
          <ImageAttachmentCard
            key={attachment.id}
            attachment={attachment}
            own={own}
            onOpen={(blobUrl) => setLightbox({ attachment, blobUrl })}
            onDownload={() => void triggerDownload(attachment)}
          />
        ) : (
          <FileAttachmentCard
            key={attachment.id}
            attachment={attachment}
            own={own}
            onDownload={() => triggerDownload(attachment)}
          />
        ),
      )}

      {downloadError && (
        <p className={cn('text-xs', own ? 'text-primary-foreground/90 underline' : 'text-destructive')} role="alert">
          {downloadError}
        </p>
      )}

      <Dialog open={Boolean(lightbox)} onOpenChange={(open) => !open && setLightbox(null)}>
        <DialogContent className="max-w-3xl overflow-hidden p-0">
          {lightbox && (
            <>
              <DialogHeader className="border-b px-6 py-4 pr-14">
                <DialogTitle className="truncate text-base">{lightbox.attachment.filename}</DialogTitle>
                <DialogDescription>
                  {lightbox.attachment.mime_type} · {formatFileSize(lightbox.attachment.size_bytes)}
                  {lightbox.attachment.width && lightbox.attachment.height
                    ? ` · ${lightbox.attachment.width}×${lightbox.attachment.height}`
                    : ''}
                </DialogDescription>
              </DialogHeader>
              <div className="flex max-h-[70dvh] items-center justify-center bg-secondary/40 p-4">
                <img
                  src={lightbox.blobUrl}
                  alt={lightbox.attachment.filename}
                  className="max-h-[64dvh] max-w-full rounded-md object-contain"
                />
              </div>
              <div className="flex justify-end border-t px-6 py-3">
                <Button variant="outline" onClick={() => void triggerDownload(lightbox.attachment)}>
                  <Download /> Download original
                </Button>
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}

function ImageAttachmentCard({
  attachment,
  own,
  onOpen,
  onDownload,
}: {
  attachment: Attachment
  own: boolean
  onOpen: (blobUrl: string) => void
  onDownload: () => void
}) {
  const { blobUrl, loading, error } = useProtectedBlobUrl(attachment.url, true)

  if (loading) {
    return (
      <div
        className={cn(
          'flex h-44 w-64 max-w-full items-center justify-center rounded-md border',
          own ? 'border-primary-foreground/20 bg-primary-foreground/10' : 'border-border bg-background/60',
        )}
      >
        <LoaderCircle className="size-5 animate-spin opacity-70" />
      </div>
    )
  }

  if (error || !blobUrl) {
    return (
      <div
        className={cn(
          'flex items-center gap-3 rounded-md border px-3 py-2.5 text-xs',
          own ? 'border-primary-foreground/25 bg-primary-foreground/10' : 'border-border bg-background/70',
        )}
      >
        <ImageOff className="size-4 shrink-0 opacity-75" />
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium">{attachment.filename}</p>
          <p className="opacity-75">{formatFileSize(attachment.size_bytes)}</p>
        </div>
        <Button
          type="button"
          size="sm"
          variant={own ? 'secondary' : 'outline'}
          className="h-9"
          onClick={onDownload}
        >
          <Download className="size-3.5" /> Save
        </Button>
      </div>
    )
  }

  return (
    <div className="group/att relative overflow-hidden rounded-md border border-black/10 dark:border-white/10">
      <button
        type="button"
        onClick={() => onOpen(blobUrl)}
        className="block w-full cursor-pointer overflow-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        aria-label={`Preview image ${attachment.filename}`}
      >
        <img
          src={blobUrl}
          alt={attachment.filename}
          className="max-h-72 w-full max-w-sm rounded-md object-cover transition-transform duration-150 group-hover/att:scale-[1.01]"
        />
      </button>
      <div className="flex items-center justify-between gap-2 bg-black/55 px-2.5 py-1 text-[11px] text-white backdrop-blur-xs">
        <span className="truncate">{attachment.filename}</span>
        <span className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => onOpen(blobUrl)}
            className="rounded p-1 hover:bg-white/20"
            aria-label={`Expand ${attachment.filename}`}
            title="Expand preview"
          >
            <Maximize2 className="size-3" />
          </button>
          <button
            type="button"
            onClick={onDownload}
            className="rounded p-1 hover:bg-white/20"
            aria-label={`Download ${attachment.filename}`}
            title="Download image"
          >
            <Download className="size-3" />
          </button>
        </span>
      </div>
    </div>
  )
}

function FileAttachmentCard({
  attachment,
  own,
  onDownload,
}: {
  attachment: Attachment
  own: boolean
  onDownload: () => Promise<void>
}) {
  const [downloading, setDownloading] = useState(false)

  const handleClick = async () => {
    setDownloading(true)
    try {
      await onDownload()
    } finally {
      setDownloading(false)
    }
  }

  return (
    <div
      className={cn(
        'flex min-w-52 items-center gap-3 rounded-md border px-3 py-2.5',
        own
          ? 'border-primary-foreground/25 bg-primary-foreground/10 text-primary-foreground'
          : 'border-border bg-background/80 text-foreground',
      )}
    >
      <span
        className={cn(
          'grid size-9 shrink-0 place-items-center rounded-md',
          own ? 'bg-primary-foreground/15' : 'bg-secondary',
        )}
      >
        <FileText className="size-4" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-xs font-semibold">{attachment.filename}</p>
        <p className={cn('font-mono text-[10px]', own ? 'text-primary-foreground/75' : 'text-muted-foreground')}>
          {formatFileSize(attachment.size_bytes)}
        </p>
      </div>
      <Button
        type="button"
        variant={own ? 'secondary' : 'outline'}
        size="icon"
        className="size-9 shrink-0"
        disabled={downloading}
        onClick={() => void handleClick()}
        aria-label={`Download ${attachment.filename}`}
        title={`Download ${attachment.filename}`}
      >
        {downloading ? <LoaderCircle className="size-4 animate-spin" /> : <Download className="size-4" />}
      </Button>
    </div>
  )
}
