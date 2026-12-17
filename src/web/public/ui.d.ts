type UiLevel = "ok" | "warn" | "fail" | "none"

interface UiSegment {
  tone?: string
  percent: number
  title?: string
}

interface UiFoldOptions {
  label: string
  lines: Array<string | null>
  className?: string
}

interface UiStatOptions {
  label: string
  value: string
  note?: string | null
  emphasis?: boolean
  tone?: string
  inline?: boolean
  segments?: UiSegment[]
  title?: string
}

interface UiBarOptions {
  percent: number
  tone?: string
  size?: string
  title?: string
}

interface UiFillOptions {
  percent: number
  tone?: string
  level?: UiLevel | string
  size?: string
  title?: string
}

interface UiRowOptions {
  label: string
  value: string
  visual: HTMLElement
  dot?: UiLevel | string
  level?: UiLevel | string
  labelSize?: "mid" | "long" | "auto"
  focus?: boolean
  title?: string
}

interface UiTile {
  value: string
  label: string
  note?: string | null
  muted?: boolean
  detail?: string | null
  title?: string
}

interface UiSectionOptions {
  title: string
  note?: string | null
  tail?: HTMLElement
  body?: HTMLElement | HTMLElement[]
  className?: string
}

interface UiMetricRowOptions {
  cells: HTMLElement[]
  columns?: "1" | "2"
}

interface UiListOptions {
  rows: HTMLElement[]
  className?: string
}

export function levelOf(level: string | null | undefined): UiLevel

export function dotOf(level: string | null | undefined): HTMLElement

export function stackedBar(options: { segments: UiSegment[]; title?: string; inline?: boolean; percent?: number }): HTMLElement

export function fillBar(options: UiFillOptions): HTMLElement

export function meterBar(options: UiBarOptions): HTMLElement

export function dataRow(options: UiRowOptions): HTMLElement

export function statCard(options: UiStatOptions): HTMLElement

export function cardSection(options: UiSectionOptions): HTMLElement

export function tileGrid(options: { items: UiTile[] }): HTMLElement

export function fold(options: UiFoldOptions): HTMLElement

export function metricRow(options: UiMetricRowOptions): HTMLElement

export function uiList(options: UiListOptions): HTMLElement
