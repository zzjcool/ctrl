import type { DatabaseSync } from "node:sqlite"
import { sessionChars, type LogEvent } from "./events.ts"

export interface WindowInfo {
  windowStart: number
  chars: number
  events: number
}

export interface CompactionSummary {
  summary: string
  firstKeptSeq: number
  fromSeq: number
  toSeq: number
  at?: Date
}

export interface CompactionBoundary {
  summary: string
  firstKeptSeq: number
  seq: number
  ts: string | undefined
}

export function latestCompactionBoundary(events: LogEvent[]): CompactionBoundary | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event === undefined || event.type !== "compaction") continue
    const data = event.data
    if (typeof data !== "object" || data === null) continue
    const summary = (data as { summary?: unknown }).summary
    if (typeof summary !== "string" || summary.trim() === "") continue
    const first = (data as { firstKeptSeq?: unknown }).firstKeptSeq
    if (typeof first !== "number" || !Number.isFinite(first)) continue
    const parsed = Math.trunc(first)
    return { summary, firstKeptSeq: Math.max(0, Math.min(parsed, event.seq + 1)), seq: event.seq, ts: event.ts }
  }
  return undefined
}

export function windowStart(events: LogEvent[]): number {
  return latestCompactionBoundary(events)?.firstKeptSeq ?? 0
}

export function windowInfo(events: LogEvent[]): WindowInfo {
  const start = windowStart(events)
  const transcript = events.filter((event) => event.seq >= start)
  return { windowStart: start, chars: sessionChars(transcript), events: transcript.length }
}

export function recordCompactionSummary(db: DatabaseSync | undefined, input: CompactionSummary): void {
  if (db === undefined) return
  const at = input.at ?? new Date()
  try {
    db.prepare(
      "INSERT OR REPLACE INTO summaries(id, level, from_seq, to_seq, text, created_at, supersedes) VALUES (?, ?, ?, ?, ?, ?, NULL)",
    ).run(
      `sum-window-${input.firstKeptSeq}-${at.getTime().toString(36)}`,
      "window",
      input.fromSeq,
      input.toSeq,
      input.summary,
      at.toISOString(),
    )
  } catch {

  }
}
