export type ChipTone = "neutral" | "busy" | "ok" | "warn" | "fail" | "muted"

export type ChipVariant = "pill" | "dot" | "count"

export const CHIP_TONES: readonly ChipTone[]

export const CHIP_VARIANTS: readonly ChipVariant[]

export const CHIP_ATTR: string

export const CHIP_VARIANT_ATTR: string

export interface ChipOptions {
  label?: string | number
  text?: string | number
  tone?: ChipTone | string
  state?: string
  variant?: ChipVariant
  title?: string
  id?: string
  icon?: string
  iconClassName?: string
  className?: string
  tag?: string
  attrs?: Record<string, string | number>
  doc?: any
}

export function chipToneOf(value: unknown): ChipTone

export function chipMarkup(options: ChipOptions): string

export function createChip(options: ChipOptions): any
