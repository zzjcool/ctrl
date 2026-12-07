import type { DatabaseSync } from "node:sqlite"
import { timed } from "../server/slow-op.ts"
import { hasAssertionEvidence, isAutoSupersedeTarget, isCountClaim } from "./claims.ts"
import { activation, decayFactor, reinforceMemory } from "./decay.ts"
import { cosineSimilarity, deleteEmbedding, loadEmbeddings, rrfScore, type QueryEmbedder } from "./embeddings.ts"
import { charLength, clipChars, errorMessage, isRecord } from "./events.ts"
import { memoryHash, normalizeMemoryText } from "./memory-text.ts"
import { restatementTargets } from "./restatement.ts"

export const MEMORY_KINDS = ["fact", "preference", "decision", "event", "skill", "lesson"] as const
export type MemoryKindName = (typeof MEMORY_KINDS)[number]
export const DEFAULT_MEMORY_KIND: MemoryKindName = "fact"
export const LESSON_KIND: MemoryKindName = "lesson"
export const DEFAULT_IMPORTANCE = 0.5
export const DEFAULT_CONFIDENCE = 0.8

export const MAX_MEMORY_TEXT = 2_000
export const DEFAULT_MEMORY_LIMIT = 20
export const MAX_MEMORY_LIMIT = 100

export const TOMBSTONE_PREFIX = "deleted:"

export const META_MEMORIES_FTS_DIRTY = "memories_fts_dirty"

export const META_MEMORIES_ADDED_SINCE_GC = "gc_memories_since"

export const TRIGRAM_MIN_CHARS = 3

export const MAX_SEARCH_TERMS = 64

export const MIN_RELEVANCE = 0.5

export const MIN_MATCHED_UNITS = 2

export const MAX_COVERAGE_UNITS = 48

export const MIN_VECTOR_SIMILARITY = 0.5

export const BM25_RELEVANCE_WEIGHT = 0.2

export const RRF_RELEVANCE_WEIGHT = 12

export const LENGTH_REFERENCE_CHARS = 150

export const CONFIDENCE_FLOOR = 0.2

export const MAX_SUPERSEDE_CHAIN = 64

export const MAX_AUTO_SUPERSEDE = 3

const TERM_CANDIDATES = 40

const CJK_RUN = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+$/u

const QUERY_SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  lesson: ["经验", "教训"],
  经验: ["lesson"],
  教训: ["lesson"],
}

export interface MemoryRow {
  id: string
  kind: string
  text: string
  tags: string[]
  importance: number
  confidence: number
  createdAt: string
  updatedAt: string
  accessCount: number
  pinned: boolean
  lastRecalledAt?: string

  supersededBy?: string
  sourceFrom?: number
  sourceTo?: number
}

export interface AddMemoryInput {
  text: string
  kind?: string
  tags?: string[]
  importance?: number
  confidence?: number

  sourceSeqs?: number[]

  id?: string
  now?: Date
}

export interface AddMemoryResult {
  memory: MemoryRow
  created: boolean
  supersededIds?: string[]
}

export interface ListMemoriesOptions {
  query?: string
  limit?: number
  kind?: string
  includeSuperseded?: boolean
  now?: Date
  reinforce?: boolean
  embedder?: QueryEmbedder
}

export function isMemoryKind(value: unknown): value is MemoryKindName {
  return typeof value === "string" && (MEMORY_KINDS as readonly string[]).includes(value)
}

export function cleanKindHint(value: unknown): MemoryKindName | undefined {
  if (typeof value !== "string") return undefined
  const kind = value.trim().toLowerCase()
  return isMemoryKind(kind) ? kind : undefined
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
  const stamp = now.toISOString()
  const kind = isMemoryKind(input.kind) ? input.kind : DEFAULT_MEMORY_KIND
  const tags = cleanTags(input.tags)
  const importance = clamp01(input.importance, DEFAULT_IMPORTANCE)
  const confidence = clamp01(input.confidence, DEFAULT_CONFIDENCE)
  const seqs = cleanSeqs(input.sourceSeqs)
  const hash = memoryHash(text)

  const duplicate = findDuplicate(db, hash)
  if (duplicate !== undefined) {
    const mergedTags = cleanTags([...duplicate.tags, ...tags])
    const mergedImportance = Math.max(duplicate.importance, importance)
    const mergedConfidence = Math.max(duplicate.confidence, confidence)
    const mergedFrom = minSeq(duplicate.sourceFrom, seqs[0])
    const mergedTo = maxSeq(duplicate.sourceTo, seqs[1])
    db.prepare(
      "UPDATE memories SET tags = ?, importance = ?, confidence = ?, updated_at = ?, normalized_hash = ?, " +
        "source_from = ?, source_to = ? WHERE id = ?",
    ).run(
      JSON.stringify(mergedTags),
      mergedImportance,
      mergedConfidence,
      stamp,
      hash,
      mergedFrom ?? null,
      mergedTo ?? null,
      duplicate.id,
    )

    reindexMemory(db, duplicate.id, { text: duplicate.text, tags: duplicate.tags })
    const row = getMemory(db, duplicate.id) ?? duplicate
    return { memory: row, created: false }
  }

  const requestedId = typeof input.id === "string" ? input.id.trim() : ""
  const id = requestedId !== "" ? requestedId : newMemoryId(now)
  db.prepare(
    "INSERT INTO memories(id, kind, text, tags, importance, confidence, created_at, updated_at, superseded_by, " +
      "source_from, source_to, normalized_hash, access_count, last_recalled_at, pinned) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 0, NULL, 0)",
  ).run(
    id,
    kind,
    text,
    JSON.stringify(tags),
    importance,
    confidence,
    stamp,
    stamp,
    seqs[0] ?? null,
    seqs[1] ?? null,
    hash,
  )
  noteAddedForGc(db)
  reindexMemory(db, id)
  return { memory: getMemory(db, id) as MemoryRow, created: true, ...supersededOverlap(db, id, text, kind, now) }
}

function supersededOverlap(db: DatabaseSync, id: string, text: string, kind: string, now: Date): { supersededIds?: string[] } {
  const stale = isCountClaim(text) && hasAssertionEvidence(text) ? selectRows(db, false).filter((row) => isAutoSupersedeTarget(row, id, text)) : []
  const restated = restatementTargets(db, { id, text, kind, createdAt: now.toISOString() })
  const supersededIds: string[] = []
  for (const row of [...stale, ...restated]) {
    if (supersededIds.length < MAX_AUTO_SUPERSEDE && !supersededIds.includes(row.id) && supersedeMemory(db, row.id, id, now)) {
      supersededIds.push(row.id)
    }
  }
  return supersededIds.length > 0 ? { supersededIds } : {}
}

export function getMemory(db: DatabaseSync, id: string): MemoryRow | undefined {
  const row = db.prepare("SELECT * FROM memories WHERE id = ?").get(id)
  return row === undefined ? undefined : mapRow(row)
}

export function listMemories(db: DatabaseSync, opts: ListMemoriesOptions = {}): MemoryRow[] {
  const limit = clampLimit(opts.limit)
  const query = (opts.query ?? "").trim()
  const kind = (opts.kind ?? "").trim()
  const wanted = kind === "" ? undefined : kind
  const rows = selectRows(db, opts.includeSuperseded === true).filter((row) => wanted === undefined || row.kind === wanted)
  if (query === "" || queryUnits(normalizeMemoryText(query)).length === 0) {
    return sortByWeight(rows, opts.now ?? new Date()).slice(0, limit)
  }
  return matchRows(rows, query, opts.now ?? new Date()).slice(0, limit)
}

export function searchMemoriesScored(
  db: DatabaseSync,
  query: string,
  opts: ListMemoriesOptions = {},
): Array<{ row: MemoryRow; score: number }> {
  const limit = clampLimit(opts.limit)
  const trimmed = query.trim()
  const now = opts.now ?? new Date()
  const includeSuperseded = opts.includeSuperseded === true
  const scored = scoredFor(db, trimmed, opts, now, limit, includeSuperseded)
  if (opts.reinforce === true) reinforceMemory(db, scored.map((entry) => entry.row.id), now)
  return scored
}

function scoredFor(
  db: DatabaseSync,
  trimmed: string,
  opts: ListMemoriesOptions,
  now: Date,
  limit: number,
  includeSuperseded: boolean,
): Array<{ row: MemoryRow; score: number }> {
  const units = trimmed === "" ? [] : queryUnits(normalizeMemoryText(trimmed))
  if (units.length === 0) {
    return sortByWeight(selectRows(db, includeSuperseded), now)
      .slice(0, limit)
      .map((row) => ({ row, score: weight(row, now) }))
  }
  const terms = searchTerms(trimmed)
  const indexed = ensureMemoryIndex(db)
  const candidates = candidateRows(db, terms, includeSuperseded, indexed)
  const vectors = vectorContext(db, trimmed, opts.embedder)
  if (vectors !== undefined) mergeVectorTopK(db, candidates.rows, vectors, includeSuperseded)
  return rankScored(candidates.rows, units, now, {
    bm25: candidates.bm25,
    ...(vectors !== undefined ? { vectors } : {}),
  }).slice(0, limit)
}

function mergeVectorTopK(
  db: DatabaseSync,
  rows: MemoryRow[],
  context: { query: number[]; store: Map<string, number[]> },
  includeSuperseded: boolean,
): void {
  const known = new Set(rows.map((row) => row.id))
  const top = [...context.store.keys()]
    .filter((id) => !known.has(id))
    .map((id) => ({ id, cosine: cosineSimilarity(context.query, context.store.get(id) ?? []) }))
    .sort((a, b) => b.cosine - a.cosine || a.id.localeCompare(b.id))
    .slice(0, TERM_CANDIDATES)
    .filter((entry) => entry.cosine > 0)
  if (top.length === 0) return
  try {
    const sql =
      "SELECT * FROM memories WHERE " +
      (includeSuperseded ? "" : "superseded_by IS NULL AND ") +
      `id IN (${top.map(() => "?").join(", ")})`
    for (const raw of db.prepare(sql).all(...top.map((entry) => entry.id)) as unknown[]) {
      const row = mapRow(raw)
      if (known.has(row.id)) continue
      known.add(row.id)
      rows.push(row)
    }
  } catch {

  }
}

export function searchMemories(db: DatabaseSync, query: string, opts: ListMemoriesOptions = {}): MemoryRow[] {
  return searchMemoriesScored(db, query, opts).map((entry) => entry.row)
}

export function memoryScore(row: MemoryRow, now: Date = new Date()): number {
  return weight(row, now)
}

export function liveMemoryCount(db: DatabaseSync): number {
  const row = db.prepare("SELECT count(*) AS n FROM memories WHERE superseded_by IS NULL").get()
  return asInteger(row?.n) ?? 0
}

export function supersedeMemory(db: DatabaseSync, oldId: string, newId: string, now: Date = new Date()): boolean {
  if (oldId === "" || newId === "" || oldId === newId) return false
  let begun = false
  try {
    db.exec("SAVEPOINT supersede_memory")
    begun = true
    if (!isLiveMemory(db, newId) || !isLiveMemory(db, oldId) || supersedeChainReaches(db, newId, oldId)) {
      db.exec("RELEASE supersede_memory")
      return false
    }
    const result = db
      .prepare(
        "UPDATE memories SET superseded_by = ?, updated_at = ? " +
          "WHERE id = ? AND superseded_by IS NULL " +
          "AND EXISTS (SELECT 1 FROM memories WHERE id = ? AND superseded_by IS NULL)",
      )
      .run(newId, now.toISOString(), oldId, newId)
    if (Number(result.changes ?? 0) === 0) {
      db.exec("RELEASE supersede_memory")
      return false
    }
    unindexMemory(db, oldId)
    deleteEmbedding(db, oldId)
    db.exec("RELEASE supersede_memory")
    return true
  } catch {
    if (begun) {
      try {
        db.exec("ROLLBACK TO supersede_memory")
        db.exec("RELEASE supersede_memory")
      } catch {

      }
    }
    return false
  }
}

export function tombstoneMemory(db: DatabaseSync, id: string, now: Date = new Date()): MemoryRow | undefined {
  const existing = getMemory(db, id)
  if (existing === undefined || existing.supersededBy !== undefined) return undefined
  db.prepare("UPDATE memories SET superseded_by = ?, updated_at = ? WHERE id = ?").run(
    `${TOMBSTONE_PREFIX}${id}`,
    now.toISOString(),
    id,
  )
  unindexMemory(db, id)
  deleteEmbedding(db, id)
  return getMemory(db, id)
}

export function updateMemory(
  db: DatabaseSync,
  id: string,
  patch: { text?: string; tags?: string[]; importance?: number; kind?: string; pinned?: boolean },
  now: Date = new Date(),
): MemoryRow | undefined {
  const existing = getMemory(db, id)
  if (existing === undefined || existing.supersededBy !== undefined) return undefined
  const text = patch.text === undefined ? existing.text : clipChars(patch.text.trim(), MAX_MEMORY_TEXT)
  if (text === "") throw new Error("memory text must be a non-empty string")
  const tags = patch.tags === undefined ? existing.tags : cleanTags(patch.tags)
  const importance = patch.importance === undefined ? existing.importance : clamp01(patch.importance, existing.importance)
  const kind = isMemoryKind(patch.kind) ? patch.kind : existing.kind
  const pinned = patch.pinned === undefined ? existing.pinned : patch.pinned
  db.prepare(
    "UPDATE memories SET text = ?, tags = ?, importance = ?, kind = ?, normalized_hash = ?, pinned = ?, updated_at = ? WHERE id = ?",
  ).run(
    text,
    JSON.stringify(tags),
    importance,
    kind,
    memoryHash(text),
    pinned === true ? 1 : 0,
    now.toISOString(),
    id,
  )
  reindexMemory(db, id, { text: existing.text, tags: existing.tags })
  if (text !== existing.text) deleteEmbedding(db, id)
  return getMemory(db, id)
}

export function isLiveMemory(db: DatabaseSync, id: string): boolean {
  const row = db.prepare("SELECT superseded_by FROM memories WHERE id = ?").get(id)
  if (row === undefined) return false
  return row.superseded_by === null || row.superseded_by === undefined
}

function supersedeChainReaches(db: DatabaseSync, startId: string, targetId: string): boolean {
  let cursor: string | undefined = startId
  const seen = new Set<string>()
  const lookup = db.prepare("SELECT superseded_by FROM memories WHERE id = ?")
  for (let step = 0; step < MAX_SUPERSEDE_CHAIN; step += 1) {
    if (cursor === undefined) return false
    if (cursor === targetId) return true
    if (seen.has(cursor)) return true
    seen.add(cursor)
    const next: unknown = lookup.get(cursor)?.superseded_by
    cursor = typeof next === "string" && next !== "" ? next : undefined
  }
  return true
}

function selectRows(db: DatabaseSync, includeSuperseded: boolean): MemoryRow[] {
  const sql = includeSuperseded
    ? "SELECT * FROM memories ORDER BY importance DESC, updated_at DESC, id"
    : "SELECT * FROM memories WHERE superseded_by IS NULL ORDER BY importance DESC, updated_at DESC, id"
  const rows = timed("memories.select", () => db.prepare(sql).all() as unknown[])
  return rows.map((row) => mapRow(row))
}

function findDuplicate(db: DatabaseSync, hash: string): MemoryRow | undefined {
  if (hash === "") return undefined
  try {
    const row = db
      .prepare("SELECT * FROM memories WHERE superseded_by IS NULL AND normalized_hash = ? LIMIT 1")
      .get(hash)
    if (row !== undefined) return mapRow(row)
    const unhashed = db
      .prepare("SELECT * FROM memories WHERE superseded_by IS NULL AND normalized_hash IS NULL LIMIT 64")
      .all()
    for (const raw of unhashed) {
      const candidate = mapRow(raw)
      if (memoryHash(candidate.text) === hash) return candidate
    }
  } catch {
    return findDuplicateByText(db, hash)
  }
  return undefined
}

function findDuplicateByText(db: DatabaseSync, hash: string): MemoryRow | undefined {
  try {
    for (const row of selectRows(db, false)) {
      if (memoryHash(row.text) === hash) return row
    }
  } catch {
    return undefined
  }
  return undefined
}

export interface QueryUnit {
  alternatives: string[]
  credit: number
}

function queryUnits(normalized: string): QueryUnit[] {
  const units: QueryUnit[] = []
  const seen = new Set<string>()
  const push = (alternatives: string[], credit: number): void => {
    const key = alternatives[0] ?? ""
    if (key === "" || seen.has(key)) return
    seen.add(key)
    units.push({ alternatives, credit })
  }
  for (const part of normalized.split(/[^\p{L}\p{N}_]+/u)) {
    if (part === "") continue
    if (CJK_RUN.test(part)) {
      const points = Array.from(part)
      for (const char of points) push([char], 1)
      const synonyms = QUERY_SYNONYMS[part] ?? []
      if (synonyms.length > 0) push([part, ...synonyms], Math.max(1, points.length))
      continue
    }
    const synonyms = QUERY_SYNONYMS[part] ?? []
    push(synonyms.length > 0 ? [part, ...synonyms] : [part], 1)
  }
  return units
}

function unitHits(unit: QueryUnit, haystack: string): number {
  for (const alternative of unit.alternatives) {
    if (haystack.includes(alternative)) return unit.credit
  }
  return 0
}

interface RankHints {
  bm25?: Map<string, number>
  vectors?: { query: number[]; store: Map<string, number[]> }
}

function rankScored(
  rows: MemoryRow[],
  units: QueryUnit[],
  now: Date,
  hints: RankHints = {},
): Array<{ row: MemoryRow; score: number }> {
  if (rows.length === 0 || units.length === 0) return []
  const bm25 = hints.bm25 ?? new Map<string, number>()
  const bm25Rank = ranksBy(bm25, rows, (value, other) => value - other)
  const cosines =
    hints.vectors === undefined
      ? undefined
      : vectorCosines(rows, hints.vectors.query, hints.vectors.store)
  const vectorRank = cosines === undefined ? undefined : vectorRanks(rows, cosines)
  const bm25Rel = relativeScore(bm25)
  let possible = 0
  for (const unit of units) possible += unit.credit
  const coverageUnits = Math.max(1, Math.min(possible, MAX_COVERAGE_UNITS))
  const matched = new Map<string, number>()
  let best = 0
  for (const row of rows) {
    const haystack = haystackOf(row)
    let hits = 0
    for (const unit of units) hits += unitHits(unit, haystack)
    const similarity = cosines?.get(row.id) ?? 0
    if (similarity >= MIN_VECTOR_SIMILARITY) {
      hits = Math.max(hits, Math.max(1, Math.round(similarity * coverageUnits)))
    }
    matched.set(row.id, hits)
    if (hits > best) best = hits
  }
  const floor = Math.max(Math.min(MIN_MATCHED_UNITS, coverageUnits), Math.ceil(best * MIN_RELEVANCE))
  const scored: Array<{ row: MemoryRow; score: number }> = []
  for (const row of rows) {
    const hits = matched.get(row.id) ?? 0
    const similarity = cosines?.get(row.id) ?? 0
    if (hits < floor && similarity < MIN_VECTOR_SIMILARITY) continue
    const coverage = Math.min(1, hits / coverageUnits)
    const lengthFactor = Math.min(1, LENGTH_REFERENCE_CHARS / Math.max(1, charLength(row.text)))
    let relevance = coverage * (1 + BM25_RELEVANCE_WEIGHT * bm25Rel(row.id))
    if (vectorRank !== undefined) {
      const lexical = bm25Rank.get(row.id) ?? rows.length + 1
      const semantic = vectorRank.get(row.id) ?? rows.length + 1
      relevance += RRF_RELEVANCE_WEIGHT * rrfScore(lexical, semantic)
    }
    scored.push({ row, score: relevance * lengthFactor * weight(row, now) })
  }
  scored.sort(
    (a, b) => b.score - a.score || b.row.importance - a.row.importance || b.row.updatedAt.localeCompare(a.row.updatedAt),
  )
  return scored
}

function ranksBy(
  values: Map<string, number>,
  rows: MemoryRow[],
  compare: (value: number, other: number) => number,
): Map<string, number> {
  const present = rows.filter((row) => values.has(row.id))
  present.sort((a, b) => compare(values.get(a.id) ?? 0, values.get(b.id) ?? 0) || a.id.localeCompare(b.id))
  const ranks = new Map<string, number>()
  for (let index = 0; index < present.length; index += 1) ranks.set(present[index]!.id, index + 1)
  return ranks
}

function vectorCosines(rows: MemoryRow[], query: number[], store: Map<string, number[]>): Map<string, number> {
  const cosines = new Map<string, number>()
  for (const row of rows) {
    const vector = store.get(row.id)
    if (vector === undefined) continue
    cosines.set(row.id, cosineSimilarity(query, vector))
  }
  return cosines
}

function vectorRanks(rows: MemoryRow[], cosines: Map<string, number>): Map<string, number> {
  const present = rows.filter((row) => cosines.has(row.id))
  present.sort((a, b) => (cosines.get(b.id) ?? 0) - (cosines.get(a.id) ?? 0) || a.id.localeCompare(b.id))
  const ranks = new Map<string, number>()
  for (let index = 0; index < present.length; index += 1) ranks.set(present[index]!.id, index + 1)
  return ranks
}

function relativeScore(values: Map<string, number>): (id: string) => number {
  const all = [...values.values()]
  if (all.length === 0) return () => 0
  let min = Number.POSITIVE_INFINITY
  let max = Number.NEGATIVE_INFINITY
  for (const value of all) {
    if (value < min) min = value
    if (value > max) max = value
  }
  return (id: string): number => {
    const value = values.get(id)
    if (value === undefined) return 0
    if (max === min) return 1
    return (max - value) / (max - min)
  }
}

function vectorContext(
  db: DatabaseSync,
  query: string,
  embedder: QueryEmbedder | undefined,
): RankHints["vectors"] {
  if (embedder === undefined) return undefined
  let vector: number[] | undefined
  try {
    vector = embedder(query)
  } catch {
    return undefined
  }
  if (vector === undefined || vector.length === 0) return undefined
  const store = loadEmbeddings(db)
  if (store.size === 0) return undefined
  return { query: vector, store }
}

function matchRows(rows: MemoryRow[], query: string, now: Date): MemoryRow[] {
  const units = queryUnits(normalizeMemoryText(query))
  if (units.length === 0) return []
  return rankScored(rows, units, now).map((entry) => entry.row)
}

function haystackOf(row: MemoryRow): string {
  return normalizeMemoryText(`${row.text} ${row.tags.join(" ")}`)
}

export function searchTerms(query: string): string[] {
  const normalized = normalizeMemoryText(query)
  if (normalized === "") return []
  const terms: string[] = []
  const push = (term: string): void => {
    if (term === "" || terms.includes(term)) return
    if (terms.length < MAX_SEARCH_TERMS) terms.push(term)
    for (const synonym of QUERY_SYNONYMS[term] ?? []) {
      if (terms.length < MAX_SEARCH_TERMS && !terms.includes(synonym)) terms.push(synonym)
    }
  }

  for (const word of normalized.split(/[^\p{L}\p{N}_]+/u)) {
    if (charLength(word) >= 2) push(word)
  }

  const runs = normalized.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu) ?? []
  const perRun = runs.map((run) => {
    const points = Array.from(run)
    const list: string[] = []
    for (let index = 0; index < points.length; index += 1) {
      if (index + 3 <= points.length) list.push(points.slice(index, index + 3).join(""))
      if (index + 2 <= points.length) list.push(points.slice(index, index + 2).join(""))
    }
    return list
  })

  for (let round = 0; roundsLeft(perRun, round); round += 1) {
    for (const list of perRun) {
      const term = list[round]
      if (term !== undefined) push(term)
    }
  }

  if (charLength(normalized) <= 6) push(normalized)
  return terms
}

function roundsLeft(lists: string[][], round: number): boolean {
  return lists.some((list) => round < list.length)
}

export function memoryBody(text: string, tags: string[]): string {
  return `${text} ${tags.join(" ")}`.trim()
}

export function ensureMemoryIndex(db: DatabaseSync): boolean {
  try {
    const columns = memoryIndexColumns(db)
    const indexed = memoryIndexCount(db)
    const rows = asInteger(db.prepare("SELECT count(*) AS n FROM memories WHERE superseded_by IS NULL").get()?.n) ?? 0
    const healthy = columns === "body" && indexed === rows && !memoryIndexDirty(db)
    if (healthy) return true
    return rebuildMemoryIndex(db)
  } catch {
    return false
  }
}

function memoryIndexColumns(db: DatabaseSync): string | undefined {
  try {
    const rows = db.prepare("PRAGMA table_info(memories_fts)").all() as Array<Record<string, unknown>>
    if (rows.length !== 1) return undefined
    return asString(rows[0]?.name)
  } catch {
    return undefined
  }
}

function memoryIndexCount(db: DatabaseSync): number | undefined {
  try {
    return asInteger(db.prepare("SELECT count(*) AS n FROM memories_fts").get()?.n)
  } catch {
    return undefined
  }
}

function memoryIndexDirty(db: DatabaseSync): boolean {
  try {
    return asString(db.prepare("SELECT value FROM meta WHERE key = ?").get(META_MEMORIES_FTS_DIRTY)?.value) === "1"
  } catch {
    return false
  }
}

export function rebuildMemoryIndex(db: DatabaseSync): boolean {
  try {
    db.exec("SAVEPOINT memories_fts_rebuild")
  } catch {
    return false
  }
  try {
    db.exec("DROP TABLE IF EXISTS memories_fts")
    db.exec("CREATE VIRTUAL TABLE memories_fts USING fts5(body, tokenize='trigram', content='')")
    const all = db
      .prepare("SELECT rowid AS rid, text, tags FROM memories WHERE superseded_by IS NULL")
      .all() as unknown[]
    const insert = db.prepare("INSERT INTO memories_fts(rowid, body) VALUES (?, ?)")
    for (const raw of all) {
      const row = isRecord(raw) ? raw : {}
      const rid = asInteger(row.rid)
      if (rid === undefined) continue
      insert.run(rid, memoryBody(asString(row.text) ?? "", parseTags(asString(row.tags))))
    }
    db.prepare("DELETE FROM meta WHERE key = ?").run(META_MEMORIES_FTS_DIRTY)
    db.exec("RELEASE memories_fts_rebuild")
    return true
  } catch {
    try {
      db.exec("ROLLBACK TO memories_fts_rebuild")
      db.exec("RELEASE memories_fts_rebuild")
    } catch {

    }
    return false
  }
}

function noteAddedForGc(db: DatabaseSync): void {
  try {
    const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(META_MEMORIES_ADDED_SINCE_GC)
    const raw = typeof row?.value === "string" ? Number.parseInt(String(row.value), 10) : 0
    const next = Number.isFinite(raw) && raw > 0 ? raw + 1 : 1
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)").run(META_MEMORIES_ADDED_SINCE_GC, String(next))
  } catch {

  }
}

function markMemoryIndexDirty(db: DatabaseSync): void {
  try {
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)").run(META_MEMORIES_FTS_DIRTY, "1")
  } catch {

  }
}

export function reindexMemory(db: DatabaseSync, id: string, previous?: { text: string; tags: string[] }): void {
  try {
    const row = db.prepare("SELECT rowid AS rid, text, tags FROM memories WHERE id = ?").get(id)
    if (row === undefined) return
    const rid = asInteger(row.rid)
    if (rid === undefined) return
    if (previous !== undefined) {
      db.prepare("INSERT INTO memories_fts(memories_fts, rowid, body) VALUES ('delete', ?, ?)").run(
        rid,
        memoryBody(previous.text, previous.tags),
      )
    }
    db.prepare("INSERT INTO memories_fts(rowid, body) VALUES (?, ?)").run(
      rid,
      memoryBody(asString(row.text) ?? "", parseTags(asString(row.tags))),
    )
  } catch (error) {
    markMemoryIndexDirty(db)
    process.stderr.write(
      `ctrl: memories_fts update failed for ${id} — marked dirty for rebuild (${errorMessage(error)})\n`,
    )
  }
}

export function unindexMemory(db: DatabaseSync, id: string): void {
  try {
    const row = db.prepare("SELECT rowid AS rid, text, tags FROM memories WHERE id = ?").get(id)
    const rid = asInteger(row?.rid)
    if (row === undefined || rid === undefined) return
    const indexed = db.prepare("SELECT 1 AS n FROM memories_fts WHERE rowid = ?").get(rid)
    if (indexed === undefined) return
    db.prepare("INSERT INTO memories_fts(memories_fts, rowid, body) VALUES ('delete', ?, ?)").run(
      rid,
      memoryBody(asString(row.text) ?? "", parseTags(asString(row.tags))),
    )
  } catch {
    markMemoryIndexDirty(db)
  }
}

function candidateRows(
  db: DatabaseSync,
  terms: string[],
  includeSuperseded: boolean,
  indexed: boolean,
): { rows: MemoryRow[]; bm25: Map<string, number> } {
  const found = new Map<string, MemoryRow>()
  const bm25 = new Map<string, number>()
  const heavy = terms.filter((term) => charLength(term) >= TRIGRAM_MIN_CHARS)
  const light = terms.filter((term) => charLength(term) < TRIGRAM_MIN_CHARS)
  let heavyNeedsLike = (!indexed || includeSuperseded) && heavy.length > 0
  if (!indexed && heavy.length > 0) {
    process.stderr.write(
      `ctrl: memories_fts is unavailable — falling back to LIKE for ${heavy.length} heavy term(s)\n`,
    )
  }
  if (indexed && heavy.length > 0) {
    try {
      const match = heavy.map((term) => `"${term.replace(/\0/g, "").replace(/"/g, '""')}"`).join(" OR ")
      const sql =
        "SELECT m.*, bm25(memories_fts) AS rank_score FROM memories_fts JOIN memories m NOT INDEXED ON m.rowid = memories_fts.rowid " +
        "WHERE memories_fts MATCH ?" +
        (includeSuperseded ? "" : " AND m.superseded_by IS NULL") +
        " ORDER BY bm25(memories_fts) LIMIT ?"
      for (const raw of timed("memories.search", () => db.prepare(sql).all(match, TERM_CANDIDATES) as unknown[])) {
        const row = mapRow(raw)
        found.set(row.id, row)
        const score = asNumber(isRecord(raw) ? raw.rank_score : undefined)
        if (score !== undefined) bm25.set(row.id, score)
      }
    } catch (error) {
      heavyNeedsLike = true
      process.stderr.write(
        `ctrl: memories_fts query failed — falling back to LIKE for ${heavy.length} heavy term(s) (${errorMessage(error)})\n`,
      )
    }
  }
  if (heavyNeedsLike) collectLikeRows(db, found, heavy, includeSuperseded)
  if (light.length > 0) collectLikeRows(db, found, light, includeSuperseded)
  return { rows: [...found.values()], bm25 }
}

function collectLikeRows(
  db: DatabaseSync,
  found: Map<string, MemoryRow>,
  terms: string[],
  includeSuperseded: boolean,
): void {
  try {
    const clauses = terms.map(() => "(text LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\')").join(" OR ")
    const pattern = terms.flatMap((term) => {
      const one = likePattern(term)
      return [one, one]
    })
    const relevance = terms.map(() => "(text LIKE ? ESCAPE '\\') + (tags LIKE ? ESCAPE '\\')").join(" + ")
    const sql =
      "SELECT * FROM memories WHERE " +
      (includeSuperseded ? "" : "superseded_by IS NULL AND ") +
      `(${clauses}) ORDER BY (${relevance}) DESC, importance DESC, updated_at DESC LIMIT ?`
    for (const raw of timed("memories.search", () => db.prepare(sql).all(...pattern, ...pattern, TERM_CANDIDATES) as unknown[])) {
      const row = mapRow(raw)
      found.set(row.id, row)
    }
  } catch {

  }
}

function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, (char) => `\\${char}`)}%`
}

function sortByWeight(rows: MemoryRow[], now: Date): MemoryRow[] {
  return [...rows].sort((a, b) => weight(b, now) - weight(a, now))
}

function weight(row: MemoryRow, now: Date): number {
  const importance = 0.5 + row.importance
  const confidence = CONFIDENCE_FLOOR + row.confidence
  return importance * confidence * decayFactor(row, now) * activation(row, now)
}

export function keywords(query: string): string[] {
  return normalizeMemoryText(query)
    .split(/[\s,.!?;:'"()[\]{}<>|/\\，。！？；：、“”‘’（）【】《》—–…]+/u)
    .filter((word) => word !== "")
}

export function mapRow(raw: unknown): MemoryRow {
  const row = isRecord(raw) ? raw : {}
  const created = asString(row.created_at) ?? ""
  const lastRecalled = asString(row.last_recalled_at)
  return {
    id: asString(row.id) ?? "",
    kind: asString(row.kind) ?? DEFAULT_MEMORY_KIND,
    text: asString(row.text) ?? "",
    tags: parseTags(asString(row.tags)),
    importance: asNumber(row.importance) ?? DEFAULT_IMPORTANCE,
    confidence: asNumber(row.confidence) ?? DEFAULT_CONFIDENCE,
    createdAt: created,
    updatedAt: asString(row.updated_at) ?? created,
    accessCount: asInteger(row.access_count) ?? 0,
    pinned: (asInteger(row.pinned) ?? 0) === 1,
    ...(lastRecalled !== undefined ? { lastRecalledAt: lastRecalled } : {}),
    ...(asString(row.superseded_by) !== undefined ? { supersededBy: asString(row.superseded_by) as string } : {}),
    ...(asInteger(row.source_from) !== undefined ? { sourceFrom: asInteger(row.source_from) as number } : {}),
    ...(asInteger(row.source_to) !== undefined ? { sourceTo: asInteger(row.source_to) as number } : {}),
  }
}

function parseTags(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === "") return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((tag): tag is string => typeof tag === "string") : []
  } catch {
    return []
  }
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
    if (out.length >= 12) break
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
