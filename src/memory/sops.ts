import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { ensureSopsTable } from "./db.ts"
import { mapRow } from "./memories.ts"
import type { MemoryRow } from "./memories.ts"
import { asNumber, asString, nonEmptyString } from "./values.ts"

export const MIN_SOP_IMPORTANCE = 0.85

export const DEFAULT_MAX_SOPS = 3

export const DEFAULT_MAX_SOP_CHARS = 1_500

export const MAX_SOP_LESSONS = 12

export const MAX_SOP_LESSON_CHARS = 240

export const MAX_SOP_BODY_CHARS = 1_200

export const MAX_SOP_SCAN = 2_000

export const SOP_HEADER = "--- Relevant Project SOPs ---"

export const LESSON_MEMORY_KIND = "lesson"

export const GLOBAL_SCOPE = "global"

export interface SopScope {
  scope: string
  globs: string[]
  title: string
}

export const SOP_SCOPES: readonly SopScope[] = [
  { scope: "src/memory", globs: ["src/memory/**"], title: "src/memory 经验" },
  { scope: "src/web/public", globs: ["src/web/public/**"], title: "src/web/public 前端经验" },
  { scope: "src/selfedit", globs: ["src/selfedit/**"], title: "src/selfedit 门禁经验" },
  { scope: "src/jobs", globs: ["src/jobs/**"], title: "src/jobs worker 经验" },
  { scope: "src/server", globs: ["src/server/**"], title: "src/server 路由经验" },
  { scope: "src/engine", globs: ["src/engine/**"], title: "src/engine 引擎经验" },
  { scope: "tests", globs: ["tests/**"], title: "tests 测试经验" },
]

export const GLOBAL_SOP: SopScope = { scope: GLOBAL_SCOPE, globs: ["**"], title: "通用经验" }

export interface SopRow {
  id: string
  scope: string
  pathGlobs: string[]
  title: string
  body: string
  sourceLessonIds: string[]
  importance: number
  updatedAt: string
}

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

export interface MatchSopsOptions {
  task: string
  paths?: readonly string[]
  maxSops?: number
  maxChars?: number
}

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

export function sopId(scope: string): string {
  const slug = scope.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "")
  return `sop-${slug === "" ? GLOBAL_SCOPE : slug}`
}

export function sopTitle(scope: string): string {
  return SOP_SCOPES.find((entry) => entry.scope === scope)?.title ?? GLOBAL_SOP.title
}

export function sopGlobs(scope: string): string[] {
  return [...(SOP_SCOPES.find((entry) => entry.scope === scope)?.globs ?? GLOBAL_SOP.globs)]
}

export function sopScopeForText(text: string, tags: readonly string[] = []): string {
  const haystack = `${text}\n${tags.join(" ")}`.toLowerCase()
  let best = GLOBAL_SCOPE
  let bestCount = 0
  for (const entry of SOP_SCOPES) {
    const count = haystack.split(entry.scope).length - 1
    if (count > bestCount) {
      best = entry.scope
      bestCount = count
    }
  }
  return best
}

export function ensureSops(db: DatabaseSync): void {
  ensureSopsTable(db)
}

export function listSops(db: DatabaseSync, opts: ListSopsOptions = {}): SopRow[] {
  ensureSops(db)
  const scope = (opts.scope ?? "").trim()
  const limit =
    typeof opts.limit === "number" && Number.isFinite(opts.limit) && opts.limit > 0
      ? Math.floor(opts.limit)
      : MAX_SOP_SCAN
  const rows =
    scope === ""
      ? (db.prepare("SELECT * FROM sops ORDER BY importance DESC, id ASC LIMIT ?").all(limit) as unknown[])
      : (db.prepare("SELECT * FROM sops WHERE scope = ? ORDER BY importance DESC, id ASC LIMIT ?").all(scope, limit) as unknown[])
  return rows.map(mapSop)
}

export function getSop(db: DatabaseSync, id: string): SopRow | undefined {
  ensureSops(db)
  const row = db.prepare("SELECT * FROM sops WHERE id = ?").get(id)
  return row === undefined ? undefined : mapSop(row)
}

function oneLine(text: string): string {
  return text.replace(/\s+/gu, " ").trim()
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text
  if (max <= 1) return text.slice(0, Math.max(0, max))
  return `${text.slice(0, max - 1)}…`
}

function lessonLines(lessons: readonly MemoryRow[]): string[] {
  const lines: string[] = []
  const seen = new Set<string>()
  for (const lesson of lessons) {
    const flat = oneLine(lesson.text)
    if (flat === "") continue
    const key = flat.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    lines.push(`- ${clip(flat, MAX_SOP_LESSON_CHARS)}`)
    if (lines.length >= MAX_SOP_LESSONS) break
  }
  return lines
}

function exportSop(exportDir: string, sop: SopRow): void {
  try {
    mkdirSync(exportDir, { recursive: true })
    const body = `# ${sop.title}\n\nscope: ${sop.scope}\nlessons: ${sop.sourceLessonIds.join(", ")}\n\n${sop.body}\n`
    writeFileSync(join(exportDir, `${sop.scope.replace(/[^a-z0-9]+/gu, "-")}.md`), body, "utf8")
  } catch {

  }
}

export function distillSopsFromLessons(db: DatabaseSync, opts: DistillSopsOptions = {}): DistillSopsResult {
  ensureSops(db)
  const minImportance =
    typeof opts.minImportance === "number" && Number.isFinite(opts.minImportance)
      ? opts.minImportance
      : MIN_SOP_IMPORTANCE
  const limit =
    typeof opts.limit === "number" && Number.isFinite(opts.limit) && opts.limit > 0 ? Math.floor(opts.limit) : MAX_SOP_SCAN
  const now = (opts.now ?? new Date()).toISOString()
  const lessons = (
    db
      .prepare(
        "SELECT * FROM memories WHERE kind = ? AND state = 'live' AND importance >= ? " +
          "ORDER BY importance DESC, updated_at DESC, id ASC LIMIT ?",
      )
      .all(LESSON_MEMORY_KIND, minImportance, limit) as unknown[]
  ).map(mapRow)

  const groups = new Map<string, MemoryRow[]>()
  const scopes = new Map<string, string>()
  for (const lesson of lessons) {
    if (oneLine(lesson.text) === "") continue
    const scope = sopScopeForText(lesson.text, lesson.tags)
    scopes.set(lesson.id, scope)
    const bucket = groups.get(scope)
    if (bucket === undefined) groups.set(scope, [lesson])
    else bucket.push(lesson)
  }

  const result: DistillSopsResult = { created: 0, updated: 0, unchanged: 0, removed: 0, sops: [] }
  const ordered = [...groups.keys()].sort((a, b) => a.localeCompare(b))
  for (const scope of ordered) {
    const outcome = upsertSop(db, scope, groups.get(scope) ?? [], now)
    result[outcome.status] += 1
    result.sops.push(outcome.sop)
  }
  result.removed = removeStaleSops(db, scopes)

  if (opts.exportDir !== undefined && opts.exportDir.trim() !== "") {
    for (const sop of result.sops) exportSop(opts.exportDir, sop)
  }
  return result
}

interface SopUpsert {
  status: "created" | "updated" | "unchanged"
  sop: SopRow
}

function upsertSop(db: DatabaseSync, scope: string, group: readonly MemoryRow[], now: string): SopUpsert {
  const lines = lessonLines(group)
  const id = sopId(scope)
  const body = clip(lines.join("\n"), MAX_SOP_BODY_CHARS)
  const ids = group.map((lesson) => lesson.id)
  const importance = Math.max(...group.map((lesson) => lesson.importance))
  const sop: SopRow = {
    id,
    scope,
    pathGlobs: sopGlobs(scope),
    title: sopTitle(scope),
    body,
    sourceLessonIds: ids,
    importance,
    updatedAt: now,
  }
  const existing = getSop(db, id)
  if (existing === undefined) {
    db.prepare(
      "INSERT INTO sops(id, scope, path_globs, title, body, source_lesson_ids, importance, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(id, scope, JSON.stringify(sop.pathGlobs), sop.title, body, JSON.stringify(ids), importance, now)
    return { status: "created", sop }
  }
  if (
    existing.body === body &&
    existing.importance === importance &&
    existing.sourceLessonIds.join("\n") === ids.join("\n")
  ) {
    return { status: "unchanged", sop: existing }
  }
  db.prepare(
    "UPDATE sops SET scope = ?, path_globs = ?, title = ?, body = ?, source_lesson_ids = ?, importance = ?, " +
      "updated_at = ? WHERE id = ?",
  ).run(scope, JSON.stringify(sop.pathGlobs), sop.title, body, JSON.stringify(ids), importance, now, id)
  return { status: "updated", sop }
}

function removeStaleSops(db: DatabaseSync, liveScopes: ReadonlyMap<string, string>): number {
  let removed = 0
  for (const sop of listSops(db)) {
    if (sop.sourceLessonIds.length === 0) continue
    if (sop.sourceLessonIds.some((id) => liveScopes.get(id) === sop.scope)) continue
    db.prepare("DELETE FROM sops WHERE id = ?").run(sop.id)
    removed += 1
  }
  return removed
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle === "" || !haystack.includes(needle)) return 0
  return haystack.split(needle).length - 1
}

function sopScore(sop: SopRow, haystack: string, paths: readonly string[]): number {
  if (sop.scope === GLOBAL_SCOPE) return 1
  const hits = countOccurrences(haystack, sop.scope)
  const pathHit = paths.some((entry) => entry === sop.scope || entry.startsWith(`${sop.scope}/`))
  return hits * 2 + (pathHit ? 3 : 0)
}

export function matchSopsForTask(db: DatabaseSync, opts: MatchSopsOptions): SopRow[] {
  const task = opts.task ?? ""
  if (task.trim() === "" && (opts.paths ?? []).length === 0) return []
  const maxSops =
    typeof opts.maxSops === "number" && Number.isFinite(opts.maxSops) && opts.maxSops > 0
      ? Math.floor(opts.maxSops)
      : DEFAULT_MAX_SOPS
  const maxChars =
    typeof opts.maxChars === "number" && Number.isFinite(opts.maxChars) && opts.maxChars > 0
      ? Math.floor(opts.maxChars)
      : DEFAULT_MAX_SOP_CHARS
  const paths = (opts.paths ?? []).map((entry) => entry.trim()).filter((entry) => entry !== "")
  const haystack = `${task}\n${paths.join("\n")}`.toLowerCase()
  const scored = listSops(db)
    .map((sop) => ({ sop, score: sopScore(sop, haystack, paths) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || b.sop.importance - a.sop.importance || a.sop.id.localeCompare(b.sop.id))

  const picked: SopRow[] = []
  let used = 0
  for (const entry of scored) {
    if (picked.length >= maxSops) break
    const header = entry.sop.title.length + entry.sop.id.length + SOP_HEADER.length + 12
    const remaining = maxChars - used - header
    if (remaining <= 0) continue
    const body = clip(entry.sop.body, remaining)
    used += header + body.length
    picked.push({ ...entry.sop, body })
  }
  return picked
}

export function appendSopsToTask(task: string, sops: readonly SopRow[]): string {
  if (sops.length === 0) return task
  const ordered = [...sops].sort((a, b) => a.id.localeCompare(b.id))
  const block = ordered.map((sop) => `## ${sop.title} [${sop.id}]\n${sop.body}`).join("\n\n")
  return `${task}\n\n${SOP_HEADER}\n${block}`
}
