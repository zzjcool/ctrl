import type { DatabaseSync } from "node:sqlite"
import { readMeta, writeMeta } from "./db.ts"
import { isRecord } from "./events.ts"
import { MEMORY_KINDS, mapRow, type MemoryRow } from "./memories.ts"
import { memoryTokens, tokenSimilarity } from "./signature.ts"

export const CONSOLIDATE_SIMILARITY = 0.5

export const CONSOLIDATE_WINDOW = 200

export const CONSOLIDATE_BATCH_LIMIT = 40

export const CONSOLIDATE_MAX_CHARS = 9_000

export const CONSOLIDATE_MEMBER_CHARS = 400

export const CONSOLIDATE_CLUSTER_MAX = 5

export const CONSOLIDATE_IMPORTANCE_CEILING = 0.95

export const CONSOLIDATE_TAG = "merged"

export const CONSOLIDATE_MAX_TOKENS = 2_000

export const CONSOLIDATE_WRITES = 5

export const CONSOLIDATE_MAX_INTERVAL_MS = 6 * 60 * 60_000

export const META_CONSOLIDATE_WRITES = "consolidate_writes"

export const META_CONSOLIDATE_LAST_AT = "consolidate_last_at"

export const META_CONSOLIDATE_CURSOR = "consolidate_cursor"

export interface ConsolidateCandidate {
  row: MemoryRow
  tokens: Set<string>
}

export interface ConsolidateBatch {
  kind: string
  candidates: ConsolidateCandidate[]
  scanned: number
  skipped: number
}

export interface ConsolidateCursor {
  kind: string
  offsets: Record<string, number>
  scans: Record<string, number>
}

export function consolidateSimilarity(left: Set<string>, right: Set<string>, threshold = CONSOLIDATE_SIMILARITY): boolean {
  if (left.size === 0 || right.size === 0) return false
  const smaller = Math.min(left.size, right.size)
  const larger = Math.max(left.size, right.size)
  if (smaller / larger < threshold) return false
  return tokenSimilarity(left, right) >= threshold
}

export function consolidateBatchFrom(
  rows: MemoryRow[],
  opts: { threshold?: number; limit?: number; maxChars?: number } = {},
): { candidates: ConsolidateCandidate[]; skipped: number } {
  const threshold = Number.isFinite(opts.threshold) ? Math.max(0, Math.min(1, opts.threshold as number)) : CONSOLIDATE_SIMILARITY
  const limit = Math.max(2, Math.floor(opts.limit ?? CONSOLIDATE_BATCH_LIMIT))
  const maxChars = Math.max(1, Math.floor(opts.maxChars ?? CONSOLIDATE_MAX_CHARS))
  const prepared: ConsolidateCandidate[] = []
  let chars = 0
  for (const row of rows) {
    if (prepared.length >= limit) break
    const size = Math.min(Array.from(row.text).length, CONSOLIDATE_MEMBER_CHARS)
    if (prepared.length >= 2 && chars + size > maxChars) break
    prepared.push({ row, tokens: memoryTokens(row.text) })
    chars += size
  }
  const linked = prepared.filter((entry, index) =>
    prepared.some(
      (other, otherIndex) => otherIndex !== index && consolidateSimilarity(entry.tokens, other.tokens, threshold),
    ),
  )
  return { candidates: linked, skipped: rows.length - linked.length }
}

export function readConsolidateCursor(db: DatabaseSync): ConsolidateCursor {
  try {
    const raw = readMeta(db, META_CONSOLIDATE_CURSOR)
    if (raw !== undefined && raw.trim() !== "") {
      const parsed: unknown = JSON.parse(raw)
      if (isRecord(parsed) && isRecord(parsed.offsets) && isRecord(parsed.scans)) {
        const offsets = countMap(parsed.offsets)
        const scans = countMap(parsed.scans)
        return { kind: typeof parsed.kind === "string" ? parsed.kind : "", offsets, scans }
      }
    }
  } catch {

  }
  return { kind: "", offsets: {}, scans: {} }
}

function countMap(raw: Record<string, unknown>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) out[key] = Math.floor(value)
  }
  return out
}

export function writeConsolidateCursor(db: DatabaseSync, cursor: ConsolidateCursor): void {
  try {
    writeMeta(
      db,
      META_CONSOLIDATE_CURSOR,
      JSON.stringify({ kind: cursor.kind, offsets: cursor.offsets, scans: cursor.scans }),
    )
  } catch {

  }
}

export function eligibleConsolidateCount(db: DatabaseSync, kind: string): number {
  try {
    const row = db
      .prepare(
        "SELECT count(*) AS n FROM memories WHERE superseded_by IS NULL AND pinned = 0 AND importance < ? " +
          "AND kind = ? AND COALESCE(tags, '') NOT LIKE ?",
      )
      .get(CONSOLIDATE_IMPORTANCE_CEILING, kind, `%"${CONSOLIDATE_TAG}"%`)
    const value = Number((row as Record<string, unknown> | undefined)?.n ?? 0)
    return Number.isFinite(value) ? value : 0
  } catch {
    return 0
  }
}

export function eligibleConsolidateWindow(db: DatabaseSync, kind: string, offset: number, limit: number): MemoryRow[] {
  try {
    const rows = db
      .prepare(
        "SELECT * FROM memories WHERE superseded_by IS NULL AND pinned = 0 AND importance < ? AND kind = ? " +
          "AND COALESCE(tags, '') NOT LIKE ? ORDER BY created_at ASC, id ASC LIMIT ? OFFSET ?",
      )
      .all(CONSOLIDATE_IMPORTANCE_CEILING, kind, `%"${CONSOLIDATE_TAG}"%`, Math.max(1, Math.floor(limit)), Math.max(0, Math.floor(offset))) as unknown[]
    return rows.map((row) => mapRow(row))
  } catch {
    return []
  }
}

export function nextConsolidateKind(db: DatabaseSync, cursor: ConsolidateCursor): string | undefined {
  let pick: string | undefined
  let best = Number.POSITIVE_INFINITY
  for (const kind of MEMORY_KINDS) {
    const count = eligibleConsolidateCount(db, kind)
    if (count < 2) continue
    const score = (cursor.scans[kind] ?? 0) / count
    if (score < best) {
      best = score
      pick = kind
    }
  }
  return pick
}

export function selectConsolidateBatch(db: DatabaseSync, opts: { window?: number } = {}): ConsolidateBatch | undefined {
  const window = Math.max(2, Math.floor(opts.window ?? CONSOLIDATE_WINDOW))
  const cursor = readConsolidateCursor(db)
  const kind = nextConsolidateKind(db, cursor)
  if (kind === undefined) return undefined
  const offset = cursor.offsets[kind] ?? 0
  const rows = eligibleConsolidateWindow(db, kind, offset, window)
  const nextOffset = rows.length < window ? 0 : offset + window
  const batch = consolidateBatchFrom(rows)
  writeConsolidateCursor(db, {
    kind,
    offsets: { ...cursor.offsets, [kind]: nextOffset },
    scans: { ...cursor.scans, [kind]: (cursor.scans[kind] ?? 0) + 1 },
  })
  if (batch.candidates.length === 0) return undefined
  return { kind, candidates: batch.candidates, scanned: rows.length, skipped: batch.skipped }
}
