export interface CardListItem {
  text: string
  items?: CardListItem[]
}

export interface CardTablePayload {
  type: "table"
  headers: string[]
  rows: string[][]
}

export interface CardListPayload {
  type: "list"
  items: CardListItem[]
}

export interface CardCalloutPayload {
  type: "callout"
  variant: "info" | "warn" | "danger" | "success"
  title: string | null
  body: string
}

export type CardPayload = CardTablePayload | CardListPayload | CardCalloutPayload

export type CardChecked = { ok: true; card: CardPayload } | { ok: false; note: string }

export type HtmlChecked = { ok: true; source: string } | { ok: false; note: string }

export const HTML_SOURCE_LIMIT: number

export function renderMarkdown(text: string): string

export function renderMarkdownInline(text: string): string

export interface MarkdownHost {
  textContent: string
  innerHTML: string
}

export function paintMarkdownInline<T extends MarkdownHost>(node: T, text: string): T

export function cardParse(source: string): CardChecked

export type PreviewChecked = { ok: true; paths: string[] } | { ok: false; note: string }

export function htmlParse(source: string, limit?: number): HtmlChecked

export function previewParse(source: string): PreviewChecked

export function isSafeUrl(url: string): boolean
