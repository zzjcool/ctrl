export const SPEED_WINDOW_MS = 2000

export const SPEED_TICK_MS = 500

export const SPEED_CHARS_PER_TOKEN = 3

interface SpeedSample {
  tokens: number
  at: number
}

export class TokenSpeedWindow {
  private readonly windowMs: number

  private readonly samples: SpeedSample[] = []

  constructor(windowMs: number = SPEED_WINDOW_MS) {
    this.windowMs = Number.isFinite(windowMs) && windowMs > 0 ? windowMs : SPEED_WINDOW_MS
  }

  add(tokens: number, at: number = Date.now()): void {
    if (typeof tokens !== "number" || !Number.isFinite(tokens)) return
    if (typeof at !== "number" || !Number.isFinite(at)) return
    this.samples.push({ tokens, at })
  }

  rate(at: number = Date.now()): number {
    const now = typeof at === "number" && Number.isFinite(at) ? at : Date.now()
    let sum = 0
    for (let index = this.samples.length - 1; index >= 0; index -= 1) {
      const sample = this.samples[index]
      if (now - sample.at >= this.windowMs) {
        this.samples.splice(index, 1)
        continue
      }
      sum += sample.tokens
    }
    const seconds = this.windowMs / 1000
    if (!Number.isFinite(seconds) || seconds <= 0) return 0
    return Math.max(0, sum / seconds)
  }

  reset(): void {
    this.samples.length = 0
  }
}

export interface SpeedMeter {
  delta(chars: number): void
  finish(actualTokens: number): void
  reset(): void
}

export function createSpeedMeter(
  sink: (tokens: number) => void,
  charsPerToken: number = SPEED_CHARS_PER_TOKEN,
): SpeedMeter {
  const ratio = Number.isFinite(charsPerToken) && charsPerToken > 0 ? charsPerToken : SPEED_CHARS_PER_TOKEN
  let chars = 0
  let emitted = 0
  const reset = (): void => {
    chars = 0
    emitted = 0
  }
  return {
    delta(value: number): void {
      if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return
      chars += value
      const estimate = Math.round(chars / ratio)
      const diff = estimate - emitted
      if (diff === 0) return
      emitted = estimate
      sink(diff)
    },
    finish(actualTokens: number): void {
      if (typeof actualTokens !== "number" || !Number.isFinite(actualTokens)) {
        reset()
        return
      }
      const target = Math.round(actualTokens)
      const diff = target - emitted
      if (diff !== 0) sink(diff)
      reset()
    },
    reset,
  }
}
