import type { FocusItem } from "./types.ts"

export const DEFAULT_FOCUS_WATCHDOG_MINUTES = 30

export const DEFAULT_MAX_WATCHDOG_RENEWALS = 3

export const DEFAULT_MAX_TRANSIENT_RETRIES = 2

export const TRANSIENT_RETRY_BACKOFF_MS: readonly number[] = [30_000, 120_000]

export const TRANSIENT_RETRY_SIGNAL = "transient-retry"

export type JobFailureKind = "transient" | "deterministic"

export interface JobFailureInput {
  state: string
  code?: number | null
  signal?: string | null
  logTail: string
  orphaned?: boolean
}

export interface JobFailure {
  kind: JobFailureKind
  reason: string
}

interface TransientSignal {
  label: string
  pattern: RegExp
}

const TRANSIENT_SIGNALS: readonly TransientSignal[] = [
  { label: "429", pattern: /\b(?:http(?:\/[\d.]+)?|status(?:\s+code)?|error|code)[\s:=]+429\b|\b429\s+too\s+many/iu },
  { label: "rate limit", pattern: /rate limit/iu },
  { label: "too many requests", pattern: /too many requests/iu },
  { label: "overloaded", pattern: /overloaded/iu },
  { label: "500", pattern: /\b(?:http(?:\/[\d.]+)?|status(?:\s+code)?|error|code)[\s:=]+500\b|\b500\s+internal/iu },
  { label: "502", pattern: /\b(?:http(?:\/[\d.]+)?|status(?:\s+code)?|error|code)[\s:=]+502\b|\b502\s+bad\s+gateway/iu },
  { label: "503", pattern: /\b(?:http(?:\/[\d.]+)?|status(?:\s+code)?|error|code)[\s:=]+503\b|\b503\s+service/iu },
  { label: "504", pattern: /\b(?:http(?:\/[\d.]+)?|status(?:\s+code)?|error|code)[\s:=]+504\b|\b504\s+gateway/iu },
  { label: "bad gateway", pattern: /bad gateway/iu },
  { label: "service unavailable", pattern: /service unavailable/iu },
  { label: "ECONNRESET", pattern: /\bECONNRESET\b/iu },
  { label: "ETIMEDOUT", pattern: /\bETIMEDOUT\b/iu },
  { label: "EAI_AGAIN", pattern: /\bEAI_AGAIN\b/iu },
  { label: "ENOTFOUND", pattern: /\bENOTFOUND\b/iu },
  { label: "socket hang up", pattern: /socket hang up/iu },
  { label: "fetch failed", pattern: /fetch failed/iu },
  { label: "network error", pattern: /network error/iu },
  { label: "index.lock", pattern: /unable to create '[^']*index\.lock'/iu },
  { label: "stall", pattern: /\bno (?:worker )?output for [^\n]*— stopped/u },
]

export function classifyJobFailure(input: JobFailureInput): JobFailure {
  if (input.orphaned === true) {
    return { kind: "deterministic", reason: "orphaned：重启续跑单独处理，不进入瞬时重试" }
  }
  if (input.state === "running" || input.state === "queued") {
    return { kind: "deterministic", reason: `job 还在 ${input.state}，不算失败` }
  }
  const hit = TRANSIENT_SIGNALS.find((signal) => signal.pattern.test(input.logTail))
  if (hit !== undefined) return { kind: "transient", reason: `日志出现瞬时故障特征 ${hit.label}` }
  return { kind: "deterministic", reason: `日志没有瞬时可自愈特征（${failureLabel(input)}）` }
}

function failureLabel(input: JobFailureInput): string {
  if (typeof input.signal === "string" && input.signal !== "") return `signal=${input.signal}`
  if (typeof input.code === "number") return `exit=${input.code}`
  return `state=${input.state}`
}

export function transientRetryDelayMs(attemptIndex: number): number {
  const last = TRANSIENT_RETRY_BACKOFF_MS.length - 1
  const wanted = Number.isFinite(attemptIndex) ? Math.floor(attemptIndex) : 0
  const index = Math.min(Math.max(0, wanted), last)
  return TRANSIENT_RETRY_BACKOFF_MS[index] as number
}

export function nextWatchdogAt(now: Date, minutes: number): string {
  const span = (Number.isFinite(minutes) ? Math.max(0, minutes) : 0) * 60_000
  return new Date(now.getTime() + span).toISOString()
}

export function canRenewWatchdog(
  item: Pick<FocusItem, "watchdogRenewals">,
  maxRenewals: number = DEFAULT_MAX_WATCHDOG_RENEWALS,
): boolean {
  const renewals = item.watchdogRenewals ?? 0
  const cap = Number.isFinite(maxRenewals) ? Math.max(0, Math.trunc(maxRenewals)) : 0
  return renewals < cap
}

export function focusWatchdogDueAt(
  item: Pick<FocusItem, "nextCheckAt" | "updatedAt">,
  watchdogMinutes: number,
): number {
  const next = Date.parse(item.nextCheckAt ?? "")
  if (Number.isFinite(next)) return next
  const updated = Date.parse(item.updatedAt)
  if (!Number.isFinite(updated)) return Number.NaN
  return updated + watchdogMinutes * 60_000
}

export interface WatchdogDueInput {
  nowMs: number
  watchdogMinutes: number
  hasOpenUserQuestion?: boolean
}

export interface WatchdogPromptItem {
  id: string
  state: string
  title: string
  stage?: string
  checkpoint?: string
  stalledMinutes: number
  renewals: number
  maxRenewals: number
  note?: string
  leaseJobId?: string
  updatedAt?: string
  nextCheckAt?: string
}

export interface WatchdogPromptFacts {
  nowMs: number
  watchdogMinutes: number
  maxRenewals: number
}

export function watchdogPromptItem(item: FocusItem, facts: WatchdogPromptFacts): WatchdogPromptItem {
  const updatedAt = Date.parse(item.updatedAt)
  const stalled = Number.isFinite(updatedAt) ? facts.nowMs - updatedAt : 0
  return {
    id: item.id,
    state: item.state,
    title: item.title ?? item.text,
    ...(item.stage === undefined ? {} : { stage: item.stage }),
    ...(item.checkpoint === undefined ? {} : { checkpoint: item.checkpoint }),
    stalledMinutes: Math.max(0, Math.floor(stalled / 60_000)),
    renewals: item.watchdogRenewals ?? 0,
    maxRenewals: Math.max(0, Math.trunc(facts.maxRenewals)),
    ...(item.watchdogNote === undefined ? {} : { note: item.watchdogNote }),
    ...(item.leaseJobId === undefined ? {} : { leaseJobId: item.leaseJobId }),
    ...(item.updatedAt === "" ? {} : { updatedAt: item.updatedAt }),
    ...(item.nextCheckAt === undefined ? {} : { nextCheckAt: item.nextCheckAt }),
  }
}

export function isFocusWatchdogDue(item: FocusItem, opts: WatchdogDueInput): boolean {
  if (!(opts.watchdogMinutes > 0)) return false
  if (item.state === "done" || item.state === "dropped") return false
  if (item.state === "blocked") {
    if (opts.hasOpenUserQuestion === true) return false
    if (hasPendingSignal(item, opts.nowMs)) return false
  }
  const dueAt = focusWatchdogDueAt(item, opts.watchdogMinutes)
  return Number.isFinite(dueAt) && opts.nowMs >= dueAt
}

function hasPendingSignal(item: FocusItem, nowMs: number): boolean {
  return (item.blockedBy ?? []).some((ref) => ref.kind === "signal" && Date.parse(ref.until) > nowMs)
}
