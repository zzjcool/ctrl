import type { FocusItem } from "../memory/focus.ts"
import { noteFocusAttention, type AttentionSink } from "./scheduler-attention.ts"

export interface QuotaEscalatorInput {
  sink: AttentionSink
  maxAttempts: () => number
  backoff: () => number
  log: (line: string) => void
}

export type QuotaEscalator = (day: string, items: FocusItem[], ready: number) => void

export function exhaustedReady(
  ready: FocusItem[],
  day: string,
  attemptsOf: (id: string, day: string) => number,
  maxAttempts: number,
): FocusItem[] {
  if (!Number.isFinite(maxAttempts)) return []
  return ready.filter((item) => {
    try {
      return attemptsOf(item.id, day) >= maxAttempts
    } catch {
      return false
    }
  })
}

export function createQuotaEscalator(input: QuotaEscalatorInput): QuotaEscalator {
  let day: string | undefined
  const noted = new Set<string>()
  return (today, items, ready) => {
    if (items.length === 0) return
    if (day !== today) {
      day = today
      noted.clear()
      input.log(
        `scheduler quota exhausted on ${today} — waking the main conversation for ${items.map((item) => item.id).join(", ")}`,
      )
    }
    for (const item of items) {
      const key = `${today}:${item.id}`
      if (noted.has(key)) continue
      noted.add(key)
      noteFocusAttention(input.sink, "all-exhausted", item, ready, input.maxAttempts(), input.backoff(), today)
    }
  }
}
