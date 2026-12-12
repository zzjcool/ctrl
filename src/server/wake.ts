import { isSessionEvent, openSession, readRecords } from "../engine/durable.ts"
import { listJobs, readJobLog, readJobMeta, updateJobMeta } from "../jobs/store.ts"
import type { JobView } from "../jobs/store.ts"
import { renderStream } from "../jobs/stream.ts"
import { formatElapsed } from "../jobs/tools.ts"
import { evidenceFromLog } from "../jobs/evidence.ts"
import { repoAlertText, stripRepoAlertLines } from "../jobs/repo-ledger.ts"
import { getIntSetting } from "../settings/settings.ts"
import { getProposalByJob } from "../memory/proposals.ts"
import type { Proposal } from "../memory/proposals.ts"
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
import {
  FOCUS_NOTICE_META_PREFIX,
  focusOfJob,
  jobNeedsNotice,
  jobNotice,
  outcomeOfJob,
  writeFocusNotice,
  type FocusNoticeWriter,
} from "./focus-notice.ts"
import type { FocusNoticeKind } from "../kernel/events/notice.ts"
import { deleteMetaPrefix } from "../memory/db.ts"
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

export type { Waker } from "./route-shared.ts"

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

export function noticeWriter(ctx: AppContext): FocusNoticeWriter {
  return {
    db: () => ctx.memory.handle(),
    session: () => openSession(LOG_ID, { home: ctx.agentHome }),
    publish: (event) => {
      ctx.eventBus?.publish("events.append", { seq: event.seq })
    },
    warn,
  }
}

export function deliverJobNotice(ctx: AppContext, job: JobView): boolean {
  const writer = noticeWriter(ctx)
  const focus = focusOfJob(writer, job)
  if (!jobNeedsNotice(job, focus)) return true
  const result = writeFocusNotice(writer, jobNotice({ job, focus, outcome: outcomeOfJob(ctx.agentHome, job), detail: jobDetail(ctx, job) }))
  if (result.kind === "failed") {
    warn(`the focus notice for job ${job.id} could not be written: ${result.error}`)
    return false
  }
  if (result.kind === "duplicate") return true
  if (focus !== undefined) {
    ctx.eventBus?.publish("focus.update", { id: focus.id, state: focus.state })
  }
  return true
}

function jobDetail(ctx: AppContext, job: JobView): string {
  const proposal = proposalForJob(ctx, job.id)
  if (proposal !== undefined && proposalWakeApplies(proposal)) return proposalWakeText(job, proposal)
  const alert = repoAlertText(job)
  if (alert !== "") return alert
  return lastLogLine(ctx.agentHome, job)
}

function lastLogLine(agentHome: string, job: JobView): string {
  try {
    const text = readJobLog(agentHome, job.id, { lines: 0 }).text
    const lines = text.split("\n").map((line) => line.trim()).filter((line) => line !== "")
    return lines[lines.length - 1] ?? ""
  } catch {
    return ""
  }
}

export function attentionNotice(
  ctx: AppContext,
  input: {
    focusId: string
    kind: FocusNoticeKind
    title: string
    summary: string
    jobId?: string
    questionId?: string
  },
): void {
  const result = writeFocusNotice(noticeWriter(ctx), {
    focusId: input.focusId,
    kind: input.kind,
    title: input.title,
    summary: input.summary,
    ...(input.jobId === undefined ? {} : { jobId: input.jobId }),
    ...(input.questionId === undefined ? {} : { questionId: input.questionId }),
  })
  if (result.kind === "failed") {
    warn(`the focus notice for ${input.focusId} could not be written: ${result.error}`)
  }
}

export function clearAttentionNotices(ctx: AppContext, focusId: string): void {
  const db = ctx.memory.handle()
  if (db === undefined) return
  try {
    deleteMetaPrefix(db, `${FOCUS_NOTICE_META_PREFIX}${focusId}\u0000`)
  } catch (error) {
    warn(`could not clear the focus notices of ${focusId}: ${errorMessage(error)}`)
  }
}

export function createWaker(ctx: AppContext): Waker {
  let stopped = false
  const suppressed = new Set<string>()

  return {
    notify(job) {
      if (stopped) return
      if (suppressed.has(job.id)) {
        warn(`no focus notice for job ${job.id}: the user stopped it`)
        return
      }
      if (alreadyNotified(ctx.agentHome, job.id)) return
      if (!deliverJobNotice(ctx, job)) return
      markNotified(ctx.agentHome, job.id)
    },
    suppress(jobId) {
      suppressed.add(jobId)
      warn(`no focus notice will be written for job ${jobId}: the user stopped it`)
    },
    stop() {
      stopped = true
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
    warn(`could not read the log to check ${marked.length} recorded notice(s)`)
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
    if (record.type === "focus_notice") {
      texts.push(typeof record.data.jobId === "string" ? record.data.jobId : record.data.focusId)
      continue
    }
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
    warn(`could not record the focus notice for job ${id}: ${errorMessage(error)}`)
    return false
  }
  return true
}

function warn(message: string): void {
  process.stderr.write(`ctrl: ${message}\n`)
}
