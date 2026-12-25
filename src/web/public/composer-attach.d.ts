export interface Attachment {
  path: string
  kind: "image" | "video" | "file"
  bytes: number
}

export interface PasteItem {
  kind: "paste"
  id: string
  text: string
  at: number
  order: number
}

export interface ComposerItem {
  kind: "image" | "video" | "file" | "paste"
  path?: string
  bytes?: number
  id?: string
  text?: string
  at?: number
  order?: number
}

export interface AttachmentInput {
  path?: string
  kind?: string
  bytes?: number
  id?: string
  text?: string
  at?: number
  order?: number
}

export function basenameOf(file: unknown): string

export function markerOf(attachment: AttachmentInput): string

export function chipText(file: unknown, bytes?: number): string

export function messageText(prose: unknown, attachments: AttachmentInput[]): string

export function readMarkers(text: unknown): { prose: string; attachments: Attachment[] }

export function setAttachChange(run: (count: number) => void): void

export function setAttachNotify(run: (message: string) => void): void

export function attachmentList(): ComposerItem[]

export function addAttachment(attachment: AttachmentInput): boolean

export function addPasteBlock(block: AttachmentInput): PasteItem | null

export function pasteBlocks(): PasteItem[]

export function syncPasteBlocks(blocks: AttachmentInput[]): boolean

export function dropPasteBlock(id: string): boolean

export function clearPasteBlocks(): boolean

export function dropAttachment(path: string): boolean

export function takeAttachments(): ComposerItem[]

export function putAttachments(list: AttachmentInput[]): void

export function absorbMarkers(text: unknown): string

export function composeMessage(prose: unknown): string

export function composeMessageExact(prose: unknown): string

export function setPasteFormatter(run: ((text: string) => string) | null): void

export function setQuoteFormatter(run: ((text: string) => string) | null): void

export function __resetAttachments(): void
