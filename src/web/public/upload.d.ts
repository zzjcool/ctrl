interface AttachProgress {
  begin: (name?: string) => void
  feed: (loaded: number, total: number) => void
  end: () => void
}

interface SavedAttachment {
  id: string
  path: string
  bytes: number
  kind: "image" | "video" | "text" | "binary"
}

export function uploadErrorMessage(error: unknown): string
export function byteText(value: unknown): string
export function percentText(loaded: unknown, total: unknown): string
export function progressText(loaded: unknown, total: unknown): string
export function createProgress(nodes: { box?: unknown; bar?: unknown; text?: unknown }): AttachProgress
export function uploadAttachment(file: unknown, onProgress?: (loaded: number, total: number) => void): Promise<SavedAttachment>
