import {
  FOCUS_DEPENDS_ON_MAX,
  evaluateFocusDependencies,
  hasDependencyCycle,
  waitingDependencySummary,
} from "../kernel/focus/dependencies.ts"
import type { FocusDependencyVerdict } from "../kernel/focus/dependencies.ts"
import {
  findLatestActorFocusByKey,
  getActorFocus,
  listQueuedFocusActors,
} from "../memory/focus-actor-ledger.ts"
import type { ActorFocusRecord } from "../memory/focus-actor-ledger.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"

export const FOCUS_DEPENDENCY_DELIVERABLE_PER_DEP = 400

export const FOCUS_DEPENDENCY_DELIVERABLE_TOTAL = 4000

export type ResolveDependsOnResult =
  | { ok: true; ids: string[] }
  | { ok: false; error: string }

export function resolveDependsOnRefs(
  db: MemoryDb,
  rawRefs: readonly string[],
  selfId?: string,
): ResolveDependsOnResult {
  if (rawRefs.length > FOCUS_DEPENDS_ON_MAX) {
    return { ok: false, error: `depends_on supports at most ${FOCUS_DEPENDS_ON_MAX} entries` }
  }
  const seen = new Set<string>()
  const ids: string[] = []
  for (const rawRef of rawRefs) {
    const ref = rawRef.trim()
    if (ref === "") continue
    const found = getActorFocus(db, ref) ?? findLatestActorFocusByKey(db, ref)
    if (found === undefined) {
      return { ok: false, error: `depends_on references unknown focus: ${ref}` }
    }
    if (selfId !== undefined && found.id === selfId) {
      return { ok: false, error: "focus cannot depend on itself" }
    }
    if (seen.has(found.id)) continue
    seen.add(found.id)
    ids.push(found.id)
  }
  if (selfId !== undefined && hasDependencyCycle(selfId, ids, (id) => getActorFocus(db, id)?.dependsOn)) {
    return { ok: false, error: "depends_on would create a cycle" }
  }
  return { ok: true, ids }
}

export function dependencyVerdictOf(
  db: MemoryDb,
  record: Pick<ActorFocusRecord, "dependsOn">,
): FocusDependencyVerdict {
  return evaluateFocusDependencies(record.dependsOn ?? [], (id) => getActorFocus(db, id)?.actorState)
}

export function waitingDependencyIds(
  db: MemoryDb,
  record: Pick<ActorFocusRecord, "dependsOn">,
): string[] {
  const verdict = dependencyVerdictOf(db, record)
  if (verdict.status === "waiting") return verdict.pendingIds
  if (verdict.status === "failed") return [...verdict.droppedIds, ...verdict.missingIds]
  return []
}

function deliverableSnippet(record: ActorFocusRecord): string {
  const raw = record.deliverable ?? record.stageSummary ?? "已完成"
  const single = raw.replace(/\s+/gu, " ").trim()
  const text = single === "" ? "已完成" : single
  return text.length <= FOCUS_DEPENDENCY_DELIVERABLE_PER_DEP
    ? text
    : `${text.slice(0, FOCUS_DEPENDENCY_DELIVERABLE_PER_DEP)}`
}

export function dependencyDeliverableSection(
  db: MemoryDb,
  dependsOn: readonly string[] | undefined,
): string {
  if (dependsOn === undefined || dependsOn.length === 0) return ""
  const header = "前置依赖已完成（交付摘要）："
  const lines: string[] = []
  const seen = new Set<string>()
  let used = header.length
  for (const id of dependsOn) {
    if (seen.has(id)) continue
    seen.add(id)
    const dep = getActorFocus(db, id)
    if (dep === undefined) continue
    const line = `- ${dep.id} 「${dep.title}」：${deliverableSnippet(dep)}`
    if (used + 1 + line.length > FOCUS_DEPENDENCY_DELIVERABLE_TOTAL) break
    used += 1 + line.length
    lines.push(line)
  }
  if (lines.length === 0) return ""
  return `${header}\n${lines.join("\n")}`
}

export function hasReadyQueuedFocus(db: MemoryDb): boolean {
  return listQueuedFocusActors(db).some((item) => dependencyVerdictOf(db, item).status === "ready")
}

export interface OpenDependencyPlan {
  ok: true
  ids: string[]
  waiting: boolean
  doneCount: number
  total: number
  pendingIds: string[]
  waitingSummary: string
}

export type OpenDependencyPlanResult = OpenDependencyPlan | { ok: false; error: string }

export function planOpenDependencies(
  db: MemoryDb,
  rawDependsOn: readonly string[] | undefined,
): OpenDependencyPlanResult {
  const resolved = resolveDependsOnRefs(db, rawDependsOn ?? [])
  if (!resolved.ok) return resolved
  const verdict = evaluateFocusDependencies(resolved.ids, (id) => getActorFocus(db, id)?.actorState)
  if (verdict.status === "failed") {
    const broken = [...verdict.droppedIds, ...verdict.missingIds].join(", ")
    return { ok: false, error: `depends_on prerequisite is dropped or missing: ${broken}` }
  }
  return {
    ok: true,
    ids: resolved.ids,
    waiting: verdict.status === "waiting",
    doneCount: verdict.doneCount,
    total: verdict.total,
    pendingIds: verdict.status === "waiting" ? verdict.pendingIds : [],
    waitingSummary:
      verdict.status === "waiting" ? waitingDependencySummary(verdict.doneCount, verdict.total) : "",
  }
}
