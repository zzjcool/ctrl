import { randomUUID } from "node:crypto"
import { actorFocusViewState, isActorFocusState, mapLegacyFocusState } from "../kernel/focus/actor-state.ts"
import type { ActorFocusState } from "../kernel/focus/actor-state.ts"
import { parseFocusChecksJson } from "../kernel/focus/checks.ts"
import type { FocusCheck } from "../kernel/focus/checks.ts"
import { parseEvidenceJson } from "../kernel/focus/evidence.ts"
import type { BlockedRef } from "../kernel/focus/types.ts"
import { parseRoleSnapshot } from "../shared/role-types.ts"
import type { RoleSnapshot } from "../shared/role-types.ts"
import { isFocusActorStatus, isFocusMessageMode } from "../ports/focus-actor.ts"
import type { FocusActorStatus, FocusMessageMode, FocusMessageSender } from "../ports/focus-actor.ts"
import { focusKeySlug } from "./focus-key.ts"
import { clearFocusDeliveryRow, insertFocusStateEventRow } from "./store-focus.ts"
import type { MemoryDb, MemoryRowData } from "./store-sqlite.ts"
import { newPrefixedId } from "./values.ts"
import { SETTLED_QUESTION_ANSWER, closeQuestionsForFocus, settleQuestionsForFocus } from "./questions.ts"
import {
  insertActorFocusRow,
  insertFocusMessageRow,
  listActorFocusRows,
  listFocusMessageRows,
  nextFocusMessageSeqRow,
  readActorFocusRow,
  readLatestActorFocusByKeyRow,
  readLiveActorFocusByKeyRow,
  updateActorFocusCwdRow,
  updateActorFocusProgressRow,
  updateActorFocusSpecRow,
  updateActorFocusStageRow,
  updateActorFocusStateRow,
  updateActorFocusStatusRow,
} from "./store-focus-actor.ts"

export interface ActorFocusRecord {
  id: string
  title: string
  goal: string
  actorState: ActorFocusState
  actorStatus: FocusActorStatus
  repo?: string
  cwd: string
  sessionDir: string
  checks: FocusCheck[]
  deployRequired: boolean
  tokenBudget?: number
  maxSteps?: number
  stageSummary?: string
  stages?: string[]
  stageCurrent?: string
  key?: string
  dependsOn?: string[]
  deliverable?: string
  queuedAt?: string
  why?: string
  reason?: string
  evidence: string[]
  updatedAt: string
  deliveredAt?: string
  ackedAt?: string
  roleId?: string
  roleName?: string
  roleSnapshot?: RoleSnapshot
  triggerId?: string
  triggerName?: string
  machineId?: string
  machineName?: string
}

export interface FocusMessageRecord {
  id: string
  focusId: string
  seq: number
  sender: FocusMessageSender
  mode: FocusMessageMode
  text: string
  meta?: Record<string, unknown>
  createdAt: string
}

interface CreateActorFocusInput {
  id: string
  title: string
  goal: string
  repo?: string
  cwd: string
  sessionDir: string
  checks?: readonly FocusCheck[]
  deployRequired?: boolean
  tokenBudget?: number
  maxSteps?: number
  stages?: readonly string[]
  stageCurrent?: string
  key?: string
  dependsOn?: readonly string[]
  actorState?: ActorFocusState
  queuedAt?: string
  now?: string
  roleId?: string
  roleName?: string
  roleSnapshot?: RoleSnapshot
  triggerId?: string
  triggerName?: string
  machineId?: string
  machineName?: string
}

interface UpdateActorFocusStatePatch {
  evidence?: readonly string[]
  reason?: string | null
  why?: string | null
  stageSummary?: string | null
  deliverable?: string | null
  blockedBy?: BlockedRef[] | null
  queuedAt?: string | null
  now?: string
}

interface UpdateActorFocusStagePatch {
  stages?: readonly string[]
  stageCurrent?: string | null
  now?: string
}

export interface UpdateActorFocusSpecPatch {
  title?: string
  goal?: string
  checks?: readonly FocusCheck[]
  deployRequired?: boolean
  repo?: string | null
  tokenBudget?: number | null
  maxSteps?: number | null
  stages?: readonly string[]
  stageCurrent?: string | null
  dependsOn?: readonly string[] | null
  now?: string
}

interface AppendFocusMessageInput {
  id?: string
  focusId: string
  sender: FocusMessageSender
  mode: FocusMessageMode
  text: string
  meta?: Record<string, unknown>
  now?: string
}

function cleanText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed === "" ? undefined : trimmed
}

function integerValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === "bigint") return Number(value)
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number.parseInt(value, 10)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function parseMeta(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== "string" || raw.trim() === "") return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    return undefined
  }
  return undefined
}

function evidenceTexts(raw: unknown): string[] {
  return parseEvidenceJson(raw).map((entry) =>
    typeof entry === "string" ? entry : `${entry.kind}:${entry.id}`,
  )
}

function parseStages(raw: unknown): string[] | undefined {
  if (typeof raw !== "string" || raw.trim() === "") return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (Array.isArray(parsed) && parsed.every((entry) => typeof entry === "string")) {
      return parsed as string[]
    }
  } catch {
    return undefined
  }
  return undefined
}

function parseStringArrayJson(raw: unknown): string[] | undefined {
  const parsed = parseStages(raw)
  return parsed === undefined || parsed.length === 0 ? undefined : parsed
}

function parseRoleSnapshotJson(raw: unknown): RoleSnapshot | undefined {
  if (typeof raw !== "string" || raw.trim() === "") return undefined
  try {
    return parseRoleSnapshot(JSON.parse(raw))
  } catch {
    return undefined
  }
}

function legacyStateFor(actorState: ActorFocusState): string {
  if (actorState === "done") return "done"
  if (actorState === "dropped") return "dropped"
  if (actorState === "stopped" || actorState === "waiting_human") return "blocked"
  return "open"
}

function actorFocusFromRow(raw: MemoryRowData | undefined): ActorFocusRecord | undefined {
  if (raw === undefined) return undefined
  const legacyState = typeof raw.state === "string" ? raw.state : undefined
  const actorState = isActorFocusState(raw.actor_state) ? raw.actor_state : mapLegacyFocusState(legacyState)
  const actorStatus = isFocusActorStatus(raw.actor_status) ? raw.actor_status : "idle"
  const id = typeof raw.id === "string" ? raw.id : ""
  const repo = cleanText(raw.repo)
  const tokenBudget = integerValue(raw.token_budget)
  const maxSteps = integerValue(raw.max_steps)
  const stageSummary = cleanText(raw.stage_summary)
  const stages = parseStages(raw.stages)
  const stageCurrent = cleanText(raw.stage_current)
  const key = cleanText(raw.key)
  const dependsOn = parseStringArrayJson(raw.depends_on)
  const deliverable = cleanText(raw.deliverable)
  const queuedAt = cleanText(raw.queued_at)
  const why = cleanText(raw.why)
  const reason = cleanText(raw.reason)
  const deliveredAt = cleanText(raw.delivered_at)
  const ackedAt = cleanText(raw.acked_at)
  const roleId = cleanText(raw.role_id)
  const roleName = cleanText(raw.role_name)
  const roleSnapshot = parseRoleSnapshotJson(raw.role_snapshot_json)
  const triggerId = cleanText(raw.trigger_id)
  const triggerName = cleanText(raw.trigger_name)
  const machineId = cleanText(raw.machine_id)
  const machineName = cleanText(raw.machine_name)
  return {
    id,
    title: cleanText(raw.title) ?? cleanText(raw.text) ?? "",
    goal: typeof raw.text === "string" ? raw.text : "",
    actorState,
    actorStatus,
    ...(repo === undefined ? {} : { repo }),
    cwd: cleanText(raw.cwd) ?? "",
    sessionDir: cleanText(raw.session_dir) ?? "",
    checks: parseFocusChecksJson(raw.checks),
    deployRequired: Number(raw.deploy_required ?? 0) !== 0,
    ...(tokenBudget === undefined ? {} : { tokenBudget }),
    ...(maxSteps === undefined ? {} : { maxSteps }),
    ...(stageSummary === undefined ? {} : { stageSummary }),
    ...(stages === undefined ? {} : { stages }),
    ...(stageCurrent === undefined ? {} : { stageCurrent }),
    ...(key === undefined ? {} : { key }),
    ...(dependsOn === undefined ? {} : { dependsOn }),
    ...(deliverable === undefined ? {} : { deliverable }),
    ...(queuedAt === undefined ? {} : { queuedAt }),
    ...(why === undefined ? {} : { why }),
    ...(reason === undefined ? {} : { reason }),
    evidence: evidenceTexts(raw.evidence),
    updatedAt: cleanText(raw.updated_at) ?? "",
    ...(deliveredAt === undefined ? {} : { deliveredAt }),
    ...(ackedAt === undefined ? {} : { ackedAt }),
    ...(roleId === undefined ? {} : { roleId }),
    ...(roleName === undefined ? {} : { roleName }),
    ...(roleSnapshot === undefined ? {} : { roleSnapshot }),
    ...(triggerId === undefined ? {} : { triggerId }),
    ...(triggerName === undefined ? {} : { triggerName }),
    ...(machineId === undefined ? {} : { machineId }),
    ...(machineName === undefined ? {} : { machineName }),
  }
}

export function createActorFocus(db: MemoryDb, input: CreateActorFocusInput): ActorFocusRecord {
  const now = input.now ?? new Date().toISOString()
  const stages = input.stages === undefined || input.stages.length === 0 ? undefined : [...input.stages]
  const stageCurrent = input.stageCurrent ?? stages?.[0] ?? null
  const key = input.key === undefined ? null : (focusKeySlug(input.key) || null)
  const dependsOn = input.dependsOn === undefined || input.dependsOn.length === 0 ? null : JSON.stringify(input.dependsOn)
  const actorState = input.actorState ?? "active"
  const queuedAt = actorState === "queued" ? (input.queuedAt ?? now) : null
  insertActorFocusRow(db, {
    id: input.id,
    title: input.title,
    goal: input.goal,
    state: legacyStateFor(actorState),
    actorState,
    actorStatus: "idle",
    repo: input.repo ?? null,
    cwd: input.cwd,
    sessionDir: input.sessionDir,
    checks: input.checks !== undefined && input.checks.length > 0 ? JSON.stringify(input.checks) : null,
    deployRequired: input.deployRequired === true ? 1 : 0,
    tokenBudget: input.tokenBudget ?? null,
    maxSteps: input.maxSteps ?? null,
    stageSummary: null,
    stages: stages === undefined ? null : JSON.stringify(stages),
    stageCurrent,
    key,
    dependsOn,
    deliverable: null,
    queuedAt,
    why: null,
    reason: null,
    evidence: "[]",
    updatedAt: now,
    createdAt: now,
    source: "focus_actor",
    roleId: input.roleId ?? null,
    roleName: input.roleName ?? null,
    roleSnapshotJson: input.roleSnapshot === undefined ? null : JSON.stringify(input.roleSnapshot),
    triggerId: input.triggerId === undefined ? null : cleanText(input.triggerId) ?? null,
    triggerName: input.triggerName === undefined ? null : cleanText(input.triggerName) ?? null,
    machineId: input.machineId === undefined ? null : cleanText(input.machineId) ?? null,
    machineName: input.machineName === undefined ? null : cleanText(input.machineName) ?? null,
  })
  const created = getActorFocus(db, input.id)
  if (created === undefined) throw new Error(`focus ${input.id} vanished after insert`)
  return created
}

export function getActorFocus(db: MemoryDb, id: string): ActorFocusRecord | undefined {
  return actorFocusFromRow(readActorFocusRow(db, id))
}

export { actorHasHumanWait } from "./store-focus-actor.ts"

export function isActorFocus(db: MemoryDb, id: string): boolean {
  const raw = readActorFocusRow(db, id)
  return typeof raw?.source === "string" && raw.source === "focus_actor"
}

export function listActorFocuses(db: MemoryDb): ActorFocusRecord[] {
  const out: ActorFocusRecord[] = []
  for (const row of listActorFocusRows(db)) {
    const record = actorFocusFromRow(row)
    if (record !== undefined) out.push(record)
  }
  return out
}

function listFocusActorRecords(db: MemoryDb): ActorFocusRecord[] {
  const out: ActorFocusRecord[] = []
  for (const row of listActorFocusRows(db)) {
    if (row.source !== "focus_actor") continue
    const record = actorFocusFromRow(row)
    if (record !== undefined) out.push(record)
  }
  return out
}

export function listQueuedFocusActors(db: MemoryDb): ActorFocusRecord[] {
  return listFocusActorRecords(db)
    .filter((record) => record.actorState === "queued")
    .sort((left, right) => (left.queuedAt ?? left.updatedAt).localeCompare(right.queuedAt ?? right.updatedAt) || left.id.localeCompare(right.id))
}

export function listActiveFocusActors(db: MemoryDb): ActorFocusRecord[] {
  return listFocusActorRecords(db)
    .filter((record) => record.actorState === "active")
    .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt) || left.id.localeCompare(right.id))
}

export function countActiveFocusActors(db: MemoryDb): number {
  const row = db
    .prepare("SELECT count(*) AS n FROM focus WHERE source = 'focus_actor' AND actor_state = 'active'")
    .get() as Record<string, unknown> | undefined
  const raw = row?.n
  const parsed = typeof raw === "number" ? raw : Number.parseInt(String(raw ?? "0"), 10)
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0
}

export function countRunningFocusActors(db: MemoryDb): number {
  const rows = db
    .prepare("SELECT state, source, actor_state, actor_status FROM focus")
    .all() as MemoryRowData[]
  let count = 0
  for (const row of rows) {
    const rawState = typeof row.state === "string" ? row.state : undefined
    const actorState = isActorFocusState(row.actor_state) ? row.actor_state : mapLegacyFocusState(rawState)
    const actorStatus = isFocusActorStatus(row.actor_status) ? row.actor_status : "idle"
    const viewState = row.source === "focus_actor" ? actorFocusViewState(actorState, actorStatus) : rawState ?? actorFocusViewState(actorState, actorStatus)
    if (viewState === "doing") count += 1
  }
  return count
}

export function countQueuedFocusActors(db: MemoryDb): number {
  const row = db
    .prepare("SELECT count(*) AS n FROM focus WHERE source = 'focus_actor' AND actor_state = 'queued'")
    .get() as Record<string, unknown> | undefined
  const raw = row?.n
  const parsed = typeof raw === "number" ? raw : Number.parseInt(String(raw ?? "0"), 10)
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0
}

export function listInspectableFocuses(db: MemoryDb, recentDoneLimit = 10): ActorFocusRecord[] {
  const all = listActorFocuses(db)
  const recentDone = all.filter((record) => record.actorState === "done").slice(0, recentDoneLimit)
  const recentStopped = all.filter((record) => record.actorState === "stopped").slice(0, recentDoneLimit)
  const keep = new Set([...recentDone, ...recentStopped].map((record) => record.id))
  return all
    .filter((record) => record.actorState === "active" || record.actorState === "queued" || record.actorState === "waiting_human" || keep.has(record.id))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id))
}

export function updateActorFocusSpec(
  db: MemoryDb,
  id: string,
  patch: UpdateActorFocusSpecPatch,
): ActorFocusRecord | undefined {
  const existing = getActorFocus(db, id)
  if (existing === undefined) return undefined
  const checks = patch.checks ?? existing.checks
  const tokenBudget = patch.tokenBudget === undefined ? (existing.tokenBudget ?? null) : patch.tokenBudget
  const maxSteps = patch.maxSteps === undefined ? (existing.maxSteps ?? null) : patch.maxSteps
  const stages = patch.stages === undefined ? existing.stages : [...patch.stages]
  const stageCurrent = patch.stageCurrent === undefined
    ? (existing.stageCurrent ?? stages?.[0] ?? null)
    : patch.stageCurrent
  const dependsOn = patch.dependsOn === undefined
    ? (existing.dependsOn === undefined || existing.dependsOn.length === 0 ? null : JSON.stringify(existing.dependsOn))
    : patch.dependsOn === null || patch.dependsOn.length === 0
      ? null
      : JSON.stringify([...patch.dependsOn])
  updateActorFocusSpecRow(db, {
    id,
    title: patch.title ?? existing.title,
    goal: patch.goal ?? existing.goal,
    checks: checks.length === 0 ? null : JSON.stringify(checks),
    deployRequired: (patch.deployRequired ?? existing.deployRequired) ? 1 : 0,
    repo: patch.repo === undefined ? (existing.repo ?? null) : patch.repo,
    tokenBudget,
    maxSteps,
    stages: stages === undefined ? null : JSON.stringify(stages),
    stageCurrent,
    dependsOn,
    updatedAt: patch.now ?? new Date().toISOString(),
  })
  return getActorFocus(db, id)
}

export function updateActorFocusCwd(
  db: MemoryDb,
  id: string,
  cwd: string,
  now?: string,
): ActorFocusRecord | undefined {
  updateActorFocusCwdRow(db, id, cwd, now ?? new Date().toISOString())
  return getActorFocus(db, id)
}

export function findLiveActorFocusByKey(db: MemoryDb, rawKey: string): ActorFocusRecord | undefined {
  const key = focusKeySlug(rawKey)
  if (key === "") return undefined
  return actorFocusFromRow(readLiveActorFocusByKeyRow(db, key))
}

export function findLatestActorFocusByKey(db: MemoryDb, rawKey: string): ActorFocusRecord | undefined {
  const key = focusKeySlug(rawKey)
  if (key === "") return undefined
  return actorFocusFromRow(readLatestActorFocusByKeyRow(db, key))
}

function recordActorStateEvent(
  db: MemoryDb,
  input: { focusId: string; from: string; to: string; now: string },
): void {
  if (input.from === input.to) return
  const now = new Date(input.now)
  try {
    insertFocusStateEventRow(db, {
      id: newPrefixedId("fse", Number.isFinite(now.getTime()) ? now : new Date()),
      at: input.now,
      focusId: input.focusId,
      from: input.from,
      to: input.to,
    })
  } catch (error) {
    process.stderr.write(`ctrl: state event for ${input.focusId} was not written: ${String(error)}\n`)
  }
}

export function updateActorFocusState(
  db: MemoryDb,
  id: string,
  actorState: ActorFocusState,
  patch: UpdateActorFocusStatePatch = {},
): ActorFocusRecord | undefined {
  const existing = getActorFocus(db, id)
  if (existing === undefined) return undefined
  const now = patch.now ?? new Date().toISOString()
  const evidence = patch.evidence ?? existing.evidence
  const reason = patch.reason === undefined ? (existing.reason ?? null) : patch.reason
  const why = patch.why === undefined ? (existing.why ?? null) : patch.why
  const stageSummary = patch.stageSummary === undefined ? (existing.stageSummary ?? null) : patch.stageSummary
  const deliverable = patch.deliverable === undefined ? (existing.deliverable ?? null) : patch.deliverable
  const blockedBy = patch.blockedBy === undefined || patch.blockedBy === null ? null : JSON.stringify(patch.blockedBy)
  const queuedAt = actorState === "queued"
    ? (patch.queuedAt === undefined || patch.queuedAt === null ? (existing.queuedAt ?? now) : patch.queuedAt)
    : null
  const settledReopen = actorState === "active" && (existing.actorState === "done" || existing.actorState === "dropped" || existing.actorState === "stopped")
  const alignedCurrent = actorState === "done" || actorState === "dropped"
    ? (existing.stages !== undefined && existing.stages.length > 0
        ? existing.stages[existing.stages.length - 1] ?? existing.stageCurrent ?? null
        : existing.stageCurrent ?? null)
    : settledReopen && existing.stages !== undefined && existing.stages.length > 0
      ? existing.stages[0] ?? existing.stageCurrent ?? null
      : existing.stageCurrent ?? null
  const raw = readActorFocusRow(db, id)
  const fromState = typeof raw?.state === "string" ? raw.state : legacyStateFor(existing.actorState)
  const nextState = legacyStateFor(actorState)
  updateActorFocusStateRow(db, {
    id,
    state: nextState,
    actorState,
    updatedAt: now,
    evidence: evidence.length === 0 ? null : JSON.stringify(evidence),
    reason,
    why,
    stageSummary,
    stages: existing.stages === undefined ? null : JSON.stringify(existing.stages),
    stageCurrent: alignedCurrent,
    deliverable,
    queuedAt,
    blockedBy,
  })
  if (settledReopen) clearFocusDeliveryRow(db, id)
  recordActorStateEvent(db, { focusId: id, from: fromState, to: nextState, now })
  if (actorState === "dropped") closeQuestionsForFocus(db, id, reason ?? "focus dropped")
  if (actorState === "done") settleQuestionsForFocus(db, id, SETTLED_QUESTION_ANSWER)
  return getActorFocus(db, id)
}

export function updateActorFocusStatus(
  db: MemoryDb,
  id: string,
  actorStatus: FocusActorStatus,
): ActorFocusRecord | undefined {
  updateActorFocusStatusRow(db, id, actorStatus)
  return getActorFocus(db, id)
}

export function updateActorFocusStage(
  db: MemoryDb,
  id: string,
  input: UpdateActorFocusStagePatch,
): ActorFocusRecord | undefined {
  const existing = getActorFocus(db, id)
  if (existing === undefined) return undefined
  const stages = input.stages === undefined ? existing.stages : [...input.stages]
  const stageCurrent = input.stageCurrent === undefined ? (existing.stageCurrent ?? null) : input.stageCurrent
  updateActorFocusStageRow(db, {
    id,
    stages: stages === undefined ? null : JSON.stringify(stages),
    stageCurrent,
    updatedAt: input.now ?? new Date().toISOString(),
  })
  return getActorFocus(db, id)
}

export function updateActorFocusProgress(
  db: MemoryDb,
  id: string,
  input: { stageSummary?: string; now?: string },
): ActorFocusRecord | undefined {
  const existing = getActorFocus(db, id)
  if (existing === undefined) return undefined
  const stageSummary = input.stageSummary ?? existing.stageSummary ?? ""
  updateActorFocusProgressRow(db, id, {
    stageSummary,
    updatedAt: input.now ?? new Date().toISOString(),
  })
  return getActorFocus(db, id)
}

export function appendFocusMessage(db: MemoryDb, input: AppendFocusMessageInput): FocusMessageRecord {
  const seq = nextFocusMessageSeqRow(db, input.focusId) + 1
  const id = input.id ?? randomUUID()
  const createdAt = input.now ?? new Date().toISOString()
  const meta = input.meta === undefined ? null : JSON.stringify(input.meta)
  insertFocusMessageRow(db, {
    id,
    focusId: input.focusId,
    seq,
    sender: input.sender,
    mode: input.mode,
    text: input.text,
    meta,
    createdAt,
  })
  return {
    id,
    focusId: input.focusId,
    seq,
    sender: input.sender,
    mode: input.mode,
    text: input.text,
    ...(input.meta === undefined ? {} : { meta: input.meta }),
    createdAt,
  }
}

export function listFocusMessages(db: MemoryDb, focusId: string, limit = 50): FocusMessageRecord[] {
  const out: FocusMessageRecord[] = []
  for (const row of listFocusMessageRows(db, focusId, limit)) {
    const sender = typeof row.sender === "string" ? (row.sender as FocusMessageSender) : "system"
    const mode = isFocusMessageMode(row.mode) ? row.mode : "normal"
    const meta = parseMeta(row.meta)
    out.push({
      id: typeof row.id === "string" ? row.id : "",
      focusId: typeof row.focus_id === "string" ? row.focus_id : focusId,
      seq: integerValue(row.seq) ?? 0,
      sender,
      mode,
      text: typeof row.text === "string" ? row.text : "",
      ...(meta === undefined ? {} : { meta }),
      createdAt: typeof row.created_at === "string" ? row.created_at : "",
    })
  }
  return out
}
