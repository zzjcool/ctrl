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
  originalName?: string
  displayName?: string
}

interface PreparedUpload {
  prepared: true
  name: string
  type: string
  size: number
  bytes: ArrayBuffer
}

export function uploadErrorMessage(error: unknown): string
export function uploadTooLargeError(limit: number): Error
export function byteText(value: unknown): string
export function percentText(loaded: unknown, total: unknown): string
export function progressText(loaded: unknown, total: unknown): string
export function createProgress(nodes: { box?: unknown; bar?: unknown; text?: unknown }): AttachProgress
export function prepareUpload(file: unknown): Promise<PreparedUpload>
export function isPreparedUpload(file: unknown): boolean
export function uploadAttachment(file: unknown, onProgress?: (loaded: number, total: number) => void): Promise<SavedAttachment>
export function collectTransferFiles(data: unknown): unknown[]
