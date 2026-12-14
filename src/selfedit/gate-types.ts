import type { DatabaseSync } from "node:sqlite"
import type { WorkerRole } from "../jobs/roles.ts"
import type { KnownGoodCheckpoint } from "../memory/checkpoints.ts"
import type { PendingEditPhase } from "../memory/pending-edits.ts"
import type { Proposal, ProposalReason, ProposalStatus, ProposalTests } from "../memory/proposals.ts"
import { appendSopsToTask } from "../memory/sops.ts"
import type { SopRow } from "../memory/sops.ts"
import { localStamp } from "../shared/strings.ts"
import { autonomyTierHint, protectedListText } from "./apply.ts"
import type { AutonomyTier, DiffEntry } from "./apply.ts"
import type { ReviewBlocker } from "./reviewer.ts"

export { matchSopsForTask } from "../memory/sops.ts"
export type { SopRow } from "../memory/sops.ts"

export const SELF_BRANCH_PREFIX = "self/"

export const DEFAULT_BASE_BRANCH = "main"

export const VERIFY_SLOTS = ["typecheck", "unit", "e2e", "contract"] as const

export const DEFAULT_VERIFY_COMMANDS = ["npm run typecheck", "npm test", "npm run test:e2e", "npm run test:contract"]

export const DEFAULT_VERIFY_TIMEOUT_MS = 600_000

export const DEFAULT_VERIFY_WAIT_MS = 60_000

export const DEFAULT_VERIFY_WAIT_POLL_MS = 1_000

export const MAX_DIFF_CHARS = 200_000

export const MAX_TEST_OUTPUT_CHARS = 20_000

export const MAX_FAILED_TEST_LINES = 20

export const MAX_FAILED_TEST_DETAIL_LINES = 10

export const FAILED_TESTS_HEADER = "[failed tests]"

export const FAILED_TESTS_TAIL_HEADER = "[tail of output]"

export const FAILED_TESTS_UNKNOWN = "失败用例名未能提取（输出不是 TAP 格式，也没有 error TS 行），完整输出见下。"

export const VERIFY_SUMMARY_CHARS = 500

export const MAX_COMMIT_TASK_CHARS = 60

export const MAX_SUMMARY_CHARS = 500

export const RESTART_DELAY_MS = 500

export const SUPPORT_DIRS = ["node_modules"]

export const RESTART_RETRY_MS = 5_000

export const MERGING_LABEL = "a proposal merge"

export const STARTING_PLACEHOLDER_GRACE_MS = 60_000

export const MAX_RESTART_DEFERRALS = 60

export const DEFAULT_MAX_DEV_SLOTS = 3

export interface RestartState {
  pending: boolean
  deferred?: { count: number; max: number }
}

export const EXPERIENCE_SCRIPT = "scripts/experience.mjs"

export const EXPERIENCE_TIMEOUT_MS = 180_000

export const TIMEOUT_EXIT_CODES = [143, 137]

export const TIMEOUT_SIGNALS = ["SIGTERM", "SIGKILL"]

export interface SelfEditRunner {
  delegate(
    input: { task: string; cwd?: string; focusId?: string; role?: WorkerRole },
    fallbackCwd: string,
  ): { ok: boolean; output: string; id?: string }
}

export interface SelfEditGateOptions {
  repoRoot: string
  runner: SelfEditRunner
  db?: DatabaseSync
  agentHome?: string
  verifyCommands?: string[]
  verifyTimeoutMs?: number
  verifyWaitMs?: number
  verifyWaitPollMs?: number
  runningJobs?: (agentHome: string) => number
  baseBranch?: string
  restart?: () => void
  restartBusy?: () => boolean
  warn?: (message: string) => void
  now?: () => Date
  experience?: ExperienceRunner
  worktree?: boolean
  maxDevSlots?: number
  reviewer?: ProposalReviewer
  maxReviewReworkRounds?: number
  rework?: ReviewReworker
  autonomyPaused?: () => boolean
  root?: string
}

export interface ProposalReviewInput {
  proposal: Proposal
  entries: DiffEntry[]
  tier?: AutonomyTier
}

export interface ProposalReview {
  ok: boolean
  reason?: string
  verdict?: string
  blockers?: ReviewBlocker[]
}

export type ProposalReviewer = (input: ProposalReviewInput) => Promise<ProposalReview>

export interface ReviewReworkInput {
  proposal: Proposal
  blockers: ReviewBlocker[]
  round: number
}

export interface ReviewReworkResult {
  ok: boolean
  reason?: string
}

export type ReviewReworker = (input: ReviewReworkInput) => Promise<ReviewReworkResult>

export const MAX_REVIEW_REWORK_ROUNDS = 2

export function reviewReworkRounds(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return 0
  return Math.min(MAX_REVIEW_REWORK_ROUNDS, Math.floor(value))
}

export interface GateWait {
  waitedMs: number
  waitedForJobs: number
}

export const NO_WAIT: GateWait = { waitedMs: 0, waitedForJobs: 0 }

export interface SelfEditStartOptions {
  focusId?: string
  sessionPath?: string
  refuseAmbiguous?: boolean
}

export interface SelfEditStart {
  ok: boolean
  output: string
  jobId?: string
  branch?: string
  worktree?: string
}

export interface SelfEditExit {
  id: string
  code?: number | null
  signal?: string | null
}

export interface ExperienceRun {
  ok: boolean
  reason?: string
}

export type ExperienceRunner = () => Promise<ExperienceRun>

export interface PendingEdit {
  proposalId: string
  jobId: string
  branch: string
  base: string
  task: string
  createdAt: string
  worktree?: string
  phase?: PendingEditPhase
}

export interface ApplyOptions {
  ownJobId?: string
}

export interface EvolutionTimelineEntry {
  sha: string
  subject: string
  at: string
  proposalId?: string
  branch?: string
  diffstat?: string
  tests?: ProposalTests
  reviewResult?: string
  checkpoint: boolean
}

export interface EvolutionTimeline {
  head: string
  knownGood: string | null
  knownGoodPrev: string | null
  checkpoints: KnownGoodCheckpoint[]
  entries: EvolutionTimelineEntry[]
}

export interface RollbackResult {
  sha: string
  reverted: string[]
}

export interface PendingReconcile {
  settled: string[]
  cleared: string[]
  skipped: string[]
}

export const SETTLE_REFUSED_CODE = "settle_refused"

export class GateError extends Error {
  readonly status: number
  readonly code?: string
  constructor(status: number, message: string, code?: string) {
    super(message)
    this.name = "GateError"
    this.status = status
    if (code !== undefined) this.code = code
  }
}

export function isSettleRefused(error: unknown): boolean {
  return error instanceof GateError && error.code === SETTLE_REFUSED_CODE
}

export function selfEditBranchName(now: Date = new Date()): string {
  return `${SELF_BRANCH_PREFIX}${localStamp(now)}`
}

export function selfEditProposalId(now: Date = new Date()): string {
  return selfEditBranchName(now).slice(SELF_BRANCH_PREFIX.length)
}

export function workerTask(
  task: string,
  repoRoot: string,
  branch: string,
  sops: readonly SopRow[] = [],
): string {
  const brief =
    `${task}\n\n` +
    `你在 ${repoRoot} 的 ${branch} 分支上工作；只改源码和测试；` +
    `不要动 .git、不要改 package.json 的 scripts、不要碰仓库外的文件；` +
    `改了测试必须在 commit message 里说明理由。` +
    `\n受保护路径（改动会被标成人工合并，尽量避开）：${protectedListText()}；tests/** 下不要删除或移出既有测试。` +
    `\n本次任务的自治档位：${autonomyTierHint()}。` +
    `\n改前端（src/web/public）必须遵循仓库根目录的 DESIGN.md。`
  return appendSopsToTask(brief, sops)
}
