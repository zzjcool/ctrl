export type UiLevel = "ok" | "warn" | "fail" | "none"

export interface UiSegment {
  tone?: string
  percent: number
  title?: string
}

export interface UiFoldOptions {
  label: string
  lines: Array<string | null>
  className?: string
}

export interface UiStatOptions {
  label: string
  value: string
  note?: string | null
  emphasis?: boolean
  tone?: string
  inline?: boolean
  segments?: UiSegment[]
  title?: string
}

export interface UiBarOptions {
  percent: number
  tick?: boolean
  direction?: "above" | "below"
  tone?: string
  size?: string
  title?: string
}

export interface UiFillOptions {
  percent: number
  whisker?: number
  tone?: string
  level?: UiLevel | string
  size?: string
  title?: string
}

export interface UiRowOptions {
  label: string
  value: string
  visual: HTMLElement
  dot?: UiLevel | string
  level?: UiLevel | string
  labelSize?: "mid" | "long" | "auto"
  focus?: boolean
  title?: string
}

export interface UiBar {
  percent: number
  highlight?: boolean
  level?: UiLevel | string
  title?: string
}

export interface UiTick {
  text: string
  highlight?: boolean
}

export interface UiChartOptions {
  series: UiBar[]
  axis?: UiTick[]
  title?: string
}

export interface UiRingOptions {
  percent: number
  value: string
  label: string
  level?: UiLevel | string
}

export interface UiTile {
  value: string
  label: string
  note?: string | null
  muted?: boolean
  detail?: string | null
  title?: string
}

export interface UiSectionOptions {
  title: string
  note?: string | null
  tail?: HTMLElement
  body?: HTMLElement | HTMLElement[]
  className?: string
}

export interface UiMetricRowOptions {
  cells: HTMLElement[]
  columns?: "1" | "2"
}

export interface UiScaleOptions {
  marks: number[]
  threshold?: number
  zone?: number
  title?: string
}

export interface UiListOptions {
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

export function barChart(options: UiChartOptions): HTMLElement

export function ring(options: UiRingOptions): HTMLElement

export function tileGrid(options: { items: UiTile[] }): HTMLElement

export function fold(options: UiFoldOptions): HTMLElement

export function metricRow(options: UiMetricRowOptions): HTMLElement

export function scaleBar(options: UiScaleOptions): HTMLElement

export function uiList(options: UiListOptions): HTMLElement
