import { statSync } from "node:fs"
import type { DatabaseSync } from "node:sqlite"
import { getFocus } from "../memory/focus.ts"
import type { FocusItem } from "../memory/focus.ts"
import { focusPlanLines } from "../memory/focus-progress.ts"
import type { FocusProgress } from "../memory/focus-types.ts"
import { getSetting } from "../settings/settings.ts"
import { errorMessage } from "../shared/strings.ts"
import { delegateWorktreeTaskLine } from "./delegate-worktree.ts"
import type { DelegateIsolation } from "./delegate-worktree.ts"
import { listJobRecords } from "./records.ts"
import { jobAllowsResume, NO_RESUME_FILENAME } from "./resume-flag.ts"
export { NO_RESUME_FILENAME, jobAllowsResume, markJobNoResume } from "./resume-flag.ts"
import type { ContinueJobInput, RunnerReply } from "./runner.ts"
import { isJobId, listJobs, readJob, resolveJobSession } from "./store.ts"
import type { JobState, JobView } from "./store.ts"

export const REWORK_SETTLED_STATES: readonly JobState[] = ["exited", "failed", "killed"]

export const DEFAULT_REWORK_WAIT_MS = 30 * 60_000

export const REWORK_POLL_MS = 250

export const REWORK_CANDIDATE_LIMIT = 32

export interface ReworkRunner {
  continueJob(input: ContinueJobInput): RunnerReply
}

export interface ReworkCandidate {
  job: JobView
  sessionPath: string
  cwd: string
  orphaned: boolean
}

export interface ReworkCandidateInput {
  agentHome: string
  db?: DatabaseSync
  focusId?: string
  jobId?: string
  limit?: number
}

export interface ReworkPrior {
  jobId: string
  exitedAt?: string
}

export interface ReworkMessageInput {
  task: string
  prior: ReworkPrior
  focus?: FocusProgress
}

export interface AwaitJobExitOptions {
  timeoutMs?: number
  intervalMs?: number
}


export interface SchedulerSessionInput {
  agentHome: string
  db?: DatabaseSync
  focusId: string
  warn: (line: string) => void
}

export interface SchedulerReworkSession {
  jobId: string
  sessionPath: string
  cwd: string
  orphaned: boolean
  resume?: ResumeWorktree
}

export interface ResumeWorktree {
  cwd: string
  root: string
  branch: string
}

export function reworkContinueEnabled(): boolean {
  return getSetting("workerReworkContinue") !== "off"
}

export function isSettledJobState(state: JobState): boolean {
  return REWORK_SETTLED_STATES.includes(state)
}

export function reworkCandidate(input: ReworkCandidateInput): ReworkCandidate | undefined {
  for (const id of candidateIds(input)) {
    const job = readJob(input.agentHome, id)
    if (job === undefined) continue
    if (!jobAllowsResume(input.agentHome, id)) continue
    if (!isSettledJobState(job.state)) continue
    const sessionPath = resolveJobSession(input.agentHome, id)
    if (sessionPath === undefined) continue
    return { job, sessionPath, cwd: reworkCwd(job), orphaned: job.orphaned === true }
  }
  return undefined
}

export function reworkCwd(job: JobView): string {
  const worktree = nonEmpty(job.worktree)
  if (worktree !== undefined && isDirectory(worktree)) return worktree
  return job.cwd
}

export function reworkMessage(input: ReworkMessageInput): string {
  const exitedAt = nonEmpty(input.prior.exitedAt)
  const lines = [
    "这是返工，不是新任务：接着上一个 worker 会话继续做，别当成一件新事情从头开始。",
    `上一个 job：${input.prior.jobId}${exitedAt === undefined ? "" : `（退出于 ${exitedAt}）`}`,
    "会话没有换：你之前读过的文件、跑过的命令、写下的判断都还在，所以先对照现状，已经做完的部分别再重做。",
    "",
    "任务文本没变，仍然是：",
    input.task.trim(),
  ]
  const progress = input.focus === undefined ? [] : focusPlanLines(input.focus)
  if (progress.length > 0) lines.push("", ...progress)
  lines.push("", "只补没做完的部分，并把这轮跑过的验证命令和完整输出贴出来。")
  return lines.join("\n")
}

export async function awaitJobExit(
  agentHome: string,
  id: string,
  options: AwaitJobExitOptions = {},
): Promise<JobView | undefined> {
  const timeoutMs = options.timeoutMs === undefined ? DEFAULT_REWORK_WAIT_MS : Math.max(0, options.timeoutMs)
  const intervalMs = Math.max(10, options.intervalMs ?? REWORK_POLL_MS)
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const job = readJob(agentHome, id)
    if (job === undefined) return undefined
    if (job.state !== "running" && job.state !== "queued") return job
    if (Date.now() >= deadline) return undefined
    await sleep(intervalMs)
  }
}

export function schedulerReworkSession(input: SchedulerSessionInput): SchedulerReworkSession | undefined {
  const candidate = schedulerCandidate(input)
  if (candidate === undefined) return undefined
  const resume = orphanResumeWorktree(candidate.job)
  return {
    jobId: candidate.job.id,
    sessionPath: candidate.sessionPath,
    cwd: candidate.cwd,
    orphaned: candidate.orphaned,
    ...(resume === undefined ? {} : { resume }),
  }
}

export function orphanResumeWorktree(job: JobView): ResumeWorktree | undefined {
  if (job.orphaned !== true) return undefined
  const worktree = nonEmpty(job.worktree)
  const root = nonEmpty(job.repoRoot)
  const branch = nonEmpty(job.branch)
  if (worktree === undefined || root === undefined || branch === undefined) return undefined
  if (!isDirectory(worktree)) return undefined
  return { cwd: worktree, root, branch }
}

export function orphanResumeTaskPrefix(jobId: string, exitedAt?: string): string {
  const at = nonEmpty(exitedAt)
  return [
    `这是服务重启/进程中断后的断点续跑：你沿用了上一个 job ${jobId}${at === undefined ? "" : `（退出于 ${at}）`} 的完整 pi 会话与原工作树——已读的文件、已改的代码都还在。`,
    "先快速 `git status` 对照现状，直接从断点继续完成剩余部分，最后按下面的收尾格式给出 `FOCUS_OUTCOME_JSON` 结案，不要从头重做。",
  ].join("\n")
}

export function sessionResumeTask(task: string, session: SchedulerReworkSession, exitedAt?: string): string {
  if (session.orphaned !== true) return task
  return [orphanResumeTaskPrefix(session.jobId, exitedAt), task.trim()].join("\n\n")
}

export function sessionWorktreeIsolation(
  session: SchedulerReworkSession,
  task: string,
): DelegateIsolation | undefined {
  const resume = session.resume
  if (resume === undefined) return undefined
  return {
    cwd: resume.cwd,
    task,
    preamble: delegateWorktreeTaskLine(resume.cwd, resume.branch, resume.root),
    mode: "auto",
    root: resume.root,
    worktree: resume.cwd,
    branch: resume.branch,
    warnings: [],
  }
}

function schedulerCandidate(input: SchedulerSessionInput): ReworkCandidate | undefined {
  if (!reworkContinueEnabled()) return undefined
  const focus = focusProgress(input.db, input.focusId)
  if (focus !== undefined && nonEmpty(focus.schedule) !== undefined) return undefined
  try {
    return reworkCandidate({
      agentHome: input.agentHome,
      ...(input.db === undefined ? {} : { db: input.db }),
      focusId: input.focusId,
    })
  } catch (error) {
    input.warn(
      `scheduler could not look for a finished worker session of ${input.focusId} to continue: ${errorMessage(error)}`,
    )
    return undefined
  }
}

function candidateIds(input: ReworkCandidateInput): string[] {
  const jobId = nonEmpty(input.jobId)
  if (jobId !== undefined) return isJobId(jobId) ? [jobId] : []
  const focusId = nonEmpty(input.focusId)
  if (focusId === undefined) return []
  const limit = input.limit ?? REWORK_CANDIDATE_LIMIT
  if (input.db !== undefined) {
    return listJobRecords(input.db, { focusId, limit }).map((record) => record.id)
  }
  return listJobs(input.agentHome, { limit: 0 })
    .filter((job) => job.focusId === focusId)
    .sort((left, right) => right.startedAt.localeCompare(left.startedAt) || right.id.localeCompare(left.id))
    .slice(0, limit)
    .map((job) => job.id)
}

function focusProgress(db: DatabaseSync | undefined, focusId: string): FocusItem | undefined {
  if (db === undefined) return undefined
  try {
    return getFocus(db, focusId)
  } catch {
    return undefined
  }
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

function isDirectory(value: string): boolean {
  try {
    return statSync(value).isDirectory()
  } catch {
    return false
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
