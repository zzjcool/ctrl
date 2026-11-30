export interface TurnUsage {
  outputTokens: number
  generatingMs: number
  steps: number
}

export interface TurnMeter {
  delta(): void
  finish(usage: { completionTokens: number }): TurnUsage | undefined
}

export function createTurnMeter(clock: () => number = monotonicNow): TurnMeter {
  let outputTokens = 0
  let generatingMs = 0
  let steps = 0
  let windowStart: number | undefined

  const snapshot = (): TurnUsage | undefined =>
    generatingMs > 0 ? { outputTokens, generatingMs: Math.round(generatingMs), steps } : undefined

  return {
    delta(): void {
      if (windowStart === undefined) windowStart = clock()
    },
    finish(usage: { completionTokens: number }): TurnUsage | undefined {
      const start = windowStart
      windowStart = undefined
      if (start === undefined) return snapshot()
      const span = clock() - start
      if (!Number.isFinite(span) || span <= 0) return snapshot()
      outputTokens += Math.max(0, Math.round(tokensOf(usage)))
      generatingMs += span
      steps += 1
      return snapshot()
    },
  }
}

function tokensOf(usage: { completionTokens: number }): number {
  const value = usage.completionTokens
  return Number.isFinite(value) ? value : 0
}

function monotonicNow(): number {
  return Number(process.hrtime.bigint()) / 1e6
}
