export const RETRY_DELAYS_MS: number[]
export const MAX_AUTO_RETRIES: number

export type RecoveryPhase = "idle" | "loading" | "retrying" | "failed" | "offline" | "unauthorized"

export interface LoadErrorInfo {
  kind: string
  retryable: boolean
  status: number
  code: string
  detail: string
}

export interface RecoverySnapshot {
  phase: RecoveryPhase
  attempts: number
  hasContent: boolean
  kind: string
  status: number
  code: string
  detail: string
  nextRetryAt: number
  online: boolean
}

export interface RecoveryTimers {
  setTimeout: (run: () => void, ms: number) => any
  clearTimeout: (id: any) => void
}

export interface RecoveryOptions {
  timers?: RecoveryTimers
  now?: () => number
  onChange?: (snapshot: any) => void
  onRetry?: (info: { manual: boolean }) => void
  hasContent?: () => boolean
  delays?: number[]
  online?: boolean
}

export interface RecoveryController {
  begin: () => RecoverySnapshot
  succeed: () => RecoverySnapshot
  requireAuth: () => RecoverySnapshot
  fail: (error: unknown, opts?: { hasContent?: boolean }) => RecoverySnapshot
  retryNow: () => boolean
  setOnline: (next: boolean) => RecoverySnapshot
  setDelays: (next: number[]) => boolean
  dispose: () => void
  snapshot: () => RecoverySnapshot
}

export function retryDelayFor(attempt: number, delays?: number[]): number | null
export function classifyLoadError(error: unknown, online?: boolean): LoadErrorInfo
export function createRecoveryController(options?: RecoveryOptions): RecoveryController
