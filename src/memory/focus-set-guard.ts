import { focusChecksRefusal, parseAcceptArgument } from "../kernel/focus/checks.ts"
import type { FocusCheck } from "../kernel/focus/checks.ts"
import type { BlockedRef, FocusEvidence, FocusItem } from "../kernel/focus/types.ts"
import {
  DEFAULT_FOCUS_STATE,
  FOCUS_KINDS,
  FOCUS_STATES,
  focusWriteOutcome,
  isFocusKind,
  isFocusState,
  normalizeBlockedRefs,
  type UpsertFocusInput,
} from "./focus.ts"
import { readJobRef } from "./focus-job-ref.ts"

function jobRefPending(outcome: string): boolean {
  return outcome === "running" || outcome === "queued"
}
import { getFocus, type RefSource } from "./focus-read.ts"
import { unmetRefsText } from "./focus-resolve.ts"
import { getQuestion } from "./questions.ts"
import { isValidSchedule } from "./schedule.ts"
import type { MemoryDb } from "./store-focus.ts"

export const FOCUS_SET_DOING_REFUSAL =
  'focus_set failed: state "doing" is owned by the scheduler when a worker runs — use "open" so the scheduler dispatches a worker'

export const REOPEN_CLEARED_EVIDENCE = "reopened by focus_set: cleared settled job/note blockers"

const CREATABLE_STATES: readonly string[] = ["open", "blocked"]

export function focusSetStateRefusal(rawState: string | undefined, creates: boolean): string | undefined {
  if (rawState === "doing") return FOCUS_SET_DOING_REFUSAL
  if (!creates || rawState === undefined || rawState === "" || CREATABLE_STATES.includes(rawState)) return undefined
  const allowed = CREATABLE_STATES.join(" or ")
  return `focus_set failed: a new item cannot start as "${rawState}": open it as ${allowed} and move it on once the work lands`
}

function createsNewFocus(db: MemoryDb, text: string | undefined, key: string, parent: unknown): boolean {
  if (text === undefined && key === "") return false
  return focusWriteOutcome(db, {
    ...(text === undefined ? {} : { text }),
    ...(key === "" ? {} : { key }),
    ...(typeof parent === "string" ? { parent } : {}),
  }) === "created"
}

export interface ReopenBlockersInput {
  db: MemoryDb
  agentHome: string | undefined
  target: FocusItem | undefined
  state: string
  blockedBy: BlockedRef[] | undefined
  clearBlockedBy: boolean
  evidence: FocusEvidence[] | undefined
}

export interface ReopenBlockers {
  blockedBy?: BlockedRef[]
  evidence?: FocusEvidence[]
}

export function reopenSettledBlockers(input: ReopenBlockersInput): ReopenBlockers {
  const declared = input.target?.blockedBy ?? []
  if (input.target === undefined || input.state !== "open") return {}
  if (input.clearBlockedBy || input.blockedBy !== undefined || declared.length === 0) return {}
  const kept = declared.filter((ref) => blockerStillReal(input.db, input.agentHome, ref))
  if (kept.length === declared.length) return {}
  const callerEvidence = input.evidence !== undefined && input.evidence.length > 0
  return { blockedBy: kept, ...(callerEvidence ? {} : { evidence: [REOPEN_CLEARED_EVIDENCE] }) }
}

function blockerStillReal(db: MemoryDb, agentHome: string | undefined, ref: BlockedRef): boolean {
  if (ref.kind === "job") return agentHome === undefined || jobRefPending(readJobRef(agentHome, ref.id).outcome)
  if (ref.kind === "user") return ref.id !== undefined && getQuestion(db, ref.id)?.status === "open"
  return true
}

export function unmetBlockerWarning(
  db: MemoryDb,
  agentHome: string | undefined,
  refs: readonly BlockedRef[],
  now: number,
): string {
  const source: RefSource = agentHome === undefined ? db : { db, agentHome }
  const detail = unmetRefsText(source, refs, now)
  return detail === "" ? "" : `⚠ 该 focus 仍被未满足依赖阻塞（${detail}），在依赖满足前不会被调度器派单`
}

export interface FocusSetAsk {
  db: MemoryDb
  args: Record<string, unknown>
  agentHome?: string
  originSeqs?: readonly number[]
}

export type FocusSetPlan =
  | { ok: false; refusal: string }
  | { ok: true; asked: UpsertFocusInput; opening: boolean }

function acceptedChecks(rawAccept: unknown, rawChecks: unknown): { text?: string; checks?: FocusCheck[]; refusal?: string } {
  const accepted = parseAcceptArgument(rawAccept)
  const declared = declaredChecks(rawChecks, accepted.checks)
  return { ...accepted, ...declared }
}

function declaredChecks(raw: unknown, accepted: FocusCheck[] | undefined): { checks?: FocusCheck[]; refusal?: string } {
  const fromArg = raw === undefined ? undefined : parseAcceptArgument(raw).checks
  if (raw !== undefined && fromArg === undefined) return { refusal: "focus_set failed: 检查项 checks 必须是一个数组" }
  const checks = raw === undefined ? accepted : fromArg
  const problem = focusChecksRefusal(checks)
  if (problem !== undefined) return { refusal: `focus_set failed: ${problem}` }
  return checks === undefined ? {} : { checks }
}

export function planFocusSetWrite(ask: FocusSetAsk): FocusSetPlan {
  const args = ask.args
  const text = typeof args.text === "string" ? args.text.trim() : undefined
  const id = typeof args.id === "string" ? args.id.trim() : ""
  const key = typeof args.key === "string" ? args.key.trim() : ""
  if ((text === undefined || text === "") && id === "") {
    return { ok: false, refusal: "focus_set needs text (to add) or id (to update)" }
  }
  const rawState = typeof args.state === "string" ? args.state.trim() : undefined
  if (rawState !== undefined && rawState !== "" && !isFocusState(rawState)) {
    return { ok: false, refusal: `unknown state "${rawState}": use one of ${FOCUS_STATES.join(", ")}` }
  }
  const refusal = focusSetStateRefusal(rawState, id === "" && createsNewFocus(ask.db, text, key, args.parent))
  if (refusal !== undefined) return { ok: false, refusal }
  const rawKind = typeof args.kind === "string" ? args.kind.trim() : undefined
  if (rawKind !== undefined && rawKind !== "" && !isFocusKind(rawKind)) {
    return { ok: false, refusal: `unknown kind "${rawKind}": use one of ${FOCUS_KINDS.join(", ")}` }
  }
  const rawSchedule = typeof args.schedule === "string" ? args.schedule.trim() : undefined
  if (rawSchedule !== undefined && rawSchedule !== "" && !isValidSchedule(rawSchedule)) {
    return {
      ok: false,
      refusal: `focus_set failed: unknown schedule "${rawSchedule}" (5-field cron in UTC, @hourly/@daily/@weekly, or every 30m)`,
    }
  }
  const evidence = Array.isArray(args.evidence) ? (args.evidence as FocusEvidence[]) : undefined
  const accepted = acceptedChecks(args.accept, args.checks)
  if (accepted.refusal !== undefined) return { ok: false, refusal: accepted.refusal }
  const blockedBy = Array.isArray(args.blocked_by) ? normalizeBlockedRefs(args.blocked_by) : undefined
  const clearBlockedBy = args.clear_blocked_by === true
  const target = id === "" ? undefined : getFocus(ask.db, id)
  const state = rawState !== undefined && rawState !== "" ? rawState : target?.state ?? DEFAULT_FOCUS_STATE
  const refs = clearBlockedBy ? [] : blockedBy ?? target?.blockedBy ?? []
  if (state === "blocked" && !clearBlockedBy && refs.length === 0) {
    return { ok: false, refusal: "focus_set failed: blocked needs blocked_by (a focus/job/proposal id, a user note, or a signal name and until)" }
  }
  const reopened = reopenSettledBlockers({
    db: ask.db,
    agentHome: ask.agentHome,
    target,
    state,
    blockedBy,
    clearBlockedBy,
    evidence,
  })
  const wantedEvidence = reopened.evidence ?? evidence
  const wantedBlockedBy = reopened.blockedBy ?? blockedBy
  return {
    ok: true,
    opening: id === "",
    asked: {
      ...(id === "" ? {} : { id }),
      ...(text !== undefined && text !== "" ? { text } : {}),
      ...(typeof args.title === "string" ? { title: args.title } : {}),
      ...(key === "" ? {} : { key }),
      ...(rawState !== undefined && rawState !== "" ? { state: rawState } : {}),
      ...(wantedEvidence === undefined ? {} : { evidence: wantedEvidence }),
      ...(accepted.text === undefined ? {} : { accept: accepted.text }),
      ...(accepted.checks === undefined ? {} : { checks: accepted.checks }),
      ...(typeof args.why === "string" ? { why: args.why } : {}),
      ...(typeof args.reason === "string" ? { reason: args.reason } : {}),
      ...(typeof args.parent === "string" ? { parent: args.parent } : {}),
      ...(typeof args.dispatch_kind === "string" ? { dispatchKind: args.dispatch_kind } : {}),
      ...(rawKind === undefined || rawKind === "" ? {} : { kind: rawKind }),
      ...(rawSchedule === undefined || rawSchedule === "" ? {} : { schedule: rawSchedule }),
      ...(args.clear_schedule === true ? { clearSchedule: true } : {}),
      ...(typeof args.repo === "string" ? { repo: args.repo } : {}),
      plan: args.plan,
      stage: args.stage,
      checkpoint: args.checkpoint,
      clearPlan: args.clear_plan === true,
      ...(ask.originSeqs === undefined || ask.originSeqs.length === 0 ? {} : { originSeqs: [...ask.originSeqs] }),
      ...(wantedBlockedBy === undefined ? {} : { blockedBy: wantedBlockedBy }),
      ...(clearBlockedBy ? { clearBlockedBy: true } : {}),
      ...(ask.agentHome === undefined ? {} : { agentHome: ask.agentHome }),
      source: "agent",
    },
  }
}
