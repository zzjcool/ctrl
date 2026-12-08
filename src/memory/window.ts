import type { DatabaseSync } from "node:sqlite"
import { clipChars, sessionChars, type LogEvent } from "./events.ts"
import { oneLine } from "../shared/strings.ts"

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

export const SUMMARY_LEVEL_WINDOW = "window"

export const SUMMARY_LEVEL_EPOCH = "epoch"

export const SUMMARY_EPOCH_THRESHOLD = 6

export const SUMMARY_EPOCH_TEXT_MAX_CHARS = 24_000

export interface SummaryRow {
  id: string
  level: string
  fromSeq: number
  toSeq: number
  firstKeptSeq: number | undefined
  supersedes: string | undefined
  text: string
  createdAt: string
}

export interface SummaryRecord {
  id: string
  level: string
  supersedes: string | undefined
  firstKeptSeq: number
}

export interface ListSummariesOptions {
  level?: string
  limit?: number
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

export function recordCompactionSummary(db: DatabaseSync | undefined, input: CompactionSummary): SummaryRecord | undefined {
  if (db === undefined) return undefined
  const at = input.at ?? new Date()
  const firstKeptSeq = normaliseSeq(input.firstKeptSeq)
  const fromSeq = Math.min(normaliseSeq(input.fromSeq), firstKeptSeq)
  const toSeq = Math.max(fromSeq, normaliseSeq(input.toSeq))
  const head = activeSummaryHead(db)
  const id = `sum-window-${firstKeptSeq}-${at.getTime().toString(36)}`
  const supersedes = head !== undefined && head.id !== id ? head.id : undefined
  try {
    db.prepare(
      "INSERT OR REPLACE INTO summaries(id, level, from_seq, to_seq, text, created_at, supersedes, first_kept_seq) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(id, SUMMARY_LEVEL_WINDOW, fromSeq, toSeq, input.summary, at.toISOString(), supersedes ?? null, firstKeptSeq)
  } catch {
    return undefined
  }
  const record: SummaryRecord = { id, level: SUMMARY_LEVEL_WINDOW, supersedes, firstKeptSeq }
  mergeSummaryChain(db, { at, head: id })
  return record
}

export function mergeSummaryChain(
  db: DatabaseSync | undefined,
  opts: { at?: Date; head?: string } = {},
): SummaryRow | undefined {
  if (db === undefined) return undefined
  let windows: SummaryRow[]
  try {
    const raw = db
      .prepare(
        "SELECT * FROM summaries WHERE level = ? AND rowid > " +
          "COALESCE((SELECT MAX(rowid) FROM summaries WHERE level = ?), 0) " +
          "ORDER BY rowid ASC",
      )
      .all(SUMMARY_LEVEL_WINDOW, SUMMARY_LEVEL_EPOCH) as Array<Record<string, unknown>>
    windows = raw.map(mapSummaryRow)
  } catch {
    return undefined
  }
  if (windows.length < SUMMARY_EPOCH_THRESHOLD) return undefined
  const ordered = [...windows].sort((left, right) => left.fromSeq - right.fromSeq || left.id.localeCompare(right.id))
  const text = epochText(ordered)
  const at = opts.at ?? new Date()
  const toSeq = Math.max(...ordered.map((row) => row.toSeq))
  const fromSeq = Math.min(...ordered.map((row) => row.fromSeq))
  const id = `sum-epoch-${toSeq}-${at.getTime().toString(36)}`
  const candidateHead = opts.head ?? activeSummaryHead(db)?.id
  const supersedes = candidateHead !== undefined && candidateHead !== id ? candidateHead : undefined
  try {
    db.prepare(
      "INSERT OR REPLACE INTO summaries(id, level, from_seq, to_seq, text, created_at, supersedes, first_kept_seq) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(id, SUMMARY_LEVEL_EPOCH, fromSeq, toSeq, text, at.toISOString(), supersedes ?? null, ordered.at(-1)?.firstKeptSeq ?? null)
  } catch {
    return undefined
  }
  return latestSummary(db, SUMMARY_LEVEL_EPOCH)
}

function epochText(rows: readonly SummaryRow[]): string {
  const footerReserve = `…(${rows.length} earlier window summaries omitted)`.length + 1
  const kept: string[] = []
  let used = 0
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]!
    const block = `- seq ${row.fromSeq}-${row.toSeq}: ${oneLine(row.text)}`
    const reserve = index > 0 ? footerReserve : 0
    const cost = kept.length === 0 ? block.length : block.length + 1
    if (used + cost + reserve > SUMMARY_EPOCH_TEXT_MAX_CHARS) {
      if (kept.length === 0) {
        const room = Math.max(1, SUMMARY_EPOCH_TEXT_MAX_CHARS - reserve)
        kept.push(clipChars(block, room))
      }
      break
    }
    kept.push(block)
    used += cost
  }
  kept.reverse()
  const dropped = rows.length - kept.length
  if (dropped > 0) kept.unshift(`…(${dropped} earlier window summaries omitted)`)
  return kept.join("\n")
}

export function listSummaries(db: DatabaseSync | undefined, opts: ListSummariesOptions = {}): SummaryRow[] {
  if (db === undefined) return []
  const limit =
    typeof opts.limit === "number" && Number.isFinite(opts.limit) && opts.limit > 0 ? Math.trunc(opts.limit) : 0
  const rows =
    opts.level === undefined
      ? (db.prepare("SELECT * FROM summaries ORDER BY created_at DESC, rowid DESC").all() as Array<Record<string, unknown>>)
      : (db
          .prepare("SELECT * FROM summaries WHERE level = ? ORDER BY created_at DESC, rowid DESC")
          .all(opts.level) as Array<Record<string, unknown>>)
  const mapped = rows.map(mapSummaryRow)
  return limit > 0 ? mapped.slice(0, limit) : mapped
}

export function latestSummary(db: DatabaseSync | undefined, level?: string): SummaryRow | undefined {
  if (db === undefined) return undefined
  try {
    const row =
      level === undefined
        ? db.prepare("SELECT * FROM summaries ORDER BY created_at DESC, rowid DESC LIMIT 1").get()
        : db.prepare("SELECT * FROM summaries WHERE level = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(level)
    if (row === undefined) return undefined
    return mapSummaryRow(row as Record<string, unknown>)
  } catch {
    return undefined
  }
}

export function activeSummaryHead(db: DatabaseSync | undefined): { id: string; level: string } | undefined {
  if (db === undefined) return undefined
  try {
    const row = db
      .prepare(
        "SELECT s.id AS id, s.level AS level FROM summaries s " +
          "WHERE NOT EXISTS (SELECT 1 FROM summaries n WHERE n.supersedes = s.id) " +
          "ORDER BY s.created_at DESC, s.rowid DESC LIMIT 1",
      )
      .get() as Record<string, unknown> | undefined
    if (row === undefined) return undefined
    return { id: String(row.id ?? ""), level: String(row.level ?? SUMMARY_LEVEL_WINDOW) }
  } catch {
    return undefined
  }
}

function mapSummaryRow(row: Record<string, unknown>): SummaryRow {
  const firstKept = asSeq(row.first_kept_seq)
  const supersedes = typeof row.supersedes === "string" && row.supersedes !== "" ? row.supersedes : undefined
  return {
    id: String(row.id ?? ""),
    level: typeof row.level === "string" && row.level !== "" ? row.level : SUMMARY_LEVEL_WINDOW,
    fromSeq: asSeq(row.from_seq) ?? 0,
    toSeq: asSeq(row.to_seq) ?? 0,
    firstKeptSeq: firstKept,
    supersedes,
    text: typeof row.text === "string" ? row.text : "",
    createdAt: typeof row.created_at === "string" ? row.created_at : "",
  }
}

function asSeq(value: unknown): number | undefined {
  const parsed = typeof value === "bigint" ? Number(value) : value
  if (typeof parsed !== "number" || !Number.isFinite(parsed)) return undefined
  return Math.trunc(parsed)
}

function normaliseSeq(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0
}
