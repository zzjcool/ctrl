export interface PasteBlock {
  kind?: "paste"
  id: string
  text: string
  at: number
  order: number
}

export interface DraftFileItem {
  kind: "image" | "file"
  path: string
  bytes: number
}

export interface DraftPasteItem extends PasteBlock {
  kind: "paste"
}

export type DraftItem = DraftFileItem | DraftPasteItem

export interface ParsedDraft {
  text: string
  items: DraftItem[]
  blocks: DraftPasteItem[]
  quotes: unknown[] | null
}

export const PASTE_COLLAPSE_CHARS: number

export const PASTE_COLLAPSE_LINES: number

export const PASTE_DRAFT_KEY: string

export function pasteCharCount(text: unknown): number

export function pasteLineCount(text: unknown): number

export function shouldCollapsePaste(text: unknown): boolean

export function pastePreview(text: unknown): string

export function pasteMeta(text: unknown): string

export function diffSpan(prev: unknown, next: unknown): { prefix: number; suffix: number }

export function adjustBlockAnchors(prev: unknown, next: unknown, blocks: PasteBlock[]): PasteBlock[]

export function resolvePasteText(value: unknown, blocks: PasteBlock[]): string

export function encodeDraft(text: unknown, items: Array<DraftItem | PasteBlock>, quotes?: unknown): string

export function parseDraft(raw: unknown, textLength?: number): ParsedDraft | null

export function readStoredDraft(storage: unknown): ParsedDraft | null

export function writeStoredDraft(storage: unknown, text: unknown, items: DraftItem[], quotes?: unknown): boolean

export function createComposerPaste(options: unknown): any
