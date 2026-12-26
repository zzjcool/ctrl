import type { DatabaseSync } from "node:sqlite"
import { MAX_FOCUS_LIMIT, isFocusUnread, listFocus, listUnreadFocus } from "../memory/focus.ts"
import type { FocusItem, FocusState, ListFocusOptions } from "../memory/focus.ts"
import { orderFocusForDisplay } from "../kernel/focus/state.ts"
import { PROPOSAL_REASONS } from "../memory/proposals.ts"
import type { Proposal, ProposalReason, ProposalStatus, ProposalTests } from "../memory/proposals.ts"
import { clampLimit } from "../shared/strings.ts"
import { HttpError } from "./http.ts"

const PANEL_OPEN_STATES: readonly FocusState[] = ["open", "doing", "blocked", "review"]

const PANEL_FINISHED_STATES: readonly FocusState[] = ["done", "dropped"]

const PANEL_FINISHED_LIMIT = 50

const PROPOSAL_STATUSES: readonly ProposalStatus[] = ["open", "failed", "applied", "discarded"]

const PROPOSAL_TEST_KEYS: readonly string[] = ["typecheck", "unit", "e2e", "contract"]

const PANEL_RANK: Record<FocusState, number> = {
  doing: 0,
  open: 1,
  review: 1,
  blocked: 2,
  done: 3,
  dropped: 4,
}

const TURN_PHASES: readonly string[] = ["waiting", "thinking", "writing", "tool", "compacting", "retrying", "done"]

interface FocusPanelOptions {
  finishedLimit?: number
  includeUnread?: boolean
}

export function focusPanel(db: DatabaseSync, options: FocusPanelOptions = {}): FocusItem[] {
  const requested = options.finishedLimit
  const finishedLimit = requested === 0 ? 0 : clampLimit(requested, PANEL_FINISHED_LIMIT, MAX_FOCUS_LIMIT)
  const open: ListFocusOptions = { states: [...PANEL_OPEN_STATES], limit: "all" }
  const finished: ListFocusOptions = { states: [...PANEL_FINISHED_STATES], limit: finishedLimit }
  const byId = new Map<string, FocusItem>()
  for (const item of listFocus(db, open)) byId.set(item.id, item)
  if (finishedLimit > 0) {
    for (const item of listFocus(db, finished)) byId.set(item.id, item)
  }
  if (options.includeUnread !== false) {
    for (const item of listUnreadFocus(db)) {
      if (PANEL_FINISHED_STATES.includes(item.state)) byId.set(item.id, item)
    }
  }
  return orderFocusForDisplay([...byId.values()], { rank: PANEL_RANK, newestFirst: true, seqTiebreak: true })
}

export function focusPanelFinishedLimit(raw: string | null): number {
  const text = raw === null ? "" : raw.trim()
  if (!/^-?\d+$/.test(text)) return PANEL_FINISHED_LIMIT
  const parsed = Number.parseInt(text, 10)
  if (parsed === 0) return 0
  return clampLimit(parsed, PANEL_FINISHED_LIMIT, MAX_FOCUS_LIMIT)
}

interface FinishedFocusCursor {
  sortTime: string
  id: string
}

interface FinishedFocusPageOptions {
  limit?: number | string | null
  cursor?: string | null
}

interface FinishedFocusPage {
  items: FocusItem[]
  total: number
  nextCursor: string | null
}

function readFinishedFocus(db: DatabaseSync): FocusItem[] {
  return listFocus(db, { states: [...PANEL_FINISHED_STATES], limit: "all" }).filter((item) => !isFocusUnread(item))
}

export function finishedFocusCount(db: DatabaseSync): number {
  return readFinishedFocus(db).length
}

function finishedFocusSortTime(item: FocusItem): string {
  const delivered = typeof item.deliveredAt === "string" ? item.deliveredAt : ""
  return delivered.trim() === "" ? item.updatedAt : delivered
}

function compareFinishedFocus(a: FocusItem, b: FocusItem): number {
  const at = finishedFocusSortTime(a)
  const bt = finishedFocusSortTime(b)
  if (at !== bt) return bt.localeCompare(at)
  return a.id.localeCompare(b.id)
}

function encodeFinishedFocusCursor(cursor: FinishedFocusCursor): string {
  return Buffer.from(JSON.stringify([cursor.sortTime, cursor.id]), "utf8").toString("base64url")
}

function decodeFinishedFocusCursor(raw: string): FinishedFocusCursor {
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) throw new HttpError(400, "cursor is invalid")
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"))
  } catch {
    throw new HttpError(400, "cursor is invalid")
  }
  if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== "string" || typeof parsed[1] !== "string") {
    throw new HttpError(400, "cursor is invalid")
  }
  return { sortTime: parsed[0], id: parsed[1] }
}

function finishedFocusAfterCursor(item: FocusItem, cursor: FinishedFocusCursor): boolean {
  const time = finishedFocusSortTime(item)
  if (time !== cursor.sortTime) return cursor.sortTime.localeCompare(time) > 0
  return item.id.localeCompare(cursor.id) > 0
}

export function finishedFocusPage(db: DatabaseSync, options: FinishedFocusPageOptions = {}): FinishedFocusPage {
  const rawLimit = typeof options.limit === "string" ? options.limit.trim() : options.limit
  const limit = clampLimit(rawLimit, 20, MAX_FOCUS_LIMIT)
  const cursor =
    options.cursor === undefined || options.cursor === null ? undefined : decodeFinishedFocusCursor(options.cursor)
  const items = readFinishedFocus(db).sort(compareFinishedFocus)
  const after = cursor === undefined ? items : items.filter((item) => finishedFocusAfterCursor(item, cursor))
  const page = after.slice(0, limit)
  const last = page[page.length - 1]
  const nextCursor =
    after.length > page.length && last !== undefined
      ? encodeFinishedFocusCursor({ sortTime: finishedFocusSortTime(last), id: last.id })
      : null
  return { items: page, total: items.length, nextCursor }
}

function proposalStatusOf(value: unknown): ProposalStatus | "" {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : ""
  return (PROPOSAL_STATUSES as readonly string[]).includes(raw) ? (raw as ProposalStatus) : ""
}

function proposalReasonOf(value: unknown): ProposalReason | "" {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : ""
  return (PROPOSAL_REASONS as readonly string[]).includes(raw) ? (raw as ProposalReason) : ""
}

function proposalTest(result: unknown): { ok: boolean; output: string } | null {
  if (result === null || typeof result !== "object") return null
  const entry = result as { ok?: unknown; output?: unknown }
  return { ok: entry.ok === true, output: typeof entry.output === "string" ? entry.output : "" }
}

function proposalTestsView(tests: ProposalTests | undefined): Record<string, { ok: boolean; output: string } | null> {
  const source: Record<string, unknown> = tests !== undefined && typeof tests === "object" ? (tests as Record<string, unknown>) : {}
  const view: Record<string, { ok: boolean; output: string } | null> = {}
  for (const key of PROPOSAL_TEST_KEYS) view[key] = proposalTest(source[key])
  return view
}

type ProposalView = {
  id: string
  branch: string
  base: string
  task: string
  summary: string
  diffstat: string
  status: ProposalStatus | ""
  reason: ProposalReason | ""
  createdAt: string
  endedAt: string
  tests: Record<string, { ok: boolean; output: string } | null>
}

function proposalView(proposal: Proposal): ProposalView {
  const raw = proposal as unknown as Record<string, unknown>
  const endedAt = raw.endedAt ?? raw.ended_at ?? null
  const createdAt = typeof raw.createdAt === "string" ? raw.createdAt : String(raw.created_at ?? "")
  return {
    id: typeof raw.id === "string" ? raw.id.trim() : "",
    branch: typeof raw.branch === "string" ? raw.branch : "",
    base: typeof raw.base === "string" ? raw.base : "",
    task: typeof raw.task === "string" ? raw.task : "",
    summary: typeof raw.summary === "string" ? raw.summary : "",
    diffstat: typeof raw.diffstat === "string" ? raw.diffstat : "",
    status: proposalStatusOf(raw.status),
    reason: proposalReasonOf(raw.reason),
    createdAt,
    endedAt: typeof endedAt === "string" ? endedAt : "",
    tests: proposalTestsView(proposal.tests),
  }
}

function testMark(view: ProposalView, key: string): string {
  const result = view.tests[key]
  if (result === null || result === undefined) return "-"
  return result.ok ? "1" : "0"
}

function proposalSignature(proposals: readonly ProposalView[]): string {
  const parts: string[] = []
  for (const proposal of proposals) {
    const marks = PROPOSAL_TEST_KEYS.map((key) => testMark(proposal, key)).join("")
    parts.push(
      [
        proposal.id,
        proposal.status,
        proposal.reason,
        proposal.branch,
        proposal.createdAt,
        proposal.endedAt,
        proposal.diffstat,
        marks,
      ].join("\u0001"),
    )
  }
  return parts.join("\u0002")
}

function proposalTime(proposal: ProposalView): number {
  const time = Date.parse(proposal.createdAt)
  return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY
}

export function compareProposals(a: ProposalView, b: ProposalView): number {
  const at = proposalTime(a)
  const bt = proposalTime(b)
  if (at !== bt) return bt - at
  return b.id.localeCompare(a.id)
}

export function proposalWithRaw(proposal: Proposal): Record<string, unknown> {
  return { ...(proposal as unknown as Record<string, unknown>), ...proposalView(proposal) }
}

interface ProposalList {
  proposals: Record<string, unknown>[]
  etag: string
}

export function proposalList(proposals: readonly Proposal[]): ProposalList {
  const entries = proposals
    .map((proposal) => ({ raw: proposal, view: proposalView(proposal) }))
    .filter((entry) => entry.view.id !== "")
  entries.sort((a, b) => compareProposals(a.view, b.view))
  return {
    proposals: entries.map((entry) => proposalWithRaw(entry.raw)),
    etag: proposalSignature(entries.map((entry) => entry.view)),
  }
}

interface TurnView {
  running: boolean
  rev?: number
  startedAt?: string
  requestStartedAt?: string
  phase?: string
  tool?: string
  detail?: string
  step?: number
  contextTokens?: number
  partial?: string
  thinking?: string
  usage?: Record<string, unknown>
  error?: string
  aborted?: true
  endedAt?: string
  durationMs?: number
}

function isTurnUsage(usage: unknown): usage is Record<string, unknown> {
  if (usage === null || typeof usage !== "object") return false
  const entry = usage as Record<string, unknown>
  const tokens = entry.outputTokens
  const generatingMs = entry.generatingMs
  const steps = entry.steps
  const live = entry.live === true
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0) return false
  if (typeof generatingMs !== "number" || !Number.isFinite(generatingMs) || generatingMs <= 0) return false
  if (typeof steps !== "number" || !Number.isFinite(steps) || steps < (live ? 0 : 1)) return false
  return true
}

export function turnView(turn: unknown): TurnView {
  if (turn === null || typeof turn !== "object") return { running: false }
  const entry = turn as Record<string, unknown>
  const running = entry.running === true
  const phase = typeof entry.phase === "string" && TURN_PHASES.includes(entry.phase) ? entry.phase : ""
  const rev = typeof entry.rev === "number" && Number.isInteger(entry.rev) && entry.rev >= 0 ? entry.rev : undefined
  return {
    running,
    ...(rev === undefined ? {} : { rev }),
    ...(typeof entry.startedAt === "string" && entry.startedAt !== "" && (running || rev !== undefined) ? { startedAt: entry.startedAt } : {}),
    ...(running && typeof entry.requestStartedAt === "string" && entry.requestStartedAt !== ""
      ? { requestStartedAt: entry.requestStartedAt }
      : {}),
    ...(phase !== "" ? { phase } : {}),
    ...(phase === "tool" && typeof entry.tool === "string" && entry.tool !== "" ? { tool: entry.tool } : {}),
    ...(running && typeof entry.detail === "string" && entry.detail !== "" ? { detail: entry.detail } : {}),
    ...(running && typeof entry.step === "number" && Number.isInteger(entry.step) && entry.step >= 1
      ? { step: entry.step }
      : {}),
    ...(running &&
    typeof entry.contextTokens === "number" &&
    Number.isInteger(entry.contextTokens) &&
    entry.contextTokens >= 1
      ? { contextTokens: entry.contextTokens }
      : {}),
    ...(running && typeof entry.partial === "string" && entry.partial !== "" ? { partial: entry.partial } : {}),
    ...(running && typeof entry.thinking === "string" && entry.thinking !== "" ? { thinking: entry.thinking } : {}),
    ...(running && isTurnUsage(entry.usage) ? { usage: entry.usage } : {}),
    ...(typeof entry.error === "string" && entry.error !== "" ? { error: entry.error } : {}),
    ...(entry.aborted === true ? { aborted: true as const } : {}),
    ...(!running && typeof entry.endedAt === "string" && entry.endedAt !== "" ? { endedAt: entry.endedAt } : {}),
    ...(!running && typeof entry.durationMs === "number" && Number.isFinite(entry.durationMs) && entry.durationMs >= 0
      ? { durationMs: entry.durationMs }
      : {}),
  }
}

export { PROPOSAL_REASONS }
