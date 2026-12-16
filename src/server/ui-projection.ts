import type { DatabaseSync } from "node:sqlite"
import { MAX_FOCUS_LIMIT, listFocus, listUnreadFocus } from "../memory/focus.ts"
import type { FocusItem, FocusState, ListFocusOptions } from "../memory/focus.ts"
import { compareDisplayFocus, orderFocusForDisplay } from "../kernel/focus/state.ts"
import { PROPOSAL_REASONS } from "../memory/proposals.ts"
import type { Proposal, ProposalReason, ProposalStatus, ProposalTests } from "../memory/proposals.ts"
import { clampLimit } from "../shared/strings.ts"

export const PANEL_OPEN_STATES: readonly FocusState[] = ["open", "doing", "blocked", "review"]

export const PANEL_FINISHED_STATES: readonly FocusState[] = ["done", "dropped"]

export const PANEL_FINISHED_LIMIT = 50

export const PROPOSAL_STATUSES: readonly ProposalStatus[] = ["open", "failed", "applied", "discarded"]

export const PROPOSAL_TEST_KEYS: readonly string[] = ["typecheck", "unit", "e2e", "contract"]

const PANEL_RANK: Record<FocusState, number> = {
  doing: 0,
  open: 1,
  review: 1,
  blocked: 2,
  done: 3,
  dropped: 4,
}

const TURN_PHASES: readonly string[] = ["waiting", "thinking", "writing", "tool", "compacting", "retrying", "done"]

export function comparePanelFocus(a: FocusItem, b: FocusItem): number {
  return compareDisplayFocus(a, b, { rank: PANEL_RANK, newestFirst: true, seqTiebreak: true })
}

export interface FocusPanelOptions {
  finishedLimit?: number
  includeUnread?: boolean
}

export function focusPanel(db: DatabaseSync, options: FocusPanelOptions = {}): FocusItem[] {
  const requested = options.finishedLimit
  const finishedLimit = clampLimit(requested, PANEL_FINISHED_LIMIT, MAX_FOCUS_LIMIT)
  const open: ListFocusOptions = { states: [...PANEL_OPEN_STATES], limit: "all" }
  const finished: ListFocusOptions = { states: [...PANEL_FINISHED_STATES], limit: finishedLimit }
  const byId = new Map<string, FocusItem>()
  for (const item of listFocus(db, open)) byId.set(item.id, item)
  for (const item of listFocus(db, finished)) byId.set(item.id, item)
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
  return clampLimit(Number.parseInt(text, 10), PANEL_FINISHED_LIMIT, MAX_FOCUS_LIMIT)
}

export function proposalStatusOf(value: unknown): ProposalStatus | "" {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : ""
  return (PROPOSAL_STATUSES as readonly string[]).includes(raw) ? (raw as ProposalStatus) : ""
}

export function proposalReasonOf(value: unknown): ProposalReason | "" {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : ""
  return (PROPOSAL_REASONS as readonly string[]).includes(raw) ? (raw as ProposalReason) : ""
}

function proposalTest(result: unknown): { ok: boolean; output: string } | null {
  if (result === null || typeof result !== "object") return null
  const entry = result as { ok?: unknown; output?: unknown }
  return { ok: entry.ok === true, output: typeof entry.output === "string" ? entry.output : "" }
}

export function proposalTestsView(tests: ProposalTests | undefined): Record<string, { ok: boolean; output: string } | null> {
  const source: Record<string, unknown> = tests !== undefined && typeof tests === "object" ? (tests as Record<string, unknown>) : {}
  const view: Record<string, { ok: boolean; output: string } | null> = {}
  for (const key of PROPOSAL_TEST_KEYS) view[key] = proposalTest(source[key])
  return view
}

export type ProposalView = {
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

export function proposalView(proposal: Proposal): ProposalView {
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

export function proposalSignature(proposals: readonly ProposalView[]): string {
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

export interface ProposalList {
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

export interface TurnView {
  running: boolean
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
  return {
    running,
    ...(typeof entry.startedAt === "string" ? { startedAt: entry.startedAt } : {}),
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
  }
}

export { PROPOSAL_REASONS }
