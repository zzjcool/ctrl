interface CardListItem {
  text: string
  items?: CardListItem[]
}

interface CardTablePayload {
  type: "table"
  headers: string[]
  rows: string[][]
}

interface CardListPayload {
  type: "list"
  items: CardListItem[]
}

interface CardCalloutPayload {
  type: "callout"
  variant: "info" | "warn" | "danger" | "success"
  title: string | null
  body: string
}

type CardPayload = CardTablePayload | CardListPayload | CardCalloutPayload

type CardChecked = { ok: true; card: CardPayload } | { ok: false; note: string }

type HtmlChecked = { ok: true; source: string } | { ok: false; note: string }

export const HTML_SOURCE_LIMIT: number

export function renderMarkdown(text: string): string

export function renderMarkdownInline(text: string): string

export function openuiHostOf(block: string): { source: string; streaming: boolean } | null

interface MarkdownHost {
  textContent: string
  innerHTML: string
}

export function paintMarkdownInline<T extends MarkdownHost>(node: T, text: string): T

export function cardParse(source: string): CardChecked

type PreviewChecked = { ok: true; paths: string[] } | { ok: false; note: string }

export function htmlParse(source: string, limit?: number): HtmlChecked

export function previewParse(source: string): PreviewChecked

export function isSafeUrl(url: string): boolean
