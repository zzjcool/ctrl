export const PASTE_PREVIEW_MODE: string

export function pastePreviewAttachment(trigger: Element | null): { kind: string; url: string } | null

export function pastePreviewTitle(trigger: Element | null, fallback: string): string

export function pastePreviewChrome(doc: Document, trigger: Element | null): void

export function pastePreviewMount(doc: Document, body: Element, trigger: Element): HTMLElement | null
