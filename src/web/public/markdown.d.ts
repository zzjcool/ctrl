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

export function renderMarkdown(text: string): string

export function cardParse(source: string): CardChecked
