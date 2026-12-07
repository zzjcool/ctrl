import type { DatabaseSync } from "node:sqlite"
import { timed } from "../server/slow-op.ts"
import { clipChars, errorMessage, isRecord } from "./events.ts"
import { reindexMemory, unindexMemory } from "./memory-index.ts"
import { memoryHash, normalizeMemoryText, parseTags } from "./memory-text.ts"

export {
  META_MEMORIES_FTS_DIRTY,
  ensureMemoryIndex,
  rebuildMemoryIndex,
  reindexMemory,
  unindexMemory,
} from "./memory-index.ts"

export const MEMORY_KINDS = ["fact", "preference", "decision", "event", "skill", "lesson"] as const
export type MemoryKindName = (typeof MEMORY_KINDS)[number]
export const DEFAULT_MEMORY_KIND: MemoryKindName = "fact"
export const LESSON_KIND: MemoryKindName = "lesson"
export const DEFAULT_IMPORTANCE = 0.5

export const MEMORY_STATES = ["raw", "live", "merged", "superseded", "retired", "deleted"] as const
export type MemoryState = (typeof MEMORY_STATES)[number]
export const DEFAULT_MEMORY_STATE: MemoryState = "raw"
export const ACTIVE_MEMORY_STATES: readonly MemoryState[] = ["raw", "live"]

export const MAX_MEMORY_TEXT = 2_000
export const DEFAULT_MEMORY_LIMIT = 20
export const MAX_MEMORY_LIMIT = 100
export const MAX_MEMORY_TAGS = 12

export const PROTECTED_IMPORTANCE = 0.9

export interface MemoryReason {
  op: string
  evidence: string[]
  note?: string
  runId?: string
}

export interface MemoryRow {
  id: string
  kind: string
  text: string
  tags: string[]
  importance: number
  state: MemoryState
  createdAt: string
  updatedAt: string
  accessCount: number
  pinned: boolean
  lastRecalledAt?: string
  intoId?: string
  reason?: MemoryReason
  sourceFrom?: number
  sourceTo?: number
}

export interface AddMemoryInput {
  text: string
  kind?: string
  tags?: string[]
  importance?: number
  sourceSeqs?: number[]
  id?: string
  now?: Date
}

export interface AddMemoryResult {
  memory: MemoryRow
  created: boolean
}

interface MergeInput {
  tags: string[]
  importance: number
  seqs: number[]
  stamp: string
}

interface InsertInput {
  id: string
  kind: string
  text: string
  hash: string
  merge: MergeInput
}

export interface ListMemoriesOptions {
  states?: readonly MemoryState[]
  state?: string
  kind?: string
  query?: string
  limit?: number
  now?: Date
}

export interface MemoryPatch {
  pinned?: boolean
}

export interface StateChangeOptions {
  intoId?: string
  reason?: MemoryReason
}

export function isMemoryKind(value: unknown): value is MemoryKindName {
  return typeof value === "string" && (MEMORY_KINDS as readonly string[]).includes(value)
}

export function isMemoryState(value: unknown): value is MemoryState {
  return typeof value === "string" && (MEMORY_STATES as readonly string[]).includes(value)
}

export function isActiveState(value: unknown): value is MemoryState {
  return value === "raw" || value === "live"
}

export function cleanKindHint(value: unknown): MemoryKindName | undefined {
  if (typeof value !== "string") return undefined
  const kind = value.trim().toLowerCase()
  return isMemoryKind(kind) ? kind : undefined
}

export function cleanStateHint(value: unknown): MemoryState | undefined {
  if (typeof value !== "string") return undefined
  const state = value.trim().toLowerCase()
  return isMemoryState(state) ? state : undefined
}

export function newMemoryId(now: Date = new Date()): string {
  const stamp = Math.max(0, now.getTime()).toString(36)
  const random = Math.floor(Math.random() * 36 ** 4)
    .toString(36)
    .padStart(4, "0")
  return `mem-${stamp}-${random}`
}

export function addMemory(db: DatabaseSync, input: AddMemoryInput): AddMemoryResult {
  const text = clipChars(String(input.text ?? "").trim(), MAX_MEMORY_TEXT)
  if (text === "") throw new Error("memory text must be a non-empty string")
  const now = input.now ?? new Date()
  const merge: MergeInput = {
    tags: cleanTags(input.tags),
    importance: clamp01(input.importance, DEFAULT_IMPORTANCE),
    seqs: cleanSeqs(input.sourceSeqs),
    stamp: now.toISOString(),
  }
  const hash = memoryHash(text)
  const duplicate = findActiveDuplicate(db, hash)
  if (duplicate !== undefined) return absorbMemory(db, duplicate, merge)
  const requestedId = typeof input.id === "string" ? input.id.trim() : ""
  const id = requestedId !== "" ? requestedId : newMemoryId(now)
  try {
    return insertMemory(db, { id, kind: isMemoryKind(input.kind) ? input.kind : DEFAULT_MEMORY_KIND, text, hash, merge })
  } catch (error) {
    if (!isUniqueViolation(error)) throw error
    const raced = findActiveDuplicate(db, hash)
    if (raced === undefined) throw error
    return absorbMemory(db, raced, merge)
  }
}

function insertMemory(db: DatabaseSync, input: InsertInput): AddMemoryResult {
  const { id, hash, merge } = input
  db.prepare(
    "INSERT INTO memories(id, kind, text, tags, importance, state, into_id, reason, source_from, source_to, " +
      "normalized_hash, pinned, created_at, updated_at, access_count, last_recalled_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, 0, ?, ?, 0, NULL)",
  ).run(
    id,
    input.kind,
    input.text,
    JSON.stringify(merge.tags),
    merge.importance,
    DEFAULT_MEMORY_STATE,
    merge.seqs[0] ?? null,
    merge.seqs[1] ?? null,
    hash,
    merge.stamp,
    merge.stamp,
  )
  reindexMemory(db, id)
  return { memory: getMemory(db, id) as MemoryRow, created: true }
}

function absorbMemory(db: DatabaseSync, duplicate: MemoryRow, merge: MergeInput): AddMemoryResult {
  const mergedTags = cleanTags([...duplicate.tags, ...merge.tags])
  const mergedImportance = Math.max(duplicate.importance, merge.importance)
  const mergedFrom = minSeq(duplicate.sourceFrom, merge.seqs[0])
  const mergedTo = maxSeq(duplicate.sourceTo, merge.seqs[1])
  db.prepare(
    "UPDATE memories SET tags = ?, importance = ?, updated_at = ?, source_from = ?, source_to = ? WHERE id = ?",
  ).run(JSON.stringify(mergedTags), mergedImportance, merge.stamp, mergedFrom ?? null, mergedTo ?? null, duplicate.id)
  reindexMemory(db, duplicate.id, { text: duplicate.text, tags: duplicate.tags })
  return { memory: getMemory(db, duplicate.id) ?? duplicate, created: false }
}

function isUniqueViolation(error: unknown): boolean {
  if (errorMessage(error).toLowerCase().includes("unique constraint failed")) return true
  const code = error instanceof Error ? String((error as { code?: unknown }).code ?? "") : ""
  return code.includes("CONSTRAINT")
}

export function getMemory(db: DatabaseSync, id: string): MemoryRow | undefined {
  const row = db.prepare("SELECT * FROM memories WHERE id = ?").get(id)
  return row === undefined ? undefined : mapRow(row)
}

export function listMemories(db: DatabaseSync, opts: ListMemoriesOptions = {}): MemoryRow[] {
  const limit = clampLimit(opts.limit)
  const states = stateFilter(opts)
  const kind = (opts.kind ?? "").trim()
  const query = normalizeMemoryText(opts.query ?? "")
  const where: string[] = []
  const values: Array<string | number> = []
  if (states !== undefined) {
    where.push(`state IN (${states.map(() => "?").join(", ")})`)
    for (const state of states) values.push(state)
  }
  if (kind !== "") {
    where.push("kind = ?")
    values.push(kind)
  }
  if (query !== "") {
    const pattern = likePattern(query)
    where.push("(text LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\')")
    values.push(pattern, pattern)
  }
  const sql =
    "SELECT * FROM memories" +
    (where.length === 0 ? "" : ` WHERE ${where.join(" AND ")}`) +
    " ORDER BY created_at DESC, id DESC LIMIT ?"
  values.push(limit)
  try {
    const rows = timed("memories.list", () => db.prepare(sql).all(...values) as unknown[])
    return rows.map((row) => mapRow(row))
  } catch {
    return []
  }
}

export function countMemories(db: DatabaseSync, states: readonly MemoryState[] = ACTIVE_MEMORY_STATES): number {
  const sql =
    "SELECT count(*) AS n FROM memories" + (states.length === 0 ? "" : ` WHERE state IN (${states.map(() => "?").join(", ")})`)
  const row = db.prepare(sql).get(...states)
  return asInteger(row?.n) ?? 0
}

export function liveMemoryCount(db: DatabaseSync): number {
  return countMemories(db, ACTIVE_MEMORY_STATES)
}

export function updateMemory(
  db: DatabaseSync,
  id: string,
  patch: MemoryPatch,
  now: Date = new Date(),
): MemoryRow | undefined {
  const existing = getMemory(db, id)
  if (existing === undefined || existing.state === "deleted") return undefined
  const pinned = patch.pinned === undefined ? existing.pinned : patch.pinned === true
  db.prepare("UPDATE memories SET pinned = ?, updated_at = ? WHERE id = ?").run(
    pinned ? 1 : 0,
    now.toISOString(),
    id,
  )
  return getMemory(db, id)
}

export function setMemorySources(
  db: DatabaseSync,
  id: string,
  sourceFrom: number,
  sourceTo: number,
): MemoryRow | undefined {
  const existing = getMemory(db, id)
  if (existing === undefined) return undefined
  const from = minSeq(existing.sourceFrom, asInteger(sourceFrom))
  const to = maxSeq(existing.sourceTo, asInteger(sourceTo))
  if (from === existing.sourceFrom && to === existing.sourceTo) return existing
  db.prepare("UPDATE memories SET source_from = ?, source_to = ? WHERE id = ?").run(from ?? null, to ?? null, id)
  return getMemory(db, id)
}

export function dedupeActiveHashes(db: DatabaseSync): number {
  const groups = db
    .prepare(
      "SELECT normalized_hash AS h FROM memories WHERE state IN ('raw', 'live') AND normalized_hash <> '' " +
        "GROUP BY normalized_hash HAVING count(*) > 1",
    )
    .all() as unknown[]
  let merged = 0
  for (const group of groups) {
    const hash = asString(isRecord(group) ? group.h : undefined) ?? ""
    if (hash === "") continue
    merged += mergeHashGroup(db, hash)
  }
  return merged
}

function mergeHashGroup(db: DatabaseSync, hash: string): number {
  const rows = (
    db
      .prepare(
        "SELECT * FROM memories WHERE state IN ('raw', 'live') AND normalized_hash = ? " +
          "ORDER BY created_at ASC, rowid ASC",
      )
      .all(hash) as unknown[]
  ).map((row) => mapRow(row))
  const keeper = rows[0]
  const absorbed = rows.slice(1)
  if (keeper === undefined || absorbed.length === 0) return 0
  let tags = keeper.tags
  let importance = keeper.importance
  let from = keeper.sourceFrom
  let to = keeper.sourceTo
  for (const row of absorbed) {
    tags = cleanTags([...tags, ...row.tags])
    importance = Math.max(importance, row.importance)
    from = minSeq(from, row.sourceFrom)
    to = maxSeq(to, row.sourceTo)
  }
  db.prepare("UPDATE memories SET tags = ?, importance = ?, source_from = ?, source_to = ? WHERE id = ?").run(
    JSON.stringify(tags),
    importance,
    from ?? null,
    to ?? null,
    keeper.id,
  )
  reindexMemory(db, keeper.id, { text: keeper.text, tags: keeper.tags })
  for (const row of absorbed) {
    setMemoryState(db, row.id, "merged", {
      intoId: keeper.id,
      reason: { op: "merge", evidence: [keeper.id], note: "dedupe before unique index" },
    })
  }
  return absorbed.length
}

export function setMemoryState(
  db: DatabaseSync,
  id: string,
  state: MemoryState,
  opts: StateChangeOptions = {},
  now: Date = new Date(),
): MemoryRow | undefined {
  const existing = getMemory(db, id)
  if (existing === undefined) return undefined
  const reason = opts.reason === undefined ? existing.reason : opts.reason
  db.prepare("UPDATE memories SET state = ?, into_id = ?, reason = ?, updated_at = ? WHERE id = ?").run(
    state,
    opts.intoId ?? (isActiveState(state) ? null : existing.intoId ?? null),
    reason === undefined ? null : JSON.stringify(reason),
    now.toISOString(),
    id,
  )
  return getMemory(db, id)
}

export function deleteMemory(db: DatabaseSync, id: string, now: Date = new Date()): MemoryRow | undefined {
  const existing = getMemory(db, id)
  if (existing === undefined || existing.state === "deleted") return undefined
  const row = setMemoryState(db, id, "deleted", { reason: deletionReason(existing.reason) }, now)
  if (row !== undefined) unindexMemory(db, id)
  return row
}

function deletionReason(existing: MemoryReason | undefined): MemoryReason {
  if (existing === undefined) return { op: "delete", evidence: [], note: "human delete" }
  const marker = existing.note === undefined || existing.note.trim() === "" ? "human delete" : `${existing.note}; human delete`
  return { ...existing, evidence: [...existing.evidence], note: marker }
}

export function isActiveMemory(db: DatabaseSync, id: string): boolean {
  const row = db.prepare("SELECT state FROM memories WHERE id = ?").get(id)
  return row !== undefined && isActiveState(row.state)
}

export function isProtectedMemory(row: MemoryRow): boolean {
  if (row.pinned) return true
  if (row.importance >= PROTECTED_IMPORTANCE) return true
  return row.kind === "decision"
}

export function mapRow(raw: unknown): MemoryRow {
  const row = isRecord(raw) ? raw : {}
  const created = asString(row.created_at) ?? ""
  const lastRecalled = asString(row.last_recalled_at)
  const intoId = asString(row.into_id)
  const reason = parseReason(asString(row.reason))
  const state = cleanStateHint(row.state) ?? DEFAULT_MEMORY_STATE
  return {
    id: asString(row.id) ?? "",
    kind: asString(row.kind) ?? DEFAULT_MEMORY_KIND,
    text: asString(row.text) ?? "",
    tags: parseTags(asString(row.tags)),
    importance: asNumber(row.importance) ?? DEFAULT_IMPORTANCE,
    state,
    createdAt: created,
    updatedAt: asString(row.updated_at) ?? created,
    accessCount: asInteger(row.access_count) ?? 0,
    pinned: (asInteger(row.pinned) ?? 0) === 1,
    ...(lastRecalled !== undefined ? { lastRecalledAt: lastRecalled } : {}),
    ...(intoId !== undefined && intoId !== "" ? { intoId } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(asInteger(row.source_from) !== undefined ? { sourceFrom: asInteger(row.source_from) as number } : {}),
    ...(asInteger(row.source_to) !== undefined ? { sourceTo: asInteger(row.source_to) as number } : {}),
  }
}

export function parseReason(raw: string | undefined): MemoryReason | undefined {
  if (raw === undefined || raw.trim() === "") return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return undefined
    const op = asString(parsed.op) ?? ""
    if (op === "") return undefined
    const evidence = Array.isArray(parsed.evidence)
      ? parsed.evidence.filter((entry): entry is string => typeof entry === "string")
      : []
    const note = asString(parsed.note)
    const runId = asString(parsed.runId)
    return { op, evidence, ...(note !== undefined ? { note } : {}), ...(runId !== undefined ? { runId } : {}) }
  } catch {
    return undefined
  }
}

function stateFilter(opts: ListMemoriesOptions): readonly MemoryState[] | undefined {
  const explicit = cleanStateHint(opts.state)
  if (explicit !== undefined) return [explicit]
  if (opts.states === undefined) return ACTIVE_MEMORY_STATES
  return opts.states.length === 0 ? undefined : opts.states
}

function findActiveDuplicate(db: DatabaseSync, hash: string): MemoryRow | undefined {
  if (hash === "") return undefined
  const row = db
    .prepare("SELECT * FROM memories WHERE state IN ('raw', 'live') AND normalized_hash = ? LIMIT 1")
    .get(hash)
  return row === undefined ? undefined : mapRow(row)
}

export function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, (char) => `\\${char}`)}%`
}

function cleanTags(tags: string[] | undefined): string[] {
  if (tags === undefined) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const tag of tags) {
    if (typeof tag !== "string") continue
    const clean = tag.trim().slice(0, 64)
    if (clean === "" || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= MAX_MEMORY_TAGS) break
  }
  return out
}

function cleanSeqs(seqs: number[] | undefined): number[] {
  if (seqs === undefined) return []
  const clean = seqs.filter((seq) => Number.isFinite(seq)).map((seq) => Math.trunc(seq))
  if (clean.length === 0) return []
  return [Math.min(...clean), Math.max(...clean)]
}

function minSeq(left: number | undefined, right: number | undefined): number | undefined {
  if (left === undefined) return right
  if (right === undefined) return left
  return Math.min(left, right)
}

function maxSeq(left: number | undefined, right: number | undefined): number | undefined {
  if (left === undefined) return right
  if (right === undefined) return left
  return Math.max(left, right)
}

function clampLimit(value: unknown): number {
  const parsed = asNumber(value)
  if (parsed === undefined) return DEFAULT_MEMORY_LIMIT
  return Math.max(1, Math.min(Math.trunc(parsed), MAX_MEMORY_LIMIT))
}

function clamp01(value: unknown, fallback: number): number {
  const parsed = asNumber(value)
  if (parsed === undefined) return fallback
  return Math.max(0, Math.min(1, parsed))
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "bigint") return Number(value)
  if (typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value)) return Number(value)
  return undefined
}

function asInteger(value: unknown): number | undefined {
  const parsed = asNumber(value)
  return parsed === undefined ? undefined : Math.trunc(parsed)
}

function asString(value: unknown): string | undefined {
  if (typeof value === "string") return value
  if (value === null || value === undefined) return undefined
  if (typeof value === "number" || typeof value === "bigint") return String(value)
  return undefined
}
