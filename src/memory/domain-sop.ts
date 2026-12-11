import { oneLine } from "../shared/strings.ts"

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

export interface LessonLike {
  id: string
  text: string
  tags: readonly string[]
  importance: number
}

export interface SopGroup {
  scope: string
  lessons: LessonLike[]
}

export interface SopMatchInput {
  task: string
  paths?: readonly string[]
  maxSops?: number
  maxChars?: number
}

export interface SopMatchLimits {
  maxSops: number
  maxChars: number
}

export type SopUpsertStatus = "created" | "updated" | "unchanged"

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

function clip(text: string, max: number): string {
  if (text.length <= max) return text
  if (max <= 1) return text.slice(0, Math.max(0, max))
  return `${text.slice(0, max - 1)}…`
}

export function lessonLines(lessons: readonly LessonLike[]): string[] {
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

export function sopBody(lessons: readonly LessonLike[]): string {
  return clip(lessonLines(lessons).join("\n"), MAX_SOP_BODY_CHARS)
}

export function composeSop(scope: string, lessons: readonly LessonLike[], updatedAt: string): SopRow {
  return {
    id: sopId(scope),
    scope,
    pathGlobs: sopGlobs(scope),
    title: sopTitle(scope),
    body: sopBody(lessons),
    sourceLessonIds: lessons.map((lesson) => lesson.id),
    importance: Math.max(...lessons.map((lesson) => lesson.importance)),
    updatedAt,
  }
}

export function sopsFromLessons(lessons: readonly LessonLike[]): { groups: SopGroup[]; scopeOfLesson: Map<string, string> } {
  const byScope = new Map<string, LessonLike[]>()
  const scopeOfLesson = new Map<string, string>()
  for (const lesson of lessons) {
    if (oneLine(lesson.text) === "") continue
    const scope = sopScopeForText(lesson.text, lesson.tags)
    scopeOfLesson.set(lesson.id, scope)
    const bucket = byScope.get(scope)
    if (bucket === undefined) byScope.set(scope, [lesson])
    else bucket.push(lesson)
  }
  const groups = [...byScope.keys()]
    .sort((a, b) => a.localeCompare(b))
    .map((scope) => ({ scope, lessons: byScope.get(scope) ?? [] }))
  return { groups, scopeOfLesson }
}

export function sopUpsertStatus(existing: SopRow | undefined, next: SopRow): SopUpsertStatus {
  if (existing === undefined) return "created"
  const same =
    existing.body === next.body &&
    existing.importance === next.importance &&
    existing.sourceLessonIds.join("\n") === next.sourceLessonIds.join("\n")
  return same ? "unchanged" : "updated"
}

export function staleSopIds(sops: readonly SopRow[], scopeOfLesson: ReadonlyMap<string, string>): string[] {
  return sops
    .filter((sop) => sop.sourceLessonIds.length > 0)
    .filter((sop) => !sop.sourceLessonIds.some((id) => scopeOfLesson.get(id) === sop.scope))
    .map((sop) => sop.id)
}

export function sopExportName(scope: string): string {
  return `${scope.replace(/[^a-z0-9]+/gu, "-")}.md`
}

export function sopExportBody(sop: SopRow): string {
  return `# ${sop.title}\n\nscope: ${sop.scope}\nlessons: ${sop.sourceLessonIds.join(", ")}\n\n${sop.body}\n`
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

function positiveCount(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

export function sopMatchLimits(opts: SopMatchInput): SopMatchLimits {
  return {
    maxSops: positiveCount(opts.maxSops, DEFAULT_MAX_SOPS),
    maxChars: positiveCount(opts.maxChars, DEFAULT_MAX_SOP_CHARS),
  }
}

export function sopMatchWanted(task: string, paths: readonly string[]): boolean {
  return task.trim() !== "" || paths.length > 0
}

export function selectSopsForTask(sops: readonly SopRow[], opts: SopMatchInput): SopRow[] {
  const task = opts.task ?? ""
  const paths = (opts.paths ?? []).map((entry) => entry.trim()).filter((entry) => entry !== "")
  if (!sopMatchWanted(task, paths)) return []
  const limits = sopMatchLimits(opts)
  const haystack = `${task}\n${paths.join("\n")}`.toLowerCase()
  const scored = sops
    .map((sop) => ({ sop, score: sopScore(sop, haystack, paths) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || b.sop.importance - a.sop.importance || a.sop.id.localeCompare(b.sop.id))

  const picked: SopRow[] = []
  let used = 0
  for (const entry of scored) {
    if (picked.length >= limits.maxSops) break
    const header = entry.sop.title.length + entry.sop.id.length + SOP_HEADER.length + 12
    const remaining = limits.maxChars - used - header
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
