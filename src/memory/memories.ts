import { clampLimit, clipChars } from "../shared/strings.ts"
import { timed } from "../shared/slow-op.ts"
import {
  ABSORB_ATTEMPTS,
  ACTIVE_MEMORY_STATES,
  DEFAULT_IMPORTANCE,
  DEFAULT_MEMORY_KIND,
  DEFAULT_MEMORY_LIMIT,
  DEFAULT_MEMORY_STATE,
  MAX_MEMORY_LIMIT_HARD,
  MAX_MEMORY_TEXT_HARD,
  type AddMemoryInput,
  type AddMemoryResult,
  type ListMemoriesOptions,
  type MemoryPatch,
  type MemoryRow,
  type MemoryState,
  type MergeInput,
  type StateChangeOptions,
  clamp01, cleanSeqs, cleanTags,
  cleanMemoryOrigin, foldMemories,
  isActiveHashConflict,
  isActiveState,
  isMemoryKind,
  likePattern,
  mapRow,
  mergedFields,
  newMemoryId,
} from "./domain.ts"
import { reindexMemory, unindexMemory } from "./memory-fts.ts"
import { memoryOpSnapshot } from "./memory-op-snapshot.ts"
import { memoryHash, normalizeMemoryText } from "./memory-text.ts"
import {
  absorbMemoryRow, countMemoryRows,
  deleteMemoryEdgeRowsFor, deleteMemoryRow,
  duplicateActiveHashGroups, foldMemoryRow,
  insertMemoryOp,
  insertMemoryRow,
  listMemoryRows,
  readActiveMemoryRowByHash,
  readActiveMemoryRowsByHash,
  readMemoryRow,
  readMemoryState,
  updateMemoryPinned,
  updateMemorySourceRange,
  updateMemoryStateRow,
  withMemorySavepoint,
  type MemoryDb,
} from "./store-sqlite.ts"
import { asInteger, newPrefixedId } from "./values.ts"

export * from "./domain.ts"

interface InsertInput {
  id: string
  kind: string
  text: string
  hash: string
  merge: MergeInput
}

export function addMemory(db: MemoryDb, input: AddMemoryInput): AddMemoryResult {
  if (typeof input.text !== "string") throw new Error("memory text must be a non-empty string")
  const text = clipChars(input.text.trim(), MAX_MEMORY_TEXT_HARD)
  if (text === "") throw new Error("memory text must be a non-empty string")
  const now = input.now ?? new Date()
  const origin = cleanMemoryOrigin(input.origin)
  const merge: MergeInput = {
    tags: cleanTags(input.tags),
    importance: clamp01(input.importance, DEFAULT_IMPORTANCE),
    seqs: cleanSeqs(input.sourceSeqs),
    stamp: now.toISOString(),
    ...(origin === undefined ? {} : { origin }),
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

function insertMemory(db: MemoryDb, input: InsertInput): AddMemoryResult {
  insertMemoryRow(db, {
    id: input.id,
    kind: input.kind,
    text: input.text,
    tags: JSON.stringify(input.merge.tags),
    importance: input.merge.importance,
    state: DEFAULT_MEMORY_STATE,
    sourceFrom: input.merge.seqs[0] ?? null,
    sourceTo: input.merge.seqs[1] ?? null,
    origin: input.merge.origin ?? null,
    hash: input.hash,
    stamp: input.merge.stamp,
  })
  reindexMemory(db, input.id)
  return { memory: getMemory(db, input.id) as MemoryRow, created: true }
}

function absorbMemory(db: MemoryDb, stale: MemoryRow, merge: MergeInput): AddMemoryResult {
  let duplicate = stale
  for (let attempt = 0; attempt < ABSORB_ATTEMPTS; attempt += 1) {
    const merged = mergedFields(duplicate, merge)
    const changed = absorbMemoryRow(
      db,
      {
        id: duplicate.id,
        tags: JSON.stringify(duplicate.tags),
        importance: duplicate.importance,
        stamp: duplicate.updatedAt,
        sourceFrom: duplicate.sourceFrom ?? null,
        sourceTo: duplicate.sourceTo ?? null,
        origin: duplicate.origin ?? null,
      },
      {
        tags: JSON.stringify(merged.tags),
        importance: merged.importance,
        stamp: merge.stamp,
        sourceFrom: merged.sourceFrom ?? null,
        sourceTo: merged.sourceTo ?? null,
        origin: merged.origin ?? null,
      },
    )
    if (changed === 1) {
      reindexMemory(db, duplicate.id, { text: duplicate.text, tags: duplicate.tags })
      return { memory: getMemory(db, duplicate.id) ?? duplicate, created: false }
    }
    const fresh = getMemory(db, duplicate.id)
    if (fresh === undefined) throw new Error(`memory ${duplicate.id} vanished while absorbing a duplicate write`)
    duplicate = fresh
  }
  throw new Error(`memory ${duplicate.id} kept changing while absorbing a duplicate write`)
}

export function getMemory(db: MemoryDb, id: string): MemoryRow | undefined {
  const row = readMemoryRow(db, id)
  return row === undefined ? undefined : mapRow(row)
}

export function listMemories(db: MemoryDb, opts: ListMemoriesOptions = {}): MemoryRow[] {
  const limit = clampLimit(opts.limit, DEFAULT_MEMORY_LIMIT, MAX_MEMORY_LIMIT_HARD)
  const states = opts.states === undefined ? ACTIVE_MEMORY_STATES : opts.states
  const kind = (opts.kind ?? "").trim()
  const query = normalizeMemoryText(opts.query ?? "")
  try {
    const rows = timed("memories.list", () =>
      listMemoryRows(db, { states, kind, like: query === "" ? "" : likePattern(query), limit }),
    )
    return rows.map((row) => mapRow(row))
  } catch {
    return []
  }
}

export function countMemories(db: MemoryDb, states: readonly MemoryState[] = ACTIVE_MEMORY_STATES): number {
  return countMemoryRows(db, states)
}

export function liveMemoryCount(db: MemoryDb): number {
  return countMemories(db, ACTIVE_MEMORY_STATES)
}

export function updateMemory(
  db: MemoryDb,
  id: string,
  patch: MemoryPatch,
  now: Date = new Date(),
): MemoryRow | undefined {
  const existing = getMemory(db, id)
  if (existing === undefined || existing.state === "deleted") return undefined
  const pinned = patch.pinned === undefined ? existing.pinned : patch.pinned === true
  updateMemoryPinned(db, id, pinned, now.toISOString())
  return getMemory(db, id)
}

export function setMemorySources(
  db: MemoryDb,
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
  updateMemorySourceRange(db, id, from, to)
  return getMemory(db, id)
}

export function dedupeActiveHashes(db: MemoryDb): number {
  const merged = withMemorySavepoint(db, "memories_dedupe", () => dedupeGroups(db))
  if (merged > 0) {
    process.stderr.write(`ctrl: memories dedupe before the unique hash index merged ${merged} duplicate rows\n`)
  }
  return merged
}

function dedupeGroups(db: MemoryDb): number {
  let merged = 0
  for (const hash of duplicateActiveHashGroups(db)) {
    if (hash === "") continue
    merged += mergeHashGroup(db, hash)
  }
  return merged
}

function mergeHashGroup(db: MemoryDb, hash: string): number {
  const rows = readActiveMemoryRowsByHash(db, hash).map((row) => mapRow(row))
  const keeper = rows[0]
  const absorbed = rows.slice(1)
  if (keeper === undefined || absorbed.length === 0) return 0
  const folded = foldMemories(keeper, absorbed)
  foldMemoryRow(db, keeper.id, {
    tags: JSON.stringify(folded.tags),
    importance: folded.importance,
    pinned: folded.pinned,
    accessCount: folded.accessCount,
    lastRecalledAt: folded.lastRecalledAt ?? null,
  })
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

export function setMemoryState(
  db: MemoryDb,
  id: string,
  state: MemoryState,
  opts: StateChangeOptions = {},
  now: Date = new Date(),
): MemoryRow | undefined {
  const existing = getMemory(db, id)
  if (existing === undefined) return undefined
  const reason = opts.reason === undefined ? existing.reason : opts.reason
  updateMemoryStateRow(
    db,
    id,
    state,
    opts.intoId ?? (isActiveState(state) ? null : existing.intoId ?? null),
    reason === undefined ? null : JSON.stringify(reason),
    now.toISOString(),
  )
  return getMemory(db, id)
}

export function deleteMemory(db: MemoryDb, id: string, now: Date = new Date()): MemoryRow | undefined {
  const existing = getMemory(db, id)
  if (existing === undefined) return undefined
  withMemorySavepoint(db, "memories_delete", () => {
    setMemoryState(db, id, "deleted", { reason: { op: "delete", evidence: [id], note: "deleted by hand" } }, now)
    unindexMemory(db, id)
    const tombstone = getMemory(db, id) ?? existing
    insertMemoryOp(db, {
      id: newPrefixedId("mop", now),
      at: now.toISOString(),
      op: "delete",
      actor: "human",
      targets: JSON.stringify([id]),
      createdId: null,
      before: JSON.stringify([memoryOpSnapshot(existing)]),
      after: JSON.stringify([memoryOpSnapshot(tombstone, "deleted")]),
      accepted: 1,
    })
  })
  return existing
}

export function isActiveMemory(db: MemoryDb, id: string): boolean {
  const row = readMemoryState(db, id)
  return row !== undefined && isActiveState(row.state)
}

function findActiveDuplicate(db: MemoryDb, hash: string): MemoryRow | undefined {
  if (hash === "") return undefined
  const row = readActiveMemoryRowByHash(db, hash)
  return row === undefined ? undefined : mapRow(row)
}
