import type { DatabaseSync } from "node:sqlite"
import {
  FOCUS_STAGE_ID,
  FocusError,
  MAX_FOCUS_CHECKPOINT,
  MAX_FOCUS_CHECKPOINT_LINE,
  MAX_FOCUS_PLAN_STAGES,
  MAX_FOCUS_STAGE_ID,
  MAX_FOCUS_STAGE_LABEL,
  MAX_FOCUS_STAGE_TITLE,
} from "./focus-types.ts"
import type { FocusProgress, FocusProgressInput, FocusProgressRow, FocusStage, FocusState } from "./focus-types.ts"
import { newPrefixedId } from "./values.ts"
import { errorMessage, oneLine } from "../shared/strings.ts"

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
  const planChanges = planAsked === undefined ? clearPlan : planText(planAsked) !== planText(existing?.plan)
  const stageMoves = staged !== undefined && staged !== (current ?? "")
  if ((planChanges || stageMoves) && (input.state === "done" || existing?.state === "done")) {
    throw new FocusError(
      "illegal-transition",
      `focus ${existing?.id ?? "new"} is done: its plan and stage no longer change`,
      planChanges ? "plan" : "stage",
    )
  }
  const plan = clearPlan ? [] : planAsked ?? existing?.plan ?? []
  const stage = clearPlan ? "" : staged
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

export interface FocusStagePosition {
  index: number
  total: number
  title: string
}

export function focusStagePosition(item: FocusProgress): FocusStagePosition | undefined {
  const plan = item.plan ?? []
  const stage = item.stage
  if (stage === undefined || plan.length === 0) return undefined
  const at = plan.findIndex((entry) => entry.id === stage)
  if (at < 0) return undefined
  return { index: at + 1, total: plan.length, title: plan[at]?.title ?? stage }
}

export function focusProgressSuffix(item: FocusProgress): string {
  const at = focusStagePosition(item)
  const stage = at === undefined ? "" : ` stage=${at.index}/${at.total} ${clipLine(at.title, MAX_FOCUS_STAGE_LABEL)}`
  const checkpoint = item.checkpoint === undefined ? "" : ` next=${clipLine(item.checkpoint, MAX_FOCUS_CHECKPOINT_LINE)}`
  return `${stage}${checkpoint}`
}

export function focusPlanLines(item: FocusProgress): string[] {
  const plan = item.plan ?? []
  const at = focusStagePosition(item)
  const lines: string[] = []
  if (plan.length > 0) {
    lines.push(`计划：${plan.map((entry, index) => `${index + 1}. ${oneLine(entry.title)}`).join(" → ")}`)
  }
  if (at !== undefined) lines.push(`当前阶段：${at.index}/${at.total} ${oneLine(at.title)}`)
  const checkpoint = cleanText(item.checkpoint)
  if (checkpoint !== undefined) lines.push(`断点：${checkpoint}`)
  return lines
}

export function focusProgressChanges(before: FocusProgress, after: FocusProgress): string[] {
  const changed: string[] = []
  if (planText(before.plan) !== planText(after.plan)) changed.push("plan")
  if (before.stage !== after.stage) changed.push("stage")
  if (before.checkpoint !== after.checkpoint) changed.push("checkpoint")
  return changed
}

function planText(plan: FocusStage[] | undefined): string {
  return plan === undefined ? "" : plan.map((entry) => `${entry.id}:${entry.title}`).join("\n")
}

function clipLine(value: string, max: number): string {
  const flat = oneLine(value)
  const chars = points(flat)
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : flat
}

function points(value: string): string[] {
  return Array.from(value)
}

export const FOCUS_EVENTS_TABLE = "focus_events"

const FOCUS_EVENTS_DDL = `
CREATE TABLE IF NOT EXISTS focus_events (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  focus_id TEXT NOT NULL,
  from_stage TEXT,
  to_stage TEXT,
  stage_index INTEGER,
  stage_total INTEGER,
  type TEXT
);

CREATE INDEX IF NOT EXISTS focus_events_focus ON focus_events(focus_id, at);
`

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

export function ensureFocusEventsTable(db: DatabaseSync): void {
  db.exec(FOCUS_EVENTS_DDL)
  const columns = db.prepare("PRAGMA table_info(focus_events)").all() as unknown[]
  const hasType = columns.some((raw) => {
    const row = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {}
    return row.name === "type"
  })
  if (!hasType) db.exec("ALTER TABLE focus_events ADD COLUMN type TEXT")
}

export interface FocusResumeRecord {
  id: string
  at: string
  focusId: string
}

export function appendFocusResumeEvent(db: DatabaseSync, input: { focusId: string; now?: Date }): boolean {
  const now = input.now ?? new Date()
  try {
    ensureFocusEventsTable(db)
    db.prepare("INSERT INTO focus_events(id, at, focus_id, type) VALUES (?, ?, ?, ?)").run(
      newPrefixedId("fev", now),
      now.toISOString(),
      input.focusId,
      FOCUS_RESUME_EVENT,
    )
    return true
  } catch (error) {
    process.stderr.write(`ctrl: resume event for ${input.focusId} was not written: ${errorMessage(error)}\n`)
    return false
  }
}

export function listFocusResumeEvents(db: DatabaseSync, focusId: string, since = 0): FocusResumeRecord[] {
  const from = Number.isFinite(since) ? new Date(Math.max(0, since)).toISOString() : new Date(0).toISOString()
  try {
    ensureFocusEventsTable(db)
    const rows = db
      .prepare(
        "SELECT id, at, focus_id FROM focus_events WHERE focus_id = ? AND type = ? AND at >= ? ORDER BY at DESC, rowid DESC",
      )
      .all(focusId, FOCUS_RESUME_EVENT, from) as unknown[]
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

export function countFocusResumes(db: DatabaseSync, focusId: string, since = 0): number {
  return listFocusResumeEvents(db, focusId, since).length
}

export function lastFocusResumeAt(db: DatabaseSync, focusId: string): number | null {
  const [newest] = listFocusResumeEvents(db, focusId)
  if (newest === undefined) return null
  const at = Date.parse(newest.at)
  return Number.isFinite(at) ? at : null
}

export function appendFocusStageEvent(db: DatabaseSync, input: FocusStageEventInput): FocusStageEvent | undefined {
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
    db.prepare(
      "INSERT INTO focus_events(id, at, focus_id, from_stage, to_stage, stage_index, stage_total) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(event.id, event.at, event.focusId, event.from, event.to, event.index, event.total)
    return event
  } catch (error) {
    process.stderr.write(`ctrl: stage event for ${event.focusId} was not written: ${errorMessage(error)}\n`)
    return undefined
  }
}

export function recordFocusStage(
  db: DatabaseSync,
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

export function listFocusStageEvents(db: DatabaseSync, focusId: string, limit = 20): FocusStageEvent[] {
  ensureFocusEventsTable(db)
  const rows = db
    .prepare(
      "SELECT id, at, focus_id, from_stage, to_stage, stage_index, stage_total FROM focus_events " +
        "WHERE focus_id = ? AND (type IS NULL OR type <> 'resume') ORDER BY at DESC, rowid DESC LIMIT ?",
    )
    .all(focusId, Math.max(1, Math.trunc(limit))) as unknown[]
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
