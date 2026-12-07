import type { DatabaseSync } from "node:sqlite"
import { deleteMeta, readMeta, writeMeta } from "./db.ts"
import { extractJsonObject } from "./dream-json.ts"
import { addMemoryEdge } from "./edges.ts"
import { errorMessage, isRecord } from "./events.ts"
import {
  MAX_MEMORY_TEXT,
  MEMORY_KINDS,
  mapRow,
  newMemoryId,
  reindexMemory,
  supersedeMemory,
  type MemoryRow,
} from "./memories.ts"
import { memoryHash } from "./memory-text.ts"
import { memoryTokens, numericSignature, tokenSimilarity } from "./signature.ts"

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

export const META_CONSOLIDATE_ERROR = "consolidate_error"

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

export const CONSOLIDATE_INSTRUCTIONS =
  "You tidy an agent's long-term memory. You get one batch of memories of a single kind, chosen because they look alike. " +
  "Reply with ONE JSON object and nothing else — no prose, no code fence:\n" +
  '{"clusters":[{"keep":"mem-id-a","merge":["mem-id-b"],"text":"the merged statement","reason":"one line"}]}\n' +
  "Rules:\n" +
  "- Merge only memories that state the same thing. Wording may differ, one may spell out more of the same detail. " +
  "Memories that carry different information, or that describe different sides of a topic, stay apart — one statement " +
  "cannot replace them without losing what they say.\n" +
  "- The merged `text` must keep every concrete detail of every member: paths, numbers, commands, ids, names, dates and " +
  "caveats. Write it once, in the language the memories are written in, as one durable statement. Add nothing no member says.\n" +
  "- `keep` is the member the merged statement grows out of; every other member goes into `merge`. A cluster needs at " +
  "least 2 memories and holds at most 5.\n" +
  "- Every id must be one this batch contains. Never invent an id, never put one id in two clusters.\n" +
  '- Most batches hold nothing worth merging. Reply {"clusters":[]} when in doubt: fewer, safer merges are always better.'

export interface ConsolidateLlm {
  complete(request: {
    messages: Array<{ role: "system" | "user" | "assistant" | "tool"; content: string }>
    maxTokens?: number
  }): Promise<{ text: string }>
}

export interface ConsolidateOptions {
  now?: Date
  llm?: ConsolidateLlm
  signal?: AbortSignal
  warn?: (message: string) => void
  window?: number
}

export interface ConsolidateCluster {
  keep: string
  merge: string[]
  text: string
  reason?: string
}

export interface ConsolidateAccepted {
  cluster: ConsolidateCluster
  members: MemoryRow[]
}

export interface ConsolidateVerdict {
  accepted: ConsolidateAccepted[]
  rejected: number
}

export interface ConsolidateResult {
  ran: boolean
  reason: string
  kind?: string
  scanned: number
  sent: number
  skipped: number
  clusters: number
  consolidated: number
  rejected: number
  superseded: number
  added: number
  error?: string
}

export function idleConsolidateResult(reason = "idle"): ConsolidateResult {
  return {
    ran: false,
    reason,
    scanned: 0,
    sent: 0,
    skipped: 0,
    clusters: 0,
    consolidated: 0,
    rejected: 0,
    superseded: 0,
    added: 0,
  }
}

export function buildConsolidatePrompt(kind: string, candidates: ConsolidateCandidate[]): string {
  const rows = candidates
    .map((candidate) => {
      const text = Array.from(candidate.row.text.replace(/\s+/g, " ").trim())
        .slice(0, CONSOLIDATE_MEMBER_CHARS)
        .join("")
      return `- [${candidate.row.id}] (importance ${candidate.row.importance.toFixed(2)}) ${text}`
    })
    .join("\n")
  return `Memories of kind "${kind}" (${candidates.length}):\n${rows}`
}

export function parseConsolidateReply(text: string): ConsolidateCluster[] | undefined {
  const json = extractJsonObject(typeof text === "string" ? text : "")
  if (json === undefined) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return undefined
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.clusters)) return undefined
  const clusters: ConsolidateCluster[] = []
  for (const entry of parsed.clusters) {
    if (!isRecord(entry) || typeof entry.keep !== "string" || !Array.isArray(entry.merge)) continue
    const merge = entry.merge.filter((id): id is string => typeof id === "string")
    clusters.push({
      keep: entry.keep.trim(),
      merge: merge.map((id) => id.trim()),
      text: typeof entry.text === "string" ? entry.text : "",
      ...(typeof entry.reason === "string" ? { reason: entry.reason } : {}),
    })
  }
  return clusters
}

export function cleanMergedText(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined
  const text = raw.trim()
  if (text === "") return undefined
  if (text.includes("```") || text.includes("{") || text.includes("}")) return undefined
  if (Array.from(text).length > MAX_MEMORY_TEXT) return undefined
  return text
}

function numericParts(text: string): string[] {
  return numericSignature(text).split(",").filter((part) => part !== "")
}

function keepsNumbers(members: MemoryRow[], text: string): boolean {
  const merged = new Set(numericParts(text))
  for (const row of members) {
    for (const part of numericParts(row.text)) {
      if (!merged.has(part)) return false
    }
  }
  return true
}

function clusterMembers(
  cluster: ConsolidateCluster,
  byId: Map<string, ConsolidateCandidate>,
  maxSize: number,
  used: Set<string>,
): MemoryRow[] | undefined {
  const ids = [cluster.keep, ...cluster.merge]
  if (ids.length < 2 || ids.length > maxSize) return undefined
  if (new Set(ids).size !== ids.length) return undefined
  const members: MemoryRow[] = []
  for (const id of ids) {
    const candidate = byId.get(id)
    if (candidate === undefined || used.has(id)) return undefined
    if (candidate.row.pinned) return undefined
    if (candidate.row.importance >= CONSOLIDATE_IMPORTANCE_CEILING) return undefined
    members.push(candidate.row)
  }
  return members
}

export function validateConsolidateClusters(
  clusters: ConsolidateCluster[],
  candidates: ConsolidateCandidate[],
  opts: { threshold?: number; maxSize?: number } = {},
): ConsolidateVerdict {
  const threshold = Number.isFinite(opts.threshold)
    ? Math.max(0, Math.min(1, opts.threshold as number))
    : CONSOLIDATE_SIMILARITY
  const maxSize = Math.max(2, Math.floor(opts.maxSize ?? CONSOLIDATE_CLUSTER_MAX))
  const byId = new Map(candidates.map((candidate) => [candidate.row.id, candidate]))
  const used = new Set<string>()
  const accepted: ConsolidateAccepted[] = []
  let rejected = 0
  for (const cluster of clusters) {
    const members = clusterMembers(cluster, byId, maxSize, used)
    const text = cleanMergedText(cluster.text)
    if (members === undefined || text === undefined || !keepsNumbers(members, text)) {
      rejected += 1
      continue
    }
    const keeper = byId.get(cluster.keep)
    if (keeper === undefined) {
      rejected += 1
      continue
    }
    const similar = members.every((row) => {
      const candidate = byId.get(row.id)
      return candidate !== undefined && consolidateSimilarity(keeper.tokens, candidate.tokens, threshold)
    })
    if (!similar) {
      rejected += 1
      continue
    }
    for (const row of members) used.add(row.id)
    accepted.push({ cluster: { ...cluster, text }, members })
  }
  return { accepted, rejected }
}

function mergedTags(members: MemoryRow[]): string[] {
  const tags: string[] = [CONSOLIDATE_TAG]
  for (const row of members) {
    for (const tag of row.tags) {
      const clean = tag.trim().slice(0, 64)
      if (clean === "" || clean === CONSOLIDATE_TAG || tags.includes(clean)) continue
      tags.push(clean)
      if (tags.length >= 12) return tags
    }
  }
  return tags
}

function insertConsolidated(db: DatabaseSync, accepted: ConsolidateAccepted, now: Date): string {
  const members = accepted.members
  const keeper = members[0] as MemoryRow
  const id = newMemoryId(now)
  const importance = Math.max(...members.map((row) => row.importance))
  const confidence = Math.max(...members.map((row) => row.confidence))
  db.prepare(
    "INSERT INTO memories(id, kind, text, tags, importance, confidence, created_at, updated_at, superseded_by, " +
      "source_from, source_to, normalized_hash, access_count, last_recalled_at, pinned) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 0, NULL, 0)",
  ).run(
    id,
    keeper.kind,
    accepted.cluster.text,
    JSON.stringify(mergedTags(members)),
    importance,
    confidence,
    now.toISOString(),
    now.toISOString(),
    keeper.sourceFrom ?? null,
    keeper.sourceTo ?? null,
    memoryHash(accepted.cluster.text),
  )
  reindexMemory(db, id)
  return id
}

function applyConsolidateCluster(db: DatabaseSync, accepted: ConsolidateAccepted, now: Date, warn: (message: string) => void): number {
  let begun = false
  try {
    db.exec("SAVEPOINT consolidate_cluster")
    begun = true
    const id = insertConsolidated(db, accepted, now)
    let superseded = 0
    for (const row of accepted.members) {
      if (!supersedeMemory(db, row.id, id, now)) {
        db.exec("ROLLBACK TO consolidate_cluster")
        db.exec("RELEASE consolidate_cluster")
        return 0
      }
      superseded += 1
    }
    for (const row of accepted.members) addMemoryEdge(db, id, row.id, "refines", now)
    db.exec("RELEASE consolidate_cluster")
    return superseded
  } catch (error) {
    warn(`memory consolidate: cluster ${accepted.cluster.keep} was not applied: ${errorMessage(error)}`)
    if (begun) {
      try {
        db.exec("ROLLBACK TO consolidate_cluster")
        db.exec("RELEASE consolidate_cluster")
      } catch (rollbackError) {
        warn(`memory consolidate: the leftover savepoint could not be released: ${errorMessage(rollbackError)}`)
      }
    }
    return 0
  }
}

export async function runConsolidate(db: DatabaseSync, opts: ConsolidateOptions = {}): Promise<ConsolidateResult> {
  const now = opts.now ?? new Date()
  const warn = opts.warn ?? (() => undefined)
  const result = idleConsolidateResult()
  const batch = selectConsolidateBatch(db, opts.window === undefined ? {} : { window: opts.window })
  if (batch === undefined) return { ...result, reason: "empty" }
  result.kind = batch.kind
  result.scanned = batch.scanned
  result.sent = batch.candidates.length
  result.skipped = batch.skipped
  const llm = opts.llm
  if (llm === undefined) return { ...result, reason: "no-model" }
  let reply: { text: string }
  try {
    reply = await llm.complete({
      messages: [
        { role: "system", content: CONSOLIDATE_INSTRUCTIONS },
        { role: "user", content: buildConsolidatePrompt(batch.kind, batch.candidates) },
      ],
      maxTokens: CONSOLIDATE_MAX_TOKENS,
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    })
  } catch (error) {
    warn(`memory consolidate: model call failed: ${errorMessage(error)}`)
    return { ...result, reason: "model-failed" }
  }
  const clusters = parseConsolidateReply(typeof reply?.text === "string" ? reply.text : "")
  if (clusters === undefined) {
    warn("memory consolidate: the model did not return usable JSON")
    return { ...result, reason: "unusable-json" }
  }
  result.clusters = clusters.length
  const verdict = validateConsolidateClusters(clusters, batch.candidates)
  result.rejected = verdict.rejected
  for (const accepted of verdict.accepted) {
    const superseded = applyConsolidateCluster(db, accepted, now, warn)
    if (superseded === 0) {
      result.rejected += 1
      continue
    }
    result.consolidated += 1
    result.added += 1
    result.superseded += superseded
  }
  result.ran = true
  recordConsolidateOutcome(db, result, now, warn)
  writeMeta(db, META_CONSOLIDATE_LAST_AT, now.toISOString())
  writeMeta(db, META_CONSOLIDATE_WRITES, "0")
  return { ...result, reason: "forced" }
}

export type ConsolidateGateReason = "writes" | "interval" | "none" | "first"

export interface ConsolidateGate {
  reason: ConsolidateGateReason
  writes: number
  lastAt?: string
}

export interface ConsolidateRunRow {
  id: string
  startedAt: string
  endedAt?: string
  clusters: number
  consolidated: number
  rejected: number
  skipped: number
  superseded: number
  added: number
}

export function consolidateWrites(db: DatabaseSync): number {
  try {
    const raw = readMeta(db, META_CONSOLIDATE_WRITES)
    const parsed = raw === undefined ? 0 : Number.parseInt(raw, 10)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
  } catch {
    return 0
  }
}

export function noteConsolidateWrite(db: DatabaseSync): boolean {
  try {
    writeMeta(db, META_CONSOLIDATE_WRITES, String(consolidateWrites(db) + 1))
    return true
  } catch {
    return false
  }
}

export function consolidateGate(db: DatabaseSync, now: Date): ConsolidateGate {
  let writes = 0
  let lastAt: string | undefined
  try {
    writes = consolidateWrites(db)
    lastAt = readMeta(db, META_CONSOLIDATE_LAST_AT)
  } catch {
    return { reason: "none", writes: 0 }
  }
  if (writes >= CONSOLIDATE_WRITES) {
    return { reason: "writes", writes, ...(lastAt !== undefined ? { lastAt } : {}) }
  }
  if (lastAt === undefined || lastAt.trim() === "") return { reason: "first", writes }
  const at = Date.parse(lastAt)
  if (!Number.isFinite(at)) return { reason: "interval", writes, lastAt }
  return { reason: now.getTime() - at >= CONSOLIDATE_MAX_INTERVAL_MS ? "interval" : "none", writes, lastAt }
}

function recordConsolidateOutcome(
  db: DatabaseSync,
  result: ConsolidateResult,
  at: Date,
  warn: (message: string) => void,
): void {
  const unrecorded = recordConsolidateRun(db, result, at)
  if (unrecorded === undefined) {
    try {
      deleteMeta(db, META_CONSOLIDATE_ERROR)
    } catch (error) {
      warn(`memory consolidate: the stale failure note could not be cleared: ${errorMessage(error)}`)
    }
    return
  }
  result.error = unrecorded
  warn(`memory consolidate: the run row was not written: ${unrecorded}`)
  try {
    writeMeta(db, META_CONSOLIDATE_ERROR, `${at.toISOString()} ${unrecorded}`)
  } catch (error) {
    warn(`memory consolidate: the failure could not be recorded either: ${errorMessage(error)}`)
  }
}

function recordConsolidateRun(db: DatabaseSync, result: ConsolidateResult, at: Date): string | undefined {
  try {
    db.prepare(
      "INSERT OR REPLACE INTO dream_runs(id, started_at, ended_at, from_seq, to_seq, added, merged, superseded, lessons, " +
        "summary_id, candidates, written, truncated, filtered, error, clusters, consolidated, rejected, skipped) " +
        "VALUES (?, ?, ?, NULL, NULL, ?, 0, ?, 0, NULL, ?, ?, 0, 0, NULL, ?, ?, ?, ?)",
    ).run(
      `consolidate-${at.getTime().toString(36)}-${Math.floor(Math.random() * 36 ** 3)
        .toString(36)
        .padStart(3, "0")}`,
      at.toISOString(),
      at.toISOString(),
      result.added,
      result.superseded,
      result.sent,
      result.added,
      result.clusters,
      result.consolidated,
      result.rejected,
      result.skipped,
    )
    return undefined
  } catch (error) {
    return errorMessage(error)
  }
}

export function listConsolidateRuns(db: DatabaseSync, opts: { limit?: number } = {}): ConsolidateRunRow[] {
  const limit = Math.max(1, Math.min(Math.floor(opts.limit ?? 20), 200))
  let rows: unknown[] = []
  try {
    rows = db.prepare("SELECT * FROM dream_runs WHERE id LIKE 'consolidate-%' ORDER BY started_at DESC LIMIT ?").all(limit) as unknown[]
  } catch {
    return []
  }
  return rows.map((raw) => {
    const row = isRecord(raw) ? raw : {}
    const number = (value: unknown): number => {
      if (typeof value === "number" && Number.isFinite(value)) return value
      if (typeof value === "bigint") return Number(value)
      if (typeof value === "string" && /^-?\d+$/.test(value)) return Number.parseInt(value, 10)
      return 0
    }
    return {
      id: typeof row.id === "string" ? row.id : "",
      startedAt: typeof row.started_at === "string" ? row.started_at : "",
      ...(typeof row.ended_at === "string" ? { endedAt: row.ended_at } : {}),
      clusters: number(row.clusters),
      consolidated: number(row.consolidated),
      rejected: number(row.rejected),
      skipped: number(row.skipped),
      superseded: number(row.superseded),
      added: number(row.added),
    }
  })
}

function settleConsolidateGate(db: DatabaseSync, now: Date): void {
  writeMeta(db, META_CONSOLIDATE_LAST_AT, now.toISOString())
  writeMeta(db, META_CONSOLIDATE_WRITES, "0")
}

export async function maybeRunConsolidate(db: DatabaseSync, opts: ConsolidateOptions = {}): Promise<ConsolidateResult> {
  const now = opts.now ?? new Date()
  const gate = consolidateGate(db, now)
  if (gate.reason === "none") return idleConsolidateResult("not-due")
  if (gate.reason === "first") {
    try {
      settleConsolidateGate(db, now)
    } catch (error) {
      opts.warn?.(`memory consolidate: watermark not recorded: ${errorMessage(error)}`)
    }
    return idleConsolidateResult("seeded")
  }
  try {
    const result = await runConsolidate(db, { ...opts, now })
    if (result.consolidated > 0) {
      opts.warn?.(`memory consolidate: merged ${result.consolidated} cluster(s) of restatements`)
    }
    if (result.reason === "empty" || result.ran) {
      try {
        settleConsolidateGate(db, now)
      } catch (error) {
        opts.warn?.(`memory consolidate: watermark not recorded: ${errorMessage(error)}`)
      }
    }
    return { ...result, reason: gate.reason }
  } catch (error) {
    opts.warn?.(`memory consolidate skipped: ${errorMessage(error)}`)
    return idleConsolidateResult("failed")
  }
}

export async function consolidateAfterDream(
  db: DatabaseSync,
  llm: ConsolidateLlm,
  opts: ConsolidateOptions = {},
): Promise<ConsolidateResult> {
  if (!noteConsolidateWrite(db)) {
    opts.warn?.("memory consolidate: the write counter could not be saved, so the next round may be late")
  }
  return maybeRunConsolidate(db, { ...opts, llm })
}
