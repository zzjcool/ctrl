import type { DatabaseSync } from "node:sqlite"
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { countRunning, readJobLog, readJobMeta } from "../jobs/store.ts"
import { SELF_EDIT_FOCUS_REFUSAL, resolveDelegateFocus } from "../jobs/tools.ts"
import { META_PENDING_WAKE, listProposalReviewResults, writeMeta, writeProposalReviewResult } from "../memory/db.ts"
import { getFocus } from "../memory/focus.ts"
import {
  KNOWN_GOOD_FILE,
  KNOWN_GOOD_PREV_FILE,
  findCheckpoint,
  isValidSha,
  listCheckpoints,
  readKnownGood,
  recordCheckpoint,
  writeKnownGood,
} from "../memory/checkpoints.ts"
import type { KnownGoodCheckpoint } from "../memory/checkpoints.ts"
import {
  claimPendingEdit,
  getPendingEdit,
  isStartingJobId,
  listPendingEdits,
  pendingEditPhase,
  releasePendingEdit,
  renamePendingEdit,
  setPendingEditPhase,
  startingJobId,
} from "../memory/pending-edits.ts"
import type { PendingEditPhase, PendingEditRow } from "../memory/pending-edits.ts"
import { recordProposalEvidence, syncFocusOnApplied, syncFocusOnClosed } from "../memory/proposal-focus.ts"
import {
  DEFAULT_PROPOSAL_LIMIT,
  MAX_PROPOSAL_LIMIT,
  NO_CHANGES_ERROR,
  createProposal,
  failingTests,
  getProposal,
  listProposals,
  proposalStatusFor,
  reasonFor,
  slimProposalTests,
  testsGreen,
  updateProposal,
} from "../memory/proposals.ts"
import type {
  Proposal,
  ProposalFailure,
  ProposalPatch,
  ProposalReason,
  ProposalStatus,
  ProposalTestResult,
  ProposalTests,
} from "../memory/proposals.ts"
import { registerTask } from "../shared/task-registry.ts"
import { runningJobWorktrees, sweepWorktrees, worktreeGcRoots } from "../server/worktree-gc.ts"
import type { WorktreeGcSkip } from "../server/worktree-gc.ts"
import {
  PACKAGE_JSON,
  manualMergeDecision,
  parseNameStatus,
  touchesPackageJson,
} from "./apply.ts"
import type { AutonomyTier, DiffEntry, ManualMergeDecision } from "./apply.ts"
import {
  git,
  gitAddAllExcept,
  gitBranch,
  gitBranchExists,
  gitCheckout,
  gitCommit,
  gitCreateBranch,
  gitDeleteBranch,
  gitDiff,
  gitDiffNameStatus,
  gitDiffStat,
  gitHasStagedChanges,
  gitIsAncestor,
  gitMergeFfOnly,
  gitMergeNoFf,
  gitMergedBranches,
  gitRevParse,
  gitShowFile,
  gitStatusPorcelain,
  gitWorktreeAdd,
  gitWorktreeAddDetached,
  gitWorktreeForBranch,
  gitWorktreeList,
  gitWorktreePrune,
  gitWorktreeRemove,
  errorMessage,
  runCommand,
} from "./git.ts"
import { inspectGitProperties } from "./git-guard.ts"
import type { GitPropertyViolation } from "./git-guard.ts"
import { hasPendingRevisions, requeueRevisions, reworkRevisions } from "./revision-guard.ts"
import type { RevisionGuardWiring } from "./revision-guard.ts"
import { clip, oneLine } from "../shared/strings.ts"
import {
  DEFAULT_BASE_BRANCH, DEFAULT_VERIFY_COMMANDS, DEFAULT_VERIFY_TIMEOUT_MS, DEFAULT_VERIFY_WAIT_MS,
  DEFAULT_VERIFY_WAIT_POLL_MS, GateError, MAX_COMMIT_TASK_CHARS, MAX_DIFF_CHARS, MAX_RESTART_DEFERRALS,
  MAX_SUMMARY_CHARS, MAX_TEST_OUTPUT_CHARS, MERGING_LABEL, NO_WAIT, RESTART_DELAY_MS, RESTART_RETRY_MS,
  SETTLE_REFUSED_CODE, SELF_BRANCH_PREFIX, STARTING_PLACEHOLDER_GRACE_MS, SUPPORT_DIRS, VERIFY_SLOTS,
  VERIFY_SUMMARY_CHARS, isSettleRefused, matchSopsForTask, reviewReworkRounds, selfEditProposalId, workerTask,
} from "./gate-types.ts"
import type {
  ApplyOptions, EvolutionTimeline, EvolutionTimelineEntry, ExperienceRunner, GateWait, PendingEdit,
  PendingReconcile, ProposalReview, ProposalReviewInput, ProposalReviewer, RestartState, ReviewReworker,
  RollbackResult, SelfEditExit, SelfEditGateOptions, SelfEditRunner, SelfEditStart, SelfEditStartOptions, SopRow,
} from "./gate-types.ts"
import {
  blockerJson, checkpointSubject, compareTree, devSlotCount, failureRecord, fourGreen, jobFailure,
  readAutoApplyConfig, runExperience, sameDirectory, settleOutcome, sleep, tailChars, timedOutGreen, waitedSeconds,
} from "./verify-parse.ts"
export {
  DEFAULT_BASE_BRANCH, DEFAULT_VERIFY_COMMANDS, DEFAULT_VERIFY_TIMEOUT_MS, DEFAULT_VERIFY_WAIT_MS,
  DEFAULT_VERIFY_WAIT_POLL_MS, FAILED_TESTS_HEADER, FAILED_TESTS_TAIL_HEADER, FAILED_TESTS_UNKNOWN,
  GateError, MAX_COMMIT_TASK_CHARS, MAX_DIFF_CHARS, MAX_FAILED_TEST_DETAIL_LINES, MAX_FAILED_TEST_LINES,
  MAX_RESTART_DEFERRALS, MAX_REVIEW_REWORK_ROUNDS, MAX_SUMMARY_CHARS, MAX_TEST_OUTPUT_CHARS, MERGING_LABEL,
  RESTART_DELAY_MS, RESTART_RETRY_MS, SETTLE_REFUSED_CODE, SELF_BRANCH_PREFIX,
  STARTING_PLACEHOLDER_GRACE_MS, SUPPORT_DIRS, TIMEOUT_EXIT_CODES, TIMEOUT_SIGNALS, VERIFY_SLOTS,
  VERIFY_SUMMARY_CHARS, EXPERIENCE_SCRIPT, EXPERIENCE_TIMEOUT_MS, DEFAULT_MAX_DEV_SLOTS, isSettleRefused,
  reviewReworkRounds, selfEditBranchName, selfEditProposalId, workerTask,
} from "./gate-types.ts"
export type {
  ApplyOptions, EvolutionTimeline, EvolutionTimelineEntry, ExperienceRun, ExperienceRunner, GateWait,
  PendingReconcile, ProposalReview, ProposalReviewInput, ProposalReviewer, RestartState, ReviewReworkInput,
  ReviewReworkResult, ReviewReworker, RollbackResult, SelfEditExit, SelfEditGateOptions, SelfEditRunner,
  SelfEditStart, SelfEditStartOptions,
} from "./gate-types.ts"
export { EXPERIENCE_URL_ENV } from "./verify-parse.ts"
export {
  compareTree, diffExitState, failedTestLines, fourGreen, killedBySignal, settleOutcome, timedOutGreen,
} from "./verify-parse.ts"
export type { DuplicateTree, SettleOutcome, SettleOutcomeInput, TreeCheck, TreeState } from "./verify-parse.ts"

export type { WorktreeGcSkip }

export interface BranchGcResult {
  pruned: boolean
  deleted: string[]
  kept: string[]
  reclaimed: string[]
  skipped: WorktreeGcSkip[]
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
  private readonly experience: ExperienceRunner
  private readonly maxDevSlots: number
  private readonly reviewer: ProposalReviewer | undefined
  private readonly maxReviewReworkRounds: number
  private readonly rework: ReviewReworker | undefined
  private readonly autonomyPaused: (() => boolean) | undefined
  private readonly root: string | undefined
  private readonly pending = new Map<string, PendingEdit>()
  private readonly settling = new Map<string, PendingEdit>()
  private readonly starting = new Set<string>()
  private staleCleanup: Promise<void> | undefined
  private mergeTail: Promise<unknown> = Promise.resolve()
  private mergeWaiters = 0
  private startTail: Promise<unknown> = Promise.resolve()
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
    this.experience = opts.experience ?? (() => runExperience(this.repoRoot))
    this.maxDevSlots = devSlotCount(opts.maxDevSlots)
    this.reviewer = opts.reviewer
    this.maxReviewReworkRounds = reviewReworkRounds(opts.maxReviewReworkRounds)
    this.rework = opts.rework
    this.autonomyPaused = opts.autonomyPaused
    this.root = opts.root
  }

  private relevantSops(task: string): SopRow[] {
    const db = this.db
    if (db === undefined) return []
    try {
      return matchSopsForTask(db, { task })
    } catch (error) {
      this.warn(`could not match project SOPs for the self-edit task: ${errorMessage(error)}`)
      return []
    }
  }

  private async requireGitGuard(id: string, verb = "applied"): Promise<void> {
    const label = id === "start" ? "self_edit" : `proposal ${id}`
    let violations: GitPropertyViolation[]
    try {
      violations = await inspectGitProperties(this.repoRoot)
    } catch (error) {
      throw new GateError(
        409,
        `${label} cannot be ${verb}: the .git properties of ${this.repoRoot} could not be inspected: ${errorMessage(error)}`,
      )
    }
    if (violations.length === 0) return
    for (const violation of violations) this.warn(`.git guard: ${violation.message}`)
    throw new GateError(
      409,
      `${label} cannot be ${verb}: the .git directory of ${this.repoRoot} violates ${violations.length} guard ${violations.length === 1 ? "property" : "properties"} — ${violations.map((violation) => violation.message).join("; ")}`,
    )
  }

  get busy(): boolean {
    return this.busySource() !== undefined
  }

  get devSlotsFull(): boolean {
    if (!this.useWorktree) return this.busy
    if (this.activeLiveRepoJob() !== undefined) return true
    return this.activeDevSlots().length >= this.maxDevSlots
  }

  isBusyForRestart(): boolean {
    return this.busy
  }

  private get merging(): boolean {
    return this.mergeWaiters > 0
  }

  private activeDevSlots(ignoreJobId?: string): string[] {
    const slots: string[] = []
    const seen = new Set<string>()
    const add = (jobId: string): void => {
      if (jobId === ignoreJobId || seen.has(jobId)) return
      seen.add(jobId)
      slots.push(jobId)
    }
    for (const [jobId, pending] of this.pending) {
      if (this.isInactivePendingJob(jobId, pending.phase)) continue
      add(jobId)
    }
    for (const jobId of this.settling.keys()) add(jobId)
    for (const jobId of this.starting) add(jobId)
    const db = this.db
    if (db === undefined) return slots
    try {
      for (const row of listPendingEdits(db)) {
        if (this.isInactivePendingJob(row.jobId, pendingEditPhase(row))) continue
        add(row.jobId)
      }
    } catch (error) {
      this.warn(`could not read self_edit_pending: ${errorMessage(error)}`)
    }
    return slots
  }

  private activeLiveRepoJob(ignoreJobId?: string): string | undefined {
    for (const [jobId, pending] of this.pending) {
      if (jobId === ignoreJobId || this.isInactivePendingJob(jobId, pending.phase)) continue
      if (pending.worktree === undefined) return jobId
    }
    for (const [jobId, pending] of this.settling) {
      if (jobId === ignoreJobId) continue
      if (pending.worktree === undefined) return jobId
    }
    const db = this.db
    if (db === undefined) return undefined
    try {
      for (const row of listPendingEdits(db)) {
        if (row.jobId === ignoreJobId || this.isInactivePendingJob(row.jobId, pendingEditPhase(row))) continue
        if (row.worktree === undefined) return row.jobId
      }
    } catch (error) {
      this.warn(`could not read self_edit_pending: ${errorMessage(error)}`)
    }
    return undefined
  }

  private async allocateProposalId(timestamp: Date): Promise<{ proposalId: string; branch: string } | undefined> {
    const baseId = selfEditProposalId(timestamp)
    const firstBranch = `${SELF_BRANCH_PREFIX}${baseId}`
    if (!(await gitBranchExists(this.repoRoot, firstBranch))) {
      return { proposalId: baseId, branch: firstBranch }
    }
    if (!this.useWorktree || this.maxDevSlots <= 1) return undefined
    for (let suffix = 2; suffix <= this.maxDevSlots + 8; suffix += 1) {
      const proposalId = `${baseId}-${suffix}`
      const branch = `${SELF_BRANCH_PREFIX}${proposalId}`
      if (!(await gitBranchExists(this.repoRoot, branch))) {
        return { proposalId, branch }
      }
    }
    return undefined
  }

  private busySource(opts: { ignoreJobId?: string; ignoreMerging?: boolean } = {}): string | undefined {
    const slot = this.activeDevSlots(opts.ignoreJobId)[0]
    if (slot !== undefined) return slot
    if (opts.ignoreMerging !== true && this.merging) return MERGING_LABEL
    return undefined
  }

  activeJobId(): string | undefined {
    return this.activeDevSlots()[0] ?? this.settling.keys().next().value
  }

  claims(jobId: string): boolean {
    const key = jobId.trim()
    if (key === "") return false
    if (this.pending.has(key) || this.settling.has(key) || this.starting.has(key)) return true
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
    const next = this.startTail.then(
      () => this.startOnce(task, opts),
      () => this.startOnce(task, opts),
    )
    this.startTail = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private async startOnce(task: string, opts: SelfEditStartOptions = {}): Promise<SelfEditStart> {
    const trimmed = task.trim()
    if (trimmed === "") return { ok: false, output: "self_edit requires a non-empty task" }
    await this.reclaimStale()
    try {
      await this.requireGitGuard("start", "started")
    } catch (error) {
      return { ok: false, output: errorMessage(error) }
    }
    if (this.useWorktree) {
      const liveBusy = this.activeLiveRepoJob()
      if (liveBusy !== undefined) {
        return { ok: false, output: `a self-edit job is still running (${liveBusy}) — wait for its proposal` }
      }
      const slots = this.activeDevSlots()
      if (slots.length >= this.maxDevSlots) {
        return {
          ok: false,
          output: `a self-edit job is still running (${slots.join(", ")}) — ${slots.length}/${this.maxDevSlots} worktree slots are busy, wait for one of their proposals`,
        }
      }
    } else {
      const busy = this.busySource()
      if (busy !== undefined) {
        return { ok: false, output: `a self-edit job is still running (${busy}) — wait for its proposal` }
      }
    }

    const status = await gitStatusPorcelain(this.repoRoot)
    if (!status.ok) return { ok: false, output: `cannot read the repo at ${this.repoRoot}: ${clip(status.stderr)}` }
    if (status.stdout.trim() !== "") return { ok: false, output: "the workspace is not clean — commit or stash the changes before self_edit" }

    const current = await gitBranch(this.repoRoot)
    if (current === undefined) return { ok: false, output: `cannot read the current branch of ${this.repoRoot}` }
    if (current !== this.baseBranch) {
      if (current.startsWith(SELF_BRANCH_PREFIX)) {
        return { ok: false, output: `already on ${current} — return to ${this.baseBranch} before self_edit` }
      }
      return {
        ok: false,
        output: `self_edit starts from ${this.baseBranch}, but ${this.repoRoot} is on ${current} — return to ${this.baseBranch} first`,
      }
    }

    const attribution = resolveDelegateFocus(this.db, opts.focusId?.trim() ?? "", opts.refuseAmbiguous === true ? SELF_EDIT_FOCUS_REFUSAL : {})
    if (attribution.error !== undefined) return { ok: false, output: attribution.error }
    if (attribution.note !== undefined) this.warn(attribution.note)
    const focusId = attribution.focusId
    const timestamp = this.now()
    const allocated = await this.allocateProposalId(timestamp)
    if (allocated === undefined) {
      const branch = `${SELF_BRANCH_PREFIX}${selfEditProposalId(timestamp)}`
      return { ok: false, output: `branch ${branch} already exists — discard that proposal first` }
    }
    const { proposalId, branch } = allocated

    const worktree = join(this.worktreeRoot(), branch)
    const created = this.useWorktree
      ? await gitWorktreeAdd(this.repoRoot, worktree, branch)
      : { ok: false, code: 1, stdout: "", stderr: "worktree disabled" }
    let workerCwd: string = worktree ?? this.repoRoot
    if (!created.ok) {
      if (this.useWorktree && this.activeDevSlots().length > 0) {
        return { ok: false, output: `could not create worktree for ${branch}: ${clip(created.stderr ?? "")} — refusing to fall back to the live repo while other self-edit slots are active` }
      }
      const fallback = await gitCreateBranch(this.repoRoot, branch)
      if (!fallback.ok) return { ok: false, output: `could not create ${branch}: ${clip(fallback.stderr)}` }
      workerCwd = this.repoRoot
      this.warn(`worktree unavailable for ${branch}: ${clip(created.stderr ?? "")} — working in the live repo instead`)
    } else if (worktree !== undefined) {
      this.linkSupport(worktree)
    }

    const placeholder = startingJobId(proposalId)
    const claim: PendingEdit = {
      proposalId,
      jobId: placeholder,
      branch,
      base: current,
      task: trimmed,
      createdAt: timestamp.toISOString(),
      phase: "starting",
      ...(workerCwd === this.repoRoot ? {} : { worktree: workerCwd }),
    }
    this.starting.add(placeholder)
    this.claimPending(claim)

    let reply: { ok: boolean; output: string; id?: string }
    try {
      reply = this.runner.delegate(
        {
          task: workerTask(trimmed, workerCwd, branch, this.relevantSops(trimmed)),
          cwd: workerCwd,
          role: "builder",
          ...(focusId === undefined ? {} : { focusId }),
          ...(opts.sessionPath === undefined ? {} : { sessionPath: opts.sessionPath }),
        },
        workerCwd,
      )
    } catch (error) {
      reply = { ok: false, output: errorMessage(error) }
    } finally {
      this.starting.delete(placeholder)
    }

    if (!reply.ok || reply.id === undefined) {
      await this.rollbackStart(claim, workerCwd, worktree, created.ok === true)
      return { ok: false, output: reply.output }
    }

    const pending: PendingEdit = { ...claim, jobId: reply.id, phase: "running" }
    this.promotePending(placeholder, pending)
    this.pending.set(reply.id, pending)

    return {
      ok: true,
      output: `started self-edit job ${reply.id} on branch ${branch} — the proposal appears when it exits`,
      jobId: reply.id,
      branch,
      ...(workerCwd === this.repoRoot ? {} : { worktree: workerCwd }),
    }
  }

  async handleExit(exit: SelfEditExit): Promise<Proposal | undefined> {
    if (this.settling.has(exit.id)) {
      this.warn(`self-edit job ${exit.id} is already settling — the second exit is ignored`)
      return undefined
    }
    const pending = this.pending.get(exit.id) ?? this.recoverPending(exit.id)
    if (pending === undefined) return undefined
    if (this.neverStarted(exit.id)) return await this.dropAbandoned(pending)
    const task = registerTask("selfedit")
    this.pending.delete(exit.id)
    this.settling.set(exit.id, pending)
    this.markSettling(pending)
    if (jobFailure(exit) !== undefined) requeueRevisions(this.revisionWiring(), pending.jobId)
    try {
      return await this.settle(pending, exit)
    } catch (error) {
      const refused = isSettleRefused(error)
      return this.recordFailure(pending, exit, errorMessage(error), refused)
    } finally {
      try {
        await this.returnToBase()
      } finally {
        this.settling.delete(exit.id)
        this.releasePending(exit.id)
        task.unregister()
      }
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
    this.pending.delete(pending.jobId)
    this.settling.set(pending.jobId, pending)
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
      try {
        await this.returnToBase()
      } finally {
        this.settling.delete(pending.jobId)
        this.releasePending(pending.jobId)
        task.unregister()
      }
    }
  }

  private jobExitedOnDisk(jobId: string): boolean {
    const home = this.agentHome
    if (home === undefined) return false
    const meta = readJobMeta(home, jobId)
    if (meta === undefined) return false
    return typeof meta.exitedAt === "string" && meta.exitedAt !== ""
  }

  private isStalePendingJob(jobId: string): boolean {
    if (this.settling.has(jobId) || this.starting.has(jobId)) return false
    const home = this.agentHome
    if (home === undefined) return false
    const meta = readJobMeta(home, jobId)
    if (meta === undefined) return false
    if (typeof meta.exitedAt !== "string" || meta.exitedAt === "") return false
    if (typeof meta.startedAt === "string" && meta.startedAt !== "") return false
    return true
  }

  private isStalePending(jobId: string, _pending: PendingEdit): boolean {
    return this.isStalePendingJob(jobId)
  }

  private isSettlingZombie(jobId: string, phase: PendingEditPhase | undefined): boolean {
    if (phase !== "settling") return false
    if (this.settling.has(jobId) || this.starting.has(jobId) || this.pending.has(jobId)) return false
    return this.jobExitedOnDisk(jobId)
  }

  private isInactivePendingJob(jobId: string, phase: PendingEditPhase | undefined): boolean {
    if (this.isStalePendingJob(jobId)) return true
    return this.isSettlingZombie(jobId, phase)
  }

  async reclaimStale(): Promise<number> {
    if (this.staleCleanup !== undefined) await this.staleCleanup
    const stale = this.reapStale()
    const zombies = this.settlingZombies()
    if (stale.length === 0 && zombies.length === 0) return 0
    const run = (async () => {
      await this.dropStale(stale)
      await this.reclaimSettlingZombies(zombies)
    })().finally(() => {
      if (this.staleCleanup === run) this.staleCleanup = undefined
    })
    this.staleCleanup = run
    await run
    return stale.length + zombies.length
  }

  private settlingZombies(): PendingEditRow[] {
    const db = this.db
    if (db === undefined) return []
    const zombies: PendingEditRow[] = []
    try {
      for (const row of listPendingEdits(db)) {
        if (!this.isSettlingZombie(row.jobId, pendingEditPhase(row))) continue
        zombies.push(row)
      }
    } catch (error) {
      this.warn(`could not read self_edit_pending while reclaiming the settling zombies: ${errorMessage(error)}`)
    }
    return zombies
  }

  private async reclaimSettlingZombies(zombies: PendingEditRow[]): Promise<void> {
    if (zombies.length === 0) return
    const result: PendingReconcile = { settled: [], cleared: [], skipped: [] }
    for (const row of zombies) {
      this.warn(`self-edit ${row.proposalId} was left in settling with no settle in flight — reclaiming its slot`)
      try {
        await this.reconcileRow(row, result)
      } catch (error) {
        this.warn(
          `could not reclaim the settle of self-edit ${row.proposalId}: ${errorMessage(error)} — releasing its slot`,
        )
        this.releasePending(row.jobId)
      }
    }
  }

  private reapStale(): PendingEdit[] {
    if (this.agentHome === undefined) return []
    const stale: PendingEdit[] = []
    const seen = new Set<string>()
    for (const [jobId, pending] of this.pending) {
      if (!this.isStalePending(jobId, pending)) continue
      stale.push(pending)
      seen.add(jobId)
    }
    const db = this.db
    if (db !== undefined) {
      try {
        for (const row of listPendingEdits(db)) {
          if (seen.has(row.jobId) || !this.isStalePendingJob(row.jobId)) continue
          stale.push({
            proposalId: row.proposalId,
            jobId: row.jobId,
            branch: row.branch,
            base: row.base,
            task: row.task,
            createdAt: row.createdAt,
            ...(row.worktree ? { worktree: row.worktree } : {}),
            ...(row.phase !== undefined ? { phase: row.phase } : {}),
          })
          seen.add(row.jobId)
        }
      } catch (error) {
        this.warn(`could not read self_edit_pending during stale reclaim: ${errorMessage(error)}`)
      }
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

  async reconcilePending(): Promise<PendingReconcile> {
    const result: PendingReconcile = { settled: [], cleared: [], skipped: [] }
    const db = this.db
    if (db === undefined) return result
    let rows: PendingEditRow[]
    try {
      rows = listPendingEdits(db)
    } catch (error) {
      this.warn(`could not read self_edit_pending: ${errorMessage(error)}`)
      return result
    }
    for (const row of rows) {
      try {
        await this.reconcileRow(row, result)
      } catch (error) {
        this.warn(`could not reconcile the pending self-edit ${row.jobId}: ${errorMessage(error)}`)
        result.skipped.push(row.jobId)
      }
    }
    return result
  }

  private async reconcileRow(row: PendingEditRow, result: PendingReconcile): Promise<void> {
    if (this.starting.has(row.jobId) || this.pending.has(row.jobId) || this.settling.has(row.jobId)) {
      result.skipped.push(row.jobId)
      return
    }
    if (this.knownProposal(row.proposalId) !== undefined) {
      this.releasePending(row.jobId)
      result.cleared.push(row.jobId)
      return
    }
    if (pendingEditPhase(row) === "starting" || isStartingJobId(row.jobId)) {
      if (this.placeholderIsFresh(row)) {
        result.skipped.push(row.jobId)
        return
      }
      this.releasePending(row.jobId)
      await this.dropStaleStart(row)
      result.cleared.push(row.jobId)
      return
    }
    if (this.jobStillRunning(row.jobId)) {
      result.skipped.push(row.jobId)
      return
    }
    if (this.neverStarted(row.jobId)) {
      await this.handleExit({ id: row.jobId })
      result.cleared.push(row.jobId)
      return
    }
    await this.handleExit({ id: row.jobId })
    result.settled.push(row.jobId)
  }

  private placeholderIsFresh(row: PendingEditRow): boolean {
    const created = Date.parse(row.createdAt)
    if (!Number.isFinite(created)) return false
    return this.now().getTime() - created < STARTING_PLACEHOLDER_GRACE_MS
  }

  private knownProposal(proposalId: string): Proposal | undefined {
    const db = this.db
    if (db === undefined) return undefined
    try {
      return getProposal(db, proposalId)
    } catch (error) {
      this.warn(`could not read proposal ${proposalId}: ${errorMessage(error)}`)
      return undefined
    }
  }

  private jobStillRunning(jobId: string): boolean {
    const agentHome = this.agentHome
    if (agentHome === undefined) return false
    try {
      const meta = readJobMeta(agentHome, jobId)
      return meta !== undefined && meta.exitedAt === undefined
    } catch {
      return false
    }
  }

  private async dropStaleStart(row: PendingEditRow): Promise<void> {
    await this.leaveBranch(row.branch)
    await this.removeWorktreeFor(row.branch)
    if (!(await gitBranchExists(this.repoRoot, row.branch))) return
    const deleted = await gitDeleteBranch(this.repoRoot, row.branch)
    if (!deleted.ok) this.warn(`could not delete ${row.branch}: ${clip(deleted.stderr)}`)
  }

  private markSettling(pending: PendingEdit): void {
    const db = this.db
    if (db === undefined) return
    try {
      setPendingEditPhase(db, pending.jobId, "settling")
    } catch (error) {
      this.warn(`could not mark self-edit ${pending.jobId} as settling: ${errorMessage(error)}`)
    }
  }

  private async rollbackStart(
    claim: PendingEdit,
    workerCwd: string,
    worktree: string,
    created: boolean,
  ): Promise<void> {
    this.releasePending(claim.jobId)
    if (created && workerCwd !== this.repoRoot) await gitWorktreeRemove(this.repoRoot, worktree)
    else await gitCheckout(this.repoRoot, claim.base)
    const deleted = await gitDeleteBranch(this.repoRoot, claim.branch)
    if (!deleted.ok) this.warn(`could not delete ${claim.branch}: ${clip(deleted.stderr)}`)
  }

  private promotePending(fromJobId: string, pending: PendingEdit): void {
    const db = this.db
    if (db === undefined) return
    try {
      if (renamePendingEdit(db, fromJobId, pending.jobId, "running")) return
    } catch (error) {
      this.warn(`could not rename the pending self-edit ${fromJobId} to ${pending.jobId}: ${errorMessage(error)}`)
    }
    this.releasePending(fromJobId)
    this.claimPending(pending)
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
          ...(pending.phase !== undefined ? { phase: pending.phase } : {}),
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
        ...(row.phase !== undefined ? { phase: row.phase } : {}),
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

  async apply(id: string, opts: ApplyOptions = {}): Promise<Proposal> {
    const task = registerTask("promote")
    try {
      return await this.serializeMerge(() => this.merge(id, opts))
    } finally {
      task.unregister()
    }
  }

  private serializeMerge<T>(run: () => Promise<T>): Promise<T> {
    this.mergeWaiters += 1
    const next = this.mergeTail.then(run, run)
    this.mergeTail = next.then(
      () => undefined,
      () => undefined,
    )
    void this.mergeTail.then(() => {
      this.mergeWaiters -= 1
    })
    return next
  }

  private async merge(id: string, opts: ApplyOptions = {}): Promise<Proposal> {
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
    if (proposal.base !== this.baseBranch) {
      throw new GateError(
        409,
        `proposal ${id} was built on ${proposal.base}, but this gate merges into ${this.baseBranch} — it cannot be applied`,
      )
    }
    const running = !this.useWorktree
      ? this.busySource({
          ...(opts.ownJobId !== undefined ? { ignoreJobId: opts.ownJobId } : {}),
          ignoreMerging: true,
        })
      : this.activeLiveRepoJob(opts.ownJobId)
    if (running !== undefined) throw new GateError(409, `a self-edit job is still running (${running})`)

    await this.requireGitGuard(id)

    const status = await gitStatusPorcelain(this.repoRoot)
    if (!status.ok) throw new GateError(409, `cannot read the repo at ${this.repoRoot}: ${clip(status.stderr)}`)
    if (status.stdout.trim() !== "") throw new GateError(409, "the workspace is not clean — commit or stash the changes before applying")

    if (!(await gitBranchExists(this.repoRoot, proposal.branch))) {
      throw new GateError(409, `branch ${proposal.branch} no longer exists`)
    }

    if (proposal.verifiedHeadSha !== undefined) {
      const head = await gitRevParse(this.repoRoot, proposal.branch)
      if (head === undefined) throw new GateError(409, `cannot resolve the head of ${proposal.branch}`)
      if (head !== proposal.verifiedHeadSha) {
        throw new GateError(
          409,
          `branch ${proposal.branch} moved after verification: ${head} is not ${proposal.verifiedHeadSha} — discard it and run the self-edit again`,
        )
      }
    }

    const violation = await this.protection(proposal)
    if (violation !== undefined) throw new GateError(409, `proposal ${id} ${violation} — refusing to merge`)

    const integration = await this.integrate(proposal)
    let mergedCommit = integration.mergedCommit
    if (mergedCommit === undefined) {
      const checkout = await gitCheckout(this.repoRoot, this.baseBranch)
      if (!checkout.ok) throw new GateError(409, `could not check out ${this.baseBranch}: ${clip(checkout.stderr)}`)

      const merge = await gitMergeNoFf(this.repoRoot, proposal.branch, `self-edit: merge ${proposal.branch}`)
      if (!merge.ok) {
        await git(this.repoRoot, ["merge", "--abort"])
        throw new GateError(409, `merge of ${proposal.branch} failed: ${clip([merge.stdout, merge.stderr].join("\n"))}`)
      }
      mergedCommit = await gitRevParse(this.repoRoot, "HEAD")
    }

    const at = this.now().toISOString()
    if (mergedCommit !== undefined) {
      recordCheckpoint(db, {
        sha: mergedCommit,
        recordedAt: at,
        source: "apply",
        subject: checkpointSubject(proposal),
        proposalId: id,
      })
    }
    const stored =
      updateProposal(db, id, {
        status: "applied",
        endedAt: at,
        appliedAt: at,
        ...(mergedCommit !== undefined ? { mergedCommit } : {}),
      }) ?? proposal
    await this.cleanupMerged(proposal.branch)
    try {
      writeMeta(db, META_PENDING_WAKE, pendingWakeText(id))
    } catch (error) {
      this.warn(`could not queue the post-apply wake for ${id}: ${errorMessage(error)}`)
    }
    return stored
  }

  private async integrate(proposal: Proposal): Promise<{ mergedCommit?: string }> {
    const ancestor = await gitIsAncestor(this.repoRoot, this.baseBranch, proposal.branch)
    if (ancestor === undefined) {
      throw new GateError(409, `cannot compare ${proposal.branch} with ${this.baseBranch}`)
    }
    if (ancestor) return {}
    const dir = mkdtempSync(join(tmpdir(), "ctrl-merge-queue-"))
    const root = join(dir, "tree")
    try {
      const added = await gitWorktreeAddDetached(this.repoRoot, root, this.baseBranch)
      if (!added.ok) throw new GateError(409, `could not create the integration worktree: ${clip(added.stderr)}`)
      this.linkSupport(root)
      const merge = await gitMergeNoFf(root, proposal.branch, `self-edit: merge ${proposal.branch}`)
      if (!merge.ok) {
        await git(root, ["merge", "--abort"])
        throw new GateError(409, `merge of ${proposal.branch} failed: ${clip([merge.stdout, merge.stderr].join("\n"))}`)
      }
      const tests = await this.verify(root)
      if (!fourGreen(tests)) {
        const failing = failingTests(tests)
        const detail = failing.length === 0 ? "no verification results" : failing.join(", ")
        this.warn(
          `merge queue ${proposal.id}: the integration verification on ${this.baseBranch} failed (${detail}) — ${this.baseBranch} was left untouched`,
        )
        throw new GateError(
          409,
          `proposal ${proposal.id} failed the integration verification on ${this.baseBranch}: ${detail}`,
        )
      }
      const integrated = await gitRevParse(root, "HEAD")
      if (integrated === undefined) {
        throw new GateError(409, `cannot resolve the integration commit of ${proposal.branch}`)
      }
      const checkout = await gitCheckout(this.repoRoot, this.baseBranch)
      if (!checkout.ok) throw new GateError(409, `could not check out ${this.baseBranch}: ${clip(checkout.stderr)}`)
      const landed = await gitMergeFfOnly(this.repoRoot, integrated)
      if (!landed.ok) {
        throw new GateError(
          409,
          `the integration commit ${integrated} could not land on ${this.baseBranch}: ${clip(landed.stderr)}`,
        )
      }
      return { mergedCommit: integrated }
    } finally {
      await this.dropIntegration(root, dir)
    }
  }

  private async cleanupMerged(branch: string): Promise<void> {
    try {
      await this.removeWorktreeFor(branch)
    } catch (error) {
      this.warn(`could not remove the worktree of ${branch}: ${errorMessage(error)}`)
    }
    try {
      if (await gitBranchExists(this.repoRoot, branch)) {
        const result = await gitDeleteBranch(this.repoRoot, branch)
        if (!result.ok) this.warn(`could not delete ${branch}: ${clip(result.stderr)}`)
      }
    } catch (error) {
      this.warn(`could not delete ${branch}: ${errorMessage(error)}`)
    }
  }

  private async dropIntegration(root: string, dir: string): Promise<void> {
    let removed = true
    if (existsSync(root)) {
      const result = await gitWorktreeRemove(this.repoRoot, root)
      removed = result.ok
      if (!result.ok) this.warn(`could not remove the integration worktree ${root}: ${clip(result.stderr ?? "")}`)
    }
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch (error) {
      this.warn(`could not remove ${dir}: ${errorMessage(error)}`)
    }
    if (!removed) await gitWorktreePrune(this.repoRoot)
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
    if (this.merging) throw new GateError(409, `a proposal merge is in progress — ${id} cannot be discarded right now`)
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

  async syncKnownGood(): Promise<number> {
    const db = this.db
    if (db === undefined) return 0
    let recorded = 0
    if (this.root !== undefined) {
      for (const name of [KNOWN_GOOD_FILE, KNOWN_GOOD_PREV_FILE]) {
        const sha = readKnownGood(this.root, name)
        if (sha === undefined) continue
        recordCheckpoint(db, { sha, recordedAt: this.now().toISOString(), source: "boot", subject: name })
        recorded += 1
      }
    }
    return recorded
  }

  async timeline(): Promise<EvolutionTimeline> {
    const db = this.requireDb()
    const head = (await gitRevParse(this.repoRoot, "HEAD")) ?? ""
    const knownGood = this.root === undefined ? undefined : readKnownGood(this.root, KNOWN_GOOD_FILE)
    const knownGoodPrev = this.root === undefined ? undefined : readKnownGood(this.root, KNOWN_GOOD_PREV_FILE)
    const checkpoints = listCheckpoints(db, { limit: 100 })
    const checkpointBySha = new Map(checkpoints.map((entry) => [entry.sha.toLowerCase(), entry]))
    const reviews = listProposalReviewResults(db)
    const entries = new Map<string, EvolutionTimelineEntry>()
    for (const proposal of listProposals(db, { status: "applied", limit: MAX_PROPOSAL_LIMIT })) {
      const merged = proposal.mergedCommit?.toLowerCase()
      if (merged === undefined) continue
      entries.set(merged, {
        sha: merged,
        subject: checkpointSubject(proposal),
        at: proposal.endedAt ?? proposal.appliedAt ?? proposal.createdAt,
        proposalId: proposal.id,
        branch: proposal.branch,
        ...(proposal.diffstat !== undefined ? { diffstat: proposal.diffstat } : {}),
        ...(proposal.tests !== undefined ? { tests: slimProposalTests(proposal.tests) } : {}),
        checkpoint: checkpointBySha.has(merged),
      })
    }
    for (const checkpoint of checkpoints) {
      const sha = checkpoint.sha.toLowerCase()
      if (entries.has(sha)) continue
      entries.set(sha, {
        sha,
        subject: checkpoint.subject ?? `checkpoint ${checkpoint.source}`,
        at: checkpoint.recordedAt,
        ...(checkpoint.proposalId !== undefined ? { proposalId: checkpoint.proposalId } : {}),
        checkpoint: true,
      })
    }
    const ordered = [...entries.values()]
      .map((entry) => {
        const reviewResult = entry.proposalId === undefined ? undefined : reviews.get(entry.proposalId)
        return {
          ...entry,
          ...(reviewResult !== undefined ? { reviewResult } : {}),
          checkpoint: checkpointBySha.has(entry.sha),
        }
      })
      .sort((left, right) => right.at.localeCompare(left.at))
    return {
      head,
      knownGood: knownGood ?? null,
      knownGoodPrev: knownGoodPrev ?? null,
      checkpoints,
      entries: ordered,
    }
  }

  rollbackToCheckpoint(targetSha: string): Promise<RollbackResult> {
    const task = registerTask("promote")
    try {
      return this.serializeMerge(() => this.rollbackOnce(targetSha))
    } finally {
      task.unregister()
    }
  }

  private async rollbackOnce(targetSha: string): Promise<RollbackResult> {
    const db = this.requireDb()
    const key = targetSha.trim().toLowerCase()
    if (!isValidSha(key)) throw new GateError(400, `rollback needs a commit sha, got "${targetSha}"`)
    let pendingRows: PendingEditRow[] = []
    try {
      pendingRows = listPendingEdits(db)
    } catch {
      pendingRows = []
    }
    if (pendingRows.length > 0 || this.pending.size > 0) {
      throw new GateError(409, "a self-edit is still running — it cannot be rolled back right now")
    }
    const full = await gitRevParse(this.repoRoot, key)
    if (full === undefined) throw new GateError(404, `commit ${key} does not exist in ${this.repoRoot}`)
    const registered = findCheckpoint(db, full) ?? findCheckpoint(db, key) ?? this.fileCheckpoint(full)
    if (registered === undefined) {
      throw new GateError(403, `refusing to roll back to ${full}: it is not a registered known-good checkpoint`)
    }
    const status = await gitStatusPorcelain(this.repoRoot)
    if (!status.ok) throw new GateError(409, `cannot read the repo at ${this.repoRoot}: ${clip(status.stderr)}`)
    if (status.stdout.trim() !== "") {
      throw new GateError(409, "the workspace is not clean — commit or stash the changes before rolling back")
    }
    const branch = (await git(this.repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim()
    if (branch !== this.baseBranch) {
      const checkout = await gitCheckout(this.repoRoot, this.baseBranch)
      if (!checkout.ok) throw new GateError(409, `could not check out ${this.baseBranch}: ${clip(checkout.stderr)}`)
    }
    const crossed: Proposal[] = []
    for (const proposal of listProposals(db, { status: "applied", limit: MAX_PROPOSAL_LIMIT })) {
      const merged = proposal.mergedCommit?.toLowerCase()
      if (merged === undefined || merged === full) continue
      const contained = await gitIsAncestor(this.repoRoot, merged, full)
      if (contained === true) continue
      crossed.push(proposal)
    }
    const reset = await git(this.repoRoot, ["reset", "--hard", full])
    if (!reset.ok) throw new GateError(409, `git reset --hard ${full} failed: ${clip(reset.stderr)}`)
    const at = this.now().toISOString()
    const reverted: string[] = []
    for (const proposal of crossed) {
      const merged = proposal.mergedCommit as string
      const note = `reverted by rollback to ${full.slice(0, 12)}`
      updateProposal(db, proposal.id, {
        status: "failed",
        revertedAt: at,
        mergedCommit: null,
        appliedAt: null,
        error: note,
      })
      try {
        syncFocusOnClosed(db, proposal.id, "failed", note)
      } catch (error) {
        this.warn(`could not sync the focus of reverted ${proposal.id}: ${errorMessage(error)}`)
      }
      reverted.push(proposal.id)
    }
    if (this.root !== undefined) {
      try {
        writeKnownGood(this.root, full)
      } catch (error) {
        this.warn(`could not update known-good: ${errorMessage(error)}`)
      }
    }
    recordCheckpoint(db, {
      sha: full,
      recordedAt: at,
      source: "rollback",
      subject: `rollback to ${full.slice(0, 12)}`,
    })
    this.scheduleRestart()
    return { sha: full, reverted }
  }

  private fileCheckpoint(full: string): KnownGoodCheckpoint | undefined {
    if (this.root === undefined) return undefined
    for (const name of [KNOWN_GOOD_FILE, KNOWN_GOOD_PREV_FILE]) {
      const sha = readKnownGood(this.root, name)
      if (sha === undefined) continue
      if (sha === full || full.startsWith(sha)) {
        return { sha: full, recordedAt: this.now().toISOString(), source: "file", subject: name }
      }
    }
    return undefined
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

    const verifiedHeadSha = green && commitError === undefined ? await gitRevParse(root, pending.branch) : undefined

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
      ...(verifiedHeadSha !== undefined ? { verifiedHeadSha } : {}),
      ...(outcome.error !== "" ? { error: outcome.error } : {}),
    })
    if (recorded === undefined || outcome.status !== "open") return recorded
    return await this.finishProposal(recorded, pending, tests)
  }

  private async maybeAutoApply(proposal: Proposal, pending: PendingEdit, tests: ProposalTests): Promise<Proposal> {
    if (this.autonomyPaused?.() === true) {
      this.warn(`auto-apply ${proposal.id} skipped: autonomy is frozen`)
      return proposal
    }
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
    const listing = await gitDiffNameStatus(this.repoRoot, pending.base, pending.branch)
    if (!listing.ok) return skip(`cannot read the diff of ${pending.branch}: ${clip(listing.stderr)}`)
    let entries = parseNameStatus(listing.stdout)
    if (entries.length === 0) return skip("the diff has no changes")
    const decision = await this.manualMergeOf(entries, pending.base, pending.branch)
    if (decision.manual) return skip(decision.notice)
    const tier = decision.tier
    if (tier === 1) {
      const reviewer = this.reviewer
      if (reviewer === undefined) return skip("tier 1 requires reviewer")
      let reviewed = await this.runReviewer(reviewer, { proposal, entries, tier })
      let rounds = 0
      while (!reviewed.ok && (reviewed.blockers?.length ?? 0) > 0 && rounds < this.maxReviewReworkRounds) {
        const rework = this.rework
        if (rework === undefined) break
        rounds += 1
        this.warn(
          `tier 1 review of ${proposal.id} asked for changes — rework round ${rounds}/${this.maxReviewReworkRounds}`,
        )
        let reworked: { ok: boolean; reason?: string }
        try {
          reworked = await rework({ proposal, blockers: reviewed.blockers ?? [], round: rounds })
        } catch (error) {
          this.warn(`rework round ${rounds} of ${proposal.id} failed: ${errorMessage(error)}`)
          break
        }
        if (!reworked.ok) {
          this.warn(`rework round ${rounds} of ${proposal.id} stopped: ${reworked.reason ?? "no reason"}`)
          break
        }
        const recheck = await this.verifyBranchDetached(pending.branch)
        if (!recheck.ok) {
          this.warn(`rework round ${rounds} of ${proposal.id} could not be verified: ${recheck.reason}`)
          break
        }
        const rechecked = recheck.tests
        if (!fourGreen(rechecked)) {
          return (
            updateProposal(db, proposal.id, {
              tests: rechecked,
              status: "failed",
              reason: "verification_failed",
              endedAt: this.now().toISOString(),
              verifiedHeadSha: null,
              error:
                `rework round ${rounds} did not pass verification: ${failingTests(rechecked).join(", ") || "no verification results"}`,
            }) ?? proposal
          )
        }
        tests = rechecked
        const refreshed = updateProposal(db, proposal.id, {
          tests: rechecked,
          ...(recheck.head === undefined ? {} : { verifiedHeadSha: recheck.head }),
        })
        if (refreshed !== undefined) proposal = refreshed
        const relisted = await gitDiffNameStatus(this.repoRoot, pending.base, pending.branch)
        if (!relisted.ok) break
        entries = parseNameStatus(relisted.stdout)
        if (entries.length === 0) return skip("the reworked diff has no changes")
        const reDecision = await this.manualMergeOf(entries, pending.base, pending.branch)
        if (reDecision.manual || reDecision.tier !== 1) return skip(reDecision.notice || `rework changed tier to ${reDecision.tier}`)
        reviewed = await this.runReviewer(reviewer, { proposal, entries, tier })
      }
      writeProposalReviewResult(
        db,
        proposal.id,
        reviewed.ok ? "approved" : `refused: ${reviewed.reason ?? "no reason"}`,
      )
      if (!reviewed.ok) {
        const updated = this.recordReviewRefusal(proposal, reviewed, rounds)
        this.warn(`auto-apply ${proposal.id} skipped: tier 1 reviewer refused: ${reviewed.reason ?? "no reason"}`)
        return updated
      }
    } else if (tier !== 0) {
      return skip(`tier ${tier} is not auto-mergeable`)
    }
    const blocker = await this.preMergeBlocker(pending)
    if (blocker !== undefined) return skip(blocker)
    const experience = await this.experience()
    if (!experience.ok) {
      this.warn(`auto-apply ${proposal.id} skipped: ${experience.reason ?? "the experience script did not pass"}`)
      return updateProposal(db, proposal.id, { reason: "pre_merge_experience_failed" }) ?? proposal
    }
    const applied = await this.apply(proposal.id, { ownJobId: pending.jobId })
    try {
      syncFocusOnApplied(db, applied.id, applied.mergedCommit)
    } catch (error) {
      this.warn(`could not sync the focus of auto-applied ${applied.id}: ${errorMessage(error)}`)
    }
    this.warn(`auto-apply ${proposal.id} (${tier === 0 ? "ui-only" : `tier ${tier}`}, four-green)`)
    this.scheduleRestart()
    return updateProposal(db, applied.id, { reason: "auto_applied" }) ?? applied
  }

  private async preMergeBlocker(pending: PendingEdit): Promise<string | undefined> {
    const status = await gitStatusPorcelain(this.repoRoot)
    if (!status.ok) return `cannot read the repo at ${this.repoRoot}: ${clip(status.stderr)}`
    if (status.stdout.trim() !== "") return "the workspace is not clean"
    if (hasPendingRevisions(this.revisionWiring(), pending.jobId)) {
      return "new focus revisions arrived while reviewing — the branch is stale, so it stays open"
    }
    return undefined
  }

  private async runReviewer(reviewer: ProposalReviewer, input: ProposalReviewInput): Promise<ProposalReview> {
    try {
      const review = await reviewer(input)
      if (typeof review !== "object" || review === null) {
        return { ok: false, reason: "the reviewer returned no verdict" }
      }
      return review
    } catch (error) {
      return { ok: false, reason: errorMessage(error) }
    }
  }

  private async verifyBranchDetached(
    branch: string,
  ): Promise<{ ok: true; tests: ProposalTests; head?: string } | { ok: false; reason: string }> {
    const dir = mkdtempSync(join(tmpdir(), "ctrl-rework-"))
    const root = join(dir, "tree")
    try {
      const added = await gitWorktreeAddDetached(this.repoRoot, root, branch)
      if (!added.ok) return { ok: false, reason: clip(added.stderr) }
      this.linkSupport(root)
      const tests = await this.verify(root)
      const head = await gitRevParse(root, "HEAD")
      return { ok: true, tests, ...(head === undefined ? {} : { head }) }
    } finally {
      await this.dropIntegration(root, dir)
    }
  }

  private recordReviewRefusal(proposal: Proposal, review: ProposalReview, rounds: number): Proposal {
    const db = this.db
    if (db === undefined) return proposal
    const blockers = review.blockers ?? []
    const parts = [`tier 1 reviewer refused: ${review.reason ?? "no reason"}`]
    if (blockers.length > 0) parts.push(`blockers: ${blockerJson(blockers)}`)
    if (rounds > 0) parts.push(`rework rounds: ${rounds}/${this.maxReviewReworkRounds}`)
    try {
      return updateProposal(db, proposal.id, { error: clip(parts.join("\n"), MAX_TEST_OUTPUT_CHARS) }) ?? proposal
    } catch (error) {
      this.warn(`could not record the review blockers of ${proposal.id}: ${errorMessage(error)}`)
      return proposal
    }
  }

  async reverify(id: string): Promise<Proposal> {
    const task = registerTask("promote")
    try {
      return await this.serializeMerge(() => this.reverifyOnce(id))
    } finally {
      task.unregister()
    }
  }

  private async reverifyOnce(id: string): Promise<Proposal> {
    const db = this.requireDb()
    const proposal = this.requireProposal(id)
    if (proposal.status === "applied") throw new GateError(409, `proposal ${id} is already applied`)
    if (proposal.status === "discarded") throw new GateError(409, `proposal ${id} is discarded`)
    if (proposal.base !== this.baseBranch) {
      throw new GateError(
        409,
        `proposal ${id} was built on ${proposal.base}, but this gate verifies against ${this.baseBranch} — it cannot be reverified`,
      )
    }
    await this.requireGitGuard(id, "reverified")
    if (!(await gitBranchExists(this.repoRoot, proposal.branch))) {
      throw new GateError(409, `branch ${proposal.branch} no longer exists`)
    }
    const status = await gitStatusPorcelain(this.repoRoot)
    if (!status.ok) throw new GateError(409, `cannot read the repo at ${this.repoRoot}: ${clip(status.stderr)}`)
    if (status.stdout.trim() !== "") {
      throw new GateError(409, "the workspace is not clean — commit or stash the changes before reverify")
    }
    const dir = mkdtempSync(join(tmpdir(), "ctrl-reverify-"))
    const root = join(dir, "tree")
    try {
      const added = await gitWorktreeAddDetached(this.repoRoot, root, proposal.branch)
      if (!added.ok) {
        throw new GateError(409, `could not create a worktree for ${proposal.branch}: ${clip(added.stderr)}`)
      }
      this.linkSupport(root)
      const tests = await this.verify(root)
      const green = fourGreen(tests)
      const head = await gitRevParse(root, "HEAD")
      const at = this.now().toISOString()
      const patch: ProposalPatch = {
        tests,
        status: green ? "open" : "failed",
        reason: green ? "green" : "verification_failed",
        endedAt: green ? null : at,
        verifiedHeadSha: green ? (head ?? null) : null,
        ...(green
          ? { error: null }
          : { error: `reverify failed: ${failingTests(tests).join(", ") || "no verification results"}` }),
      }
      const stored = updateProposal(db, id, patch)
      if (stored === undefined) throw new GateError(404, `no such proposal: ${id}`)
      return stored
    } finally {
      await this.dropIntegration(root, dir)
    }
  }

  async gcBranches(): Promise<BranchGcResult> {
    return await this.serializeMerge(() => this.gcBranchesOnce())
  }

  private async gcBranchesOnce(): Promise<BranchGcResult> {
    const pruned = await gitWorktreePrune(this.repoRoot)
    const result: BranchGcResult = { pruned: pruned.ok, deleted: [], kept: [], reclaimed: [], skipped: [] }
    const protectedBranches = new Set<string>()
    const busyDirs = new Set<string>()
    for (const pending of this.pending.values()) protectedBranches.add(pending.branch)
    for (const pending of this.settling.values()) protectedBranches.add(pending.branch)
    for (const pending of [...this.pending.values(), ...this.settling.values()]) {
      if (pending.worktree !== undefined) busyDirs.add(pending.worktree)
    }
    this.runningWorktrees(busyDirs)
    const db = this.db
    if (db !== undefined) {
      try {
        for (const row of listPendingEdits(db)) {
          protectedBranches.add(row.branch)
          if (row.worktree !== undefined) busyDirs.add(row.worktree)
        }
        const rows = db
          .prepare("SELECT branch FROM proposals WHERE status IN ('open', 'failed')")
          .all() as Array<Record<string, unknown>>
        for (const row of rows) {
          if (typeof row.branch === "string" && row.branch !== "") protectedBranches.add(row.branch)
        }
      } catch (error) {
        this.warn(`branch gc could not read the open proposals: ${errorMessage(error)}`)
      }
    }
    const current = await gitBranch(this.repoRoot)
    const swept = await sweepWorktrees({
      repoRoot: this.repoRoot,
      baseBranch: this.baseBranch,
      roots: [...worktreeGcRoots(this.agentHome), this.worktreeRoot()],
      protectedBranches,
      busyDirs,
      warn: (message) => this.warn(message),
    })
    result.reclaimed.push(...swept.reclaimed)
    result.deleted.push(...swept.deleted)
    result.skipped.push(...swept.skipped)
    const active = new Set<string>()
    const worktrees = await gitWorktreeList(this.repoRoot)
    for (const entry of worktrees ?? []) {
      if (entry.branch !== undefined) active.add(entry.branch)
    }
    for (const branch of await gitMergedBranches(this.repoRoot, this.baseBranch, SELF_BRANCH_PREFIX)) {
      if (branch === current || active.has(branch) || protectedBranches.has(branch)) {
        result.kept.push(branch)
        continue
      }
      const deleted = await gitDeleteBranch(this.repoRoot, branch)
      if (deleted.ok) {
        result.deleted.push(branch)
        continue
      }
      this.warn(`branch gc could not delete ${branch}: ${clip(deleted.stderr)}`)
      result.kept.push(branch)
    }
    return result
  }

  private runningWorktrees(busyDirs: Set<string>): void {
    for (const dir of runningJobWorktrees(this.agentHome, this.now(), (message) => this.warn(message), this.db)) {
      busyDirs.add(dir)
    }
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
    if (!second.ok) return { ...second, ...waited, attempts: 2 }
    return {
      ...second,
      ...waited,
      attempts: 2,
      flaky: true,
      ...(first.output !== undefined ? { firstError: first.output } : {}),
    }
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

  private revisionWiring(): RevisionGuardWiring {
    return {
      db: () => this.db,
      focusOf: (jobId) => this.jobFocus(jobId),
      green: fourGreen,
      verify: (branch) => this.verifyBranchDetached(branch),
      ...(this.rework === undefined ? {} : { rework: this.rework }),
      maxRounds: this.maxReviewReworkRounds,
      now: () => this.now(),
      warn: (line) => this.warn(line),
    }
  }

  private async finishProposal(
    proposal: Proposal,
    pending: PendingEdit,
    tests: ProposalTests,
  ): Promise<Proposal> {
    const wiring = this.revisionWiring()
    const reworked = await reworkRevisions(wiring, {
      proposal,
      jobId: pending.jobId,
      branch: pending.branch,
      tests,
    })
    if (reworked === undefined) return proposal
    return await this.maybeAutoApply(reworked.proposal, pending, reworked.tests)
  }

  private focusParentProposal(db: DatabaseSync, focusId: string | undefined): string | undefined {
    if (focusId === undefined) return undefined
    try {
      return getFocus(db, focusId)?.parentProposalId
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
    verifiedHeadSha?: string
    error?: string
  }): Proposal | undefined {
    const db = this.db
    if (db === undefined) {
      this.warn(`no memory database — proposal ${input.pending.proposalId} was not recorded`)
      return undefined
    }
    const status = input.status ?? proposalStatusFor(input.tests)
    const focusId = this.jobFocus(input.pending.jobId)
    const parentProposalId = this.focusParentProposal(db, focusId)
    try {
      const existing = getProposal(db, input.pending.proposalId)
      const stored = existing === undefined
        ? createProposal(db, {
            id: input.pending.proposalId,
            branch: input.pending.branch,
            base: input.pending.base,
            task: input.pending.task,
            status,
            jobId: input.pending.jobId,
            createdAt: input.pending.createdAt,
            tests: input.tests,
            ...(focusId !== undefined ? { focusId } : {}),
            ...(parentProposalId !== undefined ? { parentProposalId } : {}),
            ...(input.summary !== undefined ? { summary: input.summary } : {}),
            ...(input.diffstat !== undefined ? { diffstat: input.diffstat } : {}),
            ...(input.verifiedHeadSha !== undefined ? { verifiedHeadSha: input.verifiedHeadSha } : {}),
            ...(input.error !== undefined ? { error: input.error } : {}),
            ...(input.reason !== undefined ? { reason: input.reason } : {}),
          })
        : updateProposal(db, existing.id, this.recordPatch(existing, status, input, focusId)) ?? existing
      this.linkProposalEvidence(db, stored.id, focusId)
      return stored
    } catch (error) {
      this.warn(`could not record proposal ${input.pending.proposalId}: ${errorMessage(error)}`)
      return undefined
    }
  }

  private recordPatch(
    existing: Proposal,
    status: ProposalStatus,
    input: {
      pending: PendingEdit
      tests: ProposalTests
      summary?: string
      diffstat?: string
      verifiedHeadSha?: string
      error?: string
      reason?: ProposalReason
    },
    focusId: string | undefined,
  ): ProposalPatch {
    if (existing.status === "applied" || existing.status === "discarded") return {}
    if (existing.status === "open" && status === "failed") {
      return {
        ...(focusId !== undefined ? { focusId } : {}),
        ...(input.summary !== undefined ? { summary: input.summary } : {}),
        ...(input.diffstat !== undefined ? { diffstat: input.diffstat } : {}),
        ...(input.verifiedHeadSha !== undefined ? { verifiedHeadSha: input.verifiedHeadSha } : {}),
      }
    }
    return {
      status,
      ...(focusId !== undefined ? { focusId } : {}),
      ...(input.summary !== undefined ? { summary: input.summary } : {}),
      ...(input.diffstat !== undefined ? { diffstat: input.diffstat } : {}),
      ...(input.verifiedHeadSha !== undefined ? { verifiedHeadSha: input.verifiedHeadSha } : {}),
      ...(input.error !== undefined ? { error: input.error } : {}),
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      endedAt: this.now().toISOString(),
    }
  }

  private linkProposalEvidence(db: DatabaseSync, proposalId: string, focusId: string | undefined): void {
    if (focusId === undefined) return
    try {
      recordProposalEvidence(db, proposalId, focusId)
    } catch (error) {
      this.warn(`could not link proposal ${proposalId} to ${focusId}: ${errorMessage(error)}`)
    }
  }

  private recordFailure(
    pending: PendingEdit,
    exit: SelfEditExit,
    message: string,
    refused: boolean = false,
  ): Proposal | undefined {
    this.warn(`self-edit ${pending.proposalId} failed: ${message}`)
    requeueRevisions(this.revisionWiring(), pending.jobId)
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

