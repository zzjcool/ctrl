import { parseTags } from "../kernel/text.ts"
import { charLimit, countLimit, limitExceededMessage } from "../shared/limits.ts"
import { isRecord } from "../shared/strings.ts"
import {
  MAX_MEMORY_TAGS,
  MAX_MEMORY_TAGS_HARD,
  MAX_MEMORY_TAG_LENGTH,
  MAX_MEMORY_TAG_LENGTH_HARD,
  MAX_MEMORY_TEXT,
  cleanMemoryOrigin,
  cleanTags,
} from "./memories.ts"
import type { MemoryDb } from "./store-sqlite.ts"
import { asInteger, asString, newPrefixedId } from "./values.ts"

export const MAX_MEMORY_POINTER_REFS = 32

export const MEMORY_POINTER_REFS_LIMIT = countLimit(MAX_MEMORY_POINTER_REFS)

export const MAX_MEMORY_POINTER_REFS_HARD = MEMORY_POINTER_REFS_LIMIT.hard

export const MAX_MEMORY_POINTER_NOTE = MAX_MEMORY_TEXT

export const MEMORY_POINTER_NOTE_LIMIT = charLimit(MAX_MEMORY_POINTER_NOTE)

export const MAX_MEMORY_POINTER_NOTE_HARD = MEMORY_POINTER_NOTE_LIMIT.hard

export const MEMORY_POINTERS_DDL = `
CREATE TABLE IF NOT EXISTS memory_pointers (
  id TEXT PRIMARY KEY,
  refs TEXT NOT NULL DEFAULT '[]',
  note TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '[]',
  pinned INTEGER NOT NULL DEFAULT 0,
  origin TEXT,
  legacy_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS memory_pointers_legacy ON memory_pointers(legacy_id);
CREATE INDEX IF NOT EXISTS memory_pointers_created ON memory_pointers(created_at);
`

export interface MemoryPointer {
  id: string
  refs: number[]
  note: string
  tags: string[]
  pinned: boolean
  origin?: string
  legacyId?: string
  createdAt: string
  updatedAt: string
}

export interface AddMemoryPointerInput {
  refs?: number[]
  note?: string
  tags?: string[]
  pinned?: boolean
  origin?: string
  id?: string
  legacyId?: string
  now?: Date
}

export interface ListMemoryPointersOptions {
  query?: string
  tag?: string
  pinned?: boolean
  limit?: number
  includeLegacy?: boolean
}

export interface MemoryTimelineStamp {
  id: string
  createdAt: string
  updatedAt: string
}

export function compareMemoryTimeline(left: MemoryTimelineStamp, right: MemoryTimelineStamp): number {
  const leftTime = left.updatedAt > left.createdAt ? left.updatedAt : left.createdAt
  const rightTime = right.updatedAt > right.createdAt ? right.updatedAt : right.createdAt
  if (leftTime !== rightTime) return leftTime < rightTime ? 1 : -1
  if (left.updatedAt !== right.updatedAt) return left.updatedAt < right.updatedAt ? 1 : -1
  if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? 1 : -1
  if (left.id === right.id) return 0
  return left.id < right.id ? -1 : 1
}

export interface UpdateMemoryPointerInput {
  pinned?: boolean
  note?: string
  tags?: string[]
  now?: Date
}

export function ensureMemoryPointersTable(db: MemoryDb): void {
  db.exec(MEMORY_POINTERS_DDL)
}

export function validateMemoryPointerRefs(raw: unknown): number[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) {
    throw new Error(
      `memory pointer refs 必须是整数数组（got ${JSON.stringify(raw)}）；示例 [12, 13]`,
    )
  }
  if (raw.length > MAX_MEMORY_POINTER_REFS_HARD) {
    throw new Error(
      limitExceededMessage({
        prefix: "memory pointer ",
        label: "refs",
        current: raw.length,
        spec: MEMORY_POINTER_REFS_LIMIT,
        kind: "count",
        fix: `请保留最重要的 ≤${MAX_MEMORY_POINTER_REFS} 个 seq（容错上限 ${MAX_MEMORY_POINTER_REFS_HARD} 个；示例 [12, 13]）`,
      }),
    )
  }
  const refs: number[] = []
  const seen = new Set<number>()
  for (let index = 0; index < raw.length; index += 1) {
    const value = raw[index]
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
      throw new Error(
        `memory pointer refs[${index}] 当前 ${JSON.stringify(value)}，必须是非负整数` +
          `（got ${JSON.stringify(value)}, expected non-negative integer）；示例 [12, 13]`,
      )
    }
    if (seen.has(value)) {
      throw new Error(
        `memory pointer refs[${index}] 当前 ${value} 重复，refs 必须是唯一整数` +
          `（duplicate ref ${value}, refs must be unique）；请去重，示例 [12, 13]`,
      )
    }
    seen.add(value)
    refs.push(value)
  }
  return refs
}

export function cleanMemoryPointerNote(raw: unknown): string {
  if (raw === undefined) return ""
  if (typeof raw !== "string") {
    throw new Error(
      `memory pointer note 必须是字符串（got ${JSON.stringify(raw)}）；请传一句 ≤${MAX_MEMORY_POINTER_NOTE} 字（容错上限 ${MAX_MEMORY_POINTER_NOTE_HARD} 字）的标注，示例 "部署窗口"`,
    )
  }
  const note = raw.trim()
  const length = Array.from(note).length
  if (length > MAX_MEMORY_POINTER_NOTE_HARD) {
    throw new Error(
      limitExceededMessage({
        prefix: "memory pointer ",
        label: "note",
        current: length,
        spec: MEMORY_POINTER_NOTE_LIMIT,
        kind: "char",
        fix: `请压缩到 ≤${MAX_MEMORY_POINTER_NOTE} 字（容错上限 ${MAX_MEMORY_POINTER_NOTE_HARD} 字），只写一句标注（如 "部署窗口"）`,
      }),
    )
  }
  return note
}

export function cleanMemoryPointerTags(raw: unknown): string[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) {
    throw new Error(`memory pointer tags 必须是字符串数组（got ${JSON.stringify(raw)}）；示例 ["ui", "routing"]`)
  }
  return cleanTags(raw as string[])
}

function mapMemoryPointer(raw: unknown): MemoryPointer {
  const row = isRecord(raw) ? raw : {}
  const refs = parseStoredRefs(asString(row.refs))
  const tags = parseTags(asString(row.tags))
  const origin = asString(row.origin)
  const legacyId = asString(row.legacy_id)
  const created = asString(row.created_at) ?? ""
  return {
    id: asString(row.id) ?? "",
    refs,
    note: asString(row.note) ?? "",
    tags,
    pinned: (asInteger(row.pinned) ?? 0) === 1,
    ...(origin !== undefined && origin !== "" ? { origin } : {}),
    ...(legacyId !== undefined && legacyId !== "" ? { legacyId } : {}),
    createdAt: created,
    updatedAt: asString(row.updated_at) ?? created,
  }
}

function parseStoredRefs(raw: string | undefined): number[] {
  if (raw === undefined || raw.trim() === "") return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .map((value) => asInteger(value))
      .filter((value): value is number => value !== undefined && value >= 0)
  } catch {
    return []
  }
}

export function addMemoryPointer(db: MemoryDb, input: AddMemoryPointerInput): MemoryPointer {
  const now = input.now ?? new Date()
  const stamp = now.toISOString()
  const refs = validateMemoryPointerRefs(input.refs)
  const note = cleanMemoryPointerNote(input.note)
  const tags = cleanMemoryPointerTags(input.tags)
  const origin = cleanMemoryOrigin(input.origin)
  const legacyId = cleanMemoryOrigin(input.legacyId)
  const requestedId = typeof input.id === "string" ? input.id.trim() : ""
  const id = requestedId !== "" ? requestedId : newPrefixedId("ptr", now)
  db.prepare(
    "INSERT INTO memory_pointers(id, refs, note, tags, pinned, origin, legacy_id, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    id,
    JSON.stringify(refs),
    note,
    JSON.stringify(tags),
    input.pinned === true ? 1 : 0,
    origin ?? null,
    legacyId ?? null,
    stamp,
    stamp,
  )
  return getMemoryPointer(db, id) as MemoryPointer
}

export function getMemoryPointer(db: MemoryDb, id: string): MemoryPointer | undefined {
  const row = db.prepare("SELECT * FROM memory_pointers WHERE id = ?").get(id)
  return row === undefined ? undefined : mapMemoryPointer(row)
}

export function getMemoryPointerByLegacyId(db: MemoryDb, legacyId: string): MemoryPointer | undefined {
  const row = db.prepare("SELECT * FROM memory_pointers WHERE legacy_id = ? ORDER BY created_at ASC, rowid ASC LIMIT 1").get(legacyId)
  return row === undefined ? undefined : mapMemoryPointer(row)
}

function pointerMatchesQuery(pointer: MemoryPointer, query: string): boolean {
  if (query === "") return true
  if (pointer.note.toLowerCase().includes(query)) return true
  return pointer.refs.some((ref) => String(ref).includes(query))
}

export function listMemoryPointers(db: MemoryDb, opts: ListMemoryPointersOptions = {}): MemoryPointer[] {
  const query = (opts.query ?? "").trim().toLowerCase()
  const tag = (opts.tag ?? "").trim()
  const includeLegacy = opts.includeLegacy !== false
  let pointers = (db.prepare("SELECT * FROM memory_pointers ORDER BY created_at DESC, rowid DESC").all() as unknown[]).map(
    mapMemoryPointer,
  )
  if (!includeLegacy) pointers = pointers.filter((pointer) => pointer.legacyId === undefined)
  if (opts.pinned !== undefined) pointers = pointers.filter((pointer) => pointer.pinned === opts.pinned)
  if (tag !== "") pointers = pointers.filter((pointer) => pointer.tags.includes(tag))
  if (query !== "") pointers = pointers.filter((pointer) => pointerMatchesQuery(pointer, query))
  if (opts.limit !== undefined) {
    const limit = Math.max(1, Math.min(Math.trunc(opts.limit), 100))
    pointers = pointers.slice(0, limit)
  }
  return pointers
}

export function updateMemoryPointer(
  db: MemoryDb,
  id: string,
  patch: UpdateMemoryPointerInput,
  now?: Date,
): MemoryPointer | undefined {
  const existing = getMemoryPointer(db, id)
  if (existing === undefined) return undefined
  if (patch.pinned === undefined && patch.note === undefined && patch.tags === undefined) return existing
  const pinned = patch.pinned === undefined ? existing.pinned : patch.pinned === true
  const note = patch.note === undefined ? existing.note : cleanMemoryPointerNote(patch.note)
  const tags = patch.tags === undefined ? existing.tags : cleanMemoryPointerTags(patch.tags)
  const stamp = (now ?? patch.now ?? new Date()).toISOString()
  db.prepare("UPDATE memory_pointers SET pinned = ?, note = ?, tags = ?, updated_at = ? WHERE id = ?").run(
    pinned ? 1 : 0,
    note,
    JSON.stringify(tags),
    stamp,
    id,
  )
  return getMemoryPointer(db, id)
}

export function deleteMemoryPointer(db: MemoryDb, id: string): boolean {
  const result = db.prepare("DELETE FROM memory_pointers WHERE id = ?").run(id)
  return Number(result.changes ?? 0) > 0
}

export function countMemoryPointers(db: MemoryDb, opts: { includeLegacy?: boolean } = {}): number {
  const sql =
    opts.includeLegacy === false ? "SELECT count(*) AS n FROM memory_pointers WHERE legacy_id IS NULL" : "SELECT count(*) AS n FROM memory_pointers"
  return asInteger(db.prepare(sql).get()?.n) ?? 0
}

export function memoryPointerLegacyIds(db: MemoryDb): Set<string> {
  const rows = db.prepare("SELECT legacy_id FROM memory_pointers WHERE legacy_id IS NOT NULL").all() as Array<
    Record<string, unknown>
  >
  const ids = new Set<string>()
  for (const row of rows) {
    const id = asString(row.legacy_id)
    if (id !== undefined && id !== "") ids.add(id)
  }
  return ids
}

export interface PointerEntry {
  id: string
  seq: number
  ts: string
  kind: "fact"
  text: string
  tags: string[]
  salience: number
  state: "pointer"
  pointer: true
  pinned: boolean
  refs: number[]
  note: string
  origin?: string
}

export function memoryPointerEntry(pointer: MemoryPointer): PointerEntry {
  const seq = pointer.refs.length === 0 ? 0 : Math.max(...pointer.refs)
  return {
    id: pointer.id,
    seq,
    ts: pointer.updatedAt,
    kind: "fact",
    text: pointer.note,
    tags: pointer.tags,
    salience: pointer.pinned ? 1 : 0,
    state: "pointer",
    pointer: true,
    pinned: pointer.pinned,
    refs: pointer.refs,
    note: pointer.note,
    ...(pointer.origin === undefined ? {} : { origin: pointer.origin }),
  }
}

export function expandLegacySourceRefs(sourceFrom: unknown, sourceTo: unknown): number[] {
  const from = legacySeq(sourceFrom)
  const to = legacySeq(sourceTo)
  if (from === undefined && to === undefined) return []
  let start = from ?? to
  let end = to ?? from
  if (start === undefined || end === undefined) return []
  if (start > end) [start, end] = [end, start]
  if (end < 0) return []
  start = Math.max(0, start)
  if (end - start + 1 <= 50) {
    const refs: number[] = []
    for (let seq = start; seq <= end; seq += 1) refs.push(seq)
    return refs
  }
  return start === end ? [start] : [start, end]
}

function legacySeq(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) return raw
  if (typeof raw === "bigint") {
    const value = Number(raw)
    return Number.isInteger(value) && value >= 0 ? value : undefined
  }
  return undefined
}

function memoryPointersMigrationRecorded(db: MemoryDb): boolean {
  try {
    return db.prepare("SELECT 1 FROM schema_migrations WHERE version = 57 LIMIT 1").get() !== undefined
  } catch {
    return false
  }
}

export function migrateMemoryPointersOnce(db: MemoryDb): void {
  if (memoryPointersMigrationRecorded(db)) {
    ensureMemoryPointersTable(db)
    return
  }
  migrateMemoryPointers(db)
}

export function migrateMemoryPointers(db: MemoryDb): void {
  ensureMemoryPointersTable(db)
  let oldRows: Array<Record<string, unknown>> = []
  try {
    oldRows = db.prepare(
      "SELECT id, text, tags, pinned, origin, source_from, source_to, created_at, updated_at FROM memories",
    ).all() as Array<Record<string, unknown>>
  } catch {
    return
  }
  const covered = new Set<string>([...memoryPointerLegacyIds(db)])
  for (const row of db.prepare("SELECT id FROM memory_pointers").all() as Array<Record<string, unknown>>) {
    const id = asString(row.id)
    if (id !== undefined && id !== "") covered.add(id)
  }
  if (oldRows.length === 0) return
  const insert = db.prepare(
    "INSERT OR IGNORE INTO memory_pointers(id, refs, note, tags, pinned, origin, legacy_id, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  )
  const fallbackStamp = new Date().toISOString()
  for (const row of oldRows) {
    const id = asString(row.id)
    if (id === undefined || id === "" || covered.has(id)) continue
    const created = asString(row.created_at)
    const updated = asString(row.updated_at)
    const createdAt = created !== undefined && created !== "" ? created : fallbackStamp
    const updatedAt = updated !== undefined && updated !== "" ? updated : createdAt
    const refs = expandLegacySourceRefs(row.source_from, row.source_to)
    const tags = parseTags(asString(row.tags))
    const note = asString(row.text) ?? ""
    const pinned = (asInteger(row.pinned) ?? 0) === 1 ? 1 : 0
    const origin = asString(row.origin)
    insert.run(
      id,
      JSON.stringify(refs),
      note,
      JSON.stringify(tags),
      pinned,
      origin !== undefined && origin !== "" ? origin : null,
      id,
      createdAt,
      updatedAt,
    )
    covered.add(id)
  }
}

export const MEMORY_POINTER_MAX_TAGS = MAX_MEMORY_TAGS

export const MEMORY_POINTER_MAX_TAGS_HARD = MAX_MEMORY_TAGS_HARD

export const MEMORY_POINTER_TAG_MAX = MAX_MEMORY_TAG_LENGTH

export const MEMORY_POINTER_TAG_MAX_HARD = MAX_MEMORY_TAG_LENGTH_HARD
