import type { DatabaseSync } from "node:sqlite"
import {
  QUESTION_FOCUS_ACCEPT,
  QUESTION_FOCUS_TEXT_MAX,
  openQuestions,
  questionAnswered,
  questionNote,
  setQuestionFocus,
} from "./questions.ts"
import type { Question } from "./questions.ts"
import { closeQuestionsForFocus } from "./questions.ts"
import { deriveState, hasJobOutput, readJobMeta, updateJobMeta } from "../jobs/store.ts"
import type { JobState } from "../jobs/store.ts"
import { timed } from "../server/slow-op.ts"
import { CONDITION_UNCHECKED, conditionKey, isConditionCheck, readConditionState } from "./conditions.ts"
import type { ConditionCheck } from "./conditions.ts"
import { isRecord } from "./events.ts"
import { focusAgeBucket, focusAgeDays } from "./focus-age.ts"
import { renderFocusPromptBlock } from "./focus-prompt.ts"
import { getProposal } from "./proposals.ts"
import { nextScheduleAt } from "./schedule.ts"

export const FOCUS_STATES = ["open", "doing", "blocked", "review", "done", "dropped"] as const
export type FocusState = (typeof FOCUS_STATES)[number]
export const DEFAULT_FOCUS_STATE: FocusState = "open"

export const TERMINAL_FOCUS_STATES = ["done", "dropped", "review"] as const
export type TerminalFocusState = (typeof TERMINAL_FOCUS_STATES)[number]

export const SETTLED_FOCUS_STATES = ["done", "dropped"] as const
export type SettledFocusState = (typeof SETTLED_FOCUS_STATES)[number]

export const SCHEDULABLE_FOCUS_STATES = ["open", "doing"] as const

export const PUMPABLE_FOCUS_STATES = ["open", "review"] as const

export const AGENT_OWNED_FOCUS_STATES = ["doing"] as const

export const FOCUS_ORDER: Record<FocusState, number> = {
  doing: 0,
  open: 1,
  blocked: 2,
  review: 3,
  done: 4,
  dropped: 5,
}
export const MAX_FOCUS_TEXT = 500

export const DEFAULT_FOCUS_LIMIT = 10
export const MAX_FOCUS_LIMIT = 50

export const STALE_MS = 3 * 24 * 60 * 60 * 1000

export const UNSETTLED_FOCUS_SQL =
  "SELECT * FROM focus WHERE state IS NULL OR (state <> 'done' AND state <> 'dropped')"

export const DEFAULT_PROMPT_FOCUS_LIMIT = 20

export const FOCUS_EVIDENCE_MAX_CHARS = 40

export const WAITING_QUESTION_MAX = 60

export const FOCUS_DISPATCH_KINDS = ["delegate", "self-edit"] as const
export type FocusDispatchKind = (typeof FOCUS_DISPATCH_KINDS)[number]

export function isFocusDispatchKind(value: unknown): value is FocusDispatchKind {
  return typeof value === "string" && (FOCUS_DISPATCH_KINDS as readonly string[]).includes(value)
}

export const FOCUS_KINDS = ["goal", "task", "decision"] as const
export type FocusKind = (typeof FOCUS_KINDS)[number]

export function isFocusKind(value: unknown): value is FocusKind {
  return typeof value === "string" && (FOCUS_KINDS as readonly string[]).includes(value)
}

export const GOAL_SETTLED_REASON = "all child tasks settled"

export const SCHEDULE_REARM_REASON = "schedule re-arm"

export const SCHEDULE_SIGNAL_NAME = "schedule"

export const GOAL_CHILD_DROPPED_WHY = "所有子任务已放弃"

export const GOAL_CHILD_DROPPED_NOTE = "all child tasks dropped"

export const FOCUS_TRANSITIONS: Record<FocusState, FocusState[]> = {
  open: ["doing", "review", "blocked", "dropped"],
  doing: ["review", "blocked", "open", "dropped"],
  blocked: ["doing", "dropped"],
  review: ["done", "open", "blocked"],
  done: ["open"],
  dropped: ["open"],
}

export type FocusSyncOrigin = "applied" | "closed"

export const SYNC_FOCUS_EDGES: Record<FocusSyncOrigin, Partial<Record<FocusState, FocusState[]>>> = {
  applied: { blocked: ["review"], done: ["review"] },
  closed: { done: ["blocked"] },
}

function allowedMoves(from: FocusState, sync: FocusSyncOrigin | undefined): FocusState[] {
  const allowed = FOCUS_TRANSITIONS[from]
  if (sync === undefined) return allowed
  const added = SYNC_FOCUS_EDGES[sync][from] ?? []
  return [...allowed, ...added.filter((state) => !allowed.includes(state))]
}

export const SYSTEM_FOCUS_TRANSITIONS: Record<FocusState, FocusState[]> = {
  open: ["doing", "review", "blocked", "done", "dropped"],
  doing: ["review", "blocked", "open", "done", "dropped"],
  blocked: ["doing", "review", "open", "done", "dropped"],
  review: ["done", "open", "blocked", "dropped"],
  done: ["open", "review", "blocked"],
  dropped: ["open", "done"],
}

export type FocusRequiredField = "evidence" | "accept" | "why" | "reason"

export const PANEL_FOCUS_ACCEPT = "用户在面板上把它标成完成"

export const FOCUS_REQUIREMENTS: Record<FocusState, FocusRequiredField[]> = {
  open: ["accept"],
  doing: ["evidence"],
  blocked: ["why"],
  review: [],
  done: ["evidence"],
  dropped: ["reason"],
}

export type FocusErrorCode = "missing-field" | "illegal-transition" | "cycle" | "unknown-parent"

export class FocusError extends Error {
  readonly code: FocusErrorCode
  readonly field: string | undefined

  constructor(code: FocusErrorCode, message: string, field?: string) {
    super(message)
    this.name = "FocusError"
    this.code = code
    this.field = field
  }
}

export const BLOCKED_REF_KINDS = ["focus", "job", "proposal", "user", "signal", "condition"] as const

export type BlockedRef =
  | { kind: "focus"; id: string }
  | { kind: "job"; id: string }
  | { kind: "proposal"; id: string }
  | { kind: "user"; note: string; id?: string }
  | { kind: "signal"; name: string; until: string }
  | { kind: "condition"; id: string; check: ConditionCheck; target: string; expect?: string }

export interface ResolvedRef {
  kind: BlockedRef["kind"]
  id: string
  met: boolean
  detail: string
}

export type JobRefOutcome =
  | "running"
  | "queued"
  | "lost"
  | "succeeded"
  | "failed"
  | "killed"
  | "orphaned"
  | "missing"

export interface JobRefReading {
  outcome: JobRefOutcome
  detail: string
  code: number | null
}

export interface DeadDependencySettlement {
  id: string
  state: FocusState
  refs: ResolvedRef[]
  remaining: BlockedRef[]
}

export const DEAD_DEPENDENCY_TAIL = "没成功，等你确认"

export const EXITED_WITHOUT_CODE_DETAIL = "exited（无 exit code，有产出）"

export function jobRefPending(outcome: JobRefOutcome): boolean {
  return outcome === "running" || outcome === "queued"
}

export function deadDependencyNote(refs: ResolvedRef[]): string {
  const parts = refs.map((ref) => `${ref.id} ${ref.detail}`)
  return `依赖 job ${parts.join("、")} ${DEAD_DEPENDENCY_TAIL}`
}

export const BLOCKED_WHY_TAIL = "等你确认"

export const ANSWERED_DETAIL = "已回答"

export const BLOCKED_WHY_NO_DEPS = "blocked 但没记依赖，等你确认"

export const BLOCKED_REF_UNKNOWN = "状态未知"

export const BLOCKED_REF_MISSING = "丢失"

export function blockedWhyNote(source: RefSource, refs: BlockedRef[], now: number = Date.now()): string {
  if (refs.length === 0) return BLOCKED_WHY_NO_DEPS
  const { db, agentHome } = refSource(source)
  const parts = refs.map((ref) => `${blockedRefLabel(ref)} ${blockedRefReading(db, agentHome, ref, now)}`)
  return `依赖 ${parts.join("、")}，${BLOCKED_WHY_TAIL}`
}

function blockedRefLabel(ref: BlockedRef): string {
  if (ref.kind === "user") return `等你回答：${ref.note}`
  if (ref.kind === "signal") return `signal ${ref.name}`
  if (ref.kind === "condition") return `condition ${ref.check} ${ref.target}`
  return `${ref.kind} ${ref.id}`
}

function blockedRefReading(
  db: DatabaseSync,
  agentHome: string | undefined,
  ref: BlockedRef,
  now: number,
): string {
  if (ref.kind === "job") {
    if (agentHome === undefined) return BLOCKED_REF_UNKNOWN
    const reading = readJobRef(agentHome, ref.id)
    return reading.outcome === "missing" ? BLOCKED_REF_MISSING : reading.detail
  }
  const detail = resolveRef(db, ref, now).detail
  return detail === "missing" ? BLOCKED_REF_MISSING : detail
}

function blockedTicketWhy(input: {
  db: DatabaseSync
  agentHome: string | undefined
  state: FocusState
  refs: BlockedRef[]
  why: string | undefined
  existingWhy: string | undefined
  now: Date
}): string | null {
  const merged = mergeFocusField(input.why, input.existingWhy)
  if (input.state !== "blocked" || merged !== null) return merged
  const source: RefContext =
    input.agentHome === undefined ? { db: input.db } : { db: input.db, agentHome: input.agentHome }
  return blockedWhyNote(source, input.refs, input.now.getTime())
}

export interface BlockedEvaluation {
  ready: boolean
  blockedBy: ResolvedRef[]
}

export interface RefContext {
  db: DatabaseSync
  agentHome?: string
}

export type RefSource = DatabaseSync | RefContext

export const MAX_FOCUS_CYCLE_DEPTH = 64

export const EVIDENCE_JOB_ID = /^\d{8}T\d{6}Z-[0-9a-f]{6}$/

export const EVIDENCE_PROPOSAL_ID = /^\d{8}-\d{6}$/

export type EvidenceRefKind = "job" | "proposal"

export interface EvidenceRef {
  kind: EvidenceRefKind
  id: string
}

export type FocusEvidence = string | EvidenceRef

export interface FocusItem {
  id: string
  text: string
  state: FocusState
  updatedAt: string
  evidence?: FocusEvidence[]

  parent?: string

  parentProposalId?: string

  seq?: number

  source?: string
  accept?: string
  why?: string
  reason?: string

  blockedBy?: BlockedRef[]

  dispatchKind?: FocusDispatchKind

  kind?: FocusKind

  schedule?: string

  repo?: string
  attempts?: number
}

export interface ListFocusOptions {
  includeDone?: boolean
  states?: readonly FocusState[]
  limit?: number | "all"
}

export interface ListFocusForPromptOptions {
  limit?: number
  now?: Date
}

export interface UpsertFocusInput {
  id?: string
  text?: string
  state?: string
  evidence?: FocusEvidence[]
  accept?: string
  why?: string
  reason?: string

  parent?: string

  parentProposalId?: string

  blockedBy?: BlockedRef[]

  clearBlockedBy?: boolean

  clearWhy?: boolean

  source?: string
  seq?: number

  dispatchKind?: string

  kind?: string

  schedule?: string

  clearSchedule?: boolean

  repo?: string

  agentHome?: string

  now?: Date
}

export const DISPATCH_TICKET_SOURCES = ["chat", "self-edit", "backfill"] as const
export type DispatchTicketSource = (typeof DISPATCH_TICKET_SOURCES)[number]

export const TICKET_TEXT_MAX = 200

export const TICKET_UNSTARTED_WHY = "派单没起来，没有 worker 接这张票"

export function ticketText(task: string): string {
  const line = task.split("\n").map((part) => part.trim()).find((part) => part !== "") ?? ""
  return line.length > TICKET_TEXT_MAX ? line.slice(0, TICKET_TEXT_MAX) : line
}

export function backfillTicketId(jobId: string): string {
  return `foc-backfill-${jobId}`
}

export function mergeTicketEvidence(
  existing: FocusEvidence[] | undefined,
  incoming: FocusEvidence[],
): FocusEvidence[] {
  const out: FocusEvidence[] = []
  for (const entry of [...(existing ?? []), ...incoming]) {
    if (out.some((seen) => evidenceKey(seen) === evidenceKey(entry))) continue
    out.push(entry)
  }
  return out
}

function refKey(ref: BlockedRef): string {
  if (ref.kind === "user") return `user:${ref.id ?? ref.note}`
  if (ref.kind === "signal") return `signal:${ref.name}`
  if (ref.kind === "condition") return `condition:${ref.check}:${ref.target}:${ref.expect ?? ""}`
  return `${ref.kind}:${ref.id}`
}

function mergeTicketRefs(existing: BlockedRef[] | undefined, incoming: BlockedRef[]): BlockedRef[] {
  const out: BlockedRef[] = []
  for (const ref of [...(existing ?? []), ...incoming]) {
    const key = refKey(ref)
    if (out.some((seen) => refKey(seen) === key)) continue
    out.push(ref)
  }
  return out
}

export interface OpenTicketInput {
  task: string
  source: DispatchTicketSource
  id?: string
  now?: Date
}

export function openDispatchTicket(db: DatabaseSync, input: OpenTicketInput): FocusItem {
  const text = ticketText(input.task)
  const now = input.now ?? new Date()
  return upsertFocus(db, {
    id: input.id ?? newFocusId(now),
    text: text === "" ? "派单" : text,
    state: "doing",
    source: input.source,
    now,
  })
}

export interface AttachTicketInput {
  focusId: string
  jobId: string
}

export function attachTicketJob(db: DatabaseSync, input: AttachTicketInput): FocusItem | undefined {
  const item = getFocus(db, input.focusId)
  if (item === undefined) return undefined
  if (item.state !== "doing") return item
  return upsertFocus(db, {
    id: item.id,
    evidence: mergeTicketEvidence(item.evidence, [{ kind: "job", id: input.jobId }]),
    blockedBy: mergeTicketRefs(item.blockedBy, [{ kind: "job", id: input.jobId }]),
  })
}

export interface ClaimTicketInput {
  focusId: string
  now?: Date
}

export function claimTicketForDispatch(db: DatabaseSync, input: ClaimTicketInput): FocusItem | undefined {
  const item = getFocus(db, input.focusId)
  if (item === undefined) return undefined
  if (item.state === "done" || item.state === "dropped" || item.state === "doing") return item
  return upsertFocus(db, {
    id: item.id,
    state: "doing",
    ...(input.now === undefined ? {} : { now: input.now }),
  })
}

export function releaseTicketClaim(
  db: DatabaseSync,
  input: { focusId: string; previous: string },
): FocusItem | undefined {
  const item = getFocus(db, input.focusId)
  if (item === undefined) return undefined
  if (item.state !== "doing") return item
  return upsertFocus(db, { id: item.id, state: input.previous })
}

export interface TicketExit {
  focusId: string
  jobId: string
  state: JobState
  code?: number | null
  signal?: string | null
  summary?: string
  hasOutput?: boolean
  now?: Date
}

export interface TicketOutcome {
  state: "done" | "blocked"
  detail: string
  why: string
}

export function ticketOutcome(input: TicketExit): TicketOutcome | undefined {
  if (input.state === "running" || input.state === "queued") return undefined
  if (input.state === "exited") {
    const code = typeof input.code === "number" ? input.code : null
    if (code === 0) return { state: "done", detail: "exit=0", why: "" }
    if (code === null && input.hasOutput === true) {
      return { state: "done", detail: EXITED_WITHOUT_CODE_DETAIL, why: "" }
    }
    return {
      state: "blocked",
      detail: code === null ? "exit=?" : `exit=${code}`,
      why: `worker ${input.jobId} 失败：exit=${code === null ? "?" : code}`,
    }
  }
  if (input.state === "killed") {
    const signal = typeof input.signal === "string" && input.signal !== "" ? input.signal : "?"
    return {
      state: "blocked",
      detail: `killed signal=${signal}`,
      why: `worker ${input.jobId} 被终止：signal=${signal}`,
    }
  }
  if (input.state === "lost") {
    return { state: "blocked", detail: "lost", why: `worker ${input.jobId} 丢了：进程没了，没有退出码` }
  }
  return {
    state: "blocked",
    detail: "failed",
    why: `worker ${input.jobId} 失败：${input.state}`,
  }
}

export function closeTicketUnstarted(
  db: DatabaseSync,
  input: { focusId: string; why?: string; now?: Date },
): FocusItem | undefined {
  const item = getFocus(db, input.focusId)
  if (item === undefined) return undefined
  if (item.state !== "doing") return undefined
  const why = input.why ?? TICKET_UNSTARTED_WHY
  return upsertFocus(db, {
    id: item.id,
    state: "blocked",
    why: item.why === undefined || item.why.includes(why) ? why : `${why}；${item.why}`,
    ...(input.now === undefined ? {} : { now: input.now }),
  })
}

export function settleDispatchTicket(db: DatabaseSync, input: TicketExit): FocusItem | undefined {
  const item = getFocus(db, input.focusId)
  if (item === undefined) return undefined
  if (item.state !== "doing") return undefined
  const outcome = ticketOutcome(input)
  if (outcome === undefined || (outcome.state === "blocked" && hasAppliedEvidence(item))) return undefined
  const evidence = mergeTicketEvidence(item.evidence, [
    { kind: "job", id: input.jobId },
    ...(outcome.detail === "" ? [] : [outcome.detail]),
    ...(input.summary === undefined || input.summary.trim() === "" ? [] : [input.summary.trim()]),
  ])
  const why =
    outcome.state === "done" ? undefined : item.why === undefined || item.why.includes(outcome.why) ? outcome.why : `${outcome.why}；${item.why}`
  return transitionFocus(db, {
    id: item.id,
    state: outcome.state,
    evidence,
    ...(why === undefined ? {} : { why }),
    now: input.now ?? new Date(),
    system: true,
    systemReason: `dispatch ticket settled by job ${input.jobId}`,
  })
}

export function settleTicketIfExited(
  db: DatabaseSync,
  input: { agentHome: string; focusId: string; jobId: string; now?: Date },
): FocusItem | undefined {
  const meta = readJobMeta(input.agentHome, input.jobId)
  if (meta === undefined) return undefined
  if (typeof meta.exitedAt !== "string" || meta.exitedAt === "") return undefined
  return settleDispatchTicket(db, {
    focusId: input.focusId,
    jobId: input.jobId,
    state: deriveState(meta),
    code: meta.code ?? null,
    signal: meta.signal ?? null,
    hasOutput: hasJobOutput(input.agentHome, input.jobId),
    ...(input.now === undefined ? {} : { now: input.now }),
  })
}

export interface BackfillJob {
  id: string
  task: string
  state: JobState
  focusId?: string
}

export interface BackfillResult {
  id: string
  jobId: string
}

export function backfillDispatchTickets(input: {
  db: DatabaseSync
  agentHome: string
  jobs: BackfillJob[]
  now?: Date
}): BackfillResult[] {
  const { db, agentHome } = input
  const done: BackfillResult[] = []
  for (const job of input.jobs) {
    if (job.state !== "running") continue
    const declared = typeof job.focusId === "string" ? job.focusId.trim() : ""
    if (declared !== "" && getFocus(db, declared) !== undefined) continue
    const id = backfillTicketId(job.id)
    if (getFocus(db, id) !== undefined) continue
    const ticket = openDispatchTicket(db, {
      task: job.task,
      source: "backfill",
      id,
      ...(input.now === undefined ? {} : { now: input.now }),
    })
    attachTicketJob(db, { focusId: ticket.id, jobId: job.id })
    updateJobMeta(agentHome, job.id, { focusId: ticket.id })
    done.push({ id: ticket.id, jobId: job.id })
  }
  return done
}

export function isFocusState(value: unknown): value is FocusState {
  return typeof value === "string" && (FOCUS_STATES as readonly string[]).includes(value)
}

export function isTerminalFocusState(value: unknown): value is TerminalFocusState {
  return typeof value === "string" && (TERMINAL_FOCUS_STATES as readonly string[]).includes(value)
}

export function isSettledFocusState(value: unknown): value is SettledFocusState {
  return typeof value === "string" && (SETTLED_FOCUS_STATES as readonly string[]).includes(value)
}

export function isSchedulableFocusState(state: FocusState): boolean {
  return (SCHEDULABLE_FOCUS_STATES as readonly string[]).includes(state)
}

export function isPumpableFocusState(state: FocusState): boolean {
  return (PUMPABLE_FOCUS_STATES as readonly string[]).includes(state)
}

export function isAgentOwnedFocusState(state: FocusState): boolean {
  return (AGENT_OWNED_FOCUS_STATES as readonly string[]).includes(state)
}

export function normalizeFocusText(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[\s.。!！,，;；:：、]+$/u, "")
    .trim()
}

export function newFocusId(now: Date = new Date()): string {
  const stamp = Math.max(0, now.getTime()).toString(36)
  const random = Math.floor(Math.random() * 36 ** 4)
    .toString(36)
    .padStart(4, "0")
  return `foc-${stamp}-${random}`
}

export function isStale(item: FocusItem, now: Date = new Date()): boolean {
  if (item.state !== "open" && item.state !== "doing" && item.state !== "blocked") return false
  const updated = Date.parse(item.updatedAt)
  if (!Number.isFinite(updated)) return false
  return now.getTime() - updated > STALE_MS
}

export function listFocus(db: DatabaseSync, opts: ListFocusOptions = {}): FocusItem[] {
  const includeDone = opts.includeDone === true || opts.states !== undefined
  const limit = opts.limit === "all" ? undefined : clampLimit(opts.limit)
  const rows = timed("focus.list", () =>
    includeDone ? db.prepare("SELECT * FROM focus").all() : db.prepare(UNSETTLED_FOCUS_SQL).all(),
  ) as unknown[]
  return rows
    .map(mapRow)
    .filter((item) => opts.states === undefined || opts.states.includes(item.state))
    .sort(compareFocusRows)
    .slice(0, limit)
}

export function listSchedulableFocus(db: DatabaseSync): FocusItem[] {
  const rows = timed("focus.schedulable", () => db.prepare(UNSETTLED_FOCUS_SQL).all()) as unknown[]
  return rows.map(mapRow).sort(compareFocusRows)
}

function compareFocusRows(a: FocusItem, b: FocusItem): number {
  return FOCUS_ORDER[a.state] - FOCUS_ORDER[b.state] || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)
}

function unsettledFocus(db: DatabaseSync): FocusItem[] {
  return (db.prepare(UNSETTLED_FOCUS_SQL).all() as unknown[]).map(mapRow)
}

export function getFocus(db: DatabaseSync, id: string): FocusItem | undefined {
  const row = db.prepare("SELECT * FROM focus WHERE id = ?").get(id)
  return row === undefined ? undefined : mapRow(row)
}

export function focusChildren(db: DatabaseSync): Map<string, string[]> {
  const rows = timed("focus.children", () =>
    db.prepare("SELECT id, parent FROM focus WHERE parent IS NOT NULL AND parent <> ''").all(),
  ) as unknown[]
  const index = new Map<string, string[]>()
  for (const raw of rows) {
    const row = isRecord(raw) ? raw : {}
    const id = cleanFocusField(row.id)
    const parent = cleanFocusField(row.parent)
    if (id === undefined || parent === undefined) continue
    const bucket = index.get(parent)
    if (bucket === undefined) index.set(parent, [id])
    else bucket.push(id)
  }
  for (const bucket of index.values()) bucket.sort()
  return index
}

export function openFocusCount(db: DatabaseSync): number {
  const row = db
    .prepare("SELECT count(*) AS n FROM focus WHERE state IS NULL OR (state <> 'done' AND state <> 'dropped')")
    .get()
  const value = row?.n
  return typeof value === "bigint" ? Number(value) : typeof value === "number" ? value : 0
}

export interface GoalChildProgress {
  total: number
  done: number
  dropped: number
  active: number
}

export function goalChildStates(db: DatabaseSync, goalId: string): FocusState[] {
  const rows = db
    .prepare("SELECT state FROM focus WHERE parent = ? ORDER BY id")
    .all(goalId) as unknown[]
  return rows.map((raw) => {
    const row = isRecord(raw) ? raw : {}
    return isFocusState(row.state) ? row.state : DEFAULT_FOCUS_STATE
  })
}

export function goalChildProgress(db: DatabaseSync, goalId: string): GoalChildProgress {
  const states = goalChildStates(db, goalId)
  let done = 0
  let dropped = 0
  for (const state of states) {
    if (state === "done") done += 1
    else if (state === "dropped") dropped += 1
  }
  return { total: states.length, done, dropped, active: Math.max(0, states.length - done - dropped) }
}

export function resolveRef(source: RefSource, ref: BlockedRef, now: number = Date.now()): ResolvedRef {
  const { db, agentHome } = refSource(source)
  if (ref.kind === "focus") {
    const target = getFocus(db, ref.id)
    if (target === undefined) return { kind: ref.kind, id: ref.id, met: false, detail: "missing" }
    return {
      kind: ref.kind,
      id: ref.id,
      met: isTerminalFocusState(target.state),
      detail: `state=${target.state}`,
    }
  }
  if (ref.kind === "job") {
    if (agentHome === undefined) return { kind: ref.kind, id: ref.id, met: false, detail: "missing" }
    const reading = readJobRef(agentHome, ref.id)
    return {
      kind: ref.kind,
      id: ref.id,
      met: reading.outcome === "succeeded",
      detail: reading.detail,
    }
  }
  if (ref.kind === "proposal") {
    const proposal = getProposal(db, ref.id)
    if (proposal === undefined) return { kind: ref.kind, id: ref.id, met: false, detail: "missing" }
    const met = proposal.status === "applied" || proposal.status === "discarded"
    return { kind: ref.kind, id: ref.id, met, detail: `status=${proposal.status}` }
  }
  if (ref.kind === "user") {
    if (ref.id === undefined) return { kind: ref.kind, id: ref.note, met: false, detail: ref.note }
    const answered = questionAnswered(db, ref.id)
    return { kind: ref.kind, id: ref.id, met: answered, detail: answered ? ANSWERED_DETAIL : ref.note }
  }
  if (ref.kind === "condition") {
    const cached = readConditionState(db, conditionKey(ref))
    return {
      kind: ref.kind,
      id: ref.target,
      met: cached?.met === true,
      detail: cached?.detail ?? CONDITION_UNCHECKED,
    }
  }
  const at = Date.parse(ref.until)
  if (!Number.isFinite(at)) return { kind: ref.kind, id: ref.name, met: false, detail: "invalid-until" }
  if (now >= at) return { kind: ref.kind, id: ref.name, met: true, detail: "due" }
  return { kind: ref.kind, id: ref.name, met: false, detail: `in ${at - now}ms` }
}

export function readJobRef(agentHome: string, id: string): JobRefReading {
  const meta = readJobMeta(agentHome, id)
  if (meta === undefined) return { outcome: "missing", detail: "missing", code: null }
  const state = deriveState(meta)
  const exited = typeof meta.exitedAt === "string" && meta.exitedAt !== ""
  if (!exited) {
    if (state === "running") return { outcome: "running", detail: "running", code: null }
    if (state === "queued") return { outcome: "queued", detail: "queued", code: null }
    return { outcome: "lost", detail: state, code: null }
  }
  const code = typeof meta.code === "number" ? meta.code : null
  const signal = typeof meta.signal === "string" && meta.signal !== "" ? meta.signal : undefined
  if (signal !== undefined) return { outcome: "killed", detail: `signal=${signal}`, code }
  if (code === 0) return { outcome: "succeeded", detail: "exit=0", code }
  if (code !== null) return { outcome: "failed", detail: `exit=${code}`, code }
  if (state === "exited" && hasJobOutput(agentHome, id)) {
    return { outcome: "succeeded", detail: EXITED_WITHOUT_CODE_DETAIL, code }
  }
  if (meta.orphaned === true) return { outcome: "orphaned", detail: "orphaned", code }
  return { outcome: "failed", detail: "exit=?", code }
}

export function settleDeadDependencies(source: RefSource, now: Date = new Date()): DeadDependencySettlement[] {
  const { db, agentHome } = refSource(source)
  if (agentHome === undefined) return []
  const settled: DeadDependencySettlement[] = []
  for (const item of unsettledFocus(db)) {
    if (isTerminalFocusState(item.state)) continue
    const declared = item.blockedBy ?? []
    if (declared.length === 0) continue
    const dead: ResolvedRef[] = []
    const remaining: BlockedRef[] = []
    for (const ref of declared) {
      if (ref.kind !== "job") {
        remaining.push(ref)
        continue
      }
      const reading = readJobRef(agentHome, ref.id)
      if (reading.outcome === "succeeded" || jobRefPending(reading.outcome)) {
        remaining.push(ref)
        continue
      }
      dead.push({ kind: "job", id: ref.id, met: false, detail: reading.detail })
    }
    if (dead.length === 0) continue
    const note = deadDependencyNote(dead)
    const why = item.why === undefined || item.why.includes(note) ? note : `${note}；${item.why}`
    const evidence = mergeTicketEvidence(
      item.evidence,
      dead.map((ref) => ({ kind: "job" as const, id: ref.id })),
    )
    transitionFocus(db, {
      id: item.id,
      state: "blocked",
      why,
      blockedBy: remaining,
      evidence,
      now,
      system: true,
      systemReason: `dead job dependencies: ${dead.map((ref) => ref.id).join(", ")}`,
    })
    settled.push({ id: item.id, state: "blocked", refs: dead, remaining })
  }
  return settled
}

export const TICKET_RECONCILE_RULES = ["exited", "dependencies-met", "why-filled", "goal-settled", "schedule-rearm"] as const
export type TicketReconcileRule = (typeof TICKET_RECONCILE_RULES)[number]

export interface TicketReconcileChange {
  id: string
  rule: TicketReconcileRule
  from: FocusState
  to: FocusState
}

export interface TicketReconcileResult {
  changed: TicketReconcileChange[]
  whyFilled: number
}

export interface TicketReconcileInput {
  db: DatabaseSync
  agentHome: string
  now?: Date
}

const RECONCILE_PASSES = 2

export function openQuestionTicket(db: DatabaseSync, question: Question, now: Date = new Date()): FocusItem | undefined {
  try {
    return upsertFocus(db, {
      text: questionFocusText(question.text),
      kind: "decision",
      accept: QUESTION_FOCUS_ACCEPT,
      state: "blocked",
      blockedBy: [{ kind: "user", id: question.id, note: questionNote(question) }],
      source: "agent",
      now,
    })
  } catch {
    return undefined
  }
}

function questionFocusText(text: string): string {
  const oneLine = oneLineText(text)
  return oneLine.length <= QUESTION_FOCUS_TEXT_MAX ? oneLine : `${oneLine.slice(0, QUESTION_FOCUS_TEXT_MAX - 1)}…`
}

export function adoptOrphanQuestionFocus(db: DatabaseSync, now: Date = new Date()): string[] {
  const adopted: string[] = []
  for (const question of openQuestions(db)) {
    const focus = question.focusId === undefined ? undefined : getFocus(db, question.focusId)
    if (focus !== undefined && !isSettledFocusState(focus.state)) continue
    const opened = openQuestionTicket(db, question, now)
    if (opened === undefined) continue
    setQuestionFocus(db, question.id, opened.id)
    adopted.push(opened.id)
  }
  return adopted
}

export function reconcileTickets(input: TicketReconcileInput): TicketReconcileResult {
  const { db, agentHome } = input
  const now = input.now ?? new Date()
  adoptOrphanQuestionFocus(db, now)
  const source: RefContext = { db, agentHome }
  const changed: TicketReconcileChange[] = []
  let whyFilled = 0
  for (let pass = 0; pass < RECONCILE_PASSES; pass += 1) {
    let touched = 0
    for (const item of unsettledFocus(db)) {
      if (item.state === "doing") {
        const settled = reconcileExitedTicket(db, agentHome, item, now)
        if (settled !== undefined) {
          touched += 1
          changed.push(settled)
        }
        continue
      }
      if (item.state !== "blocked") continue
      const refs = item.blockedBy ?? []
      const resolved = refs.map((ref) => resolveRef(source, ref, now.getTime()))
      const jobs = refs.flatMap((ref) => (ref.kind === "job" ? [readJobRef(agentHome, ref.id)] : []))
      const target = blockedTicketTarget({ refs, resolved, jobs, kind: item.kind })
      if (target === "done") {
        const succeeded = jobs.filter((reading) => reading.outcome === "succeeded")
        const evidence = mergeTicketEvidence(item.evidence, [
          ...refs.filter((ref) => ref.kind === "job").map((ref) => ({ kind: "job" as const, id: ref.id })),
          ...succeeded.map(() => "exit=0"),
        ])
        if (writeReconciledTicket(db, item, { state: "done", why: null, evidence }, now)) {
          touched += 1
          changed.push({ id: item.id, rule: "dependencies-met", from: item.state, to: "done" })
        }
        continue
      }
      if (target === "open") {
        const evidence = mergeTicketEvidence(item.evidence, ["dependencies met"])
        if (writeReconciledTicket(db, item, { state: "open", why: null, evidence }, now)) {
          touched += 1
          changed.push({ id: item.id, rule: "dependencies-met", from: item.state, to: "open" })
        }
        continue
      }
      if (cleanFocusField(item.why) !== undefined) continue
      const note = blockedWhyNote(source, refs, now.getTime())
      if (writeReconciledTicket(db, item, { state: "blocked", why: note, evidence: item.evidence ?? [] }, now)) {
        whyFilled += 1
        touched += 1
        changed.push({ id: item.id, rule: "why-filled", from: "blocked", to: "blocked" })
      }
    }
    changed.push(...rearmScheduledFocus(db, now))
    const goals = settleGoalFocus(db, now)
    changed.push(...goals)
    if (touched === 0 && goals.length === 0) break
  }
  return { changed, whyFilled }
}

function rearmScheduledFocus(db: DatabaseSync, now: Date): TicketReconcileChange[] {
  const rows = db
    .prepare("SELECT * FROM focus WHERE state = 'done' AND schedule IS NOT NULL AND trim(schedule) <> ''")
    .all() as unknown[]
  const changes: TicketReconcileChange[] = []
  for (const raw of rows) {
    const item = mapRow(raw)
    const schedule = item.schedule
    if (schedule === undefined) continue
    const nextRunAt = nextScheduleAt(schedule, now.getTime())
    if (nextRunAt === undefined) continue
    const until = new Date(nextRunAt).toISOString()
    transitionFocus(db, {
      id: item.id,
      state: "blocked",
      why: `定时重臂：下次 ${until}`,
      blockedBy: [{ kind: "signal", name: SCHEDULE_SIGNAL_NAME, until }],
      system: true,
      systemReason: SCHEDULE_REARM_REASON,
      now,
    })
    changes.push({ id: item.id, rule: "schedule-rearm", from: "done", to: "blocked" })
  }
  return changes
}

function settleGoalFocus(db: DatabaseSync, now: Date): TicketReconcileChange[] {
  const rows = db
    .prepare(
      "SELECT * FROM focus WHERE kind = 'goal' AND (state IS NULL OR (state <> 'done' AND state <> 'dropped' AND state <> 'review'))",
    )
    .all() as unknown[]
  const changes: TicketReconcileChange[] = []
  for (const raw of rows) {
    const goal = mapRow(raw)
    const states = goalChildStates(db, goal.id)
    if (states.length === 0) continue
    if (!states.every((state) => isSettledFocusState(state))) continue
    const done = states.filter((state) => state === "done").length
    if (done > 0) {
      transitionFocus(db, {
        id: goal.id,
        state: "review",
        evidence: [`children ${done}/${states.length} done`],
        system: true,
        systemReason: GOAL_SETTLED_REASON,
        now,
      })
      changes.push({ id: goal.id, rule: "goal-settled", from: goal.state, to: "review" })
      continue
    }
    const alreadyParked =
      goal.state === "blocked" &&
      (goal.blockedBy ?? []).some((ref) => ref.kind === "user" && ref.note === GOAL_CHILD_DROPPED_NOTE)
    if (alreadyParked) continue
    transitionFocus(db, {
      id: goal.id,
      state: "blocked",
      why: GOAL_CHILD_DROPPED_WHY,
      blockedBy: [{ kind: "user", note: GOAL_CHILD_DROPPED_NOTE }],
      system: true,
      systemReason: GOAL_SETTLED_REASON,
      now,
    })
    changes.push({ id: goal.id, rule: "goal-settled", from: goal.state, to: "blocked" })
  }
  return changes
}

function reconcileExitedTicket(
  db: DatabaseSync,
  agentHome: string,
  item: FocusItem,
  now: Date,
): TicketReconcileChange | undefined {
  const jobs = (item.blockedBy ?? []).flatMap((ref) =>
    ref.kind === "job" ? [{ id: ref.id, reading: readJobRef(agentHome, ref.id) }] : [],
  )
  if (jobs.length === 0) return undefined
  if (jobs.some((job) => job.reading.outcome === "missing" || jobRefPending(job.reading.outcome))) {
    return undefined
  }
  const target = jobs.find((job) => job.reading.outcome !== "succeeded") ?? jobs[0]
  const settled = settleTicketIfExited(db, { agentHome, focusId: item.id, jobId: target.id, now })
  if (settled === undefined) return undefined
  return { id: item.id, rule: "exited", from: item.state, to: settled.state }
}

function writeReconciledTicket(
  db: DatabaseSync,
  item: FocusItem,
  next: { state: FocusState; why: string | null; evidence: FocusEvidence[] },
  now: Date,
): boolean {
  const evidence = evidenceJson(next.evidence)
  const blockedBy = blockedByJson(next.state === "done" ? [] : item.blockedBy ?? [])
  const why = cleanFocusField(item.why) ?? null
  if (
    item.state === next.state &&
    why === next.why &&
    evidenceJson(item.evidence ?? []) === evidence &&
    blockedByJson(item.blockedBy ?? []) === blockedBy
  ) {
    return false
  }
  transitionFocus(db, {
    id: item.id,
    state: next.state,
    evidence: next.evidence,
    ...(next.state === "blocked" && next.why !== null ? { why: next.why } : {}),
    ...(next.state === "open" ? { clearWhy: true } : {}),
    now,
    system: true,
    systemReason: `ticket reconciled to ${next.state}`,
  })
  return true
}

export function evaluateBlocked(item: FocusItem, refs: ResolvedRef[]): BlockedEvaluation {
  const declared = item.blockedBy ?? []
  const short = declared.length > refs.length
  return { ready: !short && refs.every((ref) => ref.met), blockedBy: refs }
}

export function resolveBlocked(source: RefSource, item: FocusItem, now: number = Date.now()): BlockedEvaluation {
  const refs = (item.blockedBy ?? []).map((ref) => resolveRef(source, ref, now))
  return evaluateBlocked(item, refs)
}

export function focusCycle(db: DatabaseSync, id: string, refs: BlockedRef[]): string | undefined {
  for (const ref of refs) {
    if (ref.kind !== "focus") continue
    const chain = cycleChain(db, id, ref.id, [id])
    if (chain !== undefined) return chain.join(" -> ")
  }
  return undefined
}

export function normalizeBlockedRefs(value: unknown): BlockedRef[] {
  if (!Array.isArray(value)) return []
  const out: BlockedRef[] = []
  for (const entry of value) {
    const ref = toBlockedRef(entry)
    if (ref === undefined) continue
    if (out.some((seen) => blockedRefKey(seen) === blockedRefKey(ref))) continue
    out.push(ref)
  }
  return out
}

function refSource(source: RefSource): { db: DatabaseSync; agentHome: string | undefined } {
  if ("db" in source) return { db: source.db, agentHome: source.agentHome }
  return { db: source, agentHome: undefined }
}

function cycleChain(
  db: DatabaseSync,
  start: string,
  node: string,
  path: string[],
): string[] | undefined {
  if (node === start) return [...path, node]
  if (path.includes(node) || path.length > MAX_FOCUS_CYCLE_DEPTH) return undefined
  const target = getFocus(db, node)
  if (target === undefined) return undefined
  for (const ref of target.blockedBy ?? []) {
    if (ref.kind !== "focus") continue
    const chain = cycleChain(db, start, ref.id, [...path, node])
    if (chain !== undefined) return chain
  }
  return undefined
}

function assertNoFocusCycle(db: DatabaseSync, id: string, refs: BlockedRef[]): void {
  const chain = focusCycle(db, id, refs)
  if (chain !== undefined) throw new FocusError("cycle", `focus cycle: ${chain}`, "blocked_by")
}

function parentChain(db: DatabaseSync, start: string, node: string, path: string[]): string[] | undefined {
  if (node === start) return [...path, node]
  if (path.includes(node) || path.length > MAX_FOCUS_CYCLE_DEPTH) return undefined
  const target = getFocus(db, node)
  if (target === undefined) return undefined
  const next = target.parent
  return next === undefined ? undefined : parentChain(db, start, next, [...path, node])
}

function assertFocusParent(db: DatabaseSync, id: string, parent: string | undefined): void {
  if (parent === undefined) return
  if (parent === id) throw new FocusError("cycle", `focus cycle: ${id} -> ${parent}`, "parent")
  if (getFocus(db, parent) === undefined) {
    throw new FocusError("unknown-parent", `parent focus ${parent} does not exist`, "parent")
  }
  const chain = parentChain(db, id, parent, [id])
  if (chain !== undefined) throw new FocusError("cycle", `focus cycle: ${chain.join(" -> ")}`, "parent")
}

function toBlockedRef(value: unknown): BlockedRef | undefined {
  if (!isRecord(value)) return undefined
  if (value.kind === "focus" || value.kind === "job" || value.kind === "proposal") {
    const id = cleanFocusField(value.id)
    return id === undefined ? undefined : { kind: value.kind, id }
  }
  if (value.kind === "user") {
    const note = cleanFocusField(value.note)
    const id = cleanFocusField(value.id)
    if (note === undefined && id === undefined) return undefined
    return { kind: "user", note: note ?? String(id), ...(id === undefined ? {} : { id }) }
  }
  if (value.kind === "signal") {
    const name = cleanFocusField(value.name)
    const until = cleanFocusField(value.until)
    return name === undefined || until === undefined ? undefined : { kind: "signal", name, until }
  }
  if (value.kind === "condition") {
    if (!isConditionCheck(value.check)) return undefined
    const target = cleanFocusField(value.target)
    if (target === undefined) return undefined
    const expect = cleanFocusField(value.expect)
    return { kind: "condition", id: target, check: value.check, target, ...(expect === undefined ? {} : { expect }) }
  }
  return undefined
}

function blockedRefKey(ref: BlockedRef): string {
  if (ref.kind === "user") return `user:${ref.id ?? ref.note}`
  if (ref.kind === "signal") return `signal:${ref.name}:${ref.until}`
  if (ref.kind === "condition") return `condition:${ref.check}:${ref.target}:${ref.expect ?? ""}`
  return `${ref.kind}:${ref.id}`
}

export function upsertFocus(db: DatabaseSync, input: UpsertFocusInput): FocusItem {
  const now = input.now ?? new Date()
  const stamp = now.toISOString()
  const text = input.text === undefined ? undefined : input.text.trim().slice(0, MAX_FOCUS_TEXT)
  const state = isFocusState(input.state) ? input.state : undefined
  const id = typeof input.id === "string" && input.id.trim() !== "" ? input.id.trim() : undefined
  const evidence = input.evidence === undefined ? undefined : normalizeEvidence(input.evidence)
  const parent = cleanFocusField(input.parent)
  const accept = cleanFocusField(input.accept)
  const clearWhy = input.clearWhy === true
  const why = clearWhy ? undefined : cleanFocusField(input.why)
  const reason = cleanFocusField(input.reason)
  const clearBlockedBy = input.clearBlockedBy === true
  if ((clearBlockedBy || clearWhy) && (evidence === undefined || evidence.length === 0)) {
    throw new FocusError("missing-field", "clear_blocked_by and clear_why require evidence", "evidence")
  }
  const blockedBy = clearBlockedBy
    ? []
    : input.blockedBy === undefined
      ? undefined
      : normalizeBlockedRefs(input.blockedBy)
  const reuseTwin = (twin: FocusItem, focusText: string): FocusItem =>
    reuseFocus(db, twin, {
      text: focusText,
      state,
      stamp,
      evidence,
      parent,
      accept,
      why,
      reason,
      blockedBy,
      clearBlockedBy,
      clearWhy,
      input,
    })
  const openRow = (rowId: string, focusText: string): FocusItem => {
    const landing = state ?? DEFAULT_FOCUS_STATE
    const freshRefs = landing === "done" ? [] : blockedBy ?? []
    assertNoFocusCycle(db, rowId, freshRefs)
    assertFocusParent(db, rowId, parent)
    const rowWhy = blockedTicketWhy({
      db,
      agentHome: input.agentHome,
      state: landing,
      refs: freshRefs,
      why: landing === "done" ? undefined : why,
      existingWhy: undefined,
      now,
    })
    insertFocusRow(db, {
      id: rowId,
      text: focusText,
      state: landing,
      stamp,
      source: input.source ?? "agent",
      seq: input.seq ?? null,
      evidence: evidenceJson(evidence ?? []),
      accept: accept ?? null,
      why: rowWhy,
      reason: reason ?? null,
      blockedBy: blockedByJson(freshRefs),
      parent: parent ?? null,
      dispatchKind: inputDispatchKind(input),
      repo: cleanFocusField(input.repo) ?? null,
      parentProposalId: cleanFocusField(input.parentProposalId) ?? null,
      kind: inputKind(input),
      schedule: scheduleText(input.schedule, input.clearSchedule === true),
    })
    return getFocus(db, rowId) as FocusItem
  }

  if (id !== undefined) {
    const existing = getFocus(db, id)
    if (existing !== undefined) {
      const landsDone = (state ?? existing.state) === "done"
      const refs = landsDone ? [] : blockedBy ?? existing.blockedBy ?? []
      assertNoFocusCycle(db, id, refs)
      assertFocusParent(db, id, parent)
      const nextEvidence = clearBlockedBy
        ? evidenceJson(mergeTicketEvidence(existing.evidence, evidence ?? []))
        : evidence === undefined
          ? evidenceJson(existing.evidence ?? [])
          : evidenceJson(evidence)
      updateFocusRow(db, {
        id,
        text: text !== undefined && text !== "" ? text : existing.text,
        state: state ?? existing.state,
        stamp,
        source: input.source ?? existing.source ?? "agent",
        seq: input.seq ?? existing.seq ?? null,
        evidence: nextEvidence,
        accept: mergeFocusField(accept, existing.accept),
        why: blockedTicketWhy({
          db,
          agentHome: input.agentHome,
          state: state ?? existing.state,
          refs,
          why: landsDone ? undefined : why,
          existingWhy: landsDone || clearWhy ? undefined : existing.why,
          now,
        }),
        reason: mergeFocusField(reason, existing.reason),
        blockedBy: blockedByJson(refs),
        parent: parent ?? existing.parent ?? null,
        dispatchKind: inputDispatchKind(input),
        repo: cleanFocusField(input.repo) ?? null,
        parentProposalId: cleanFocusField(input.parentProposalId) ?? null,
        kind: inputKind(input),
        schedule: scheduleValue(input),
      })
      return getFocus(db, id) as FocusItem
    }

    if (text === undefined || text === "") throw new Error("focus needs text when the id is new")
    const twin = findFocusTwin(db, text)
    if (twin !== undefined) return reuseTwin(twin, text)
    return openRow(id, text)
  }

  if (text === undefined || text === "") throw new Error("focus needs text or an id")

  const twin = findFocusTwin(db, text)
  if (twin !== undefined) return reuseTwin(twin, text)

  return openRow(newFocusId(now), text)
}

export interface TransitionFocusInput extends UpsertFocusInput {
  system?: boolean
  systemReason?: string
  sync?: FocusSyncOrigin
}

export type BlockedTicketTarget = "done" | "open"

export function blockedTicketTarget(input: {
  refs: BlockedRef[]
  resolved: ResolvedRef[]
  jobs: JobRefReading[]
  kind?: string
}): BlockedTicketTarget | undefined {
  if (input.refs.length === 0) return undefined
  if (input.resolved.length !== input.refs.length) return undefined
  if (!input.resolved.every((ref) => ref.met)) return undefined
  if (input.kind === "decision") return "done"
  return input.jobs.some((job) => job.outcome === "succeeded") ? "done" : "open"
}

export function transitionFocus(db: DatabaseSync, input: TransitionFocusInput): FocusItem {
  const id = typeof input.id === "string" && input.id.trim() !== "" ? input.id.trim() : undefined
  const existing = id === undefined ? undefined : getFocus(db, id)
  const state = isFocusState(input.state) ? input.state : existing?.state ?? DEFAULT_FOCUS_STATE
  const label = id ?? "new"
  const system = input.system === true && cleanFocusField(input.systemReason) !== undefined
  const moving = existing !== undefined && existing.state !== state
  const landing = existing === undefined || moving

  if (landing) {
    const allowed = system
      ? SYSTEM_FOCUS_TRANSITIONS[existing?.state ?? DEFAULT_FOCUS_STATE]
      : allowedMoves(existing?.state ?? DEFAULT_FOCUS_STATE, input.sync)
    if (existing !== undefined && !allowed.includes(state)) {
      throw new FocusError(
        "illegal-transition",
        `cannot move focus ${label} from ${existing.state} to ${state} (allowed: ${allowed.join(", ")})`,
        "state",
      )
    }
  }

  const cleared = input.clearBlockedBy === true
  const decidedEvidence = input.evidence === undefined ? [] : normalizeEvidence(input.evidence)
  const dropsRefs = cleared || (input.blockedBy !== undefined && normalizeBlockedRefs(input.blockedBy).length === 0)
  const keepsRefs = state !== "done" && state !== "dropped"
  const refs = cleared
    ? []
    : input.blockedBy !== undefined
      ? normalizeBlockedRefs(input.blockedBy)
      : existing?.blockedBy ?? []

  if (landing && !system) {
    for (const field of FOCUS_REQUIREMENTS[state]) {
      if (field === "why" && state === "blocked" && refs.length > 0) continue
      if (!hasFocusField(input, existing, field)) {
        throw new FocusError("missing-field", `moving focus ${label} to ${state} requires ${field}`, field)
      }
    }
  }

  if ((cleared || input.clearWhy === true || (dropsRefs && keepsRefs && existing !== undefined)) && decidedEvidence.length === 0) {
    throw new FocusError(
      "missing-field",
      `clearing the blockage on focus ${label} requires evidence`,
      "evidence",
    )
  }

  const unlocking =
    existing !== undefined && !moving && (existing.blockedBy?.length ?? 0) > 0 && (cleared || dropsRefs)
  if (state === "blocked" && !system && !unlocking && refs.length === 0) {
    throw new FocusError("missing-field", `moving focus ${label} to blocked requires blocked_by`, "blocked_by")
  }

  if (existing !== undefined && moving && state === "dropped" && (input.kind ?? existing.kind) === "decision") {
    closeQuestionsForFocus(db, existing.id, "decision ticket dropped")
  }
  return upsertFocus(db, {
    ...input,
    ...(id !== undefined ? { id } : {}),
    state,
    ...(cleared ? { clearBlockedBy: true } : {}),
    ...(input.clearWhy === true ? { clearWhy: true } : {}),
  })
}

export function upsertFocusStrict(
  db: DatabaseSync,
  input: UpsertFocusInput,
  sync?: FocusSyncOrigin,
): FocusItem {
  return transitionFocus(db, { ...input, ...(sync === undefined ? {} : { sync }) })
}

export function noteFocusExhausted(db: DatabaseSync, id: string, why: string): FocusItem | undefined {
  const note = cleanFocusField(why)
  if (note === undefined) return getFocus(db, id)
  db.prepare("UPDATE focus SET why = ? WHERE id = ?").run(note, id)
  return getFocus(db, id)
}

export function clearFocusExhausted(
  db: DatabaseSync,
  id: string,
  stale: (why: string) => boolean,
): FocusItem | undefined {
  const existing = getFocus(db, id)
  if (existing === undefined) return undefined
  if (stale(existing.why ?? "") !== true) return existing
  db.prepare("UPDATE focus SET why = NULL WHERE id = ?").run(id)
  return getFocus(db, id)
}

export function completeFocus(db: DatabaseSync, id: string, now: Date = new Date()): FocusItem | undefined {
  if (getFocus(db, id) === undefined) return undefined
  return transitionFocus(db, {
    id,
    state: "done",
    now,
    system: true,
    systemReason: "the focus was marked done from the panel",
  })
}

export function listFocusForPrompt(db: DatabaseSync, opts: ListFocusForPromptOptions = {}): FocusItem[] {
  const now = opts.now ?? new Date()
  const limit =
    typeof opts.limit === "number" && Number.isFinite(opts.limit)
      ? Math.max(1, Math.trunc(opts.limit))
      : DEFAULT_PROMPT_FOCUS_LIMIT
  const rows = unsettledFocus(db)
  return rows
    .sort(
      (a, b) =>
        Number(isStale(b, now)) - Number(isStale(a, now)) ||
        FOCUS_ORDER[a.state] - FOCUS_ORDER[b.state] ||
        a.updatedAt.localeCompare(b.updatedAt) ||
        a.id.localeCompare(b.id),
    )
    .slice(0, limit)
}

export function formatFocusLine(item: FocusItem, now: Date = new Date()): string {
  const age = focusAgeBucket(focusAgeDays(item.updatedAt, now))
  const head = isStale(item, now) ? `- [stale ${age}d] ${item.state} ${item.id}` : `- [${item.state}] ${item.id}`
  const evidence =
    item.evidence === undefined || item.evidence.length === 0
      ? "no evidence"
      : `evidence: ${item.evidence.map(clipFocusEvidence).join(", ")}`
  return `${head} ${oneLineText(item.text)}（${age}d, ${evidence}）${waitingOnUser(item)}`
}

export function staleFocusLines(db: DatabaseSync, now: Date = new Date()): string[] {
  return listFocusForPrompt(db)
    .filter((item) => item.kind !== "decision" && isStale(item, now))
    .map((item) => formatFocusLine(item, now))
}

function waitingOnUser(item: FocusItem): string {
  if (item.state !== "blocked") return ""
  const ref = (item.blockedBy ?? []).find(
    (entry): entry is Extract<BlockedRef, { kind: "user" }> => entry.kind === "user" && entry.id !== undefined,
  )
  const question = ref === undefined ? "" : oneLineText(ref.note).slice(0, WAITING_QUESTION_MAX)
  return question === "" ? "" : ` 等用户回答：${question}`
}

export function focusPromptBlockWithIds(
  db: DatabaseSync,
  opts: ListFocusForPromptOptions = {},
): { block: string; ids: string[] } {
  const now = opts.now ?? new Date()
  const items = listFocusForPrompt(db, { ...opts, now })
  const block = renderFocusPromptBlock(items.map((item) => formatFocusLine(item, now)))
  return { block, ids: items.map((item) => item.id) }
}

export function focusPromptBlock(db: DatabaseSync, opts: ListFocusForPromptOptions = {}): string {
  return focusPromptBlockWithIds(db, opts).block
}

function oneLineText(text: string): string {
  return text.replace(/\s+/gu, " ").trim()
}

function clipFocusEvidence(value: FocusEvidence): string {
  const text = oneLineText(evidenceText(value))
  return text.length > FOCUS_EVIDENCE_MAX_CHARS ? `${text.slice(0, FOCUS_EVIDENCE_MAX_CHARS)}…` : text
}

function findFocusTwin(db: DatabaseSync, text: string): FocusItem | undefined {
  const wanted = normalizeFocusText(text)
  return unsettledFocus(db)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
    .find((item) => normalizeFocusText(item.text) === wanted)
}

function reuseFocus(
  db: DatabaseSync,
  twin: FocusItem,
  next: {
    text: string
    state: FocusState | undefined
    stamp: string
    evidence: FocusEvidence[] | undefined
    parent: string | undefined
    accept: string | undefined
    why: string | undefined
    reason: string | undefined
    blockedBy: BlockedRef[] | undefined
    clearBlockedBy: boolean
    clearWhy: boolean
    input: UpsertFocusInput
  },
): FocusItem {
  const landing = next.state ?? twin.state
  const refs = landing === "done" ? [] : next.blockedBy ?? twin.blockedBy ?? []
  assertNoFocusCycle(db, twin.id, refs)
  assertFocusParent(db, twin.id, next.parent)
  const evidence = next.clearBlockedBy
    ? evidenceJson(mergeTicketEvidence(twin.evidence, next.evidence ?? []))
    : next.evidence === undefined
      ? evidenceJson(twin.evidence ?? [])
      : evidenceJson(mergeTicketEvidence(twin.evidence, next.evidence))
  updateFocusRow(db, {
    id: twin.id,
    text: next.text,
    state: next.state ?? twin.state,
    stamp: next.stamp,
    source: next.input.source ?? "agent",
    seq: next.input.seq ?? twin.seq ?? null,
    evidence,
    accept: mergeFocusField(next.accept, twin.accept),
    why: blockedTicketWhy({
      db,
      agentHome: next.input.agentHome,
      state: landing,
      refs,
      why: landing === "done" ? undefined : next.why,
      existingWhy: landing === "done" || next.clearWhy ? undefined : twin.why,
      now: new Date(next.stamp),
    }),
    reason: mergeFocusField(next.reason, twin.reason),
    blockedBy: blockedByJson(refs),
    parent: next.parent ?? twin.parent ?? null,
    dispatchKind: inputDispatchKind(next.input),
    repo: cleanFocusField(next.input.repo) ?? null,
    parentProposalId: cleanFocusField(next.input.parentProposalId) ?? null,
    kind: inputKind(next.input),
    schedule: scheduleValue(next.input),
  })
  return getFocus(db, twin.id) as FocusItem
}

interface FocusRowInput {
  id: string
  text: string
  state: FocusState
  stamp: string
  source: string
  seq: number | null
  evidence: string | null
  accept: string | null
  why: string | null
  reason: string | null
  blockedBy: string | null
  parent: string | null
  dispatchKind: string | null
  repo: string | null
  parentProposalId: string | null
  kind: string | null
  schedule: string | null
}

const parentProposalDbs = new WeakSet<DatabaseSync>()

function hasParentProposalColumn(db: DatabaseSync): boolean {
  if (parentProposalDbs.has(db)) return true
  try {
    const columns = db.prepare("PRAGMA table_info(focus)").all() as Array<Record<string, unknown>>
    if (!columns.some((row) => String(row.name ?? "") === "parent_proposal_id")) return false
    parentProposalDbs.add(db)
    return true
  } catch {
    return false
  }
}

function insertFocusRow(db: DatabaseSync, row: FocusRowInput): void {
  const columns = [
    "id",
    "text",
    "state",
    "updated_at",
    "source",
    "seq",
    "evidence",
    "accept",
    "why",
    "reason",
    "blocked_by",
    "parent",
    "dispatch_kind",
    "repo",
    "kind",
    "schedule",
  ]
  const values: Array<string | number | null> = [
    row.id,
    row.text,
    row.state,
    row.stamp,
    row.source,
    row.seq,
    row.evidence,
    row.accept,
    row.why,
    row.reason,
    row.blockedBy,
    row.parent,
    row.dispatchKind,
    row.repo,
    row.kind,
    row.schedule,
  ]
  if (hasParentProposalColumn(db)) {
    columns.push("parent_proposal_id")
    values.push(row.parentProposalId)
  }
  const placeholders = columns.map(() => "?").join(", ")
  db.prepare(`INSERT INTO focus(${columns.join(", ")}) VALUES (${placeholders})`).run(...values)
}

function updateFocusRow(db: DatabaseSync, row: FocusRowInput): void {
  const assignments = [
    "text = ?",
    "state = ?",
    "updated_at = ?",
    "source = ?",
    "seq = ?",
    "evidence = ?",
    "accept = ?",
    "why = ?",
    "reason = ?",
    "blocked_by = ?",
    "parent = ?",
    "dispatch_kind = COALESCE(?, dispatch_kind)",
    "repo = COALESCE(?, repo)",
    "kind = COALESCE(?, kind)",
    "schedule = CASE WHEN ? = '' THEN NULL ELSE COALESCE(NULLIF(?, ''), schedule) END",
  ]
  const values: Array<string | number | null> = [
    row.text,
    row.state,
    row.stamp,
    row.source,
    row.seq,
    row.evidence,
    row.accept,
    row.why,
    row.reason,
    row.blockedBy,
    row.parent,
    row.dispatchKind,
    row.repo,
    row.kind,
    row.schedule,
    row.schedule,
  ]
  if (hasParentProposalColumn(db)) {
    assignments.push("parent_proposal_id = COALESCE(?, parent_proposal_id)")
    values.push(row.parentProposalId)
  }
  db.prepare(`UPDATE focus SET ${assignments.join(", ")} WHERE id = ?`).run(...values, row.id)
}

function parseBlockedBy(raw: unknown): BlockedRef[] {
  if (typeof raw !== "string") return []
  const trimmed = raw.trim()
  if (trimmed === "") return []
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return []
  }
  return normalizeBlockedRefs(parsed)
}

function blockedByJson(refs: BlockedRef[]): string | null {
  if (refs.length === 0) return null
  return JSON.stringify(refs.map(publicRef))
}

function publicRef(ref: BlockedRef): unknown {
  if (ref.kind !== "condition") return ref
  return {
    kind: "condition",
    check: ref.check,
    target: ref.target,
    ...(ref.expect === undefined ? {} : { expect: ref.expect }),
  }
}

function parseFocusEvidence(raw: unknown): FocusEvidence[] {
  if (typeof raw !== "string") return []
  const trimmed = raw.trim()
  if (trimmed === "") return []
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const out: FocusEvidence[] = []
  for (const value of parsed) {
    const entry = readEvidenceEntry(value)
    if (entry === undefined) continue
    if (out.some((seen) => evidenceKey(seen) === evidenceKey(entry))) continue
    out.push(entry)
  }
  return out
}

function readEvidenceEntry(value: unknown): FocusEvidence | undefined {
  if (typeof value === "string") return cleanFocusField(value)
  if (!isRecord(value)) return undefined
  if (value.kind !== "job" && value.kind !== "proposal") return undefined
  const id = cleanFocusField(value.id)
  return id === undefined ? undefined : { kind: value.kind, id }
}

export function normalizeEvidenceEntry(value: unknown): FocusEvidence | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (trimmed === "") return undefined
    if (EVIDENCE_JOB_ID.test(trimmed)) return { kind: "job", id: trimmed }
    if (EVIDENCE_PROPOSAL_ID.test(trimmed)) return { kind: "proposal", id: trimmed }
    return trimmed
  }
  return readEvidenceEntry(value)
}

function normalizeEvidence(values: unknown[]): FocusEvidence[] {
  const out: FocusEvidence[] = []
  for (const value of values) {
    const entry = normalizeEvidenceEntry(value)
    if (entry === undefined) continue
    if (out.some((seen) => evidenceKey(seen) === evidenceKey(entry))) continue
    out.push(entry)
  }
  return out
}

export function evidenceKey(entry: FocusEvidence): string {
  return typeof entry === "string" ? `text:${entry}` : `${entry.kind}:${entry.id}`
}

export function evidenceText(entry: FocusEvidence): string {
  return typeof entry === "string" ? entry : `${entry.kind} ${entry.id}`
}

export function hasAppliedEvidence(item: FocusItem): boolean {
  return (item.evidence ?? []).some((entry) => evidenceText(entry).startsWith("applied:"))
}

function evidenceJson(evidence: FocusEvidence[]): string | null {
  return evidence.length === 0 ? null : JSON.stringify(evidence)
}

function inputDispatchKind(input: UpsertFocusInput): string | null {
  return isFocusDispatchKind(input.dispatchKind) ? input.dispatchKind : null
}

function inputKind(input: UpsertFocusInput): string | null {
  return isFocusKind(input.kind) ? input.kind : null
}

function scheduleValue(input: UpsertFocusInput): string | null {
  if (input.clearSchedule === true) return ""
  return cleanFocusField(input.schedule) ?? null
}

function scheduleText(value: unknown, clear: boolean): string | null {
  if (clear) return null
  return cleanFocusField(value) ?? null
}

function cleanFocusField(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed === "" ? undefined : trimmed
}

function mergeFocusField(incoming: string | undefined, existing: string | undefined): string | null {
  return incoming ?? cleanFocusField(existing) ?? null
}

function hasFocusField(
  input: UpsertFocusInput,
  existing: FocusItem | undefined,
  field: FocusRequiredField,
): boolean {
  if (field === "evidence") {
    if (input.evidence !== undefined) return normalizeEvidence(input.evidence).length > 0
    return (existing?.evidence?.length ?? 0) > 0
  }
  if (cleanFocusField(input[field]) !== undefined) return true
  return cleanFocusField(existing?.[field]) !== undefined
}

function mapRow(raw: unknown): FocusItem {
  const row = isRecord(raw) ? raw : {}
  const state = isFocusState(row.state) ? row.state : DEFAULT_FOCUS_STATE
  const seq = typeof row.seq === "number" ? row.seq : typeof row.seq === "bigint" ? Number(row.seq) : undefined
  const accept = typeof row.accept === "string" ? row.accept : undefined
  const why = typeof row.why === "string" ? row.why : undefined
  const reason = typeof row.reason === "string" ? row.reason : undefined
  const blockedBy = parseBlockedBy(row.blocked_by)
  const parent = cleanFocusField(row.parent)
  const parentProposalId = cleanFocusField(row.parent_proposal_id)
  const attempts =
    typeof row.attempts === "number" ? row.attempts : typeof row.attempts === "bigint" ? Number(row.attempts) : 0
  const dispatchKind = isFocusDispatchKind(row.dispatch_kind) ? row.dispatch_kind : undefined
  const kind = isFocusKind(row.kind) ? row.kind : undefined
  const schedule = cleanFocusField(row.schedule)
  const repo = cleanFocusField(row.repo)
  return {
    id: typeof row.id === "string" ? row.id : "",
    text: typeof row.text === "string" ? row.text : "",
    state,
    updatedAt: typeof row.updated_at === "string" ? row.updated_at : "",
    evidence: parseFocusEvidence(row.evidence),
    ...(parent !== undefined ? { parent } : {}),
    ...(parentProposalId !== undefined ? { parentProposalId } : {}),
    ...(seq !== undefined ? { seq } : {}),
    ...(typeof row.source === "string" ? { source: row.source } : {}),
    ...(accept !== undefined ? { accept } : {}),
    ...(why !== undefined ? { why } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(blockedBy.length > 0 ? { blockedBy } : {}),
    ...(dispatchKind !== undefined ? { dispatchKind } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(schedule !== undefined ? { schedule } : {}),
    ...(repo !== undefined ? { repo } : {}),
    attempts,
  }
}

function clampLimit(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(1, Math.min(Math.trunc(value), MAX_FOCUS_LIMIT))
  }
  return DEFAULT_FOCUS_LIMIT
}
