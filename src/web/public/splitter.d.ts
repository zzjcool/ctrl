export type SplitterKind = "rail" | "work" | "pane"

export const SPLITTER_BOUNDS: Record<SplitterKind, readonly [number, number]>

export const SPLITTER_KEYS: Record<SplitterKind, string>

export function clampWidth(kind: SplitterKind | string, width: number | string): number

export interface SplitterSession {
  sync: () => void
  apply: (kind: SplitterKind, width: number) => number
  reset: (kind: SplitterKind) => void
  widths: Record<SplitterKind, number | null>
  handles: unknown[]
}

export function mountSplitters(doc: unknown, win: unknown): SplitterSession | null
