import { isSessionEvent, openSession, readRecords } from "../engine/durable.ts"
import type { Session } from "../engine/durable.ts"
import { listJobs, readJobLog, readJobMeta, updateJobMeta } from "../jobs/store.ts"
import type { JobView } from "../jobs/store.ts"
import { renderStream } from "../jobs/stream.ts"
import { formatElapsed } from "../jobs/tools.ts"
import { evidenceFromLog } from "../jobs/evidence.ts"
import { repoAlertText, stripRepoAlertLines } from "../jobs/repo-ledger.ts"
import { getProposalByJob } from "../memory/proposals.ts"
import type { Proposal, ProposalReason } from "../memory/proposals.ts"
import { getIntSetting } from "../settings/settings.ts"
import { LOG_ID, logPath } from "./agents.ts"
import { runTurn, stopQuietActive, stopQuietRemaining } from "./agent-routes.ts"
import type { AppContext, Waker } from "./route-shared.ts"

export const WAKE_PREFIX = "[ctrl] worker"

export const PROPOSAL_WAKE_PREFIX = "[ctrl]"

const REASON_WAKE_TEXT: Record<ProposalReason, string> = {
  green: "全绿——直接 apply_proposal 合入，合完再跑一遍验证。",
  verification_failed: "验证没过，不会自动合；让它改到全绿，或写一句理由 discard。",
  no_changes: "worker 没改出任何东西，没什么可合的；要改就重新 self_edit。",
  timeout: "跑太久被停掉了，结果不完整，不会自动合；拆小一点重新 self_edit，或写一句理由 discard。",
  worker_failed: "worker 自己失败了，结果不可信，不会自动合；查一下再 self_edit，或写一句理由 discard。",
  settle_refused:
    "settle 被闸门拒绝了：找不到这个分支的 worktree，主仓库没被碰过；改动可能还在磁盘上，得人工看一下再处理。",
  post_boot_failed: "合进去之后启动自检没过，supervisor 已经回滚到 known-good；这个提案算失败，别当它生效，查一下再 self_edit。",
  experience_failed: "合进去之后 experience 脚本没过，supervisor 已经回滚到 known-good；这个提案算失败，别当它生效，查一下再 self_edit。",
  pre_merge_experience_failed:
    "四项全绿，但自动合入前的 experience 没过，所以根本还没合进去，提案仍然开着；experience 修好后再 apply_proposal，或写一句理由 discard。",
  post_boot_experience_failed:
    "启动自检的 experience 没过，supervisor 已经回滚到 known-good，提案标了 failed 并清空了合并记录；别当它生效，查一下再 self_edit。",
  timeout_green:
    "worker 被超时杀掉了，但四项验证全绿；可以直接 apply_proposal 合入（UI-only 会自动合），合完再跑一遍验证。",
  auto_applied: "四项全绿且只动了 UI，已经自动合入，不用再 apply_proposal；看一眼结果就行。",
  manual:
    "这个 diff 动了闸门依赖的受保护文件，apply_proposal 不会合入，必须由外层人工合并。",
  manual_merged:
    "这个提案动了闸门依赖的受保护文件，已经由外层手工合入，合并审计记下了这一笔；不用再 apply_proposal，跑一遍验证确认结果就行。",
}

const UNKNOWN_REASON_TEXT = "没有记录失败原因（老提案），不确定能不能合；看一眼 diff 和测试再决定 apply 还是 discard。"

const UNKNOWN_REASON_OPEN_TEXT = "验证全绿（老提案没记 reason），可以 apply_proposal 合入，合完再跑一遍验证。"

export { WAKE_TAIL_LINES } from "../settings/defaults.ts"

export const WAKE_TAIL_CHARS = 1_200

export { WAKE_EVIDENCE_CHARS, evidenceBlock, evidenceFromLog } from "../jobs/evidence.ts"

export const PENDING_WAKE_LIMIT = 50

export const PENDING_WAKE_WINDOW_MS = 24 * 60 * 60 * 1_000

const PENDING_WAKE_SCAN_LIMIT = 200

export function wakeText(job: JobView, agentHome = ""): string {
  const code = job.code
  const signal = typeof job.signal === "string" && job.signal !== "" ? job.signal : undefined
  const noisy = (code !== undefined && code !== 0) || signal !== undefined
  const exit = noisy && code !== undefined ? `, exit ${code}` : noisy && signal !== undefined ? `, signal ${signal}` : ""
  const head = `${WAKE_PREFIX} ${job.id} finished (${job.state}${exit}, ${formatElapsed(job.elapsedMs)}) — report the result to the user.`
  const alert = repoAlertText(job)
  const evidence = jobEvidence(agentHome, job)
  const tail = jobTail(agentHome, job)
  const parts = [head, alert, evidence, tail].filter((part) => part !== "")
  const text = parts.join("\n\n")
  return text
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

export function proposalWakeText(job: JobView, proposal: Proposal): string {
  const lead = `${PROPOSAL_WAKE_PREFIX} ${job.id} finished → proposal ${proposal.id}`
  const reason = proposal.reason ?? null
  if (reason === "manual") {
    const scope = oneLine(proposal.diffstat ?? "")
    return scope === "" ? `${lead} ${REASON_WAKE_TEXT.manual}` : `${lead} ${REASON_WAKE_TEXT.manual} 改动范围：${scope}`
  }
  if (reason !== null) return `${lead} ${REASON_WAKE_TEXT[reason]}`
  if (proposal.status === "open") return `${lead} ${UNKNOWN_REASON_OPEN_TEXT}`
  return `${lead} ${UNKNOWN_REASON_TEXT}`
}

function oneLine(text: string): string {
  return text.replace(/\s+/gu, " ").trim()
}

export function wakeTextFor(job: JobView, proposal: Proposal | undefined, agentHome = ""): string {
  if (proposal === undefined) return wakeText(job, agentHome)
  if (proposal.status !== "open" && proposal.status !== "failed") return wakeText(job, agentHome)
  const alert = repoAlertText(job)
  const text = proposalWakeText(job, proposal)
  return alert === "" ? text : `${text}\n\n${alert}`
}

export type { Waker } from "./route-shared.ts"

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

export function createWaker(ctx: AppContext): Waker {
  let stopped = false
  let quietTimer: NodeJS.Timeout | undefined
  const pending: JobView[] = []
  const suppressed = new Set<string>()

  const deliver = (job: JobView): boolean => {
    let log: Session
    try {
      log = openSession(LOG_ID, { home: ctx.agentHome })
    } catch (error) {
      warn(`could not open the log to report job ${job.id}: ${errorMessage(error)}`)
      return false
    }
    const text = wakeTextFor(job, proposalForJob(ctx, job.id), ctx.agentHome)
    return deliverWake(ctx, log, text)
  }

  const enqueue = (job: JobView): void => {
    const at = pending.findIndex((queued) => queued.id === job.id)
    if (at >= 0) {
      pending[at] = job
      warn(`the wake for job ${job.id} was already queued — refreshed it in place instead of queueing a duplicate`)
      return
    }
    pending.push(job)
  }

  const scheduleQuietDrain = (): void => {
    if (stopped || quietTimer !== undefined) return
    const remaining = stopQuietRemaining(ctx)
    if (remaining <= 0) return
    const timer = setTimeout(() => {
      quietTimer = undefined
      if (stopped) return
      if (stopQuietActive(ctx)) {
        scheduleQuietDrain()
        return
      }
      const delayed = pending.length
      warn(`the quiet window closed — retrying ${delayed} delayed wake(s)`)
      drainPending()
    }, remaining)
    timer.unref?.()
    quietTimer = timer
  }

  const holdWhileQuiet = (job: JobView | undefined): boolean => {
    if (!stopQuietActive(ctx)) return false
    const remaining = stopQuietRemaining(ctx)
    scheduleQuietDrain()
    const what = job === undefined ? "the wake queue" : `the wake for job ${job.id}`
    warn(`${what} is delayed ${Math.ceil(remaining / 1_000)}s: a user stop opened the quiet window; it stays queued`)
    return true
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
        scheduleQuietDrain()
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
        scheduleQuietDrain()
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
      if (quietTimer !== undefined) {
        clearTimeout(quietTimer)
        quietTimer = undefined
      }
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
  const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : PENDING_WAKE_LIMIT
  if (cap === 0) return []
  const pending = recentFinishedJobs(agentHome, now).filter((job) => !notified(job))
  return pending.slice(-cap).reverse()
}

export function wakesMissingFromLog(agentHome: string, now = Date.now()): JobView[] {
  const marked = recentFinishedJobs(agentHome, now).filter((job) => notified(job))
  if (marked.length === 0) return []
  const wakes = loggedWakes(agentHome)
  if (wakes === undefined) {
    warn(`could not read the log to check ${marked.length} recorded wake(s)`)
    return []
  }
  return marked.filter((job) => !wakes.some((text) => text.includes(job.id)))
}

function recentFinishedJobs(agentHome: string, now: number): JobView[] {
  const recent: JobView[] = []
  for (const job of listJobs(agentHome, { limit: PENDING_WAKE_SCAN_LIMIT, now })) {
    if (job.state === "running") continue
    if (job.state === "queued") continue
    if (now - finishedAt(job) > PENDING_WAKE_WINDOW_MS) continue
    recent.push(job)
  }
  return recent
}

function finishedAt(job: JobView): number {
  const parsed = Date.parse(job.exitedAt ?? job.startedAt)
  return Number.isFinite(parsed) ? parsed : 0
}

function notified(job: JobView): boolean {
  return typeof job.notifiedAt === "string" && job.notifiedAt !== ""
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
