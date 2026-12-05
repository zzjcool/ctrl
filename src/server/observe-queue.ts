import type { DatabaseSync } from "node:sqlite"
import { readGitHygiene, readMergeAudit, readWorkers } from "./diagnostics.ts"
import type { DiagnosticsMergeAudit, GitHygieneStats, WorkerStats } from "./diagnostics.ts"
import { scanOrphanJobDirs } from "./jobs-orphans.ts"
import { agentDisk } from "./observe-disk.ts"
import { count, messageOf } from "./observe-math.ts"
import type {
  ObserveDisk,
  ObserveJobsDirs,
  ObserveMergeAudit,
  ObserveQueueSection,
  ObserveQueueGit,
  ObserveQueueWorkers,
} from "./observe-types.ts"
import {
  OBSERVE_QUEUE_TTL_MS,
  emptyDisk,
  emptyJobsDirs,
  emptyMergeAudit,
  emptyQueueGit,
  emptyQueueWorkers,
} from "./observe-types.ts"

export const PENDING_EXPENSIVE_NOTE = "贵部分（worker/git/合并审计）还在后台算，几秒后刷新，或加 ?fresh=1 同步等它算完"

export interface ObserveExpensive {
  readAt: number
  workers: WorkerStats | null
  git: GitHygieneStats | null
  mergeAudit: DiagnosticsMergeAudit | null
  jobsDirs: ObserveJobsDirs
  disk: ObserveDisk
  errors: Record<string, string>
  error: string | null
}

export interface ObserveExpensiveInput {
  db: DatabaseSync
  agentHome: string
  repoRoot: string
  baseBranch: string
}

let cachedExpensive: ObserveExpensive | undefined

let inflight: Promise<ObserveExpensive> | undefined

async function guarded<T>(
  name: string,
  errors: Record<string, string>,
  run: () => T | Promise<T>,
): Promise<T | null> {
  try {
    return await run()
  } catch (error) {
    errors[name] = `${name}: ${messageOf(error)}`
    return null
  }
}

function guardedSync<T>(name: string, errors: Record<string, string>, run: () => T): T | null {
  try {
    return run()
  } catch (error) {
    errors[name] = `${name}: ${messageOf(error)}`
    return null
  }
}

function errorText(errors: Record<string, string>): string | null {
  const found = Object.values(errors).filter((value) => value !== "")
  return found.length === 0 ? null : found.join("；")
}

export async function computeExpensive(input: ObserveExpensiveInput): Promise<ObserveExpensive> {
  const readAt = Date.now()
  const errors: Record<string, string> = {}
  try {
    const gitTask = guarded("git", errors, () => readGitHygiene(input.db, input.repoRoot))
    const auditTask = guarded("mergeAudit", errors, () => readMergeAudit(input.db, input.repoRoot, input.baseBranch))
    const workers = await guarded("workers", errors, () => readWorkers(input.db, input.agentHome))
    const [gitStats, mergeAudit] = await Promise.all([gitTask, auditTask])
    if (mergeAudit !== null && !mergeAudit.ok) errors.mergeAudit = `mergeAudit: ${mergeAudit.error}`
    const jobsDirs =
      guardedSync("jobsDirs", errors, () => {
        const scan = scanOrphanJobDirs(input.agentHome)
        return {
          total: scan.total,
          orphan: scan.orphan,
          totalBytes: scan.totalBytes,
          orphanBytes: scan.orphanBytes,
          unrecorded: scan.unrecorded,
          unrecordedBytes: scan.unrecordedBytes,
          preLedger: scan.preLedger,
          preLedgerBytes: scan.preLedgerBytes,
          ledgerStart: scan.ledgerStart,
        }
      }) ?? emptyJobsDirs()
    const disk = guardedSync("disk", errors, () => agentDisk(input.agentHome)) ?? emptyDisk()
    return {
      readAt,
      workers,
      git: gitStats,
      mergeAudit,
      jobsDirs,
      disk,
      errors,
      error: errorText(errors),
    }
  } catch (error) {
    return {
      readAt,
      workers: null,
      git: null,
      mergeAudit: null,
      jobsDirs: emptyJobsDirs(),
      disk: emptyDisk(),
      errors,
      error: errorText({ ...errors, expensive: messageOf(error) }),
    }
  }
}

function refresh(input: ObserveExpensiveInput): Promise<ObserveExpensive> {
  if (inflight !== undefined) return inflight
  const started = computeExpensive(input).then((value) => {
    cachedExpensive = value
    return value
  })
  inflight = started
  const settle = (): void => {
    if (inflight === started) inflight = undefined
  }
  void started.then(settle, settle)
  return started
}

export async function getObserveExpensive(
  input: ObserveExpensiveInput,
  opts: { fresh: boolean; now: number },
): Promise<ObserveExpensive | undefined> {
  if (opts.fresh) return refresh(input)
  const current = cachedExpensive
  if (current === undefined) {
    void refresh(input).catch(() => undefined)
    return undefined
  }
  if (opts.now - current.readAt >= OBSERVE_QUEUE_TTL_MS) void refresh(input).catch(() => undefined)
  return current
}

export function __resetObserveQueueCacheForTests(): void {
  cachedExpensive = undefined
  inflight = undefined
}

export function workersView(workers: WorkerStats | null): ObserveQueueWorkers {
  if (workers === null) return emptyQueueWorkers()
  return {
    total: count(workers.total),
    succeeded: count(workers.succeeded),
    failed: count(workers.failed),
    timedOut: count(workers.timedOut),
    killed: count(workers.killed),
    running: count(workers.running),
    queued: count(workers.queued),
    successRate: workers.total > 0 ? workers.successRate : null,
    timeoutRate: workers.total > 0 ? workers.timeoutRate : null,
  }
}

export function gitView(git: GitHygieneStats | null): ObserveQueueGit {
  if (git === null) return emptyQueueGit()
  return {
    worktrees: count(git.worktrees),
    selfBranches: count(git.selfBranches),
    workerBranches: count(git.workerBranches),
    pendingEdits: count(git.pendingEdits),
  }
}

export function mergeAuditView(audit: DiagnosticsMergeAudit | null): ObserveMergeAudit {
  if (audit === null || !audit.ok) return emptyMergeAudit()
  return {
    ok: true,
    totalMerges: count(audit.totalMerges),
    audited: count(audit.audited),
    unaudited: count(audit.unaudited),
    coverageRatio: typeof audit.coverageRatio === "number" ? audit.coverageRatio : null,
  }
}

export function observeQueueSection(expensive: ObserveExpensive | undefined, now: number): ObserveQueueSection {
  if (expensive === undefined) {
    return {
      cachedAt: null,
      stale: true,
      workers: emptyQueueWorkers(),
      jobsDirs: emptyJobsDirs(),
      git: emptyQueueGit(),
      disk: emptyDisk(),
      mergeAudit: emptyMergeAudit(),
      error: null,
    }
  }
  return {
    cachedAt: new Date(expensive.readAt).toISOString(),
    stale: now - expensive.readAt >= OBSERVE_QUEUE_TTL_MS,
    workers: workersView(expensive.workers),
    jobsDirs: expensive.jobsDirs,
    git: gitView(expensive.git),
    disk: expensive.disk,
    mergeAudit: mergeAuditView(expensive.mergeAudit),
    error: expensive.error,
  }
}

export function unavailableMetrics(expensive: ObserveExpensive | undefined): Record<string, string> {
  if (expensive === undefined) {
    return {
      "workers.timeoutRate": PENDING_EXPENSIVE_NOTE,
      "mergeAudit.recentUnaudited": PENDING_EXPENSIVE_NOTE,
      "git.worktrees": PENDING_EXPENSIVE_NOTE,
    }
  }
  const found: Record<string, string> = {}
  const fail = (name: string): string => `贵部分算失败：${expensive.errors[name] ?? "未知原因"}`
  if (expensive.workers === null) found["workers.timeoutRate"] = fail("workers")
  if (expensive.git === null) found["git.worktrees"] = fail("git")
  if (expensive.mergeAudit === null || !expensive.mergeAudit.ok) {
    found["mergeAudit.recentUnaudited"] = fail("mergeAudit")
  }
  return found
}
