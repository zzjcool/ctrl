import type { DatabaseSync } from "node:sqlite"
import { timed } from "../shared/slow-op.ts"
import { clampLimit } from "../shared/strings.ts"
import { clipChars, isRecord } from "./events.ts"
import { reindexMemory, unindexMemory } from "./memory-fts.ts"
import { memoryHash, normalizeMemoryText, parseTags } from "./memory-text.ts"
import { asInteger, asNumber, asString, newPrefixedId } from "./values.ts"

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

const ABSORB_ATTEMPTS = 5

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

interface MergedFields {
  tags: string[]
  importance: number
  sourceFrom?: number
  sourceTo?: number
}

export interface ListMemoriesOptions {
  states?: readonly MemoryState[]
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
  return newPrefixedId("mem", now)
}

export function addMemory(db: DatabaseSync, input: AddMemoryInput): AddMemoryResult {
  if (typeof input.text !== "string") throw new Error("memory text must be a non-empty string")
  const text = clipChars(input.text.trim(), MAX_MEMORY_TEXT)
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
    if (!isActiveHashConflict(error)) throw error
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

function absorbMemory(db: DatabaseSync, stale: MemoryRow, merge: MergeInput): AddMemoryResult {
  let duplicate = stale
  for (let attempt = 0; attempt < ABSORB_ATTEMPTS; attempt += 1) {
    const merged = mergedFields(duplicate, merge)
    const changed = db
      .prepare(
        "UPDATE memories SET tags = ?, importance = ?, updated_at = ?, source_from = ?, source_to = ? " +
          "WHERE id = ? AND tags = ? AND importance = ? AND updated_at = ? " +
          "AND source_from IS ? AND source_to IS ?",
      )
      .run(
        JSON.stringify(merged.tags),
        merged.importance,
        merge.stamp,
        merged.sourceFrom ?? null,
        merged.sourceTo ?? null,
        duplicate.id,
        JSON.stringify(duplicate.tags),
        duplicate.importance,
        duplicate.updatedAt,
        duplicate.sourceFrom ?? null,
        duplicate.sourceTo ?? null,
      )
    if (Number(changed.changes) === 1) {
      reindexMemory(db, duplicate.id, { text: duplicate.text, tags: duplicate.tags })
      return { memory: getMemory(db, duplicate.id) ?? duplicate, created: false }
    }
    const fresh = getMemory(db, duplicate.id)
    if (fresh === undefined) throw new Error(`memory ${duplicate.id} vanished while absorbing a duplicate write`)
    duplicate = fresh
  }
  throw new Error(`memory ${duplicate.id} kept changing while absorbing a duplicate write`)
}

function mergedFields(row: MemoryRow, merge: MergeInput): MergedFields {
  const sourceFrom = merge.seqs.length === 0 ? row.sourceFrom : merge.seqs[0]
  const sourceTo = merge.seqs.length === 0 ? row.sourceTo : merge.seqs[1]
  return {
    tags: cleanTags([...row.tags, ...merge.tags]),
    importance: Math.max(row.importance, merge.importance),
    ...(sourceFrom === undefined ? {} : { sourceFrom }),
    ...(sourceTo === undefined ? {} : { sourceTo }),
  }
}

const SQLITE_CONSTRAINT_UNIQUE = 2067

function isActiveHashConflict(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if ((error as { errcode?: unknown }).errcode !== SQLITE_CONSTRAINT_UNIQUE) return false
  const message = error.message.toLowerCase()
  return message.includes("memories_active_hash") || message.includes("memories.normalized_hash")
}

export function getMemory(db: DatabaseSync, id: string): MemoryRow | undefined {
  const row = db.prepare("SELECT * FROM memories WHERE id = ?").get(id)
  return row === undefined ? undefined : mapRow(row)
}

export function listMemories(db: DatabaseSync, opts: ListMemoriesOptions = {}): MemoryRow[] {
  const limit = clampLimit(opts.limit, DEFAULT_MEMORY_LIMIT, MAX_MEMORY_LIMIT)
  const states = opts.states === undefined ? ACTIVE_MEMORY_STATES : opts.states
  const kind = (opts.kind ?? "").trim()
  const query = normalizeMemoryText(opts.query ?? "")
  const where: string[] = []
  const values: Array<string | number> = []
  if (states.length > 0) {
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
    " ORDER BY created_at DESC, rowid DESC LIMIT ?"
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
  const from = asInteger(sourceFrom)
  const to = asInteger(sourceTo)
  if (from === undefined || to === undefined) throw new Error("memory sources need two event seqs")
  if (from > to) throw new Error(`memory source range must satisfy from <= to (got ${from}..${to})`)
  const existing = getMemory(db, id)
  if (existing === undefined) return undefined
  if (existing.sourceFrom === from && existing.sourceTo === to) return existing
  db.prepare("UPDATE memories SET source_from = ?, source_to = ? WHERE id = ?").run(from, to, id)
  return getMemory(db, id)
}

export function dedupeActiveHashes(db: DatabaseSync): number {
  db.exec("SAVEPOINT memories_dedupe")
  let merged = 0
  try {
    merged = dedupeGroups(db)
    db.exec("RELEASE memories_dedupe")
  } catch (error) {
    db.exec("ROLLBACK TO memories_dedupe")
    db.exec("RELEASE memories_dedupe")
    throw error
  }
  if (merged > 0) {
    process.stderr.write(`ctrl: memories dedupe before the unique hash index merged ${merged} duplicate rows\n`)
  }
  return merged
}

function dedupeGroups(db: DatabaseSync): number {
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
  const folded = absorbed.reduce<MemoryRow>((into, row) => ({
    ...into,
    tags: cleanTags([...into.tags, ...row.tags]),
    importance: Math.max(into.importance, row.importance),
    pinned: into.pinned || row.pinned,
    accessCount: Math.max(into.accessCount, row.accessCount),
    lastRecalledAt: latestStamp(into.lastRecalledAt, row.lastRecalledAt),
  }), keeper)
  db.prepare(
    "UPDATE memories SET tags = ?, importance = ?, pinned = ?, access_count = ?, last_recalled_at = ? WHERE id = ?",
  ).run(
    JSON.stringify(folded.tags),
    folded.importance,
    folded.pinned ? 1 : 0,
    folded.accessCount,
    folded.lastRecalledAt ?? null,
    keeper.id,
  )
  reindexMemory(db, keeper.id, { text: keeper.text, tags: keeper.tags })
  for (const row of absorbed) {
    setMemoryState(db, row.id, "merged", {
      intoId: keeper.id,
      reason: { op: "merge", evidence: [keeper.id], note: "dedupe before unique index" },
    })
    unindexMemory(db, row.id)
  }
  return absorbed.length
}

function latestStamp(left: string | undefined, right: string | undefined): string | undefined {
  if (left === undefined) return right
  if (right === undefined) return left
  return left >= right ? left : right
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
  if (existing === undefined) return undefined
  const entry = { snapshot: "memory", id: existing.id, kind: existing.kind, state: existing.state, into_id: existing.intoId ?? null, text: existing.text, tags: [...existing.tags], importance: existing.importance, pinned: existing.pinned, access_count: existing.accessCount, last_recalled_at: existing.lastRecalledAt ?? null, source_from: existing.sourceFrom ?? null, source_to: existing.sourceTo ?? null }
  db.exec("SAVEPOINT memories_delete")
  try {
    db.prepare("INSERT INTO memory_ops(id, run_id, at, op, actor, targets, created_id, before, after, accepted) VALUES (?, NULL, ?, 'delete', 'human', ?, NULL, ?, '[]', 1)").run(newPrefixedId("mop", now), now.toISOString(), JSON.stringify([id]), JSON.stringify([entry]))
    unindexMemory(db, id)
    db.prepare("DELETE FROM memories WHERE id = ?").run(id)
    db.prepare("DELETE FROM memory_edges WHERE from_id = ? OR to_id = ?").run(id, id)
    db.exec("RELEASE memories_delete")
  } catch (error) {
    db.exec("ROLLBACK TO memories_delete")
    db.exec("RELEASE memories_delete")
    throw error
  }
  return existing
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
  const sourceFrom = asInteger(row.source_from)
  const sourceTo = asInteger(row.source_to)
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
    ...(sourceFrom !== undefined ? { sourceFrom } : {}),
    ...(sourceTo !== undefined ? { sourceTo } : {}),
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

function clamp01(value: unknown, fallback: number): number {
  const parsed = asNumber(value)
  if (parsed === undefined) return fallback
  return Math.max(0, Math.min(1, parsed))
}
