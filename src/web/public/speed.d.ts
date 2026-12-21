export const SPEED_IDLE_MS: number

export function formatTokenSpeed(tps: unknown): string

export class TokenSpeedLifecycle {
  constructor(options?: Record<string, unknown>)

  apply(input: unknown): number

  expire(): void

  reset(): number

  stop(): void

  clear(): void

  timerArmed(): boolean
}

export function applyTokenSpeed(input: unknown, els?: Record<string, unknown> | null, options?: Record<string, unknown>): void
