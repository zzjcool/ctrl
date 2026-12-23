interface Attachment {
  path: string
  kind: "image" | "file"
  bytes: number
}

interface AttachmentInput {
  path: string
  kind?: string
  bytes?: number
}

export function basenameOf(file: unknown): string

export function markerOf(attachment: AttachmentInput): string

export function chipText(file: unknown, bytes?: number): string

export function messageText(prose: unknown, attachments: AttachmentInput[]): string

export function readMarkers(text: unknown): { prose: string; attachments: Attachment[] }

export function setAttachChange(run: (count: number) => void): void

export function setAttachNotify(run: (message: string) => void): void

export function attachmentList(): Attachment[]

export function addAttachment(attachment: AttachmentInput): boolean

export function dropAttachment(path: string): boolean

export function takeAttachments(): Attachment[]

export function putAttachments(list: AttachmentInput[]): void

export function absorbMarkers(text: unknown): string

export function composeMessage(prose: unknown): string

export function composeMessageExact(prose: unknown): string

export function setPasteFormatter(run: ((text: string) => string) | null): void

export function __resetAttachments(): void
