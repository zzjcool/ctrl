import { existsSync, statSync } from "node:fs"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { jobIdsByFocus } from "../jobs/runner.ts"
import type { ContinueJobInput, RunnerReply } from "../jobs/runner.ts"
import { isJobId, jobPaths, listJobs, readJob, resolveJobSession } from "../jobs/store.ts"
import type { JobState, JobView } from "../jobs/store.ts"
import { getPendingEdit } from "../memory/pending-edits.ts"
import type { Proposal } from "../memory/proposals.ts"
import { getIntSetting } from "../settings/settings.ts"
import { errorMessage, oneLine } from "../shared/strings.ts"
import type { ReviewReworkInput, ReviewReworkResult, ReviewReworker } from "./gate.ts"
import type { ReviewBlocker } from "./reviewer.ts"

export const DEFAULT_REWORK_WAIT_MS = 30 * 60_000

export const REWORK_POLL_MS = 250

export const REWORK_CANDIDATE_LIMIT = 32

export const REWORK_SETTLED_STATES: readonly JobState[] = ["exited", "failed", "killed"]

const NO_RESUME_FILENAME = "no-resume"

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

export interface AwaitJobExitOptions {
  timeoutMs?: number
  intervalMs?: number
}

export function reworkCandidate(input: ReworkCandidateInput): ReworkCandidate | undefined {
  for (const id of candidateIds(input)) {
    const job = readJob(input.agentHome, id)
    if (job === undefined) continue
    if (!jobAllowsResume(input.agentHome, id)) continue
    if (!REWORK_SETTLED_STATES.includes(job.state)) continue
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

function candidateIds(input: ReworkCandidateInput): string[] {
  const jobId = nonEmpty(input.jobId)
  if (jobId !== undefined) return isJobId(jobId) ? [jobId] : []
  const focusId = nonEmpty(input.focusId)
  if (focusId === undefined) return []
  const limit = input.limit ?? REWORK_CANDIDATE_LIMIT
  if (input.db !== undefined) {
    return jobIdsByFocus(input.db, focusId, limit)
  }
  return listJobs(input.agentHome, { limit: 0 })
    .filter((job) => job.focusId === focusId)
    .sort((left, right) => right.startedAt.localeCompare(left.startedAt) || right.id.localeCompare(left.id))
    .slice(0, limit)
    .map((job) => job.id)
}

function jobAllowsResume(agentHome: string, id: string): boolean {
  try {
    return !existsSync(path.join(jobPaths(agentHome, id).dir, NO_RESUME_FILENAME))
  } catch {
    return false
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export interface ReviewReworkRepo {
  readonly repoRoot: string
}

export interface ReviewReworkWiring {
  agentHome: string
  runner: ReworkRunner
  selfEdit: ReviewReworkRepo
  db?: DatabaseSync
  warn?: (line: string) => void
  timeoutMs?: number
  intervalMs?: number
}

export interface ReviewReworkMessageInput {
  proposal: Proposal
  blockers: readonly ReviewBlocker[]
  round: number
}

export function createReviewReworker(wiring: ReviewReworkWiring): ReviewReworker {
  return async (input: ReviewReworkInput): Promise<ReviewReworkResult> => reviewRework(wiring, input)
}

export async function reviewRework(
  wiring: ReviewReworkWiring,
  input: ReviewReworkInput,
): Promise<ReviewReworkResult> {
  const warn = wiring.warn ?? ((line: string) => process.stderr.write(`ctrl: ${line}\n`))
  const proposal = input.proposal
  let candidate: ReworkCandidate | undefined
  try {
    candidate = proposalCandidate(wiring, proposal)
  } catch (error) {
    return { ok: false, reason: `the worker session of ${proposal.id} could not be looked up: ${errorMessage(error)}` }
  }
  if (candidate === undefined) {
    return {
      ok: false,
      reason:
        `proposal ${proposal.id} has no finished worker session to continue ` +
        `(job ${proposal.jobId ?? "unrecorded"}), so rework round ${input.round} cannot start`,
    }
  }
  const place = reviewReworkCwd(wiring, candidate.job)
  if ("gone" in place) {
    return {
      ok: false,
      reason:
        `the worktree ${place.gone} of job ${candidate.job.id} is gone, so rework round ${input.round} ` +
        "cannot continue in place (a fresh copy of the branch would lose the session's footing)",
    }
  }
  const cwd = place.cwd
  const message = reviewReworkMessage({ proposal, blockers: input.blockers, round: input.round })
  let reply: RunnerReply
  try {
    reply = wiring.runner.continueJob({
      parent: candidate.job,
      message,
      sessionPath: candidate.sessionPath,
      cwd,
    })
  } catch (error) {
    return { ok: false, reason: `continuing job ${candidate.job.id} failed: ${errorMessage(error)}` }
  }
  if (!reply.ok || reply.id === undefined) return { ok: false, reason: reply.output }
  warn(`rework round ${input.round} of ${proposal.id} continues job ${candidate.job.id} as ${reply.id} in ${cwd}`)
  const timeoutMs = wiring.timeoutMs ?? reworkWaitMs()
  const exit = await awaitJobExit(wiring.agentHome, reply.id, {
    timeoutMs,
    ...(wiring.intervalMs === undefined ? {} : { intervalMs: wiring.intervalMs }),
  })
  if (exit === undefined) {
    return {
      ok: false,
      reason: `rework job ${reply.id} of ${proposal.id} did not settle within ${Math.round(timeoutMs / 60_000)}m`,
    }
  }
  if (exit.state !== "exited" || (exit.code !== undefined && exit.code !== 0)) {
    return {
      ok: false,
      reason: `rework job ${reply.id} of ${proposal.id} ended as ${exit.state}${exit.code === undefined ? "" : ` (code ${exit.code})`}`,
    }
  }
  return { ok: true }
}

export function reviewReworkMessage(input: ReviewReworkMessageInput): string {
  const lines = [
    `这是返工，不是新提案：在 ${input.proposal.branch} 这个 branch 上改，别开新提案，也别当成一件新事情从头开始。`,
    `提案：${input.proposal.id}；返工轮次：第 ${input.round} 轮；会话没有换，你之前的改动和判断都还在。`,
    `任务原文：${oneLine(input.proposal.task)}`,
    "",
    "评审打回的理由，逐条都要有回应：",
    ...input.blockers.map(
      (blocker, index) => `${index + 1}. [${blocker.severity}] ${blocker.file} — ${oneLine(blocker.reason)}`,
    ),
    "",
    "只改这个 branch 上已有的工作：补齐缺口、别删既有测试、别放宽断言；改完照常 commit 到同一个 branch，",
    "并把这轮跑过的验证命令和完整输出贴出来。",
  ]
  return lines.join("\n")
}

function reworkWaitMs(): number {
  const minutes = getIntSetting("jobTimeoutMinutes")
  return minutes > 0 ? minutes * 60_000 + 60_000 : DEFAULT_REWORK_WAIT_MS
}

function proposalCandidate(wiring: ReviewReworkWiring, proposal: Proposal): ReworkCandidate | undefined {
  const jobId = nonEmpty(proposal.jobId)
  if (jobId !== undefined) return reworkCandidate({ agentHome: wiring.agentHome, jobId })
  const focusId = nonEmpty(proposal.focusId)
  if (focusId === undefined) return undefined
  return reworkCandidate({
    agentHome: wiring.agentHome,
    ...(wiring.db === undefined ? {} : { db: wiring.db }),
    focusId,
  })
}

function reviewReworkCwd(wiring: ReviewReworkWiring, job: JobView): { cwd: string } | { gone: string } {
  const recorded = [pendingWorktree(wiring.db, job.id), job.worktree, job.cwd]
    .map((dir) => nonEmpty(dir))
    .filter((dir): dir is string => dir !== undefined)
  for (const dir of recorded) {
    if (isDirectory(dir)) return { cwd: dir }
  }
  if (recorded.length > 0) return { gone: recorded[0] as string }
  return { cwd: wiring.selfEdit.repoRoot }
}

function pendingWorktree(db: DatabaseSync | undefined, jobId: string): string | undefined {
  if (db === undefined) return undefined
  try {
    return getPendingEdit(db, jobId)?.worktree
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
