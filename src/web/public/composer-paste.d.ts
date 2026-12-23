export interface PasteBlock {
  id: string
  text: string
  at: number
  order: number
}

export interface ParsedDraft {
  text: string
  blocks: PasteBlock[]
  quotes: unknown[]
}

export const PASTE_COLLAPSE_CHARS: number

export const PASTE_COLLAPSE_LINES: number

export const PASTE_DRAFT_KEY: string

export const HANDLED_PASTE_MS: number

export const BEFORE_INPUT_DEDUP_MS: number

export function pasteCharCount(text: unknown): number

export function pasteLineCount(text: unknown): number

export function shouldCollapsePaste(text: unknown): boolean

export function pastePreview(text: unknown): string

export function pasteMeta(text: unknown): string

export function adjustBlockAnchors(prev: unknown, next: unknown, blocks: PasteBlock[]): PasteBlock[]

export function resolvePasteText(value: unknown, blocks: PasteBlock[]): string

export function encodeDraft(text: unknown, blocks: PasteBlock[], quotes?: unknown): string

export function parseDraft(raw: unknown): ParsedDraft | null

export function readStoredDraft(storage: unknown): ParsedDraft | null

export function writeStoredDraft(storage: unknown, text: unknown, blocks: PasteBlock[], quotes?: unknown): boolean

export function createComposerPaste(options: unknown): any
