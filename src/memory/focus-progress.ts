import {
  FOCUS_STAGE_ID,
  FocusError,
  MAX_FOCUS_CHECKPOINT,
  MAX_FOCUS_PLAN_STAGES,
  MAX_FOCUS_STAGE_ID,
  MAX_FOCUS_STAGE_TITLE,
} from "./focus-types.ts"
import type { FocusProgress, FocusProgressInput, FocusProgressRow, FocusStage, FocusState } from "./focus-types.ts"
import { focusStagePosition } from "../kernel/focus/progress.ts"
export {
  focusPlanLines,
  focusProgressChanges,
  focusProgressSuffix,
  focusStagePosition,
} from "../kernel/focus/progress.ts"
export type { FocusStagePosition } from "../kernel/focus/progress.ts"
import {
  ensureFocusEventsTable as ensureFocusEventsTableIn,
  insertFocusEventRow,
  insertFocusStageEventRow,
  insertFocusStateEventRow,
  listFocusResumeEventRows,
  listFocusStageEventRows,
  type MemoryDb,
} from "./store-focus.ts"
import { newPrefixedId } from "./values.ts"
import { errorMessage } from "../shared/strings.ts"

export function normalizeFocusPlan(value: unknown): FocusStage[] {
  if (!Array.isArray(value)) throw planError("plan must be an array of {id,title} stages")
  if (value.length === 0) throw planError("plan needs at least one stage: drop it with clear_plan")
  if (value.length > MAX_FOCUS_PLAN_STAGES) {
    throw planError(`plan has ${value.length} stages: at most ${MAX_FOCUS_PLAN_STAGES}`)
  }
  const plan: FocusStage[] = []
  for (const entry of value) {
    const stage = readPlanStage(entry)
    if (plan.some((seen) => seen.id === stage.id)) throw planError(`plan repeats the stage id "${stage.id}"`)
    plan.push(stage)
  }
  return plan
}

function readPlanStage(entry: unknown): FocusStage {
  const row = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : {}
  const id = typeof row.id === "string" ? row.id.trim() : ""
  if (!FOCUS_STAGE_ID.test(id)) {
    throw planError(`plan stage id "${id}" must match [a-z0-9-]{1,${MAX_FOCUS_STAGE_ID}}`)
  }
  const title = typeof row.title === "string" ? row.title.trim() : ""
  if (title === "") throw planError(`plan stage "${id}" needs a title`)
  const length = points(title).length
  if (length > MAX_FOCUS_STAGE_TITLE) {
    throw planError(`plan stage "${id}" has a ${length}-character title: at most ${MAX_FOCUS_STAGE_TITLE}`)
  }
  return { id, title }
}

function planError(message: string): FocusError {
  return new FocusError("missing-field", message, "plan")
}

function progressError(field: "stage" | "checkpoint", message: string): FocusError {
  return new FocusError("missing-field", message, field)
}

export function parseFocusPlan(raw: unknown): FocusStage[] | undefined {
  if (typeof raw !== "string" || raw.trim() === "") return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!Array.isArray(parsed)) return undefined
  const plan: FocusStage[] = []
  for (const entry of parsed.slice(0, MAX_FOCUS_PLAN_STAGES)) {
    if (typeof entry !== "object" || entry === null) continue
    const row = entry as Record<string, unknown>
    const id = cleanText(row.id)
    const title = cleanText(row.title)
    if (id === undefined || title === undefined) continue
    plan.push({ id, title })
  }
  return plan.length === 0 ? undefined : plan
}

export function focusProgressFields(row: unknown): FocusProgress {
  if (typeof row !== "object" || row === null) return {}
  const raw = row as Record<string, unknown>
  const plan = parseFocusPlan(raw.plan)
  const stage = cleanText(raw.stage)
  const checkpoint = cleanText(raw.checkpoint)
  return {
    ...(plan === undefined ? {} : { plan }),
    ...(stage === undefined ? {} : { stage }),
    ...(checkpoint === undefined ? {} : { checkpoint }),
  }
}

function cleanText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed === "" ? undefined : trimmed
}

export interface FocusProgressAsk {
  existing: (FocusProgress & { id?: string; state: FocusState }) | undefined
  asked: FocusProgressInput
  state: FocusState
  requireCheckpointOnHandoff?: boolean
}

const LEAVING_DOING_NOTE_STATES = new Set<FocusState>(["open", "blocked", "review"])

export function resolveFocusProgress(input: FocusProgressAsk): FocusProgressRow {
  const { existing, asked } = input
  const planAsked = asked.plan === undefined ? undefined : normalizeFocusPlan(asked.plan)
  const clearPlan = asked.clearPlan === true
  const stageAsked = asked.stage === undefined ? undefined : cleanText(asked.stage) ?? ""
  const current = existing?.stage
  const opensAtFirstStage =
    !clearPlan &&
    planAsked !== undefined &&
    stageAsked === undefined &&
    (current === undefined || !planAsked.some((entry) => entry.id === current))
  const staged = opensAtFirstStage ? planAsked[0]?.id : stageAsked
  const plan = clearPlan ? [] : planAsked ?? existing?.plan ?? []
  const finishing = input.state === "done" && existing?.state !== "done"
  const stage = clearPlan ? "" : finishing && plan.length > 0 ? plan[plan.length - 1]?.id : staged
  const planChanges = planAsked === undefined ? clearPlan : planText(planAsked) !== planText(existing?.plan)
  const stageMoves = stage !== undefined && stage !== (current ?? "")
  if (planChanges && (input.state === "done" || existing?.state === "done")) {
    throw new FocusError(
      "illegal-transition",
      `focus ${existing?.id ?? "new"} is done: its plan and stage no longer change`,
      "plan",
    )
  }
  if (stageMoves && existing?.state === "done") {
    throw new FocusError(
      "illegal-transition",
      `focus ${existing?.id ?? "new"} is done: its plan and stage no longer change`,
      "stage",
    )
  }
  if (stage !== undefined && stage !== "") {
    if (plan.length === 0) throw progressError("stage", `stage "${stage}" needs a plan: this focus has no plan stages`)
    if (!plan.some((entry) => entry.id === stage)) {
      const ids = plan.map((entry) => entry.id).join(", ")
      throw progressError("stage", `stage "${stage}" is not one of the plan stages (${ids})`)
    }
  }
  const checkpointAsked = asked.checkpoint === undefined ? undefined : cleanText(asked.checkpoint) ?? ""
  if (checkpointAsked !== undefined) {
    const length = points(checkpointAsked).length
    if (length > MAX_FOCUS_CHECKPOINT) {
      throw progressError("checkpoint", `checkpoint is ${length} characters: at most ${MAX_FOCUS_CHECKPOINT}`)
    }
  }
  const landedCheckpoint = clearPlan ? "" : checkpointAsked ?? existing?.checkpoint ?? ""
  const handsOff = existing?.state === "doing" && LEAVING_DOING_NOTE_STATES.has(input.state)
  if (input.requireCheckpointOnHandoff === true && handsOff && landedCheckpoint.trim() === "") {
    throw new FocusError("missing-field", "leaving doing needs a checkpoint: say what is done and what comes next", "checkpoint")
  }
  return {
    plan: clearPlan ? "" : planAsked === undefined ? undefined : JSON.stringify(planAsked),
    stage,
    checkpoint: clearPlan ? "" : checkpointAsked,
  }
}

function planText(plan: FocusStage[] | undefined): string {
  return plan === undefined ? "" : plan.map((entry) => `${entry.id}:${entry.title}`).join("\n")
}

function points(value: string): string[] {
  return Array.from(value)
}

export const FOCUS_EVENTS_TABLE = "focus_events"

export const FOCUS_RESUME_EVENT = "resume"

export interface FocusStageEvent {
  id: string
  at: string
  focusId: string
  from: string | null
  to: string | null
  index: number | null
  total: number
}

export interface FocusStageEventInput {
  focusId: string
  from: string | null
  to: string | null
  index: number | null
  total: number
  now?: Date
}

export function ensureFocusEventsTable(db: MemoryDb): void {
  ensureFocusEventsTableIn(db)
}

export interface FocusResumeRecord {
  id: string
  at: string
  focusId: string
}

export function appendFocusResumeEvent(db: MemoryDb, input: { focusId: string; now?: Date }): boolean {
  const now = input.now ?? new Date()
  try {
    ensureFocusEventsTable(db)
    insertFocusEventRow(db, {
      id: newPrefixedId("fev", now),
      at: now.toISOString(),
      focusId: input.focusId,
      type: FOCUS_RESUME_EVENT,
    })
    return true
  } catch (error) {
    process.stderr.write(`ctrl: resume event for ${input.focusId} was not written: ${errorMessage(error)}\n`)
    return false
  }
}

export function listFocusResumeEvents(db: MemoryDb, focusId: string, since = 0): FocusResumeRecord[] {
  const from = Number.isFinite(since) ? new Date(Math.max(0, since)).toISOString() : new Date(0).toISOString()
  try {
    ensureFocusEventsTable(db)
    const rows = listFocusResumeEventRows(db, focusId, FOCUS_RESUME_EVENT, from) as unknown[]
    return rows.map((raw) => {
      const row = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {}
      return {
        id: typeof row.id === "string" ? row.id : "",
        at: typeof row.at === "string" ? row.at : "",
        focusId: typeof row.focus_id === "string" ? row.focus_id : "",
      }
    })
  } catch {
    return []
  }
}

export function countFocusResumes(db: MemoryDb, focusId: string, since = 0): number {
  return listFocusResumeEvents(db, focusId, since).length
}

export function lastFocusResumeAt(db: MemoryDb, focusId: string): number | null {
  const [newest] = listFocusResumeEvents(db, focusId)
  if (newest === undefined) return null
  const at = Date.parse(newest.at)
  return Number.isFinite(at) ? at : null
}

export function appendFocusStageEvent(db: MemoryDb, input: FocusStageEventInput): FocusStageEvent | undefined {
  const now = input.now ?? new Date()
  const event: FocusStageEvent = {
    id: newPrefixedId("fev", now),
    at: now.toISOString(),
    focusId: input.focusId,
    from: input.from,
    to: input.to,
    index: input.index,
    total: input.total,
  }
  try {
    ensureFocusEventsTable(db)
    insertFocusStageEventRow(db, {
      id: event.id,
      at: event.at,
      focusId: event.focusId,
      from: event.from,
      to: event.to,
      index: event.index,
      total: event.total,
    })
    return event
  } catch (error) {
    process.stderr.write(`ctrl: stage event for ${event.focusId} was not written: ${errorMessage(error)}\n`)
    return undefined
  }
}

export function recordFocusStage(
  db: MemoryDb,
  before: FocusProgress | undefined,
  after: FocusProgress & { id: string },
  now: Date = new Date(),
): FocusStageEvent | undefined {
  if (before === undefined || before.stage === after.stage) return undefined
  const at = focusStagePosition(after)
  return appendFocusStageEvent(db, {
    focusId: after.id,
    from: before.stage ?? null,
    to: after.stage ?? null,
    index: at?.index ?? null,
    total: at?.total ?? 0,
    now,
  })
}

export function appendFocusStateEvent(
  db: MemoryDb,
  input: { focusId: string; from: string | null; to: string; now?: Date },
): void {
  const now = input.now ?? new Date()
  try {
    insertFocusStateEventRow(db, {
      id: newPrefixedId("fse", now),
      at: now.toISOString(),
      focusId: input.focusId,
      from: input.from,
      to: input.to,
    })
  } catch (error) {
    process.stderr.write(`ctrl: state event for ${input.focusId} was not written: ${errorMessage(error)}\n`)
  }
}

export function recordFocusState(
  db: MemoryDb,
  before: { state: string } | undefined,
  after: { id: string; state: string },
  now: Date = new Date(),
): void {
  if (before === undefined || before.state === after.state) return
  appendFocusStateEvent(db, { focusId: after.id, from: before.state, to: after.state, now })
}

export function listFocusStageEvents(db: MemoryDb, focusId: string, limit = 20): FocusStageEvent[] {
  ensureFocusEventsTable(db)
  const rows = listFocusStageEventRows(db, focusId, Math.max(1, Math.trunc(limit))) as unknown[]
  return rows.map((raw) => {
    const row = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {}
    return {
      id: typeof row.id === "string" ? row.id : "",
      at: typeof row.at === "string" ? row.at : "",
      focusId: typeof row.focus_id === "string" ? row.focus_id : "",
      from: typeof row.from_stage === "string" ? row.from_stage : null,
      to: typeof row.to_stage === "string" ? row.to_stage : null,
      index: typeof row.stage_index === "number" ? row.stage_index : null,
      total: typeof row.stage_total === "number" ? row.stage_total : 0,
    }
  })
}
