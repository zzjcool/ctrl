export const PREVIEW_FILE_LIMIT: number

export function previewSourceTooLarge(source: string): boolean

export function previewName(file: string): string

export function previewRequest(file: string): string

export function previewPaint(host: Element): Element | null

export function previewClick(event: Event): boolean

export function previewKeydown(event: KeyboardEvent): boolean

export function openPreview(file: string, trigger?: Element | null): Promise<HTMLIFrameElement | null> | null

export function closePreview(): Element | null

export function closePreviewNow(): boolean

export function closePreviewFor(file: unknown, url?: unknown): boolean
