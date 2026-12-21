export interface OpenuiParseResult {
  ok: boolean
  note?: string
  fatal?: boolean
  program?: {
    statements: Map<string, unknown>
    order: string[]
    errors: unknown[]
    streaming: boolean
  }
}

export function openuiParse(source: string, options?: { streaming?: boolean }): OpenuiParseResult

export function isOpenuiPending(value: unknown): boolean

export function openuiEvaluate(program: unknown, options?: { streaming?: boolean; state?: Map<string, unknown> }): any

export function openuiLoad(source: string, options?: { streaming?: boolean; state?: Map<string, unknown> }): any

export function openuiCheck(source: string): { ok: boolean; note?: string }

export function openuiNumberOf(value: unknown, context?: unknown): number | null

export function textOf(value: unknown): string

export function openuiFormatNumber(value: unknown): string

export function openuiFormatMetric(value: unknown): string

export function isSafeOpenUrl(url: string): boolean

export function plainValue(value: unknown, depth?: number): unknown

export function openuiFormatAction(message: unknown, context?: unknown): { ok: boolean; text?: string; message?: string; context?: unknown; note?: string }

export function openuiEvaluateAction(program: unknown, action: unknown, state?: Map<string, unknown>): any
