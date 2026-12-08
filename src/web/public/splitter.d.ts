export type SplitterKind = "rail" | "work" | "pane"

export const SPLITTER_BOUNDS: Record<SplitterKind, readonly [number, number]>

export const SPLITTER_KEYS: Record<SplitterKind, string>

export interface SplitterTrack {
  id: string
  vars: string[]
  bounds: [number, number]
  defaultPx: number
  storageKey: string
  handle: string
  host: string
  moving: string
  sign: number
  prePaint: boolean
}

export interface TrackSpec {
  id: string
  cssVar: string | string[]
  min: number
  max: number
  defaultPx?: number
  storageKey?: string
  handle?: string
  host?: string
  moving?: string
  sign?: number
  prePaint?: boolean
}

export function registerTrack(spec: TrackSpec): SplitterTrack

export function trackOf(id: string): SplitterTrack | null

export function trackIds(): string[]

export function forgetTrack(id: string): boolean

export function clampWidth(kind: SplitterKind | string, width: number | string): number

export interface SplitterSession {
  sync: () => void
  apply: (kind: SplitterKind, width: number) => number
  reset: (kind: SplitterKind) => void
  widths: Record<SplitterKind, number | null>
  handles: unknown[]
}

export function mountSplitters(doc: unknown, win: unknown): SplitterSession | null
