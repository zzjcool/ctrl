import type { BlockedRef, FocusState, ResolvedRef } from "./types.ts"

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

export const UNDECLARED_EXIT_DETAIL = "exit=0（无结案声明）"

export const ORPHANED_DETAIL = "orphaned"

export const UNDECLARED_EXIT_WHY_TAIL = "已退出但未给出 FOCUS_OUTCOME 结案声明，待核实是否真正完成"

export const ORPHANED_WHY_TAIL = "在服务重启中中断（orphaned），未确认完成，等你确认或重派"

export const DEFAULT_MAX_ORPHAN_AUTO_RESUMES = 2

export const ORPHAN_RESUME_DETAIL = "orphaned-auto-resume"

export function orphanResumeExhaustedWhy(jobId: string, attempts: number): string {
  return `worker ${jobId} 连续重启中断已达自动续跑上限（${attempts} 次），等你确认`
}

export const BLOCKED_WHY_TAIL = "等你确认"

export const ANSWERED_DETAIL = "已回答"

export const BLOCKED_WHY_NO_DEPS = "blocked 但没记依赖，等你确认"

export const BLOCKED_REF_UNKNOWN = "状态未知"

export const BLOCKED_REF_MISSING = "丢失"

export const DISPATCH_TICKET_SOURCES = ["chat", "self-edit", "backfill"] as const
export type DispatchTicketSource = (typeof DISPATCH_TICKET_SOURCES)[number]

export const TICKET_TEXT_MAX = 200

export const TICKET_UNSTARTED_WHY = "派单没起来，没有 worker 接这张票"

export const TICKET_RECONCILE_RULES = ["exited", "dependencies-met", "review-settled", "why-filled", "goal-settled", "schedule-rearm", "lease-expired", "lease-exhausted", "orphan-resumed"] as const
export type TicketReconcileRule = (typeof TICKET_RECONCILE_RULES)[number]

export const DEFAULT_FOCUS_LEASE_MS = 30 * 60_000

export const DEFAULT_MAX_LEASE_ATTEMPTS = 3

export const LEASE_EXPIRED_DETAIL = "doing 租约已过期"

export const LEASE_LOST_DETAIL = "doing 租约丢失（worker 不在了）"

export function leaseReclaimDetail(lost: boolean): string {
  return lost ? LEASE_LOST_DETAIL : LEASE_EXPIRED_DETAIL
}

export function leaseExhaustedWhy(attempts: number): string {
  return `doing 租约超时且重试已达上限（${attempts} 次），等你确认`
}

export function focusLeaseUntil(now: Date, leaseMs: number): string {
  return new Date(now.getTime() + Math.max(0, Math.trunc(leaseMs))).toISOString()
}

export function focusLeaseExpired(until: string | undefined, now: number): boolean {
  if (until === undefined || until === "") return false
  const at = Date.parse(until)
  if (!Number.isFinite(at)) return false
  return now > at
}

export interface TicketReconcileChange {
  id: string
  rule: TicketReconcileRule
  from: FocusState
  to: FocusState
}

export type BlockedTicketTarget = "done" | "open"

export interface TicketExitFacts {
  jobId: string
  state: string
  code?: number | null
  signal?: string | null
  hasOutput?: boolean
  orphaned?: boolean
  orphanReason?: string
  declaredOutcome?: boolean
  resumableSession?: boolean
  orphanResumes?: number
  maxOrphanResumes?: number
}

export interface TicketOutcome {
  state: "done" | "review" | "blocked" | "open"
  detail: string
  why: string
  resumed?: boolean
}

export function jobRefPending(outcome: JobRefOutcome): boolean {
  return outcome === "running" || outcome === "queued"
}

export function deadDependencyNote(refs: ResolvedRef[]): string {
  const parts = refs.map((ref) => `${ref.id} ${ref.detail}`)
  return `依赖 job ${parts.join("、")} ${DEAD_DEPENDENCY_TAIL}`
}

export function blockedRefLabel(ref: BlockedRef): string {
  if (ref.kind === "user") return `等你回答：${ref.note}`
  if (ref.kind === "signal") return `signal ${ref.name}`
  if (ref.kind === "condition") return `condition ${ref.check} ${ref.target}`
  return `${ref.kind} ${ref.id}`
}

export function ticketText(task: string): string {
  const text = task.trim()
  return text.length > TICKET_TEXT_MAX ? text.slice(0, TICKET_TEXT_MAX) : text
}

export function backfillTicketId(jobId: string): string {
  return `foc-backfill-${jobId}`
}

export function backfillTicketKey(jobId: string): string {
  return `backfill/${jobId}`
}

export function decisionTicketKey(questionKey: string): string {
  return `ask/${questionKey}`
}

export function ticketOutcome(input: TicketExitFacts): TicketOutcome | undefined {
  if (input.state === "running" || input.state === "queued") return undefined
  if (input.orphaned === true) return orphanedTicketOutcome(input)
  if (input.state === "exited") return exitedTicketOutcome(input)
  if (input.state === "killed") return killedTicketOutcome(input)
  if (input.state === "lost") return lostTicketOutcome(input)
  return {
    state: "blocked",
    detail: "failed",
    why: `worker ${input.jobId} 失败：${input.state}`,
  }
}

export function orphanedTicketOutcome(input: TicketExitFacts): TicketOutcome {
  const reason = typeof input.orphanReason === "string" ? input.orphanReason.trim() : ""
  const detail = reason === "" ? ORPHANED_DETAIL : `${ORPHANED_DETAIL}：${reason}`
  const resumes = input.orphanResumes ?? 0
  const max = input.maxOrphanResumes ?? DEFAULT_MAX_ORPHAN_AUTO_RESUMES
  if (input.resumableSession === true && resumes < max) {
    return { state: "open", detail: ORPHAN_RESUME_DETAIL, why: "", resumed: true }
  }
  const why =
    input.resumableSession === true
      ? orphanResumeExhaustedWhy(input.jobId, max)
      : `worker ${input.jobId} ${ORPHANED_WHY_TAIL}`
  return { state: "blocked", detail, why }
}

function exitedTicketOutcome(input: TicketExitFacts): TicketOutcome {
  const code = typeof input.code === "number" ? input.code : null
  if (code !== 0 && !(code === null && input.hasOutput === true)) {
    return {
      state: "blocked",
      detail: code === null ? "exit=?" : `exit=${code}`,
      why: `worker ${input.jobId} 失败：exit=${code === null ? "?" : code}`,
    }
  }
  if (input.declaredOutcome === true) {
    return { state: "done", detail: code === 0 ? "exit=0" : EXITED_WITHOUT_CODE_DETAIL, why: "" }
  }
  return {
    state: "review",
    detail: code === 0 ? UNDECLARED_EXIT_DETAIL : EXITED_WITHOUT_CODE_DETAIL,
    why: `worker ${input.jobId} ${UNDECLARED_EXIT_WHY_TAIL}`,
  }
}

function killedTicketOutcome(input: TicketExitFacts): TicketOutcome {
  const signal = typeof input.signal === "string" && input.signal !== "" ? input.signal : "?"
  return {
    state: "blocked",
    detail: `killed signal=${signal}`,
    why: `worker ${input.jobId} 被终止：signal=${signal}`,
  }
}

function lostTicketOutcome(input: TicketExitFacts): TicketOutcome {
  return { state: "blocked", detail: "lost", why: `worker ${input.jobId} 丢了：进程没了，没有退出码` }
}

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

export interface ReviewTicketLanding {
  state: FocusState
  rule: TicketReconcileRule
}

export function reviewTicketLanding(input: {
  refs: BlockedRef[]
  resolved: ResolvedRef[]
  produced: boolean
  hasEvidence: boolean
}): ReviewTicketLanding | undefined {
  if (input.refs.length === 0 && !input.produced) return undefined
  if (!input.resolved.every((ref) => ref.met)) return undefined
  if (input.produced) return { state: "done", rule: "review-settled" }
  return { state: input.hasEvidence ? "done" : "open", rule: "dependencies-met" }
}
