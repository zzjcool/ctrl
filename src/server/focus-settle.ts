import type { DatabaseSync } from "node:sqlite"
import { jobRecordFromView, syncJobRecord } from "../jobs/records.ts"
import { markJobNoResume } from "../jobs/rework.ts"
import { readJobLog, readJobOutcome } from "../jobs/store.ts"
import type { JobView } from "../jobs/store.ts"
import { createQuestion } from "../memory/questions.ts"
import type { FocusItem } from "../memory/focus.ts"
import {
  clearFocusLease,
  getFocus,
  requeueSteeredRevisionsForJob,
  settleDispatchTicket,
  transitionFocus,
} from "../memory/focus.ts"
import { bumpTransientRetries, clearTransientRetries, readTransientRetries } from "../memory/focus-watchdog.ts"
import { TRANSIENT_RETRY_SIGNAL, classifyJobFailure, transientRetryDelayMs } from "../kernel/focus/watchdog.ts"
import { getIntSetting } from "../settings/settings.ts"
import { errorMessage, oneLine } from "../shared/strings.ts"
import { advanceFocusOutcome, limitsOf } from "./focus-advance.ts"
import type { FocusAdvanceDeps } from "./focus-advance.ts"
import { applyFocusOutcome, parseStructuredFocusOutcome } from "./focus-outcome.ts"
import type { DoneReviewNotice } from "./focus-outcome.ts"
import { holdFocusForPendingRevisions } from "./focus-revisions.ts"
import { notifyQuestion, questionNotification } from "./notify.ts"
import { listFocusRevisions, markFocusRevisionSteered } from "../memory/focus.ts"
import type { FocusRevision } from "../memory/focus.ts"
import type { AppContext } from "./route-shared.ts"
import { notifyScheduler } from "./scheduler-hook.ts"
import { attentionNotice } from "./wake.ts"

export interface JobFocusSettleInput {
  db: DatabaseSync | undefined
  agentHome: string
  job: JobView
  repo?: string
  advance?: FocusAdvanceDeps
}

export function exitSummary(text: string): string {
  const lines = text.split("\n").map((line) => line.trim()).filter((line) => line !== "")
  const last = lines[lines.length - 1] ?? ""
  return last.length > 120 ? `${last.slice(0, 120)}…` : last
}

export function jobSucceeded(job: JobView): boolean {
  if (job.orphaned === true) return false
  if (job.state !== "exited") return false
  return typeof job.code !== "number" || job.code === 0
}

export function settleJobFocus(input: JobFocusSettleInput): FocusItem | undefined {
  const { db, agentHome, job } = input
  const focusId = job.focusId
  if (db === undefined) return undefined
  try {
    syncJobRecord(db, jobRecordFromView(job))
  } catch {}
  if (focusId === undefined || focusId.trim() === "") return undefined
  if (jobSucceeded(job)) clearTransientRetries(db, focusId)
  const held = holdForUnconsumed(input, focusId)
  if (held !== undefined) return held
  const target = { focusId, jobId: job.id, repo: input.repo ?? job.cwd }
  const outcome = readJobOutcome(agentHome, job.id)
  if (outcome !== undefined) {
    const settled = applyFocusOutcome(db, target, { outcome: outcome.state, detail: outcome.detail }, undefined, reviewNotifier(input))
    if (outcome.state === "done") clearTransientRetries(db, focusId)
    return settled
  }
  const log = readJobLog(agentHome, job.id, { full: true })
  const reading = parseStructuredFocusOutcome(log.text)
  if (reading?.kind === "structured") {
    if (reading.outcome.outcome === "next" && reading.outcome.reuseSession === false) {
      markJobNoResume(agentHome, job.id)
    }
    const advanced = advanceFocusOutcome(db, target, reading.outcome, input.advance).item
    if (reading.outcome.outcome === "done" || reading.outcome.outcome === "next") {
      clearTransientRetries(db, focusId)
    }
    return advanced
  }
  if (reading?.kind === "legacy") return applyFocusOutcome(db, target, reading.reading, undefined, reviewNotifier(input))
  const retried = transientRetry(db, { focusId, job, logTail: log.text, now: input.advance?.now?.() ?? new Date() })
  if (retried !== undefined) return retried
  return settleDispatchTicket(db, {
    focusId,
    jobId: job.id,
    state: job.state,
    code: typeof job.code === "number" ? job.code : null,
    signal: typeof job.signal === "string" ? job.signal : null,
    summary: exitSummary(log.text),
    hasOutput: log.text.trim() !== "",
    orphaned: job.orphaned === true,
    ...(typeof job.orphanReason === "string" ? { orphanReason: job.orphanReason } : {}),
    declaredOutcome: false,
  })
}

function reviewNotifier(input: JobFocusSettleInput): ((notice: DoneReviewNotice) => void) | undefined {
  const advance = input.advance
  if (advance?.notice === undefined) return undefined
  return (notice) => {
    try {
      advance.notice?.({
        focusId: notice.focusId,
        kind: "review",
        title: oneLine(notice.title),
        summary: notice.why,
        jobId: notice.jobId,
      })
    } catch {}
  }
}

function jobFailed(job: JobView): boolean {
  if (job.state === "failed" || job.state === "killed") return true
  return typeof job.code === "number" && job.code !== 0
}

export function transientRetryWhy(attempt: number, max: number, delayMs: number, reason: string): string {
  return `瞬时故障自动退避重试（第 ${attempt}/${max} 次，${Math.round(delayMs / 1000)}s 后重试）：${reason}`
}

function transientRetry(
  db: DatabaseSync,
  input: { focusId: string; job: JobView; logTail: string; now: Date },
): FocusItem | undefined {
  const job = input.job
  if (job.orphaned === true) return undefined
  if (!jobFailed(job)) return undefined
  const max = Math.max(0, getIntSetting("maxTransientRetries"))
  if (max === 0) return undefined
  const reported = classifyJobFailure({
    state: job.state,
    code: typeof job.code === "number" ? job.code : null,
    signal: typeof job.signal === "string" ? job.signal : null,
    logTail: input.logTail,
  })
  if (reported.kind !== "transient") return undefined
  const item = getFocus(db, input.focusId)
  if (item === undefined || item.state !== "doing") return undefined
  if (readTransientRetries(db, input.focusId) >= max) return undefined
  requeueSteeredRevisionsForJob(db, input.focusId, job.id)
  clearFocusLease(db, input.focusId)
  const attempt = bumpTransientRetries(db, input.focusId)
  const delayMs = transientRetryDelayMs(attempt - 1)
  const until = new Date(input.now.getTime() + delayMs).toISOString()
  const kept = (item.blockedBy ?? [])
    .filter((ref) => ref.kind !== "signal" || ref.name !== TRANSIENT_RETRY_SIGNAL)
    .filter((ref) => ref.kind !== "job" || ref.id !== job.id)
  return transitionFocus(db, {
    id: input.focusId,
    state: "blocked",
    blockedBy: [...kept, { kind: "signal", name: TRANSIENT_RETRY_SIGNAL, until }],
    why: transientRetryWhy(attempt, max, delayMs, reported.reason),
    evidence: [...(item.evidence ?? []), { kind: "job", id: job.id }, `transient-retry ${attempt}/${max}`],
    now: input.now,
    system: true,
    systemKind: "transient-retry",
    systemReason: `job ${job.id} failed transiently, retry ${attempt}/${max} in ${delayMs}ms`,
  })
}

function holdForUnconsumed(input: JobFocusSettleInput, focusId: string): FocusItem | undefined {
  const db = input.db
  if (db === undefined) return undefined
  const held = holdFocusForPendingRevisions({
    db,
    focusId,
    jobId: input.job.id,
    jobSucceeded: jobSucceeded(input.job),
    ...(input.advance?.now === undefined ? {} : { now: input.advance.now() }),
    ...(input.advance === undefined ? {} : { maxRelays: limitsOf(input.advance).maxRelaysPerFocus }),
  })
  if (held === undefined) return undefined
  if (held.exhausted) {
    try {
      input.advance?.notice?.({
        focusId,
        kind: "blocked_user",
        title: oneLine(held.item.title ?? held.item.text),
        summary: held.why,
        jobId: input.job.id,
      })
    } catch {}
  }
  input.advance?.notifyScheduler?.()
  return held.item
}

export function focusAdvanceDeps(ctx: AppContext): FocusAdvanceDeps {
  return {
    now: () => new Date(),
    notice: (notice) =>
      attentionNotice(ctx, {
        focusId: notice.focusId,
        kind: notice.kind,
        title: notice.title,
        summary: notice.summary,
        ...(notice.jobId === undefined ? {} : { jobId: notice.jobId }),
        ...(notice.questionId === undefined ? {} : { questionId: notice.questionId }),
      }),
    notifyScheduler: () => notifyScheduler(ctx, "job"),
    question: (input) => {
      const db = ctx.memory.handle()
      if (db === undefined) return undefined
      return createQuestion(db, {
        text: input.text,
        focusId: input.focusId,
        ...(input.options === undefined ? {} : { options: input.options }),
        ...(input.key === undefined ? {} : { key: input.key }),
      })
    },
    questionAsked: (question) => {
      notifyQuestion(questionNotification(question.text, "focus 在等这一句的回答"))
    },
    limits: () => ({
      maxRelaysPerFocus: getIntSetting("maxRelaysPerFocus"),
      maxSplitFanOut: getIntSetting("maxSplitFanOut"),
      maxGoalChildren: getIntSetting("maxGoalChildren"),
    }),
  }
}

export interface MemoryHandle {
  handle(): DatabaseSync | undefined
}

export function schedulerRevisionBindings(memory: MemoryHandle): {
  listRevisions: (focusId: string) => FocusRevision[]
  bindRevisions: (focusId: string, jobId: string, revisionIds: readonly string[]) => void
} {
  return {
    listRevisions: (focusId) => {
      const db = memory.handle()
      if (db === undefined) return []
      return listFocusRevisions(db, focusId)
    },
    bindRevisions: (focusId, jobId, revisionIds) => {
      const db = memory.handle()
      if (db === undefined) return
      try {
        for (const id of revisionIds) markFocusRevisionSteered(db, id, jobId)
      } catch (error) {
        process.stderr.write(
          `ctrl: scheduler could not bind the revisions of ${focusId} to ${jobId}: ${errorMessage(error)}\n`,
        )
      }
    },
  }
}
