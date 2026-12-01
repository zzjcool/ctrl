export interface TurnUsage {
  outputTokens: number
  generatingMs: number
  steps: number
  live?: boolean
}

export interface TurnMeter {
  delta(textLength?: number): TurnUsage | undefined
  finish(usage: { completionTokens: number }): TurnUsage | undefined
}

const LIVE_EMIT_MS = 250

const DEFAULT_CHARS_PER_TOKEN = 3

export function createTurnMeter(clock: () => number = monotonicNow): TurnMeter {
  let outputTokens = 0
  let generatingMs = 0
  let steps = 0
  let windowStart: number | undefined
  let stepChars = 0
  let lastEmitAt: number | undefined
  let charsPerToken = DEFAULT_CHARS_PER_TOKEN

  const snapshot = (): TurnUsage | undefined =>
    generatingMs > 0 ? { outputTokens, generatingMs: Math.round(generatingMs), steps } : undefined

  return {
    delta(textLength?: number): TurnUsage | undefined {
      stepChars += typeof textLength === "number" && Number.isFinite(textLength) && textLength > 0 ? textLength : 0
      const now = clock()
      if (windowStart === undefined) windowStart = now
      if (now - (lastEmitAt ?? windowStart) < LIVE_EMIT_MS) return undefined
      const elapsed = generatingMs + (now - windowStart)
      if (!Number.isFinite(elapsed) || elapsed <= 0) return undefined
      lastEmitAt = now
      return {
        outputTokens: outputTokens + estimatedTokens(stepChars, charsPerToken),
        generatingMs: Math.round(elapsed),
        steps,
        live: true,
      }
    },
    finish(usage: { completionTokens: number }): TurnUsage | undefined {
      const start = windowStart
      windowStart = undefined
      const chars = stepChars
      stepChars = 0
      if (start === undefined) return snapshot()
      const span = clock() - start
      if (!Number.isFinite(span) || span <= 0) return snapshot()
      const tokens = Math.max(0, Math.round(tokensOf(usage)))
      outputTokens += tokens
      generatingMs += span
      steps += 1
      if (chars > 0 && tokens > 0) charsPerToken = chars / tokens
      return snapshot()
    },
  }
}

function estimatedTokens(chars: number, charsPerToken: number): number {
  if (chars <= 0) return 0
  if (!Number.isFinite(charsPerToken) || charsPerToken <= 0) return 0
  return Math.max(0, Math.round(chars / charsPerToken))
}

function tokensOf(usage: { completionTokens: number }): number {
  const value = usage.completionTokens
  return Number.isFinite(value) ? value : 0
}

function monotonicNow(): number {
  return Number(process.hrtime.bigint()) / 1e6
}
