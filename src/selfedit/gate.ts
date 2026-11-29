import type { DatabaseSync } from "node:sqlite"
import { existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { countRunning, readJobLog, readJobMeta } from "../jobs/store.ts"
import { resolveDelegateFocus } from "../jobs/tools.ts"
import { META_PENDING_WAKE, writeMeta } from "../memory/db.ts"
import { recordMerge } from "../memory/merge-audit.ts"
import type { MergeAuditInput } from "../memory/merge-audit.ts"
import { claimPendingEdit, getPendingEdit, releasePendingEdit } from "../memory/pending-edits.ts"
import {
  DEFAULT_PROPOSAL_LIMIT,
  NO_CHANGES_ERROR,
  createProposal,
  failingTests,
  getProposal,
  listProposals,
  proposalStatusFor,
  reasonFor,
  testsGreen,
  updateProposal,
} from "../memory/proposals.ts"
import type {
  Proposal,
  ProposalFailure,
  ProposalReason,
  ProposalStatus,
  ProposalTestResult,
  ProposalTests,
} from "../memory/proposals.ts"
import { readAutoApplyConfig } from "../server/auto-apply.ts"
import { registerTask } from "../server/task-registry.ts"
import { uiOnlyScope } from "../server/ui-only-scope.ts"
import { PACKAGE_JSON, manualMergeDecision, parseNameStatus, touchesPackageJson } from "./apply.ts"
import type { DiffEntry, ManualMergeDecision } from "./apply.ts"
import {
  git,
  gitAddAllExcept,
  gitBranch,
  gitBranchExists,
  gitCheckout,
  gitCommit,
  gitCreateBranch,
  gitWorktreeAdd,
  gitWorktreeForBranch,
  gitWorktreePrune,
  gitWorktreeRemove,
  gitDeleteBranch,
  gitDiff,
  gitDiffNameStatus,
  gitDiffStat,
  gitHasStagedChanges,
  gitMergeNoFf,
  gitRevParse,
  gitShowFile,
  gitStatusPorcelain,
  errorMessage,
  runCommand,
} from "./git.ts"
import { inspectGitProperties } from "./git-guard.ts"
import type { GitPropertyViolation } from "./git-guard.ts"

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

const TAP_NOT_OK = /^\s*not ok\b/

const TAP_DETAIL_KEY = /^([A-Za-z_]+):/

const TAP_DETAIL_NAMES = ["error", "expected", "actual", "operator", "code", "name", "failureType", "location", "diff"]

const TAP_FAIL_COUNT = /^# fail \d/

const TS_ERROR = /error TS\d+/

export const VERIFY_SUMMARY_CHARS = 500

export const MAX_COMMIT_TASK_CHARS = 60

export const MAX_SUMMARY_CHARS = 500

export const RESTART_DELAY_MS = 500

export const SUPPORT_DIRS = ["node_modules"]

export const APPLY_MERGED_BY = "apply_proposal"

export const RESTART_RETRY_MS = 5_000

export const MAX_RESTART_DEFERRALS = 60

export interface RestartState {
  pending: boolean
  deferred?: { count: number; max: number }
}

export const EXPERIENCE_URL_ENV = "CTRL_EXPERIENCE_URL"

export const EXPERIENCE_SCRIPT = "scripts/experience.mjs"

export const EXPERIENCE_TIMEOUT_MS = 180_000

export const TIMEOUT_EXIT_CODES = [143, 137]

export const TIMEOUT_SIGNALS = ["SIGTERM", "SIGKILL"]

export interface SelfEditRunner {
  delegate(input: { task: string; cwd?: string; focusId?: string }, fallbackCwd: string): { ok: boolean; output: string; id?: string }
}

export type MergeRecorder = (db: DatabaseSync, input: MergeAuditInput) => unknown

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
  audit?: MergeRecorder
}

export interface GateWait {
  waitedMs: number
  waitedForJobs: number
}

const NO_WAIT: GateWait = { waitedMs: 0, waitedForJobs: 0 }

export interface SelfEditStartOptions {
  focusId?: string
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

interface PendingEdit {
  proposalId: string
  jobId: string
  branch: string
  base: string
  task: string
  createdAt: string
  worktree?: string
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
  const pad = (value: number) => String(value).padStart(2, "0")
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    "-",
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join("")
  return `${SELF_BRANCH_PREFIX}${stamp}`
}

export function selfEditProposalId(now: Date = new Date()): string {
  return selfEditBranchName(now).slice(SELF_BRANCH_PREFIX.length)
}

export function workerTask(task: string, repoRoot: string, branch: string): string {
  return (
    `${task}\n\n` +
    `你在 ${repoRoot} 的 ${branch} 分支上工作；只改源码和测试；` +
    `不要动 .git、不要改 package.json 的 scripts、不要碰仓库外的文件；` +
    `改了测试必须在 commit message 里说明理由。` +
    `\n改前端（src/web/public）必须遵循仓库根目录的 DESIGN.md。`
  )
}

export class SelfEditGate {
  readonly repoRoot: string
  readonly verifyCommands: string[]
  readonly verifyTimeoutMs: number
  readonly verifyWaitMs: number
  readonly verifyWaitPollMs: number
  readonly baseBranch: string
  readonly restart: () => void
  readonly restartBusy: (() => boolean) | undefined
  private readonly runner: SelfEditRunner
  private readonly db: DatabaseSync | undefined
  private readonly agentHome: string | undefined
  private readonly runningJobs: (agentHome: string) => number
  private readonly useWorktree: boolean
  private readonly warn: (message: string) => void
  private readonly now: () => Date
  private readonly audit: MergeRecorder
  private readonly experience: ExperienceRunner
  private readonly pending = new Map<string, PendingEdit>()
  private readonly settling = new Set<string>()
  private staleCleanup: Promise<void> | undefined
  private restartQueued = false
  private restartDeferrals = 0

  constructor(opts: SelfEditGateOptions) {
    this.repoRoot = opts.repoRoot
    this.runner = opts.runner
    this.db = opts.db
    this.agentHome = opts.agentHome
    this.useWorktree = opts.worktree !== false
    this.verifyCommands = opts.verifyCommands !== undefined && opts.verifyCommands.length > 0 ? [...opts.verifyCommands] : [...DEFAULT_VERIFY_COMMANDS]
    this.verifyTimeoutMs =
      opts.verifyTimeoutMs !== undefined && Number.isFinite(opts.verifyTimeoutMs) && opts.verifyTimeoutMs > 0
        ? Math.floor(opts.verifyTimeoutMs)
        : DEFAULT_VERIFY_TIMEOUT_MS
    this.verifyWaitMs =
      opts.verifyWaitMs !== undefined && Number.isFinite(opts.verifyWaitMs) && opts.verifyWaitMs >= 0
        ? Math.floor(opts.verifyWaitMs)
        : DEFAULT_VERIFY_WAIT_MS
    this.verifyWaitPollMs =
      opts.verifyWaitPollMs !== undefined && Number.isFinite(opts.verifyWaitPollMs) && opts.verifyWaitPollMs >= 1
        ? Math.floor(opts.verifyWaitPollMs)
        : DEFAULT_VERIFY_WAIT_POLL_MS
    this.runningJobs = opts.runningJobs ?? countRunning
    this.baseBranch = opts.baseBranch?.trim() || DEFAULT_BASE_BRANCH
    this.restart = opts.restart ?? (() => process.exit(0))
    this.restartBusy = opts.restartBusy
    this.warn = opts.warn ?? ((message: string) => process.stderr.write(`ctrl: ${message}\n`))
    this.now = opts.now ?? (() => new Date())
    this.audit = opts.audit ?? recordMerge
    this.experience = opts.experience ?? (() => runExperience(this.repoRoot))
  }

  private async requireGitGuard(id: string): Promise<void> {
    let violations: GitPropertyViolation[]
    try {
      violations = await inspectGitProperties(this.repoRoot)
    } catch (error) {
      throw new GateError(
        409,
        `proposal ${id} cannot be applied: the .git properties of ${this.repoRoot} could not be inspected: ${errorMessage(error)}`,
      )
    }
    if (violations.length === 0) return
    for (const violation of violations) this.warn(`.git guard: ${violation.message}`)
    throw new GateError(
      409,
      `proposal ${id} cannot be applied: the .git directory of ${this.repoRoot} violates ${violations.length} guard ${violations.length === 1 ? "property" : "properties"} — ${violations.map((violation) => violation.message).join("; ")}`,
    )
  }

  get busy(): boolean {
    return this.activePendingCount() > 0
  }

  activeJobId(): string | undefined {
    for (const [jobId, pending] of this.pending) {
      if (!this.isStalePending(jobId, pending)) return jobId
    }
    return undefined
  }

  claims(jobId: string): boolean {
    const key = jobId.trim()
    if (key === "") return false
    if (this.pending.has(key)) return true
    const db = this.db
    if (db === undefined) return false
    try {
      return getPendingEdit(db, key) !== undefined
    } catch (error) {
      this.warn(`could not read the pending self-edit for ${key}: ${errorMessage(error)}`)
      return false
    }
  }

  list(): Proposal[] {
    if (this.db === undefined) return []
    try {
      return listProposals(this.db, { limit: DEFAULT_PROPOSAL_LIMIT })
    } catch (error) {
      this.warn(`could not list proposals: ${errorMessage(error)}`)
      return []
    }
  }

  async detail(id: string): Promise<{ proposal: Proposal; diff: string }> {
    const proposal = this.requireProposal(id)
    const result = await gitDiff(this.repoRoot, proposal.base, proposal.branch)
    const diff = result.ok ? result.stdout : ""
    return { proposal, diff: diff.length > MAX_DIFF_CHARS ? diff.slice(0, MAX_DIFF_CHARS) : diff }
  }

  async start(task: string, opts: SelfEditStartOptions = {}): Promise<SelfEditStart> {
    const trimmed = task.trim()
    if (trimmed === "") return { ok: false, output: "self_edit requires a non-empty task" }
    await this.reclaimStale()
    if (this.busy) {
      return { ok: false, output: `a self-edit job is still running (${this.activeJobId() ?? "unknown"}) — wait for its proposal` }
    }

    const status = await gitStatusPorcelain(this.repoRoot)
    if (!status.ok) return { ok: false, output: `cannot read the repo at ${this.repoRoot}: ${clip(status.stderr)}` }
    if (status.stdout.trim() !== "") return { ok: false, output: "the workspace is not clean — commit or stash the changes before self_edit" }

    const current = await gitBranch(this.repoRoot)
    if (current === undefined) return { ok: false, output: `cannot read the current branch of ${this.repoRoot}` }
    if (current.startsWith(SELF_BRANCH_PREFIX)) {
      return { ok: false, output: `already on ${current} — return to ${this.baseBranch} before self_edit` }
    }

    const attribution = resolveDelegateFocus(this.db, opts.focusId?.trim() ?? "")
    if (attribution.error !== undefined) return { ok: false, output: attribution.error }
    if (attribution.note !== undefined) this.warn(attribution.note)
    const focusId = attribution.focusId

    const timestamp = this.now()
    const proposalId = selfEditProposalId(timestamp)
    const branch = `${SELF_BRANCH_PREFIX}${proposalId}`
    if (await gitBranchExists(this.repoRoot, branch)) {
      return { ok: false, output: `branch ${branch} already exists — discard that proposal first` }
    }

    const worktree = join(this.worktreeRoot(), branch)
    const created = this.useWorktree
      ? await gitWorktreeAdd(this.repoRoot, worktree, branch)
      : { ok: false, code: 1, stdout: "", stderr: "worktree disabled" }
    let workerCwd: string = worktree ?? this.repoRoot
    if (!created.ok) {
      const fallback = await gitCreateBranch(this.repoRoot, branch)
      if (!fallback.ok) return { ok: false, output: `could not create ${branch}: ${clip(fallback.stderr)}` }
      workerCwd = this.repoRoot
      this.warn(`worktree unavailable for ${branch}: ${clip(created.stderr ?? "")} — working in the live repo instead`)
    } else if (worktree !== undefined) {
      this.linkSupport(worktree)
    }

    const reply = this.runner.delegate(
      { task: workerTask(trimmed, workerCwd, branch), cwd: workerCwd, ...(focusId === undefined ? {} : { focusId }) },
      workerCwd,
    )
    if (!reply.ok || reply.id === undefined) {
      if (workerCwd !== this.repoRoot && worktree !== undefined) await gitWorktreeRemove(this.repoRoot, worktree)
      else await gitCheckout(this.repoRoot, current)
      await gitDeleteBranch(this.repoRoot, branch)
      return { ok: false, output: reply.output }
    }

    const pending: PendingEdit = {
      proposalId,
      jobId: reply.id,
      branch,
      base: current,
      task: trimmed,
      createdAt: timestamp.toISOString(),
      ...(workerCwd === this.repoRoot ? {} : { worktree: workerCwd }),
    }
    this.pending.set(reply.id, pending)
    this.claimPending(pending)

    return {
      ok: true,
      output: `started self-edit job ${reply.id} on branch ${branch} — the proposal appears when it exits`,
      jobId: reply.id,
      branch,
      ...(workerCwd === this.repoRoot ? {} : { worktree: workerCwd }),
    }
  }

  async handleExit(exit: SelfEditExit): Promise<Proposal | undefined> {
    this.settling.add(exit.id)
    try {
      const pending = this.pending.get(exit.id) ?? this.recoverPending(exit.id)
      if (pending === undefined) return undefined
      if (this.neverStarted(exit.id)) return await this.dropAbandoned(pending)
      const task = registerTask("selfedit")
      try {
        return await this.settle(pending, exit)
      } catch (error) {
        const refused = isSettleRefused(error)
        return this.recordFailure(pending, exit, errorMessage(error), refused)
      } finally {
        this.pending.delete(exit.id)
        this.releasePending(exit.id)
        await this.returnToBase()
        task.unregister()
      }
    } finally {
      this.settling.delete(exit.id)
    }
  }

  private neverStarted(jobId: string): boolean {
    const home = this.agentHome
    if (home === undefined) return false
    const meta = readJobMeta(home, jobId)
    if (meta === undefined) return false
    if (typeof meta.startedAt === "string" && meta.startedAt !== "") return false
    return typeof meta.exitedAt === "string" && meta.exitedAt !== ""
  }

  private async leaveBranch(branch: string): Promise<void> {
    if ((await gitBranch(this.repoRoot)) !== branch) return
    await this.returnToBase()
  }

  private async dropAbandoned(pending: PendingEdit): Promise<undefined> {
    const task = registerTask("selfedit")
    try {
      this.warn(`self-edit ${pending.proposalId} never started — dropping ${pending.branch} without verification`)
      await this.leaveBranch(pending.branch)
      await this.removeWorktreeFor(pending.branch)
      if (await gitBranchExists(this.repoRoot, pending.branch)) {
        const deleted = await gitDeleteBranch(this.repoRoot, pending.branch)
        if (!deleted.ok) this.warn(`could not delete ${pending.branch}: ${clip(deleted.stderr)}`)
      }
      return undefined
    } finally {
      this.pending.delete(pending.jobId)
      this.releasePending(pending.jobId)
      await this.returnToBase()
      task.unregister()
    }
  }

  private activePendingCount(): number {
    let count = 0
    for (const [jobId, pending] of this.pending) {
      if (!this.isStalePending(jobId, pending)) count += 1
    }
    return count
  }

  private isStalePending(jobId: string, _pending: PendingEdit): boolean {
    if (this.settling.has(jobId)) return false
    const home = this.agentHome
    if (home === undefined) return false
    const meta = readJobMeta(home, jobId)
    if (meta === undefined) return false
    if (typeof meta.exitedAt !== "string" || meta.exitedAt === "") return false
    if (typeof meta.startedAt === "string" && meta.startedAt !== "") return false
    return true
  }

  async reclaimStale(): Promise<number> {
    if (this.staleCleanup !== undefined) await this.staleCleanup
    const stale = this.reapStale()
    if (stale.length === 0) return 0
    const run = this.dropStale(stale).finally(() => {
      if (this.staleCleanup === run) this.staleCleanup = undefined
    })
    this.staleCleanup = run
    await run
    return stale.length
  }

  private reapStale(): PendingEdit[] {
    if (this.agentHome === undefined || this.pending.size === 0) return []
    const stale: PendingEdit[] = []
    for (const [jobId, pending] of this.pending) {
      if (!this.isStalePending(jobId, pending)) continue
      stale.push(pending)
    }
    for (const pending of stale) {
      this.pending.delete(pending.jobId)
      this.releasePending(pending.jobId)
      this.warn(`self-edit ${pending.proposalId} never settled — its slot is being reclaimed`)
    }
    return stale
  }

  private async dropStale(stale: PendingEdit[]): Promise<void> {
    for (const pending of stale) {
      try {
        await this.leaveBranch(pending.branch)
        await this.removeWorktreeFor(pending.branch)
        if (await gitBranchExists(this.repoRoot, pending.branch)) {
          const deleted = await gitDeleteBranch(this.repoRoot, pending.branch)
          if (!deleted.ok) this.warn(`could not delete ${pending.branch}: ${clip(deleted.stderr)}`)
        }
      } catch (error) {
        this.warn(`could not reclaim self-edit ${pending.proposalId}: ${errorMessage(error)}`)
      }
    }
  }

  private claimPending(pending: PendingEdit): void {
    const db = this.db
    if (db === undefined) {
      this.warn(`no memory database — self-edit ${pending.proposalId} is not on disk, a restart would lose it`)
      return
    }
    try {
      claimPendingEdit(
        db,
        {
          proposalId: pending.proposalId,
          jobId: pending.jobId,
          branch: pending.branch,
          base: pending.base,
          task: pending.task,
          createdAt: pending.createdAt,
          ...(pending.worktree !== undefined ? { worktree: pending.worktree } : {}),
        },
        { warn: (message) => this.warn(message) },
      )
    } catch (error) {
      this.warn(`could not claim self-edit ${pending.proposalId}: ${errorMessage(error)}`)
    }
  }

  private recoverPending(jobId: string): PendingEdit | undefined {
    const db = this.db
    if (db === undefined) return undefined
    try {
      const row = getPendingEdit(db, jobId)
      if (row === undefined) return undefined
      const pending: PendingEdit = {
        proposalId: row.proposalId,
        jobId: row.jobId,
        branch: row.branch,
        base: row.base,
        task: row.task,
        createdAt: row.createdAt,
        ...(row.worktree ? { worktree: row.worktree } : {}),
      }
      this.pending.set(jobId, pending)
      return pending
    } catch (error) {
      this.warn(`could not recover the pending self-edit for ${jobId}: ${errorMessage(error)}`)
      return undefined
    }
  }

  private releasePending(jobId: string): void {
    const db = this.db
    if (db === undefined) return
    try {
      releasePendingEdit(db, jobId)
    } catch (error) {
      this.warn(`could not release the pending self-edit for ${jobId}: ${errorMessage(error)}`)
    }
  }

  async apply(id: string): Promise<Proposal> {
    const task = registerTask("promote")
    try {
      return await this.merge(id)
    } finally {
      task.unregister()
    }
  }

  private async merge(id: string): Promise<Proposal> {
    const db = this.requireDb()
    const proposal = this.requireProposal(id)
    if (proposal.status !== "open") {
      if (proposal.status === "failed") {
        throw new GateError(409, `proposal ${id} failed verification — it cannot be applied`)
      }
      throw new GateError(409, `proposal ${id} is ${proposal.status}`)
    }
    if (!testsGreen(proposal.tests)) {
      const failing = failingTests(proposal.tests)
      throw new GateError(
        409,
        failing.length === 0
          ? `proposal ${id} has no verification results — it cannot be applied`
          : `proposal ${id} failed ${failing.join(", ")} — it cannot be applied`,
      )
    }
    if (this.staleCleanup !== undefined) await this.staleCleanup
    if (this.busy) throw new GateError(409, `a self-edit job is still running (${this.activeJobId() ?? "unknown"})`)

    await this.requireGitGuard(id)

    const status = await gitStatusPorcelain(this.repoRoot)
    if (!status.ok) throw new GateError(409, `cannot read the repo at ${this.repoRoot}: ${clip(status.stderr)}`)
    if (status.stdout.trim() !== "") throw new GateError(409, "the workspace is not clean — commit or stash the changes before applying")

    if (!(await gitBranchExists(this.repoRoot, proposal.branch))) {
      throw new GateError(409, `branch ${proposal.branch} no longer exists`)
    }

    const violation = await this.protection(proposal)
    if (violation !== undefined) throw new GateError(409, `proposal ${id} ${violation} — refusing to merge`)

    const checkout = await gitCheckout(this.repoRoot, this.baseBranch)
    if (!checkout.ok) throw new GateError(409, `could not check out ${this.baseBranch}: ${clip(checkout.stderr)}`)

    const merge = await gitMergeNoFf(this.repoRoot, proposal.branch, `self-edit: merge ${proposal.branch}`)
    if (!merge.ok) {
      await git(this.repoRoot, ["merge", "--abort"])
      throw new GateError(409, `merge of ${proposal.branch} failed: ${clip(merge.stderr)}`)
    }

    const mergedCommit = await gitRevParse(this.repoRoot, "HEAD")
    const at = this.now().toISOString()
    if (mergedCommit !== undefined) {
      this.recordAudit(db, {
        mergedSha: mergedCommit,
        proposalId: id,
        branch: proposal.branch,
        mergedBy: APPLY_MERGED_BY,
        mergedAt: at,
        reason: proposal.reason ?? null,
        verifyResult: verifySummary(proposal.tests),
      })
    }
    const stored =
      updateProposal(db, id, {
        status: "applied",
        endedAt: at,
        appliedAt: at,
        ...(mergedCommit !== undefined ? { mergedCommit } : {}),
      }) ?? proposal
    try {
      writeMeta(db, META_PENDING_WAKE, pendingWakeText(id))
    } catch (error) {
      this.warn(`could not queue the post-apply wake for ${id}: ${errorMessage(error)}`)
    }
    return stored
  }

  private recordAudit(db: DatabaseSync, input: MergeAuditInput): void {
    try {
      this.audit(db, input)
    } catch (error) {
      this.warn(`could not record the merge audit for ${input.proposalId}: ${errorMessage(error)}`)
    }
  }

  private async protection(proposal: Proposal): Promise<string | undefined> {
    const listing = await gitDiffNameStatus(this.repoRoot, proposal.base, proposal.branch)
    if (!listing.ok) return `cannot read the diff of ${proposal.branch}: ${clip(listing.stderr)}`
    const decision = await this.manualMergeOf(parseNameStatus(listing.stdout), proposal.base, proposal.branch)
    return decision.manual ? decision.notice : undefined
  }

  private async manualMerge(pending: PendingEdit): Promise<boolean> {
    const listing = await gitDiffNameStatus(this.repoRoot, pending.base, pending.branch)
    if (!listing.ok) return false
    return (await this.manualMergeOf(parseNameStatus(listing.stdout), pending.base, pending.branch)).manual
  }

  private async manualMergeOf(
    entries: DiffEntry[],
    base: string,
    branch: string,
  ): Promise<ManualMergeDecision> {
    const touchesPackage = touchesPackageJson(entries)
    const before = touchesPackage ? await gitShowFile(this.repoRoot, base, PACKAGE_JSON) : undefined
    const after = touchesPackage ? await gitShowFile(this.repoRoot, branch, PACKAGE_JSON) : undefined
    return manualMergeDecision(
      entries,
      before !== undefined && before.ok ? before.stdout : undefined,
      after !== undefined && after.ok ? after.stdout : undefined,
    )
  }

  async discard(id: string): Promise<Proposal> {
    const db = this.requireDb()
    const proposal = this.requireProposal(id)
    if (proposal.status === "applied") throw new GateError(409, `proposal ${id} is already applied`)
    for (const pending of this.pending.values()) {
      if (pending.branch === proposal.branch) throw new GateError(409, `the worker for ${proposal.branch} is still running`)
    }

    if ((await gitBranch(this.repoRoot)) === proposal.branch) {
      const checkout = await gitCheckout(this.repoRoot, this.baseBranch)
      if (!checkout.ok) throw new GateError(409, `could not check out ${this.baseBranch}: ${clip(checkout.stderr)}`)
    }

    await this.removeWorktreeFor(proposal.branch)
    if (await gitBranchExists(this.repoRoot, proposal.branch)) {
      const deleted = await gitDeleteBranch(this.repoRoot, proposal.branch)
      if (!deleted.ok) throw new GateError(409, `could not delete ${proposal.branch}: ${clip(deleted.stderr)}`)
    }

    return updateProposal(db, id, { status: "discarded", endedAt: this.now().toISOString() }) ?? proposal
  }

  scheduleRestart(attempt = 0): void {
    const delay = attempt === 0 ? RESTART_DELAY_MS : RESTART_RETRY_MS
    this.restartQueued = true
    this.restartDeferrals = attempt
    const timer = setTimeout(() => {
      try {
        if (attempt < MAX_RESTART_DEFERRALS && this.restartBusy?.() === true) {
          this.warn(`restart deferred (${attempt + 1}/${MAX_RESTART_DEFERRALS}): a worker is still running`)
          this.scheduleRestart(attempt + 1)
          return
        }
        this.restartQueued = false
        this.restartDeferrals = 0
        this.restart()
      } catch (error) {
        this.warn(`restart failed: ${errorMessage(error)}`)
      }
    }, delay)
    timer.unref()
  }

  restartState(): RestartState {
    if (!this.restartQueued) return { pending: false }
    if (this.restartDeferrals <= 0) return { pending: true }
    return { pending: true, deferred: { count: this.restartDeferrals, max: MAX_RESTART_DEFERRALS } }
  }

  private async dropWorktree(root: string): Promise<void> {
    if (sameDirectory(root, this.repoRoot)) return
    if (!existsSync(root)) return
    const removed = await gitWorktreeRemove(this.repoRoot, root)
    if (!removed.ok) this.warn(`could not remove worktree ${root}: ${clip(removed.stderr ?? "")}`)
  }

  private async removeWorktreeFor(branch: string): Promise<void> {
    const holder = await gitWorktreeForBranch(this.repoRoot, branch)
    await this.dropWorktree(holder ?? join(this.worktreeRoot(), branch))
  }

  private async settleRoot(pending: PendingEdit): Promise<string> {
    const holder = await gitWorktreeForBranch(this.repoRoot, pending.branch)
    if (holder !== undefined) {
      if (sameDirectory(holder, this.repoRoot)) return this.repoRoot
      if (await this.isWorktreeOf(holder, pending.branch, holder)) return holder
      await gitWorktreePrune(this.repoRoot)
    }
    const recorded = pending.worktree
    if (recorded !== undefined && (await this.isWorktreeOf(recorded, pending.branch, holder))) return recorded
    if (!this.useWorktree) return this.repoRoot
    if (recorded !== undefined && existsSync(recorded)) throw this.refuseSettle(pending, recorded)
    throw this.refuseSettle(pending)
  }

  private async isWorktreeOf(dir: string, branch: string, holder: string | undefined): Promise<boolean> {
    if (sameDirectory(dir, this.repoRoot)) return true
    const top = await git(dir, ["rev-parse", "--show-toplevel"])
    if (!top.ok || top.stdout.trim() === "" || !sameDirectory(top.stdout.trim(), dir)) return false
    const repoGit = await git(this.repoRoot, ["rev-parse", "--git-common-dir"])
    const dirGit = await git(dir, ["rev-parse", "--git-common-dir"])
    if (!repoGit.ok || !dirGit.ok || repoGit.stdout.trim() === "" || dirGit.stdout.trim() === "") return false
    if (!sameDirectory(resolve(this.repoRoot, repoGit.stdout.trim()), resolve(dir, dirGit.stdout.trim()))) return false
    if (holder !== undefined) return sameDirectory(holder, dir)
    return (await gitBranch(dir)) === branch
  }

  private refuseSettle(pending: PendingEdit, stray?: string): GateError {
    const reason = stray === undefined
      ? `no worktree for that branch could be found — the worktree may have been reclaimed and the changes may still be on disk, so ${this.repoRoot} was left untouched`
      : `${stray} exists but is not a worktree of ${this.repoRoot} on ${pending.branch} — it is probably an empty leftover directory, so it was not used as the settle root and ${this.repoRoot} was left untouched`
    return new GateError(409, `refusing to settle ${pending.branch}: ${reason}`, SETTLE_REFUSED_CODE)
  }

  private keptWorktreeNote(root: string, message: string): string {
    if (root === this.repoRoot || !existsSync(root)) return message
    return `${message} (the worktree at ${root} was kept)`
  }

  private worktreeRoot(): string {
    if (this.agentHome !== undefined) return join(this.agentHome, "worktrees")
    return join(tmpdir(), "ctrl-worktrees", basename(this.repoRoot))
  }

  private linkSupport(worktree: string): void {
    for (const name of SUPPORT_DIRS) {
      const source = join(this.repoRoot, name)
      const target = join(worktree, name)
      if (!existsSync(source) || existsSync(target)) continue
      try {
        symlinkSync(source, target, "dir")
      } catch (error) {
        this.warn(`could not link ${name} into ${worktree}: ${errorMessage(error)}`)
      }
    }
  }

  private async settle(pending: PendingEdit, exit: SelfEditExit): Promise<Proposal | undefined> {
    const root = await this.settleRoot(pending)
    const switched = root === this.repoRoot ? await gitCheckout(this.repoRoot, pending.branch) : undefined
    const checkoutError = switched !== undefined && !switched.ok
      ? `could not check out ${pending.branch}: ${clip(switched.stderr)}`
      : undefined

    const tests = await this.verify(root)
    const green = testsGreen(tests)
    const jobError = jobFailure(exit)
    const exitCode = typeof exit.code === "number" ? exit.code : undefined
    const exitSignal = typeof exit.signal === "string" && exit.signal !== "" ? exit.signal : undefined

    await gitAddAllExcept(root, SUPPORT_DIRS)
    const staged = await gitHasStagedChanges(root)
    const stagedDiffstat = await this.diffstat(pending)
    const killedGreen = timedOutGreen({
      tests,
      changed: staged || stagedDiffstat !== undefined,
      exitCode,
      exitSignal,
    })

    let commitError: string | undefined
    if (staged) {
      const message = `self-edit: ${oneLine(pending.task, MAX_COMMIT_TASK_CHARS)}`
      const suffix = killedGreen
        ? " (worker timed out, green)"
        : !green
          ? " (tests red)"
          : jobError !== undefined
            ? " (worker failed)"
            : ""
      const commit = await gitCommit(root, `${message}${suffix}`)
      if (!commit.ok) commitError = `commit failed: ${clip(commit.stderr)}`
    }

    const settled = checkoutError === undefined && commitError === undefined
    if (settled) await this.dropWorktree(root)
    const branchError = checkoutError === undefined ? undefined : this.keptWorktreeNote(root, checkoutError)
    const commitFailure = commitError === undefined ? undefined : this.keptWorktreeNote(root, commitError)

    const diffstat = await this.diffstat(pending)
    const changed = diffstat !== undefined
    if (!changed) {
      this.warn(
        `self-edit ${pending.proposalId}: no diff produced (diffstat empty) — marking no_changes instead of green/timeout_green`,
      )
    }
    const tree = await compareTree(this.repoRoot, this.baseBranch, pending.branch)
    const duplicate = changed && tree.state === "identical" && tree.sha !== undefined
      ? { ref: tree.ref, sha: tree.sha }
      : undefined
    if (duplicate !== undefined) {
      this.warn(
        `self-edit ${pending.proposalId}: ${pending.branch} has the same tree as ${duplicate.ref} at ${duplicate.sha} — recording no_changes (duplicate) instead of green/timeout_green`,
      )
    } else if (tree.state === "unknown") {
      this.warn(
        `self-edit ${pending.proposalId}: could not compare ${pending.branch} with ${tree.ref} (${tree.detail ?? "no detail"}) — falling back to the diff against ${pending.base}`,
      )
    }
    const manual = await this.manualMerge(pending)
    const outcome = settleOutcome({
      tests,
      changed,
      diffstat: diffstat ?? "",
      ...(duplicate !== undefined ? { duplicateTree: duplicate } : {}),
      jobError,
      branchError,
      commitError: commitFailure,
      timedOut: stoppedByTimeout(this.agentHome, pending.jobId, exit),
      exitCode,
      exitSignal,
      manual,
    })
    if (outcome.timedOutGreen && jobError !== undefined) {
      this.warn(
        `self-edit ${pending.proposalId}: ${jobError} but all four verify slots are green — keeping it open as timeout_green`,
      )
    }

    const recorded = this.record({
      pending,
      tests,
      status: outcome.status,
      reason: outcome.reason,
      summary: this.jobSummary(pending.jobId),
      ...(diffstat !== undefined ? { diffstat } : {}),
      ...(outcome.error !== "" ? { error: outcome.error } : {}),
    })
    if (recorded === undefined || outcome.status !== "open") return recorded
    return await this.maybeAutoApply(recorded, pending, tests)
  }

  private async maybeAutoApply(proposal: Proposal, pending: PendingEdit, tests: ProposalTests): Promise<Proposal> {
    const agentHome = this.agentHome
    if (agentHome === undefined) return proposal
    try {
      if (!readAutoApplyConfig(agentHome).enabled) return proposal
      return await this.autoApply(proposal, pending, tests)
    } catch (error) {
      this.warn(`auto-apply ${proposal.id} was refused: ${errorMessage(error)}`)
      return proposal
    }
  }

  private async autoApply(proposal: Proposal, pending: PendingEdit, tests: ProposalTests): Promise<Proposal> {
    const db = this.requireDb()
    const skip = (why: string): Proposal => {
      this.warn(`auto-apply ${proposal.id} skipped: ${why}`)
      return proposal
    }
    if (!fourGreen(tests)) return skip("not every verify slot is green")
    const violation = await this.protection(proposal)
    if (violation !== undefined) return skip(violation)
    const listing = await gitDiffNameStatus(this.repoRoot, pending.base, pending.branch)
    if (!listing.ok) return skip(`cannot read the diff of ${pending.branch}: ${clip(listing.stderr)}`)
    const scope = uiOnlyScope(parseNameStatus(listing.stdout))
    if (!scope.ok) return skip(scope.reason ?? "the diff is not ui-only")
    const status = await gitStatusPorcelain(this.repoRoot)
    if (!status.ok) return skip(`cannot read the repo at ${this.repoRoot}: ${clip(status.stderr)}`)
    if (status.stdout.trim() !== "") return skip("the workspace is not clean")
    const experience = await this.experience()
    if (!experience.ok) {
      this.warn(`auto-apply ${proposal.id} skipped: ${experience.reason ?? "the experience script did not pass"}`)
      return updateProposal(db, proposal.id, { reason: "experience_failed" }) ?? proposal
    }
    this.pending.delete(pending.jobId)
    const applied = await this.apply(proposal.id)
    this.warn(`auto-apply ${proposal.id} (ui-only, four-green)`)
    this.scheduleRestart()
    return updateProposal(db, applied.id, { reason: "auto_applied" }) ?? applied
  }

  private async verify(cwd: string = this.repoRoot): Promise<ProposalTests> {
    const tests: ProposalTests = {}
    const waited = await this.waitForRunningJobs()
    for (let index = 0; index < this.verifyCommands.length; index += 1) {
      const command = this.verifyCommands[index] as string
      const name = VERIFY_SLOTS[index] ?? `step${index}`
      tests[name] = await this.verifyOne(command, name !== "typecheck", cwd, waited)
    }
    return tests
  }

  private async waitForRunningJobs(): Promise<GateWait> {
    const agentHome = this.agentHome
    if (agentHome === undefined) return NO_WAIT
    const startedAt = Date.now()
    let running: number
    try {
      running = this.runningJobs(agentHome)
    } catch (error) {
      this.warn(`gate could not count the running jobs, so it verified without waiting: ${errorMessage(error)}`)
      return NO_WAIT
    }
    const waitedForJobs = Math.floor(running)
    if (!Number.isFinite(running) || waitedForJobs <= 0) return NO_WAIT
    while (true) {
      const remaining = this.verifyWaitMs - (Date.now() - startedAt)
      if (remaining <= 0) break
      await sleep(Math.min(this.verifyWaitPollMs, remaining))
      try {
        running = this.runningJobs(agentHome)
      } catch (error) {
        this.warn(
          `gate could not count the running jobs after waiting ${waitedSeconds(Date.now() - startedAt)}s, so it verified anyway: ${errorMessage(error)}`,
        )
        return { waitedMs: Date.now() - startedAt, waitedForJobs }
      }
      if (!Number.isFinite(running) || Math.floor(running) <= 0) break
    }
    const waitedMs = Date.now() - startedAt
    const stillRunning = Number.isFinite(running) ? Math.floor(running) : 0
    const note = stillRunning > 0 ? `, ${stillRunning} still running — verifying anyway` : ""
    this.warn(`gate waited ${waitedSeconds(waitedMs)}s for ${waitedForJobs} running jobs${note}`)
    return { waitedMs, waitedForJobs }
  }

  private async verifyOne(
    command: string,
    retry: boolean,
    cwd: string,
    waited: GateWait,
  ): Promise<ProposalTestResult> {
    const first = await this.runVerify(command, cwd)
    if (first.ok || !retry) return { ...first, ...waited, attempts: 1 }
    const second = await this.runVerify(command, cwd)
    return { ...second, ...waited, attempts: 2 }
  }

  private async runVerify(command: string, cwd: string = this.repoRoot): Promise<ProposalTestResult> {
    const startedAt = Date.now()
    try {
      const result = await runCommand(command, [], {
        cwd,
        shell: true,
        timeoutMs: this.verifyTimeoutMs,
      })
      const durationMs = Date.now() - startedAt
      const parts = [result.stdout, result.stderr].map((part) => part.trimEnd()).filter((part) => part !== "")
      const detail = parts.join("\n")
      if (result.ok) {
        const summary = tailChars(detail, VERIFY_SUMMARY_CHARS)
        return summary === "" ? { ok: true, durationMs } : { ok: true, durationMs, output: summary }
      }
      const output = detail === "" ? `exit ${result.code ?? result.signal ?? "unknown"}` : detail
      return { ok: false, durationMs, output: failureRecord(output) }
    } catch (error) {
      return { ok: false, durationMs: Date.now() - startedAt, output: errorMessage(error) }
    }
  }

  private async diffstat(pending: PendingEdit): Promise<string | undefined> {
    const result = await gitDiffStat(this.repoRoot, pending.base, pending.branch)
    const text = result.stdout.trim()
    return result.ok && text !== "" ? text : undefined
  }

  private jobSummary(jobId: string): string | undefined {
    if (this.agentHome === undefined) return undefined
    try {
      const text = readJobLog(this.agentHome, jobId, { lines: 20 }).text.trim()
      return text === "" ? undefined : tailChars(text, MAX_SUMMARY_CHARS)
    } catch {
      return undefined
    }
  }

  private jobFocus(jobId: string): string | undefined {
    if (this.agentHome === undefined) return undefined
    try {
      return readJobMeta(this.agentHome, jobId)?.focusId
    } catch {
      return undefined
    }
  }

  private record(input: {
    pending: PendingEdit
    tests: ProposalTests
    status?: ProposalStatus
    reason?: ProposalReason
    summary?: string
    diffstat?: string
    error?: string
  }): Proposal | undefined {
    const db = this.db
    if (db === undefined) {
      this.warn(`no memory database — proposal ${input.pending.proposalId} was not recorded`)
      return undefined
    }
    const status = input.status ?? proposalStatusFor(input.tests)
    const focusId = this.jobFocus(input.pending.jobId)
    try {
      return createProposal(db, {
        id: input.pending.proposalId,
        branch: input.pending.branch,
        base: input.pending.base,
        task: input.pending.task,
        status,
        jobId: input.pending.jobId,
        createdAt: input.pending.createdAt,
        tests: input.tests,
        ...(focusId !== undefined ? { focusId } : {}),
        ...(input.summary !== undefined ? { summary: input.summary } : {}),
        ...(input.diffstat !== undefined ? { diffstat: input.diffstat } : {}),
        ...(input.error !== undefined ? { error: input.error } : {}),
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      })
    } catch (error) {
      this.warn(`could not record proposal ${input.pending.proposalId}: ${errorMessage(error)}`)
      return undefined
    }
  }

  private recordFailure(
    pending: PendingEdit,
    exit: SelfEditExit,
    message: string,
    refused: boolean = false,
  ): Proposal | undefined {
    this.warn(`self-edit ${pending.proposalId} failed: ${message}`)
    const jobError = jobFailure(exit)
    const failure: ProposalFailure = stoppedByTimeout(this.agentHome, pending.jobId, exit)
      ? "timeout"
      : refused
        ? "settle_refused"
        : "worker_failed"
    return this.record({
      pending,
      tests: {},
      reason: reasonFor({ green: false, changed: false, failure }),
      ...(jobError !== undefined ? { error: `${jobError}; ${message}` } : { error: message }),
    })
  }

  private async returnToBase(): Promise<void> {
    const plain = await gitCheckout(this.repoRoot, this.baseBranch)
    if (plain.ok) return
    const forced = await gitCheckout(this.repoRoot, this.baseBranch, { force: true })
    if (!forced.ok) this.warn(`self-edit could not return to ${this.baseBranch}: ${clip(forced.stderr)}`)
  }

  private requireDb(): DatabaseSync {
    if (this.db === undefined) throw new GateError(503, "the memory database is unavailable")
    return this.db
  }

  private requireProposal(id: string): Proposal {
    const db = this.requireDb()
    const proposal = getProposal(db, id)
    if (proposal === undefined) throw new GateError(404, `no such proposal: ${id}`)
    return proposal
  }
}

function pendingWakeText(id: string): string {
  return `[ctrl] you applied ${id}. Run the experience script and a live smoke, then report — if it regressed, fix or revert.`
}

const STOP_NOTE_PATTERN = /^ctrl: (?:job exceeded \d+m|no output for \d+m) — stopped$/

function sameDirectory(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b)
  } catch {
    return a === b
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function waitedSeconds(ms: number): string {
  return (Math.round(ms / 100) / 10).toFixed(1)
}

function stoppedByTimeout(agentHome: string | undefined, jobId: string, exit: SelfEditExit): boolean {
  if (typeof exit.signal !== "string" || exit.signal === "") return false
  if (agentHome === undefined) return false
  try {
    const text = readJobLog(agentHome, jobId, { full: true }).text
    return text.split("\n").some((line) => STOP_NOTE_PATTERN.test(line.trim()))
  } catch {
    return false
  }
}

function jobFailure(exit: SelfEditExit): string | undefined {
  if (typeof exit.signal === "string" && exit.signal !== "") return `worker exited on signal ${exit.signal}`
  if (typeof exit.code === "number" && exit.code !== 0) return `worker exited with code ${exit.code}`
  return undefined
}

export function verifySummary(tests: ProposalTests | undefined): string {
  return VERIFY_SLOTS.map((slot) => {
    const result = tests?.[slot]
    if (result === undefined) return `${slot}=missing`
    return `${slot}=${result.ok === true ? "ok" : "fail"}`
  }).join(" ")
}

export function fourGreen(tests: ProposalTests | undefined): boolean {
  return VERIFY_SLOTS.every((slot) => tests?.[slot]?.ok === true)
}

export function killedBySignal(exitCode: number | undefined, exitSignal: string | undefined): boolean {
  if (exitCode !== undefined && TIMEOUT_EXIT_CODES.includes(exitCode)) return true
  const signal = (exitSignal ?? "").trim().toUpperCase()
  return TIMEOUT_SIGNALS.includes(signal)
}

export function timedOutGreen(input: {
  tests: ProposalTests | undefined
  changed: boolean
  exitCode: number | undefined
  exitSignal: string | undefined
}): boolean {
  return killedBySignal(input.exitCode, input.exitSignal) && input.changed && fourGreen(input.tests)
}

export type TreeState = "identical" | "different" | "unknown"

export interface TreeCheck {
  ref: string
  state: TreeState
  sha?: string
  detail?: string
}

export interface DuplicateTree {
  ref: string
  sha: string
}

export function diffExitState(result: { ok: boolean; code: number | null; timedOut: boolean }): TreeState {
  if (result.ok) return "identical"
  if (!result.timedOut && result.code === 1) return "different"
  return "unknown"
}

export async function compareTree(repo: string, ref: string, branch: string): Promise<TreeCheck> {
  const sha = await gitRevParse(repo, ref)
  if (sha === undefined) return { ref, state: "unknown", detail: `cannot resolve ${ref}` }
  const branchSha = await gitRevParse(repo, branch)
  if (branchSha === undefined) return { ref, sha, state: "unknown", detail: `cannot resolve ${branch}` }
  const result = await git(repo, ["diff", "--quiet", sha, branchSha])
  const state = diffExitState(result)
  if (state !== "unknown") return { ref, sha, state }
  const detail = result.stderr.trim() === ""
    ? `git diff --quiet ${ref} ${branch} exited with ${result.code ?? result.signal ?? "unknown"}`
    : clip(result.stderr)
  return { ref, sha, state, detail }
}

export interface SettleOutcomeInput {
  tests: ProposalTests | undefined
  changed: boolean
  diffstat?: string
  duplicateTree?: DuplicateTree
  jobError: string | undefined
  branchError: string | undefined
  commitError: string | undefined
  timedOut: boolean
  exitCode: number | undefined
  exitSignal: string | undefined
  manual?: boolean
}

export interface SettleOutcome {
  status: ProposalStatus
  reason: ProposalReason
  error: string
  timedOutGreen: boolean
}

export function settleOutcome(input: SettleOutcomeInput): SettleOutcome {
  const green = testsGreen(input.tests)
  const noDiff = input.diffstat !== undefined && input.diffstat.trim() === ""
  const duplicate = noDiff ? undefined : input.duplicateTree
  const changed = noDiff || duplicate !== undefined ? false : input.changed
  const greenAfterTimeout = timedOutGreen({
    tests: input.tests,
    changed,
    exitCode: input.exitCode,
    exitSignal: input.exitSignal,
  })
  const jobError = greenAfterTimeout ? undefined : input.jobError
  const noChangeError = noDiff
    ? NO_CHANGES_ERROR
    : duplicate !== undefined
      ? duplicateTreeError(duplicate)
      : changed
        ? undefined
        : NO_CHANGES_ERROR
  const error = [input.branchError, jobError, input.commitError, noChangeError]
    .filter((part): part is string => part !== undefined && part !== "")
    .join("; ")
  if (input.manual === true && green && changed) {
    return { status: "open", reason: "manual", error, timedOutGreen: false }
  }
  if (greenAfterTimeout) return { status: "open", reason: "timeout_green", error, timedOutGreen: true }
  const failure: "ok" | "timeout" | "worker_failed" = input.timedOut
    ? "timeout"
    : input.jobError !== undefined || input.branchError !== undefined || input.commitError !== undefined
      ? "worker_failed"
      : "ok"
  const reason = noDiff || duplicate !== undefined ? "no_changes" : reasonFor({ green, changed, failure })
  const status: ProposalStatus = green && changed && error === "" ? "open" : "failed"
  return { status, reason, error, timedOutGreen: false }
}

function duplicateTreeError(tree: DuplicateTree): string {
  return `duplicate: the branch tree is identical to ${tree.ref} at ${tree.sha} — the change is already there, so nothing would be merged`
}

async function runExperience(repoRoot: string): Promise<ExperienceRun> {
  const url = (process.env[EXPERIENCE_URL_ENV] ?? "").trim()
  if (url === "") return { ok: false, reason: `set ${EXPERIENCE_URL_ENV} to run the experience script before an auto-merge` }
  let out: string
  try {
    out = mkdtempSync(join(tmpdir(), "ctrl-auto-apply-"))
  } catch (error) {
    return { ok: false, reason: `could not create the experience output dir: ${errorMessage(error)}` }
  }
  try {
    const result = await runCommand(process.execPath, [join(repoRoot, EXPERIENCE_SCRIPT), "--url", url, "--out", out], {
      cwd: repoRoot,
      timeoutMs: EXPERIENCE_TIMEOUT_MS,
    })
    const output = [result.stdout, result.stderr]
      .map((part) => part.trim())
      .filter((part) => part !== "")
      .join("\n")
    if (!result.ok) {
      const detail = output === "" ? `exit ${result.code ?? result.signal ?? "unknown"}` : output
      return { ok: false, reason: clip(detail, 300) }
    }
    const failing = experienceFailing(output)
    if (failing === undefined) return { ok: false, reason: `no failing count in: ${clip(output, 300)}` }
    if (failing > 0) return { ok: false, reason: `${failing} failing — ${clip(output, 300)}` }
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: errorMessage(error) }
  } finally {
    try {
      rmSync(out, { recursive: true, force: true })
    } catch {}
  }
}

function experienceFailing(output: string): number | undefined {
  const match = /(\d+)\s+failing/.exec(output)
  if (match === null) return undefined
  const value = Number.parseInt(match[1] as string, 10)
  return Number.isFinite(value) ? value : undefined
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > max ? flat.slice(0, max) : flat
}

function tailChars(text: string, max: number): string {
  return text.length <= max ? text : text.slice(text.length - max)
}

function failureRecord(output: string, max: number = MAX_TEST_OUTPUT_CHARS): string {
  const failed = failedTestLines(output)
  const head = failed.length === 0 ? FAILED_TESTS_UNKNOWN : failed.join("\n")
  return `${FAILED_TESTS_HEADER}\n${head}\n\n${FAILED_TESTS_TAIL_HEADER}\n${tailChars(output, max)}`
}

export function failedTestLines(output: string): string[] {
  const lines = output.split("\n")
  const tap = tapFailures(lines)
  if (tap.length > 0) return withFailCount(tap, lines)
  const typecheck = typecheckErrors(lines)
  return typecheck.length === 0 ? [] : withFailCount(typecheck, lines)
}

function tapFailures(lines: string[]): string[] {
  const found: string[] = []
  let seen = 0
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index] ?? ""
    if (!TAP_NOT_OK.test(raw)) continue
    if (seen >= MAX_FAILED_TEST_LINES) break
    seen += 1
    found.push(raw.trimEnd())
    found.push(...tapDetail(lines, index + 1, raw.length - raw.trimStart().length))
  }
  return found
}

function tapDetail(lines: string[], start: number, baseIndent: number): string[] {
  const detail: string[] = []
  let keyIndent = -1
  for (let index = start; index < lines.length && detail.length < MAX_FAILED_TEST_DETAIL_LINES; index += 1) {
    const raw = lines[index] ?? ""
    const flat = raw.trim()
    if (flat === "") continue
    const indent = raw.length - raw.trimStart().length
    if (indent <= baseIndent || flat === "...") break
    if (flat === "---") continue
    const key = TAP_DETAIL_KEY.exec(flat)
    if (key !== null && (keyIndent < 0 || indent <= keyIndent)) {
      const name = key[1] as string
      if (!TAP_DETAIL_NAMES.includes(name)) {
        keyIndent = -1
        continue
      }
      detail.push(`  ${flat}`)
      keyIndent = indent
      continue
    }
    if (keyIndent >= 0 && indent > keyIndent) detail.push(`    ${flat}`)
  }
  return detail
}

function typecheckErrors(lines: string[]): string[] {
  return lines
    .filter((line) => TS_ERROR.test(line))
    .slice(0, MAX_FAILED_TEST_LINES)
    .map((line) => line.trimEnd())
}

function withFailCount(found: string[], lines: string[]): string[] {
  let count: string | undefined
  for (const line of lines) {
    const flat = line.trim()
    if (TAP_FAIL_COUNT.test(flat)) count = flat
  }
  if (count === undefined || found.includes(count)) return found
  return [...found, count]
}

function clip(text: string, max = 500): string {
  const flat = text.trim()
  return flat.length <= max ? flat : flat.slice(0, max)
}
