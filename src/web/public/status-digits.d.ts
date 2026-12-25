export const DIGIT_ROLL_MS: number

export const STATUS_SAMPLE_MS: number

export interface NumericController {
  element: unknown
  update: (text: string) => boolean
  stop: () => void
  disconnect: () => void
}

export function attachNumeric(element: unknown, options?: Record<string, unknown>): NumericController | null

export function wireStatusDigits(elements: unknown, options?: Record<string, unknown>): NumericController[]
