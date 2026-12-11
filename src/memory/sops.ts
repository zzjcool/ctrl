import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { ensureSopsTable } from "./db.ts"
import {
  GLOBAL_SCOPE,
  MAX_SOP_SCAN,
  LESSON_MEMORY_KIND,
  MIN_SOP_IMPORTANCE,
  composeSop,
  selectSopsForTask,
  sopExportBody,
  sopExportName,
  sopId,
  sopMatchWanted,
  sopTitle,
  sopUpsertStatus,
  sopsFromLessons,
  staleSopIds,
  type LessonLike,
  type SopMatchInput,
  type SopRow,
} from "./domain-sop.ts"
import { mapRow } from "./memories.ts"
import {
  type MemoryDb,
} from "./store-sqlite.ts"
import {
  deleteSopRow,
  insertSopRow,
  listLiveLessonRows,
  listSopRows,
  readSopRow,
  updateSopRow,
} from "./store-sops.ts"
import { asNumber, asString, nonEmptyString } from "./values.ts"

export * from "./domain-sop.ts"

export interface DistillSopsOptions {
  minImportance?: number
  now?: Date
  exportDir?: string
  limit?: number
}

export interface DistillSopsResult {
  created: number
  updated: number
  unchanged: number
  removed: number
  sops: SopRow[]
}

export type MatchSopsOptions = SopMatchInput

export interface ListSopsOptions {
  scope?: string
  limit?: number
}

function parseList(value: unknown): string[] {
  if (typeof value !== "string" || value.trim() === "") return []
  try {
    const parsed: unknown = JSON.parse(value)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
  } catch {
    return []
  }
}

function mapSop(raw: unknown): SopRow {
  const row = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>
  const scope = nonEmptyString(row.scope) ?? GLOBAL_SCOPE
  return {
    id: nonEmptyString(row.id) ?? sopId(scope),
    scope,
    pathGlobs: parseList(row.path_globs),
    title: nonEmptyString(row.title) ?? sopTitle(scope),
    body: typeof row.body === "string" ? row.body : "",
    sourceLessonIds: parseList(row.source_lesson_ids),
    importance: asNumber(row.importance) ?? 0,
    updatedAt: asString(row.updated_at) ?? "",
  }
}

export function ensureSops(db: MemoryDb): void {
  ensureSopsTable(db)
}

export function listSops(db: MemoryDb, opts: ListSopsOptions = {}): SopRow[] {
  ensureSops(db)
  const scope = (opts.scope ?? "").trim()
  const limit =
    typeof opts.limit === "number" && Number.isFinite(opts.limit) && opts.limit > 0
      ? Math.floor(opts.limit)
      : MAX_SOP_SCAN
  const rows = listSopRows(db, scope, limit) as unknown[]
  return rows.map(mapSop)
}

export function getSop(db: MemoryDb, id: string): SopRow | undefined {
  ensureSops(db)
  const row = readSopRow(db, id)
  return row === undefined ? undefined : mapSop(row)
}

function exportSop(exportDir: string, sop: SopRow): void {
  try {
    mkdirSync(exportDir, { recursive: true })
    writeFileSync(join(exportDir, sopExportName(sop.scope)), sopExportBody(sop), "utf8")
  } catch {

  }
}

export function distillSopsFromLessons(db: MemoryDb, opts: DistillSopsOptions = {}): DistillSopsResult {
  ensureSops(db)
  const minImportance =
    typeof opts.minImportance === "number" && Number.isFinite(opts.minImportance)
      ? opts.minImportance
      : MIN_SOP_IMPORTANCE
  const limit =
    typeof opts.limit === "number" && Number.isFinite(opts.limit) && opts.limit > 0 ? Math.floor(opts.limit) : MAX_SOP_SCAN
  const now = (opts.now ?? new Date()).toISOString()
  const lessons = (listLiveLessonRows(db, LESSON_MEMORY_KIND, minImportance, limit) as unknown[]).map(mapRow)

  const { groups, scopeOfLesson } = sopsFromLessons(lessons)

  const result: DistillSopsResult = { created: 0, updated: 0, unchanged: 0, removed: 0, sops: [] }
  for (const group of groups) {
    const outcome = upsertSop(db, group.scope, group.lessons, now)
    result[outcome.status] += 1
    result.sops.push(outcome.sop)
  }
  result.removed = removeStaleSops(db, scopeOfLesson)

  if (opts.exportDir !== undefined && opts.exportDir.trim() !== "") {
    for (const sop of result.sops) exportSop(opts.exportDir, sop)
  }
  return result
}

interface SopUpsert {
  status: "created" | "updated" | "unchanged"
  sop: SopRow
}

function upsertSop(db: MemoryDb, scope: string, group: readonly LessonLike[], now: string): SopUpsert {
  const sop = composeSop(scope, group, now)
  const existing = getSop(db, sop.id)
  const status = sopUpsertStatus(existing, sop)
  const stored = {
    id: sop.id,
    scope,
    pathGlobs: JSON.stringify(sop.pathGlobs),
    title: sop.title,
    body: sop.body,
    sourceLessonIds: JSON.stringify(sop.sourceLessonIds),
    importance: sop.importance,
    stamp: now,
  }
  if (status === "created") {
    insertSopRow(db, stored)
    return { status, sop }
  }
  if (status === "unchanged") return { status, sop: existing ?? sop }
  updateSopRow(db, stored)
  return { status, sop }
}

function removeStaleSops(db: MemoryDb, scopeOfLesson: ReadonlyMap<string, string>): number {
  const stale = staleSopIds(listSops(db), scopeOfLesson)
  for (const id of stale) deleteSopRow(db, id)
  return stale.length
}

export function matchSopsForTask(db: MemoryDb, opts: MatchSopsOptions): SopRow[] {
  if (!sopMatchWanted(opts.task ?? "", opts.paths ?? [])) return []
  return selectSopsForTask(listSops(db), opts)
}
