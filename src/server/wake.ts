import { isSessionEvent, openSession, readRecords } from "../engine/durable.ts"
import type { Session } from "../engine/durable.ts"
import { listJobs, readJobLog, readJobMeta, updateJobMeta } from "../jobs/store.ts"
import type { JobView } from "../jobs/store.ts"
import { renderStream } from "../jobs/stream.ts"
import { formatElapsed } from "../jobs/tools.ts"
import { evidenceFromLog } from "../jobs/evidence.ts"
import { repoAlertText, stripRepoAlertLines } from "../jobs/repo-ledger.ts"
import { getProposalByJob } from "../memory/proposals.ts"
import type { Proposal } from "../memory/proposals.ts"
import { getIntSetting } from "../settings/settings.ts"
import {
  PENDING_WAKE_LIMIT,
  PENDING_WAKE_SCAN_LIMIT,
  PROPOSAL_WAKE_PREFIX,
  WAKE_TAIL_CHARS,
  missingWakes,
  pendingWakeCap,
  pickPendingWakes,
  proposalWakeApplies,
  proposalWakeText,
  wakeHead,
  wakeNotified,
  wakeRecent,
} from "../kernel/queue/wake.ts"
import { LOG_ID, logPath } from "./agents.ts"
import { runTurn, stopQuietActive, stopQuietRemaining } from "./agent-routes.ts"
import type { AppContext, Waker } from "./route-shared.ts"
import { errorMessage } from "../shared/strings.ts"

export {
  PENDING_WAKE_LIMIT,
  PENDING_WAKE_WINDOW_MS,
  PROPOSAL_WAKE_PREFIX,
  WAKE_PREFIX,
  WAKE_TAIL_CHARS,
  proposalWakeText,
} from "../kernel/queue/wake.ts"

export { WAKE_TAIL_LINES } from "../settings/defaults.ts"

export { WAKE_EVIDENCE_CHARS, evidenceBlock, evidenceFromLog } from "../jobs/evidence.ts"

export function wakeText(job: JobView, agentHome = ""): string {
  const head = wakeHead(job, formatElapsed(job.elapsedMs))
  const alert = repoAlertText(job)
  const evidence = jobEvidence(agentHome, job)
  const tail = jobTail(agentHome, job)
  const parts = [head, alert, evidence, tail].filter((part) => part !== "")
  return parts.join("\n\n")
}

function jobEvidence(agentHome: string, job: JobView): string {
  try {
    const log = readJobLog(agentHome, job.id, { lines: 0 })
    const block = evidenceFromLog(log.text)
    return block === "" ? "" : `evidence:\n${block}`
  } catch {
    return ""
  }
}

function jobTail(agentHome: string, job: JobView): string {
  const lines = getIntSetting("wakeTailLines")
  if (lines <= 0) return ""
  try {
    const log = readJobLog(agentHome, job.id, { lines: 0 })
    const rendered = renderStream(log.text, { maxLines: lines }).trimEnd()
    const flat = stripRepoAlertLines(rendered.replace(/\n{3,}/gu, "\n\n"), job).trimEnd()
    if (flat === "") return ""
    const clipped = flat.length <= WAKE_TAIL_CHARS ? flat : `…${flat.slice(flat.length - WAKE_TAIL_CHARS)}`
    return `last ${lines} lines:\n${clipped}`
  } catch {
    return ""
  }
}

export function wakeTextFor(job: JobView, proposal: Proposal | undefined, agentHome = ""): string {
  if (proposal === undefined) return wakeText(job, agentHome)
  if (!proposalWakeApplies(proposal)) return wakeText(job, agentHome)
  const alert = repoAlertText(job)
  const text = proposalWakeText(job, proposal)
  return alert === "" ? text : `${text}\n\n${alert}`
}

export type { Waker } from "./route-shared.ts"

export interface WakerTiming {
  now: () => number
  setTimer: (run: () => void, ms: number) => () => void
}

const wallClock: WakerTiming = {
  now: () => Date.now(),
  setTimer(run, ms) {
    const timer = setTimeout(run, ms)
    timer.unref?.()
    return () => clearTimeout(timer)
  },
}

export function deliverWake(ctx: AppContext, log: Session, text: string): boolean {
  if (stopQuietActive(ctx)) {
    warn(
      `wake delivery is paused for ${Math.ceil(stopQuietRemaining(ctx) / 1_000)}s: a user stop opened the quiet window`,
    )
    return false
  }
  let refused = false
  const started = ctx.turns.start(LOG_ID, (signal) =>
    runTurn(ctx, log, text, signal, "wake", undefined, () => {
      refused = true
    }),
  )
  if (!started) {
    warn("wake delivery was refused: a turn is already running for this agent")
    return false
  }
  if (refused) {
    warn("wake delivery was refused by the quiet-window guard — the wake must be retried, not marked delivered")
    return false
  }
  return true
}

function deliverJob(ctx: AppContext, job: JobView): boolean {
  let log: Session
  try {
    log = openSession(LOG_ID, { home: ctx.agentHome })
  } catch (error) {
    warn(`could not open the log to report job ${job.id}: ${errorMessage(error)}`)
    return false
  }
  return deliverWake(ctx, log, wakeTextFor(job, proposalForJob(ctx, job.id), ctx.agentHome))
}

export function createWaker(ctx: AppContext, timing: Partial<WakerTiming> = {}): Waker {
  const clock: WakerTiming = { ...wallClock, ...timing }
  let stopped = false
  let cancelQuiet: (() => void) | undefined
  const pending: JobView[] = []
  const suppressed = new Set<string>()

  const quietLeft = (): number => stopQuietRemaining(ctx, clock.now())

  const deliver = (job: JobView): boolean => deliverJob(ctx, job)

  const enqueue = (job: JobView): void => {
    const at = pending.findIndex((queued) => queued.id === job.id)
    if (at >= 0) {
      pending[at] = job
      warn(`the wake for job ${job.id} was already queued — refreshed it in place instead of queueing a duplicate`)
      return
    }
    pending.push(job)
  }

  const armQuietDrain = (remaining: number): void => {
    if (stopped || cancelQuiet !== undefined) return
    cancelQuiet = clock.setTimer(() => {
      cancelQuiet = undefined
      if (stopped) return
      const left = quietLeft()
      if (left > 0) {
        armQuietDrain(left)
        return
      }
      const delayed = pending.length
      warn(`the quiet window closed — retrying ${delayed} delayed wake(s)`)
      drainPending()
    }, Math.max(0, remaining))
  }

  const holdWhileQuiet = (job: JobView | undefined): boolean => {
    const remaining = quietLeft()
    if (remaining <= 0) return false
    armQuietDrain(remaining)
    const what = job === undefined ? "the wake queue" : `the wake for job ${job.id}`
    warn(`${what} is delayed ${Math.ceil(remaining / 1_000)}s: a user stop opened the quiet window; it stays queued`)
    return true
  }

  const retryIfQuiet = (): void => {
    const remaining = quietLeft()
    if (remaining > 0) armQuietDrain(remaining)
  }

  const drainPending = (): void => {
    while (pending.length > 0) {
      if (ctx.turns.isRunning(LOG_ID)) return
      const job = pending[0] as JobView
      if (suppressed.has(job.id)) {
        warn(`dropping the queued wake for job ${job.id}: the user stopped it`)
        pending.shift()
        continue
      }
      if (!deliver(job)) {
        warn(`could not deliver the wake for job ${job.id} yet — keeping it queued`)
        retryIfQuiet()
        return
      }
      markNotified(ctx.agentHome, job.id)
      pending.shift()
    }
  }

  return {
    notify(job) {
      if (stopped) return
      if (suppressed.has(job.id)) {
        warn(`no wake for job ${job.id}: the user stopped it`)
        return
      }
      if (alreadyNotified(ctx.agentHome, job.id)) return
      if (holdWhileQuiet(job)) {
        enqueue(job)
        return
      }
      if (ctx.turns.isRunning(LOG_ID)) {
        warn(`the wake for job ${job.id} waits for the running turn to settle`)
        enqueue(job)
        return
      }
      if (!deliver(job)) {
        enqueue(job)
        retryIfQuiet()
        return
      }
      markNotified(ctx.agentHome, job.id)
    },
    drain() {
      if (stopped) return
      if (pending.length === 0) return
      if (holdWhileQuiet(pending[0])) return
      drainPending()
    },
    queued() {
      return pending.length
    },
    suppress(jobId) {
      suppressed.add(jobId)
      const at = pending.findIndex((queued) => queued.id === jobId)
      if (at >= 0) pending.splice(at, 1)
      warn(`no wake will be delivered for job ${jobId}: the user stopped it`)
    },
    stop() {
      stopped = true
      cancelQuiet?.()
      cancelQuiet = undefined
      pending.length = 0
      suppressed.clear()
    },
  }
}

function proposalForJob(ctx: AppContext, jobId: string): Proposal | undefined {
  const db = ctx.memory.handle()
  if (db === undefined) return undefined
  try {
    return getProposalByJob(db, jobId)
  } catch (error) {
    warn(`could not look up the proposal for job ${jobId}: ${errorMessage(error)}`)
    return undefined
  }
}

export function pendingWakeJobs(agentHome: string, limit = PENDING_WAKE_LIMIT, now = Date.now()): JobView[] {
  const cap = pendingWakeCap(limit)
  if (cap === 0) return []
  const pending = recentFinishedJobs(agentHome, now).filter((job) => !wakeNotified(job))
  return pickPendingWakes(pending, cap)
}

export function wakesMissingFromLog(agentHome: string, now = Date.now()): JobView[] {
  const marked = recentFinishedJobs(agentHome, now).filter((job) => wakeNotified(job))
  if (marked.length === 0) return []
  const wakes = loggedWakes(agentHome)
  if (wakes === undefined) {
    warn(`could not read the log to check ${marked.length} recorded wake(s)`)
    return []
  }
  return missingWakes(marked, wakes)
}

function recentFinishedJobs(agentHome: string, now: number): JobView[] {
  const recent: JobView[] = []
  for (const job of listJobs(agentHome, { limit: PENDING_WAKE_SCAN_LIMIT, now })) {
    if (!wakeRecent(job, now)) continue
    recent.push(job)
  }
  return recent
}

function loggedWakes(agentHome: string): string[] | undefined {
  let records: unknown[]
  try {
    records = readRecords<unknown>(logPath(agentHome))
  } catch {
    return undefined
  }
  const texts: string[] = []
  for (const record of records) {
    if (!isSessionEvent(record)) continue
    if (record.type !== "user_message") continue
    if (!record.data.text.startsWith(PROPOSAL_WAKE_PREFIX)) continue
    texts.push(record.data.text)
  }
  return texts
}

function alreadyNotified(agentHome: string, id: string): boolean {
  const meta = readJobMeta(agentHome, id)
  return meta !== undefined && meta.notifiedAt !== undefined && meta.notifiedAt !== ""
}

function markNotified(agentHome: string, id: string): boolean {
  const meta = readJobMeta(agentHome, id)
  if (meta === undefined) return false
  if (meta.notifiedAt !== undefined && meta.notifiedAt !== "") return false
  try {
    updateJobMeta(agentHome, id, { notifiedAt: new Date().toISOString() })
  } catch (error) {
    warn(`could not record the wake for job ${id}: ${errorMessage(error)}`)
    return false
  }
  return true
}

function warn(message: string): void {
  process.stderr.write(`ctrl: ${message}\n`)
}
