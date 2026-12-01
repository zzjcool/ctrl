import { createServer } from "node:http"
import type { IncomingMessage, Server, ServerResponse } from "node:http"
import type { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { openSession } from "../engine/durable.ts"
import type { LlmClient } from "../engine/durable.ts"
import { DEFAULT_REASONING_EFFORT, DEFAULT_TURN_MODEL } from "../engine/llm.ts"
import { DEFAULT_PI_BIN, DEFAULT_PI_PROVIDER, JobRunner } from "../jobs/runner.ts"
import { delegateInWorktree, isDelegateRefusal } from "../jobs/delegate-worktree.ts"
import type { WorktreePlanner } from "../jobs/delegate-worktree.ts"
import { reconcileOrphanedJobs } from "../jobs/reconcile.ts"
import { jobRecordFromView, syncJobRecord } from "../jobs/records.ts"
import { attachLiveJobs } from "../jobs/attach.ts"
import {
  countRunning,
  isJobActiveOnDisk,
  listJobs,
  readJob,
  readJobLog,
  readJobLogRaw,
  readJobMeta,
  readJobOutcome,
  recordDelegateRefs,
} from "../jobs/store.ts"
import type { JobMeta, JobView } from "../jobs/store.ts"
import { createSqliteAgentMemory } from "../memory/agent-memory.ts"
import { lastIndexedSeq, readAutonomyPaused, readMeta, writeMeta } from "../memory/db.ts"
import { getPendingEdit } from "../memory/pending-edits.ts"
import { DREAM_IDLE_MS, DREAM_TICK_MS, DreamController, lastDreamSeq } from "../memory/dream.ts"
import {
  attachTicketJob,
  backfillDispatchTickets,
  claimTicketForDispatch,
  clearFocusExhausted,
  formatFocusLine,
  getFocus,
  isStale,
  listFocus,
  listFocusForPrompt,
  listSchedulableFocus,
  noteFocusExhausted,
  openFocusCount,
  reconcileTickets,
  releaseTicketClaim,
  resolveRef,
  settleDeadDependencies,
  settleDispatchTicket,
} from "../memory/focus.ts"
import type { BlockedRef, FocusItem, ResolvedRef, TicketReconcileResult } from "../memory/focus.ts"
import { createMemoryIndex } from "../memory/index.ts"
import type { MemoryIndex } from "../memory/index.ts"
import { MAX_PROPOSAL_LIMIT, getProposal, getProposalByJob, listProposals } from "../memory/proposals.ts"
import type { Proposal } from "../memory/proposals.ts"
import { setProposalFocusListener, syncFocusOnClosed } from "../memory/proposal-focus.ts"
import { createRecordingLlm, todayBillableTokensByKind, todayTokensByKind, usageSummary } from "../memory/usage.ts"
import type { UsageKind } from "../memory/usage.ts"
import { ImageAttachments } from "../media/attachments.ts"
import { createImageLlm } from "../media/images.ts"
import { git } from "../selfedit/git.ts"
import { DEFAULT_BASE_BRANCH, SelfEditGate } from "../selfedit/gate.ts"
import type { ProposalReviewer } from "../selfedit/gate.ts"
import { createProposalReviewer } from "../selfedit/reviewer.ts"
import { SettingsError, getIntSetting, isOverridden, loadSettings, onSettingsChange, setSettings } from "../settings/settings.ts"
import { settingSpec } from "../settings/registry.ts"
import { consumePostBootFailure } from "../memory/post-boot-failed.ts"
import type { PostBootFailure } from "../memory/post-boot-failed.ts"
import { handleSelfHealOnFailure } from "../memory/self-heal.ts"
import { DEFAULT_AGENT, LOG_ID, ensureAgent, logPath, resolveRoot } from "./agents.ts"
import { createAuth, handleAuthRoutes, isLoopbackHost, requiresAuthentication, resolveAuthToken } from "./auth.ts"
import { createExperienceRunner } from "./experience-runner.ts"
import { runDailyCheckup } from "./diagnostics-checkup.ts"
import {
  DEFAULT_HEARTBEAT_IDLE_MINUTES,
  DEFAULT_HEARTBEAT_MAX_PER_DAY,
  DEFAULT_HEARTBEAT_SAFETY_MS,
  DEFAULT_HEARTBEAT_TICK_MS,
  DEFAULT_HEARTBEAT_TOKEN_BUDGET,
  HEARTBEAT_FOCUS_LINES,
  createHeartbeat,
  heartbeatCounterKey,
  proposalSummary,
} from "./heartbeat.ts"
import type { Heartbeat, ProposalSummary } from "./heartbeat.ts"
import { notifyScheduler } from "./scheduler-hook.ts"
import { createSettingLlmFactory } from "./llm-factory.ts"
import { applySecurityHeaders, hostNamesAllowed, refuseUnsafeRequest, sendJson, serveStatic } from "./http.ts"
import {
  DEFAULT_SCHEDULER_COOLDOWN_MS,
  DEFAULT_SCHEDULER_DEBOUNCE_MS,
  DEFAULT_SCHEDULER_MAX_ATTEMPTS_PER_DAY,
  DEFAULT_SCHEDULER_TICK_MS,
  DEFAULT_SCHEDULER_TOKEN_BUDGET,
  createScheduler,
  schedulerAttemptKey,
  schedulerBudgetState,
  schedulerDispatchKey,
  schedulerExhaustedNote,
  schedulerExhaustedWhy,
  schedulerFailureKey,
} from "./scheduler.ts"
import type { SchedulerDispatchPath } from "./scheduler.ts"
import { applyFocusOutcome, parseFocusOutcome } from "./focus-outcome.ts"
import { DEFAULT_CLOSE_TIMEOUT_MS, closeStepWithin, shutdownTurnsWithin } from "./lifecycle.ts"
import { EventBus, StreamHub } from "./event-bus.ts"
import { JobSummaryStore } from "./job-routes.ts"
import { SnapshotPool } from "./agent-snapshot.ts"
import { TurnQueue } from "./turn-queue.ts"

import { MEDIA_PREFIX, serveMedia } from "./media-routes.ts"
import { flushPendingWake } from "./pending-wake.ts"
import { assembleTools, dreamOnce, handleApiRequest, runTurn, type AppContext } from "./routes.ts"
import { resetAgentSessionCache } from "./agent-routes.ts"
import { readSidecar, writeSidecar } from "./sidecar.ts"
import { TurnRegistry } from "./turns.ts"
import { createWaker, deliverWake, pendingWakeJobs, wakesMissingFromLog, type Waker } from "./wake.ts"
import {
  enqueueInterruptedTurn,
  listPendingTurns,
  LOST_TURN_ERROR,
  lostTurn,
  RESUME_TEXT,
  takeRetryableTurn,
} from "./pending-turns.ts"

export const DEFAULT_PORT = 7333
export const DEFAULT_HOST = "127.0.0.1"
export const DEFAULT_MAX_STEPS = 12

export function resolveListenHost(host: string | undefined, env: NodeJS.ProcessEnv): string {
  const fromConfig = host?.trim() ?? ""
  if (fromConfig !== "") return fromConfig
  const fromEnv = (env.CTRL_HOST ?? "").trim()
  if (fromEnv !== "") return fromEnv
  return DEFAULT_HOST
}

export const DEFAULT_MODEL = DEFAULT_TURN_MODEL
export { DEFAULT_REASONING_EFFORT }

export const DEFAULT_MAX_TOKENS = 8192

export const DEFAULT_SWEEP_INTERVAL_MS = 60_000

export interface ServerConfig {

  root?: string

  agent?: string
  port?: number
  host?: string

  workspace?: string
  maxSteps?: number

  model?: string

  reasoningEffort?: string

  maxTokens?: number

  dreamIdleMs?: number

  dreamIntervalMs?: number

  dream?: boolean

  heartbeatIdleMinutes?: number

  heartbeatBudget?: number

  heartbeatMaxPerDay?: number

  heartbeatIntervalMs?: number

  scheduler?: SchedulerConfig

  piBin?: string

  piProvider?: string

  maxWorkers?: number

  jobTimeoutMinutes?: number

  stallMinutes?: number

  sweepIntervalMs?: number
  closeTimeoutMs?: number
  publicDir?: string
  selfEdit?: SelfEditConfig
  defaultLogId?: string
  env?: NodeJS.ProcessEnv

  createLlm?: (model: string, kind?: UsageKind) => LlmClient
  requireAuth?: boolean
  authToken?: string
}

export interface SchedulerConfig {
  enabled?: boolean
  debounceMs?: number
  cooldownMs?: number
  maxAttemptsPerDay?: number
  tickMs?: number
}

export interface SelfEditConfig {
  repoRoot?: string
  verifyCommands?: string[]
  verifyTimeoutMs?: number
  baseBranch?: string
  restart?: () => void
  reviewer?: ProposalReviewer | false
  maxReviewReworkRounds?: number
}

export interface RunningServer {
  server: Server
  ctx: AppContext
  url: string
  port: number
  close(): Promise<void>
}

export { DEFAULT_CLOSE_TIMEOUT_MS, closeStepWithin, shutdownTurnsWithin } from "./lifecycle.ts"
export type { CloseStep, TurnShutdown } from "./lifecycle.ts"

type Seed = readonly [string, number]

function cliSeeds(config: ServerConfig): Seed[] {
  const candidates: Array<[string, number | undefined]> = [
    ["maxWorkers", config.maxWorkers],
    ["jobTimeoutMinutes", config.jobTimeoutMinutes],
    ["stallMinutes", config.stallMinutes],
    ["heartbeatIdleMinutes", config.heartbeatIdleMinutes],
    ["heartbeatTokenBudget", config.heartbeatBudget],
    ["heartbeatMaxPerDay", config.heartbeatMaxPerDay],
  ]
  const seeds: Seed[] = []
  for (const [key, value] of candidates) {
    if (value === undefined || !Number.isInteger(value)) continue
    seeds.push([key, value])
  }
  return seeds
}

function seedRange(key: string): readonly [number, number] {
  const spec = settingSpec(key)
  const min = spec?.min ?? Number.NEGATIVE_INFINITY
  const max = spec?.max ?? Number.POSITIVE_INFINITY
  return [min, max]
}

function refuseOutOfRangeSeeds(seeds: readonly Seed[]): void {
  const refused: string[] = []
  for (const [key, value] of seeds) {
    const [min, max] = seedRange(key)
    if (value < min || value > max) refused.push(`${key}=${value} (allowed ${min}..${max})`)
  }
  if (refused.length === 0) return
  throw new SettingsError(
    400,
    `refusing the command line: ${refused.join(", ")}. ctrl does not clamp a flag into range — pass a value inside the range, or drop the flag and set it on the settings page.`,
  )
}

function seedCliSettings(db: DatabaseSync | undefined, config: ServerConfig): void {
  if (db === undefined) return
  const seeds = cliSeeds(config)
  refuseOutOfRangeSeeds(seeds)
  const patch: Record<string, number> = {}
  for (const [key, value] of seeds) {
    if (isOverridden(key)) continue
    patch[key] = value
  }
  if (Object.keys(patch).length === 0) return
  setSettings(db, patch)
}

function settingOverride(key: string): number | undefined {
  return isOverridden(key) ? getIntSetting(key) : undefined
}

function positiveOr(value: number | undefined, fallback: number): number {
  return Number.isFinite(value) && value !== undefined && value >= 0 ? Math.floor(value) : fallback
}

function bootTrace(stage: string): void {
  if (process.env.CTRL_BOOT_TRACE !== "1") return
  console.error(`ctrl: boot ${stage} +${process.uptime().toFixed(2)}s`)
}

export function pumpQueueOnSettingsChange(runner: JobRunner): () => void {
  return onSettingsChange(() => {
    runner.pumpQueue()
  })
}

type JobFocusTag = { focusId: string } | { problem: string; focusId?: undefined }

function jobFocusTag(agentHome: string, jobId: string): JobFocusTag {
  let meta: JobMeta | undefined
  try {
    meta = readJobMeta(agentHome, jobId)
  } catch (error) {
    return { problem: `its job meta could not be read: ${errorMessage(error)}` }
  }
  if (meta === undefined) return { problem: "its job meta is unreadable" }
  if (meta.focusId === undefined) return { problem: "its job meta names no focus" }
  return { focusId: meta.focusId }
}

async function repoRootOf(dir: string): Promise<string | undefined> {
  const result = await git(dir, ["rev-parse", "--show-toplevel"])
  const top = result.stdout.trim()
  return result.ok && top !== "" ? top : undefined
}

export interface JobExitWiring {
  handleExit: (job: JobView) => Promise<Proposal | undefined>
  publish?: (job: JobView) => void
  settleProposalFocus?: (proposal: Proposal | undefined) => void
  settleFocus?: (job: JobView) => void
  notifyScheduler: () => void
  wake: (job: JobView) => void
  isSelfEdit?: (jobId: string) => boolean
  warn: (line: string) => void
}

export function postBootFocusSummary(failure: PostBootFailure): string {
  const note = failure.note.replace(/\s+/gu, " ").trim()
  return note === "" ? `post-boot 回滚: ${failure.reason}` : `post-boot 回滚: ${failure.reason} ${note}`
}

export function syncPostBootFocus(
  db: DatabaseSync | undefined,
  failures: PostBootFailure[],
  warn: (line: string) => void,
): number {
  let synced = 0
  for (const failure of failures) {
    if (failure.proposalId === undefined) continue
    try {
      syncFocusOnClosed(db, failure.proposalId, "failed", postBootFocusSummary(failure))
      synced += 1
    } catch (error) {
      warn(`ctrl: could not sync the focus of post-boot-failed proposal ${failure.proposalId}: ${errorMessage(error)}`)
      continue
    }
    selfHealFailedProposal(db, failure.proposalId, postBootFocusSummary(failure), warn)
  }
  return synced
}

export function syncFailedProposalFocus(db: DatabaseSync | undefined, proposal: Proposal | undefined): void {
  if (db === undefined || proposal === undefined || proposal.status !== "failed") return
  const detail = proposal.error ?? proposal.summary ?? ""
  syncFocusOnClosed(db, proposal.id, "failed", detail)
  selfHealFailedProposal(db, proposal.id, detail, (line) => process.stderr.write(`${line}\n`))
}

function selfHealFailedProposal(
  db: DatabaseSync | undefined,
  proposalId: string,
  detail: string,
  warn: (line: string) => void,
): void {
  if (db === undefined) return
  try {
    const proposal = getProposal(db, proposalId)
    if (proposal === undefined) return
    handleSelfHealOnFailure(db, proposal, detail)
  } catch (error) {
    warn(`ctrl: could not open a self-heal retry for proposal ${proposalId}: ${errorMessage(error)}`)
  }
}

function syncReconciledProposals(db: DatabaseSync | undefined, jobIds: string[]): void {
  if (db === undefined || jobIds.length === 0) return
  for (const jobId of jobIds) {
    try {
      const proposal = getProposalByJob(db, jobId)
      if (proposal === undefined) continue
      syncFailedProposalFocus(db, proposal)
    } catch (error) {
      process.stderr.write(`ctrl: could not settle the focus of reconciled job ${jobId}: ${errorMessage(error)}\n`)
    }
  }
}

export interface SchedulerDispatchWiring {
  runner: JobRunner
  agentHome: string
  workspace: string
  db?: DatabaseSync
  selfEdit?: SelfEditGate
  planWorktree?: WorktreePlanner
  warn?: (line: string) => void
}

export function createSchedulerDispatch(
  wiring: SchedulerDispatchWiring,
): (focusId: string, task: string, path?: SchedulerDispatchPath) => Promise<string | undefined> {
  const warn = wiring.warn ?? ((line: string) => process.stderr.write(`ctrl: ${line}\n`))
  const startSelfEdit = async (focusId: string, task: string): Promise<string | undefined> => {
    const gate = wiring.selfEdit
    if (gate === undefined) {
      warn(
        `scheduler refused ${focusId}: the focus changes code and no self-edit gate is wired — ` +
          "no worker is started, falling back to agent wake",
      )
      return undefined
    }
    const workspaceRepo = await repoRootOf(wiring.workspace)
    const guardedRepo = await repoRootOf(gate.repoRoot)
    if (workspaceRepo === undefined || guardedRepo === undefined || workspaceRepo !== guardedRepo) {
      warn(
        `scheduler did not dispatch ${focusId} through self_edit: the workspace is ` +
          `${workspaceRepo ?? `not a git work tree (${wiring.workspace})`}, but the gate guards ` +
          `${guardedRepo ?? `a directory that is not a git work tree (${gate.repoRoot})`} — ` +
          "falling back to agent wake instead of gating the wrong repo",
      )
      return undefined
    }
    const started = await gate.start(task, { focusId })
    if (!started.ok || started.jobId === undefined) {
      warn(`scheduler could not start a self-edit for ${focusId}: ${started.output}`)
      return undefined
    }
    const tag = jobFocusTag(wiring.agentHome, started.jobId)
    const settlement =
      "problem" in tag ? tag.problem : tag.focusId === focusId ? undefined : `it carries ${tag.focusId} instead`
    if (settlement !== undefined) {
      warn(
        `scheduler self-edit ${started.jobId} does not carry ${focusId} in its job meta (${settlement}) — ` +
          `this job will not settle that focus: ${focusId} stays in its current state`,
      )
    }
    warn(
      `scheduler self-edit ${started.jobId} on ${focusId} runs in ${started.worktree ?? gate.repoRoot}` +
        (started.branch === undefined ? "" : ` (branch ${started.branch})`) +
        " and lands as a proposal, never straight on main",
    )
    return started.jobId
  }
  const claimTicket = (focusId: string, task: string): string | undefined => {
    const previous = wiring.db === undefined ? undefined : getFocus(wiring.db, focusId)?.state
    if (wiring.db === undefined || previous === undefined) return undefined
    claimTicketForDispatch(wiring.db, { focusId })
    return previous
  }
  const attachTicket = (focusId: string, jobId: string): void => {
    if (wiring.db === undefined) return
    attachTicketJob(wiring.db, { focusId, jobId })
  }
  const releaseTicket = (focusId: string, previous: string | undefined): void => {
    if (wiring.db === undefined || previous === undefined) return
    releaseTicketClaim(wiring.db, { focusId, previous })
  }
  const dispatchOne = async (
    focusId: string,
    task: string,
    path?: SchedulerDispatchPath,
  ): Promise<string | undefined> => {
    if (path === "self-edit") {
      try {
        return await startSelfEdit(focusId, task)
      } catch (error) {
        warn(`scheduler could not start a self-edit for ${focusId}: ${errorMessage(error)} — falling back to agent wake`)
        return undefined
      }
    }
    try {
      const isolation = await delegateInWorktree({
        agentHome: wiring.agentHome,
        cwd: wiring.workspace,
        task,
        mode: "auto",
        requireIsolation: true,
        ...(wiring.planWorktree === undefined ? {} : { planner: wiring.planWorktree }),
      })
      if (isDelegateRefusal(isolation)) {
        warn(
          `scheduler did not dispatch ${focusId}: ${isolation.refused} — ` +
            "cwd is not isolated, falling back to agent wake",
        )
        return undefined
      }
      const reply = wiring.runner.delegate({ task: isolation.task, cwd: isolation.cwd, focusId }, wiring.workspace)
      if (!reply.ok || reply.id === undefined) {
        warn(`scheduler could not dispatch ${focusId}: ${reply.output}`)
        return undefined
      }
      for (const warning of recordDelegateRefs(wiring.agentHome, reply.id, {
        worktree: isolation.worktree,
        branch: isolation.branch,
        repoRoot: isolation.root,
      })) {
        warn(`scheduler ${warning}`)
      }
      warn(
        `scheduler worker ${reply.id} on ${focusId} runs in ${isolation.cwd}` +
          (isolation.worktree === undefined ? " (no worktree)" : ""),
      )
      return reply.id
    } catch (error) {
      warn(`scheduler could not dispatch ${focusId}: ${errorMessage(error)} — falling back to agent wake`)
      return undefined
    }
  }
  return async (focusId, task, path) => {
    const previous = claimTicket(focusId, task)
    const jobId = await dispatchOne(focusId, task, path)
    if (jobId === undefined) {
      releaseTicket(focusId, previous)
      return undefined
    }
    attachTicket(focusId, jobId)
    return jobId
  }
}

export function jobExitHandler(wiring: JobExitWiring): (job: JobView) => Promise<Proposal | undefined> {
  return async (job) => {
    const quiet = job.neverStarted === true && wiring.isSelfEdit?.(job.id) !== true
    try {
      wiring.publish?.(job)
    } catch {
      wiring.warn(`ctrl: could not publish the update for job ${job.id}`)
    }
    let proposal: Proposal | undefined
    try {
      proposal = await wiring.handleExit(job)
      return proposal
    } finally {
      try {
        wiring.settleProposalFocus?.(proposal)
      } catch (error) {
        wiring.warn(`ctrl: could not settle the proposal focus of job ${job.id}: ${errorMessage(error)}`)
      }
      try {
        wiring.settleFocus?.(job)
      } catch (error) {
        wiring.warn(`ctrl: could not settle the focus of job ${job.id}: ${errorMessage(error)}`)
      }
      try {
        wiring.notifyScheduler()
      } catch (error) {
        wiring.warn(`ctrl: could not notify the scheduler about job ${job.id}: ${errorMessage(error)}`)
      }
      try {
        if (!quiet) wiring.wake(job)
      } catch (error) {
        wiring.warn(`ctrl: could not deliver the wake for job ${job.id}: ${errorMessage(error)}`)
      }
    }
  }
}

export interface JobFocusSettleInput {
  db: DatabaseSync | undefined
  agentHome: string
  job: JobView
}

export function settleJobFocus(input: JobFocusSettleInput): FocusItem | undefined {
  const { db, agentHome, job } = input
  const focusId = job.focusId
  if (db === undefined) return undefined
  try {
    syncJobRecord(db, jobRecordFromView(job))
  } catch {}
  if (focusId === undefined || focusId.trim() === "") return undefined
  const outcome = readJobOutcome(agentHome, job.id)
  if (outcome !== undefined) {
    return applyFocusOutcome(db, { focusId, jobId: job.id }, { outcome: outcome.state, detail: outcome.detail })
  }
  const log = readJobLog(agentHome, job.id, { full: true })
  const reading = parseFocusOutcome(log.text)
  if (reading !== undefined) return applyFocusOutcome(db, { focusId, jobId: job.id }, reading)
  return settleDispatchTicket(db, {
    focusId,
    jobId: job.id,
    state: job.state,
    code: typeof job.code === "number" ? job.code : null,
    signal: typeof job.signal === "string" ? job.signal : null,
    summary: exitSummary(log.text),
    hasOutput: log.text.trim() !== "",
  })
}

export function exitSummary(text: string): string {
  const lines = text.split("\n").map((line) => line.trim()).filter((line) => line !== "")
  const last = lines[lines.length - 1] ?? ""
  return last.length > 120 ? `${last.slice(0, 120)}…` : last
}

export interface DeadDependencySweep {
  db: DatabaseSync | undefined
  agentHome: string
  warn: (line: string) => void
}

export function settleDeadFocusDependencies(input: DeadDependencySweep): number {
  const { db, agentHome, warn } = input
  if (db === undefined) return 0
  try {
    const settled = settleDeadDependencies({ db, agentHome })
    for (const entry of settled) {
      const refs = entry.refs.map((ref) => `${ref.id} ${ref.detail}`).join(", ")
      const rest = entry.remaining.length === 0 ? "" : `, still waiting on ${entry.remaining.length} other ref(s)`
      warn(`ctrl: focus ${entry.id} parked as ${entry.state} — its job dependency failed (${refs}${rest})`)
    }
    return settled.length
  } catch (error) {
    warn(`ctrl: could not settle the dead focus dependencies: ${errorMessage(error)}`)
    return 0
  }
}

export function reconcileFocusTickets(input: DeadDependencySweep): TicketReconcileResult {
  const { db, agentHome, warn } = input
  if (db === undefined) return { changed: [], whyFilled: 0 }
  try {
    const reconciled = reconcileTickets({ db, agentHome })
    for (const entry of reconciled.changed) {
      if (entry.rule === "why-filled") continue
      warn(`ctrl: focus ${entry.id} reconciled ${entry.from} -> ${entry.to} (${entry.rule})`)
    }
    if (reconciled.whyFilled > 0) {
      warn(`ctrl: filled the missing why on ${reconciled.whyFilled} blocked focus item(s)`)
    }
    return reconciled
  } catch (error) {
    warn(`ctrl: could not reconcile the focus tickets: ${errorMessage(error)}`)
    return { changed: [], whyFilled: 0 }
  }
}

export function buildContext(config: ServerConfig = {}): AppContext {
  bootTrace("context:start")
  refuseOutOfRangeSeeds(cliSeeds(config))
  const env = config.env ?? process.env
  const workspace = config.workspace?.trim() || process.cwd()
  const model = config.model?.trim() || env.PI_DURABLE_MODEL || DEFAULT_MODEL
  const reasoningEffort =
    config.reasoningEffort?.trim() || env.PI_DURABLE_REASONING_EFFORT || DEFAULT_REASONING_EFFORT
  const maxTokens =
    Number.isFinite(config.maxTokens) && (config.maxTokens ?? 0) > 0
      ? Math.floor(config.maxTokens as number)
      : DEFAULT_MAX_TOKENS
  const maxSteps = Number.isFinite(config.maxSteps) && (config.maxSteps ?? 0) > 0
    ? Math.floor(config.maxSteps as number)
    : DEFAULT_MAX_STEPS

  const root = resolveRoot(config.root, env)
  const requestedAgent = config.agent?.trim()
  const agentName = requestedAgent !== undefined && requestedAgent !== "" ? requestedAgent : DEFAULT_AGENT
  const ensured = ensureAgent({ root, name: agentName, cwd: workspace, model })
  bootTrace("context:agent")

  const authHost = config.host?.trim() || DEFAULT_HOST
  const authRequired = config.requireAuth === true || config.authToken !== undefined || !isLoopbackHost(authHost)
  const authToken = resolveAuthToken({
    root,
    env,
    ...(config.authToken !== undefined ? { configToken: config.authToken } : {}),
  })
  const auth = createAuth({ required: authRequired, token: authToken.token, tokenPath: authToken.path })

  writeSidecar(ensured.home, LOG_ID, {
    cwd: workspace,
    createdAt: readSidecar(ensured.home, LOG_ID)?.createdAt ?? ensured.meta.createdAt,
  })

  const defaultModel = ensured.session.meta().model || model

  const memory = createMemoryIndex({ agentHome: ensured.home, eventsFile: logPath(ensured.home) })
  const autonomyPaused = (): boolean => readAutonomyPaused(memory.handle())

  loadSettings(memory.handle())

  seedCliSettings(memory.handle(), config)

  memory.importEvents()

  const runner = new JobRunner({
    agentHome: ensured.home,
    piBin: config.piBin ?? DEFAULT_PI_BIN,
    piProvider: config.piProvider ?? DEFAULT_PI_PROVIDER,
    usageDb: () => memory.handle(),
  })

  const stopSettingsPump = pumpQueueOnSettingsChange(runner)

  const defaultLogId =
    config.defaultLogId !== undefined && config.defaultLogId.trim() !== "" ? config.defaultLogId.trim() : LOG_ID
  const eventBus = new EventBus()
  const streams = new StreamHub(eventBus)
  const turnQueue = new TurnQueue()
  const jobSummaries = new JobSummaryStore()
  const snapshots = new SnapshotPool()

  const ctx: AppContext = {
    root,
    agent: agentName,
    agentHome: ensured.home,
    workspace,
    maxSteps,
    defaultModel,
    allowedHosts: hostNamesAllowed([config.host], env),
    auth,
    stopSettingsPump,
    jobs: runner,
    get jobTimeoutMinutes(): number {
      return getIntSetting("jobTimeoutMinutes")
    },

    wake: undefined as unknown as Waker,
    heartbeat: undefined as unknown as Heartbeat,
    turns: new TurnRegistry(),
    memory,

    agentMemory: createSqliteAgentMemory({
      db: memory.handle(),
      events: memory,
      warn: (message) => process.stderr.write(`${message}\n`),
    }),

    dreams: undefined as unknown as DreamController,
    selfEdit: undefined as unknown as SelfEditGate,
    attachments: new ImageAttachments(),
    tools: [],
    defaultLogId,
    eventBus,
    streams,
    turnQueue,
    jobSummaries,
    snapshots,
    env,
    createLlm:
      config.createLlm ??
      createSettingLlmFactory({
        baseModel: model,
        baseEffort: reasoningEffort,
        env,
        maxTokens,
        agent: agentName,
        wrap: (client, kind) => createRecordingLlm(createImageLlm(client), { db: () => memory.handle(), kind }),
      }),
  }

  const repoRoot = config.selfEdit?.repoRoot ?? defaultRepoRoot()
  ctx.repoRoot = repoRoot
  ctx.baseBranch = config.selfEdit?.baseBranch ?? DEFAULT_BASE_BRANCH
  const internalReviewerJobs = new Set<string>()

  const configuredReviewer = config.selfEdit?.reviewer
  const reviewer: ProposalReviewer | undefined =
    configuredReviewer === false
      ? undefined
      : configuredReviewer ??
        createProposalReviewer({
          cwd: repoRoot,
          dispatch: ({ prompt, cwd }) => {
            const reply = runner.delegate({ task: prompt, cwd, role: "reviewer" }, cwd)
            if (reply.ok && reply.id !== undefined) internalReviewerJobs.add(reply.id)
            return { ok: reply.ok, output: reply.output, ...(reply.id === undefined ? {} : { id: reply.id }) }
          },
          awaitJob: async (id, timeoutMs) => {
            const deadline = Date.now() + timeoutMs
            let job = readJob(ensured.home, id)
            while (
              job !== undefined &&
              (job.state === "running" || job.state === "queued") &&
              Date.now() < deadline
            ) {
              await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, 250)
                timer.unref()
              })
              job = readJob(ensured.home, id)
            }
            if (job === undefined) {
              internalReviewerJobs.delete(id)
              return { ok: false, output: "", reason: `no such reviewer job: ${id}` }
            }
            if (job.state === "running" || job.state === "queued") {
              try {
                await runner.stop(id)
              } catch {

              }
              internalReviewerJobs.delete(id)
              return {
                ok: false,
                output: "",
                reason: `the reviewer job ${id} hit its ${Math.round(timeoutMs / 1000)}s timeout`,
              }
            }
            internalReviewerJobs.delete(id)
            if (job.state !== "exited" || (job.code !== undefined && job.code !== 0)) {
              return {
                ok: false,
                output: "",
                reason: `the reviewer job ${id} ended as ${job.state}${job.code === undefined ? "" : ` (code ${job.code})`}`,
              }
            }
            return { ok: true, output: readJobLogRaw(ensured.home, id) }
          },
        })

  ctx.selfEdit = new SelfEditGate({
    repoRoot,
    root,
    runner,
    db: memory.handle(),
    agentHome: ensured.home,
    ...(reviewer === undefined ? {} : { reviewer }),
    ...(config.selfEdit?.maxReviewReworkRounds === undefined
      ? {}
      : { maxReviewReworkRounds: config.selfEdit.maxReviewReworkRounds }),
    autonomyPaused,
    ...(config.selfEdit?.verifyCommands !== undefined ? { verifyCommands: config.selfEdit.verifyCommands } : {}),
    ...(config.selfEdit?.verifyTimeoutMs !== undefined ? { verifyTimeoutMs: config.selfEdit.verifyTimeoutMs } : {}),
    ...(config.selfEdit?.baseBranch !== undefined ? { baseBranch: config.selfEdit.baseBranch } : {}),
    ...(config.selfEdit?.restart !== undefined ? { restart: config.selfEdit.restart } : {}),
    restartBusy: () => {
      if (ctx.selfEdit?.isBusyForRestart() === true) return true
      try {
        return countRunning(ensured.home) > 0
      } catch {
        return false
      }
    },
    experience: createExperienceRunner(repoRoot, ensured.home, env),
    warn: (message) => process.stderr.write(`ctrl: ${message}\n`),
  })

  const postBootFailures = consumePostBootFailure({
    db: memory.handle(),
    agentHome: ensured.home,
    root,
    warn: (message) => process.stderr.write(`ctrl: ${message}\n`),
  })
  syncPostBootFocus(memory.handle(), postBootFailures, (line) => process.stderr.write(`${line}\n`))
  bootTrace("context:post-boot-failed")

  const hasPendingEdit = (jobId: string): boolean =>
    withDb(memory, false, (db) => getPendingEdit(db, jobId) !== undefined)

  ctx.liveJobs = attachLiveJobs({
    agentHome: ensured.home,
    exitHandler: () => runner.onExit,
    onSettled: () => {
      runner.pumpQueue()
    },
    hasPendingEdit,
    warn: (message) => process.stderr.write(`ctrl: ${message}\n`),
  })
  process.stderr.write(`ctrl: attached ${ctx.liveJobs.jobs().length} running job(s)\n`)

  try {
    reconcileOrphanedJobs({
      agentHome: ensured.home,
      livePids: () => runner.livePids(),
      hasPendingEdit,
      warn: (message) => process.stderr.write(`ctrl: ${message}\n`),
    })
  } catch (error) {
    process.stderr.write(
      `ctrl: could not reconcile orphaned jobs: ${error instanceof Error ? error.message : String(error)}\n`,
    )
  }
  void ctx.selfEdit.reconcilePending().then(
    (reconciled) => {
      if (reconciled.cleared.length > 0 || reconciled.settled.length > 0) {
        process.stderr.write(
          `ctrl: reconciled ${reconciled.settled.length} pending self-edit(s), cleared ${reconciled.cleared.length}\n`,
        )
      }
      syncReconciledProposals(memory.handle(), reconciled.settled)
    },
    (error: unknown) => {
      process.stderr.write(
        `ctrl: could not reconcile the pending self-edits: ${error instanceof Error ? error.message : String(error)}\n`,
      )
    },
  )
  try {
    const pumped = runner.pumpQueue()
    if (pumped.length > 0) process.stderr.write(`ctrl: started ${pumped.length} queued job(s)\n`)
  } catch (error) {
    process.stderr.write(
      `ctrl: could not start the queued jobs: ${error instanceof Error ? error.message : String(error)}\n`,
    )
  }
  try {
    const bootDb = memory.handle()
    const backfilled =
      bootDb === undefined
        ? []
        : backfillDispatchTickets({
            db: bootDb,
            agentHome: ensured.home,
            jobs: listJobs(ensured.home).map((job) => ({
              id: job.id,
              task: job.task,
              state: job.state,
              ...(job.focusId === undefined ? {} : { focusId: job.focusId }),
            })),
          })
    if (backfilled.length > 0) {
      process.stderr.write(`ctrl: opened ${backfilled.length} ticket(s) for jobs that were already running\n`)
    }
    if (bootDb !== undefined) {
      reconcileFocusTickets({
        db: bootDb,
        agentHome: ensured.home,
        warn: (line) => process.stderr.write(`${line}\n`),
      })
    }
  } catch (error) {
    process.stderr.write(
      `ctrl: could not open tickets for the running jobs: ${error instanceof Error ? error.message : String(error)}\n`,
    )
  }
  bootTrace("context:orphaned-jobs")

  const buildTools = () => assembleTools(ctx)
  ctx.tools = buildTools()
  ctx.toolsForTurn = buildTools

  const dreamIdleBase =
    Number.isFinite(config.dreamIdleMs) && (config.dreamIdleMs ?? 0) >= 0
      ? Math.floor(config.dreamIdleMs as number)
      : DREAM_IDLE_MS
  const dreamIntervalBase =
    Number.isFinite(config.dreamIntervalMs) && (config.dreamIntervalMs ?? 0) > 0
      ? Math.floor(config.dreamIntervalMs as number)
      : DREAM_TICK_MS

  ctx.dreams = new DreamController({
    run: (trigger) => dreamOnce(ctx, trigger),
    hasWork: () => {
      const db = memory.handle()
      if (db === undefined) return false
      try {
        return lastIndexedSeq(db) > lastDreamSeq(db)
      } catch {
        return false
      }
    },
    busy: () => ctx.turns.isRunning(LOG_ID),
    lastActivity: () => lastActivityMs(ctx.agentHome),
    idleMs: () => {
      const minutes = settingOverride("dreamIdleMinutes")
      return minutes === undefined ? dreamIdleBase : minutes * 60_000
    },
    intervalMs: settingOverride("dreamTickMs") ?? dreamIntervalBase,
    warn: (message) => process.stderr.write(`${message}\n`),
    paused: autonomyPaused,
  })

  ctx.wake = createWaker(ctx)
  for (const job of pendingWakeJobs(ensured.home)) {
    process.stderr.write(`ctrl: re-notifying finished job ${job.id} (the wake never reached the log)\n`)
    ctx.wake.notify(job)
  }
  const stillQueued = ctx.wake.queued()
  if (stillQueued > 0) process.stderr.write(`ctrl: ${stillQueued} wakes still queued\n`)
  const missingWakes = wakesMissingFromLog(ensured.home)
  if (missingWakes.length > 0) {
    process.stderr.write(`ctrl: ${missingWakes.length} job(s) are marked notified but no wake reached the log\n`)
    for (const job of missingWakes.slice(0, WAKE_AUDIT_SHOW)) {
      process.stderr.write(`ctrl: job ${job.id} is marked notified but no wake reached the log\n`)
    }
    if (missingWakes.length > WAKE_AUDIT_SHOW) {
      process.stderr.write(`ctrl: ${missingWakes.length - WAKE_AUDIT_SHOW} more not shown\n`)
    }
  }

  const heartbeatIdleBase =
    Number.isFinite(config.heartbeatIdleMinutes) && config.heartbeatIdleMinutes !== undefined
      ? (config.heartbeatIdleMinutes as number)
      : DEFAULT_HEARTBEAT_IDLE_MINUTES
  const heartbeatBudgetBase =
    Number.isFinite(config.heartbeatBudget) && config.heartbeatBudget !== undefined
      ? Math.floor(config.heartbeatBudget as number)
      : DEFAULT_HEARTBEAT_TOKEN_BUDGET
  const heartbeatMaxPerDayBase =
    Number.isFinite(config.heartbeatMaxPerDay) && config.heartbeatMaxPerDay !== undefined
      ? Math.floor(config.heartbeatMaxPerDay as number)
      : DEFAULT_HEARTBEAT_MAX_PER_DAY
  const heartbeatTickBase =
    Number.isFinite(config.heartbeatIntervalMs) && (config.heartbeatIntervalMs ?? 0) > 0
      ? Math.floor(config.heartbeatIntervalMs as number)
      : DEFAULT_HEARTBEAT_TICK_MS

  ctx.heartbeat = createHeartbeat(
    {
      now: () => Date.now(),
      usageToday: () => ({
        tokens: withDb(memory, 0, (db) => todayBillableTokensByKind(db, ["heartbeat"])),
      }),
      openFocus: () => withDb(memory, 0, (db) => openFocusCount(db)),
      focusTexts: () =>
        withDb(memory, [] as string[], (db) =>
          listFocus(db, { limit: HEARTBEAT_FOCUS_LINES }).map((item) => item.text),
        ),
      staleFocusTexts: () =>
        withDb(memory, [] as string[], (db) => {
          const now = new Date()
          return listFocusForPrompt(db)
            .filter((item) => isStale(item, now))
            .map((item) => formatFocusLine(item, now))
        }),
      openProposals: () =>
        withDb(memory, [] as ProposalSummary[], (db) =>
          listProposals(db, { status: "open", limit: MAX_PROPOSAL_LIMIT }).map((proposal) =>
            proposalSummary(proposal, Date.now()),
          ),
        ),
      lastEventAt: () => {
        const at = lastActivityMs(ensured.home)
        return at === undefined ? undefined : new Date(at).toISOString()
      },
      turnRunning: () => ctx.turns.isRunning(LOG_ID),
      schedulerLastDispatchAt: () => ctx.scheduler?.stats().lastDispatchAt ?? null,
      onDailyCheckup: (date) => {
        const db = memory.handle()
        if (db === undefined) return
        void runDailyCheckup({
          db,
          agentHome: ensured.home,
          repoRoot,
          baseBranch: ctx.baseBranch ?? DEFAULT_BASE_BRANCH,
          now: new Date(),
          onFocus: (item) => {
            try {
              notifyScheduler(ctx, "focus")
            } catch (error) {
              process.stderr.write(`ctrl: could not wake the scheduler for ${item.id}: ${errorMessage(error)}\n`)
            }
            ctx.eventBus?.publish("focus.update", { id: item.id, state: item.state })
          },
        }).then(
          (result) => {
            if (!result.ran) return
            process.stderr.write(
              `ctrl: daily checkup ${date}: ${result.breaches.length} breach(es), ${result.createdFocusIds.length} focus opened\n`,
            )
          },
          (error: unknown) => process.stderr.write(`ctrl: daily checkup failed: ${errorMessage(error)}\n`),
        )
      },
      limits: () => ({
        idleMinutes: settingOverride("heartbeatIdleMinutes") ?? heartbeatIdleBase,
        dailyTokenBudget: settingOverride("heartbeatTokenBudget") ?? heartbeatBudgetBase,
        maxPerDay: settingOverride("heartbeatMaxPerDay") ?? heartbeatMaxPerDayBase,
      }),
      start: (text, settled) => {
        const log = openSession(LOG_ID, { home: ensured.home })
        const before = log.lastSeq()
        const started = ctx.turns.start(LOG_ID, async (signal) => {
          try {
            await runTurn(ctx, log, text, signal, "heartbeat")
            settled?.(!signal.aborted && !turnFailedSince(log, before))
          } catch (error) {
            settled?.(false)
            throw error
          }
        })
        if (!started) throw new Error("a turn is already running for this agent")
      },
      readCounter: (date) =>
        withDb(memory, 0, (db) => {
          const raw = readMeta(db, heartbeatCounterKey(date))
          const parsed = raw === undefined ? 0 : Number.parseInt(raw, 10)
          return Number.isFinite(parsed) ? parsed : 0
        }),
      writeCounter: (date, count) => {
        const db = memory.handle()
        if (db === undefined) return
        try {
          writeMeta(db, heartbeatCounterKey(date), String(count))
        } catch (error) {
          process.stderr.write(
            `ctrl: heartbeat counter not saved: ${error instanceof Error ? error.message : String(error)}\n`,
          )
        }
      },
      paused: autonomyPaused,
    },
    {
      tickMs: settingOverride("heartbeatTickMs") ?? heartbeatTickBase,
      safetyWindowMs: settingOverride("heartbeatSafetyMs") ?? DEFAULT_HEARTBEAT_SAFETY_MS,
    },
  )

  const schedulerConfig = config.scheduler ?? {}
  if (schedulerConfig.enabled !== false) {
    const dispatchDb = memory.handle()
    ctx.scheduler = createScheduler(
      {
        now: () => Date.now(),
        listFocus: () => withDb(memory, [] as FocusItem[], (db) => listSchedulableFocus(db)),
        resolveRef: (ref) => resolveSchedulerRef(memory, ensured.home, ref),
        turnRunning: () => ctx.turns.isRunning(LOG_ID),
        jobRunning: () => {
          try {
            return countRunning(ensured.home) > 0
          } catch {
            return false
          }
        },
        budget: () => {
          const budget = settingOverride("schedulerTokenBudget") ?? DEFAULT_SCHEDULER_TOKEN_BUDGET
          const todayTokens = withDb(memory, 0, (db) => todayTokensByKind(db, ["scheduler"]))
          const todayBillableTokens = withDb(memory, 0, (db) => todayBillableTokensByKind(db, ["scheduler"]))
          return schedulerBudgetState(todayTokens, todayBillableTokens, budget)
        },
        start: (text, settled) => {
          try {
            const log = openSession(LOG_ID, { home: ensured.home })
            const before = log.lastSeq()
            return ctx.turns.start(LOG_ID, async (signal) => {
              try {
                await runTurn(ctx, log, text, signal, "scheduler")
                settled(!turnFailedSince(log, before))
              } catch (error) {
                settled(false)
                throw error
              }
            })
          } catch (error) {
            process.stderr.write(`ctrl: scheduler could not start a turn: ${errorMessage(error)}\n`)
            return false
          }
        },
        log: (line) => process.stderr.write(`ctrl: ${line}\n`),
        readAttempts: (focusId, day) =>
          withDb(memory, 0, (db) => {
            const raw = readMeta(db, schedulerAttemptKey(focusId, day))
            const parsed = raw === undefined ? 0 : Number.parseInt(raw, 10)
            return Number.isFinite(parsed) ? parsed : 0
          }),
        writeAttempts: (focusId, day, n) => {
          const db = memory.handle()
          if (db === undefined) return
          try {
            writeMeta(db, schedulerAttemptKey(focusId, day), String(n))
          } catch (error) {
            process.stderr.write(`ctrl: scheduler attempt not saved: ${errorMessage(error)}\n`)
          }
        },
        markExhausted: (focusId, why) => {
          const db = memory.handle()
          if (db === undefined) return
          try {
            noteFocusExhausted(db, focusId, why)
          } catch (error) {
            process.stderr.write(`ctrl: scheduler could not note ${focusId}: ${errorMessage(error)}\n`)
          }
        },
        clearExhausted: (focusId) => {
          const db = memory.handle()
          if (db === undefined) return
          try {
            clearFocusExhausted(db, focusId, schedulerExhaustedNote)
          } catch (error) {
            process.stderr.write(`ctrl: scheduler could not clear the note for ${focusId}: ${errorMessage(error)}\n`)
          }
        },
        slots: () => {
          try {
            return { running: countRunning(ensured.home), max: runner.maxWorkers }
          } catch (error) {
            process.stderr.write(`ctrl: scheduler could not read the worker slots: ${errorMessage(error)}\n`)
            return { running: 1, max: 1 }
          }
        },
        readFailures: (focusId, day) =>
          withDb(memory, 0, (db) => {
            const raw = readMeta(db, schedulerFailureKey(focusId, day))
            const parsed = raw === undefined ? 0 : Number.parseInt(raw, 10)
            return Number.isFinite(parsed) ? parsed : 0
          }),
        writeFailures: (focusId, day, n) => {
          const db = memory.handle()
          if (db === undefined) return
          try {
            writeMeta(db, schedulerFailureKey(focusId, day), String(n))
          } catch (error) {
            process.stderr.write(`ctrl: scheduler failure count not saved: ${errorMessage(error)}\n`)
          }
        },
        readDispatches: (focusId, day) =>
          withDb(memory, 0, (db) => {
            const raw = readMeta(db, schedulerDispatchKey(focusId, day))
            const parsed = raw === undefined ? 0 : Number.parseInt(raw, 10)
            return Number.isFinite(parsed) ? parsed : 0
          }),
        writeDispatches: (focusId, day, n) => {
          const db = memory.handle()
          if (db === undefined) return
          try {
            writeMeta(db, schedulerDispatchKey(focusId, day), String(n))
          } catch (error) {
            process.stderr.write(`ctrl: scheduler worker count not saved: ${errorMessage(error)}\n`)
          }
        },
        dispatch: createSchedulerDispatch({
          runner,
          agentHome: ensured.home,
          workspace,
          selfEdit: ctx.selfEdit,
          ...(dispatchDb === undefined ? {} : { db: dispatchDb }),
        }),
        settleDependencies: () => {
          settleDeadFocusDependencies({
            db: memory.handle(),
            agentHome: ensured.home,
            warn: (line) => process.stderr.write(`${line}\n`),
          })
          reconcileFocusTickets({
            db: memory.handle(),
            agentHome: ensured.home,
            warn: (line) => process.stderr.write(`${line}\n`),
          })
        },
        selfEditBusy: () => ctx.selfEdit.devSlotsFull,
        jobAlive: (jobId) => runner.liveJobIds().has(jobId) || isJobActiveOnDisk(ensured.home, jobId),
        paused: autonomyPaused,
      },
      {
        debounceMs: () =>
          settingOverride("schedulerDebounceMs") ??
          positiveOr(schedulerConfig.debounceMs, DEFAULT_SCHEDULER_DEBOUNCE_MS),
        cooldownMs: () =>
          settingOverride("schedulerCooldownMs") ??
          positiveOr(schedulerConfig.cooldownMs, DEFAULT_SCHEDULER_COOLDOWN_MS),
        maxAttemptsPerDay: () =>
          settingOverride("schedulerMaxAttemptsPerDay") ??
          positiveOr(schedulerConfig.maxAttemptsPerDay, DEFAULT_SCHEDULER_MAX_ATTEMPTS_PER_DAY),
        tickMs:
          settingOverride("schedulerTickMs") ?? positiveOr(schedulerConfig.tickMs, DEFAULT_SCHEDULER_TICK_MS),
      },
    )
  }

  const retryTimer = setInterval(() => retryPendingTurn(), getIntSetting("pendingRetryMs"))
  retryTimer.unref?.()
  ctx.retryLoop = {
    stop: () => {
      clearInterval(retryTimer)
    },
  }
  ctx.turns.setDeltaSink((sessionId, text, info) => {
    ctx.eventBus?.publish("turn.delta", {
      sessionId,
      text,
      kind: info?.kind === "thinking" ? "thinking" : "assistant",
      reset: info?.reset === true,
    })
  })
  ctx.turns.onSettled(() => {
    flushPendingWake({
      db: () => ctx.memory.handle(),
      inject: (text) => deliverWake(ctx, openSession(LOG_ID, { home: ctx.agentHome }), text),
    })
    ctx.turnQueue?.enqueue({ source: "wake", run: () => ctx.wake?.drain() })
    ctx.turnQueue?.drain()
    ctx.eventBus?.publish("turn.state", { turn: ctx.turns.state(defaultLogId) })
  })

  const retryPendingTurn = (): void => {
    ctx.turnQueue?.enqueue({ source: "wake", run: () => ctx.wake?.drain() })
    ctx.turnQueue?.drain()
    if (ctx.turns.isRunning(LOG_ID)) return
    let turn
    try {
      turn = takeRetryableTurn(ensured.home)
    } catch (error) {
      process.stderr.write(`ctrl: could not read pending turns: ${errorMessage(error)}\n`)
      return
    }
    if (turn === undefined) return
    let log
    try {
      log = openSession(LOG_ID, { home: ensured.home })
    } catch (error) {
      process.stderr.write(`ctrl: could not open the log to retry a turn: ${errorMessage(error)}\n`)
      return
    }
    const started = ctx.turns.start(LOG_ID, (signal) =>
      runTurn(ctx, log, RESUME_TEXT, signal, usageKindOf(turn.origin), undefined, undefined, {
        pendingKey: turn.text,
      }),
    )
    if (!started) return
    process.stderr.write(`ctrl: retrying a failed turn (attempt ${turn.attempts + 1}/${getIntSetting("maxPendingAttempts")})\n`)
  }

  runner.onExit = jobExitHandler({
    handleExit: (job) => ctx.selfEdit.handleExit(job),
    settleProposalFocus: (proposal) => {
      try {
        syncFailedProposalFocus(ctx.memory.handle(), proposal)
      } catch (error) {
        process.stderr.write(`ctrl: could not sync the focus of a failed proposal: ${errorMessage(error)}\n`)
      }
    },
    settleFocus: (job) => {
      try {
        const settled = settleJobFocus({ db: ctx.memory.handle(), agentHome: ctx.agentHome, job })
        if (settled !== undefined) {
          process.stderr.write(`ctrl: worker ${job.id} settled focus ${settled.id} as ${settled.state}\n`)
        }
        settleDeadFocusDependencies({
          db: ctx.memory.handle(),
          agentHome: ctx.agentHome,
          warn: (line) => process.stderr.write(`${line}\n`),
        })
      } catch (error) {
        process.stderr.write(`ctrl: could not settle the focus of job ${job.id}: ${errorMessage(error)}\n`)
      }
    },
    publish: (job) => ctx.eventBus?.publish("job.update", { id: job.id, state: job.state, code: job.code ?? null }),
    notifyScheduler: () => notifyScheduler(ctx, "job"),
    wake: (job) => ctx.wake.notify(job),
    isSelfEdit: (jobId) => ctx.selfEdit.claims(jobId) || internalReviewerJobs.has(jobId),
    warn: (line) => process.stderr.write(`${line}\n`),
  })
  if (ctx.scheduler !== undefined) {
    setProposalFocusListener(() => notifyScheduler(ctx, "proposal"))
    ctx.scheduler.tick()
  }
  return ctx
}

function turnFailedSince(log: ReturnType<typeof openSession>, before: number): boolean {
  return log
    .contextEvents()
    .events.filter((event) => event.seq > before)
    .some((event) => event.type === "error" && event.data.fatal === true)
}

function resolveSchedulerRef(memory: MemoryIndex, agentHome: string, ref: BlockedRef): ResolvedRef {
  const db = memory.handle()
  if (db === undefined) return { kind: ref.kind, id: refLabel(ref), met: false, detail: "no-memory-db" }
  try {
    return resolveRef({ db, agentHome }, ref)
  } catch (error) {
    process.stderr.write(`ctrl: scheduler could not resolve ${refLabel(ref)}: ${errorMessage(error)}\n`)
    return { kind: ref.kind, id: refLabel(ref), met: false, detail: "unresolved" }
  }
}

function refLabel(ref: BlockedRef): string {
  if (ref.kind === "user") return ref.note
  if (ref.kind === "signal") return ref.name
  return ref.id
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function withDb<T>(memory: MemoryIndex, fallback: T, read: (db: DatabaseSync) => T): T {
  const db = memory.handle()
  if (db === undefined) return fallback
  try {
    return read(db)
  } catch {
    return fallback
  }
}

function lastActivityMs(agentHome: string): number | undefined {
  try {
    const meta = openSession(LOG_ID, { home: agentHome }).meta()
    if (meta.eventCount === 0) return undefined
    const at = Date.parse(meta.updatedAt)
    return Number.isFinite(at) ? at : undefined
  } catch {
    return undefined
  }
}

export function defaultPublicDir(): string {
  return fileURLToPath(new URL("../web/public", import.meta.url))
}

export function defaultRepoRoot(): string {
  return fileURLToPath(new URL("../..", import.meta.url))
}

function sweepJobs(ctx: AppContext): void {
  void (async () => {
    try {
      await ctx.jobs.sweepTimeouts()
    } catch (error: unknown) {
      warnSweep("job timeout sweep", error)
    }
    try {
      await ctx.jobs.sweepStalls()
    } catch (error: unknown) {
      warnSweep("job stall sweep", error)
    }
  })()
}

function warnSweep(label: string, error: unknown): void {
  process.stderr.write(`ctrl: ${label} failed: ${error instanceof Error ? error.message : String(error)}\n`)
}

export function createAppServer(config: ServerConfig = {}): { server: Server; ctx: AppContext } {
  const ctx = buildContext(config)
  const publicDir = config.publicDir ?? defaultPublicDir()
  const server = createServer((request, response) => {
    void handleRequest(request, response, ctx, publicDir)
  })
  return { server, ctx }
}

const WAKE_AUDIT_SHOW = 5

const USAGE_KINDS: UsageKind[] = ["turn", "wake", "heartbeat", "dream", "scheduler", "worker"]

function usageKindOf(value: string): UsageKind {
  return (USAGE_KINDS as string[]).includes(value) ? (value as UsageKind) : "turn"
}

export async function startServer(config: ServerConfig = {}): Promise<RunningServer> {
  bootTrace("listen:start")
  const { server, ctx } = createAppServer(config)
  const host = resolveListenHost(config.host, config.env ?? process.env)
  const requestedPort = config.port ?? DEFAULT_PORT
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error)
    server.once("error", onError)
    server.listen(requestedPort, host, () => {
      server.removeListener("error", onError)
      resolve()
    })
  })
  bootTrace("listen:ready")
  const address = server.address()
  const port = typeof address === "object" && address !== null ? address.port : requestedPort

  try {
    const registered = await ctx.selfEdit.syncKnownGood()
    if (registered > 0) process.stderr.write(`ctrl: registered ${registered} known-good checkpoint(s)\n`)
  } catch (error) {
    process.stderr.write(`ctrl: could not register the known-good checkpoints: ${errorMessage(error)}\n`)
  }

  flushPendingWake({
    db: () => ctx.memory.handle(),
    inject: (text) => deliverWake(ctx, openSession(LOG_ID, { home: ctx.agentHome }), text),
  })

  try {
    const log = openSession(LOG_ID, { home: ctx.agentHome })
    if (log.turnAck() === undefined) log.markTurnAck(log.lastSeq())
    const lost = lostTurn({ ack: log.turnAck(), lastUser: log.lastUserEvent(), queued: listPendingTurns(ctx.agentHome) })
    if (lost !== undefined) {
      const queued = enqueueInterruptedTurn(ctx.agentHome, { text: lost.text, origin: "turn", error: LOST_TURN_ERROR })
      if (queued !== undefined) {
        process.stderr.write(`ctrl: log message ${lost.seq} was never acked — queued a continuation instead of re-appending it\n`)
      }
    }
  } catch (error) {
    process.stderr.write(`ctrl: could not check for an unacked turn: ${errorMessage(error)}\n`)
  }

  if (config.dream !== false) {
    ctx.dreams.startTimer()
    ctx.dreams.tick()
  }

  const sweepIntervalMs =
    Number.isFinite(config.sweepIntervalMs) && (config.sweepIntervalMs ?? 0) > 0
      ? Math.floor(config.sweepIntervalMs as number)
      : DEFAULT_SWEEP_INTERVAL_MS
  let sweepTimer: NodeJS.Timeout | undefined
  sweepJobs(ctx)
  sweepTimer = setInterval(() => sweepJobs(ctx), sweepIntervalMs)
  sweepTimer.unref()
  return {
    server,
    ctx,
    port,
    url: `http://${host}:${port}`,
    close: async () => {
      const warn = (message: string) => process.stderr.write(`ctrl: ${message}\n`)
      const closeTimeoutMs =
        Number.isFinite(config.closeTimeoutMs) && (config.closeTimeoutMs ?? 0) > 0
          ? Math.floor(config.closeTimeoutMs as number)
          : DEFAULT_CLOSE_TIMEOUT_MS

      ctx.liveJobs?.stop()
      ctx.wake.stop()
      ctx.heartbeat.stop()
      ctx.scheduler?.stop()
      setProposalFocusListener(undefined)
      ctx.stopSettingsPump?.()
      if (sweepTimer !== undefined) {
        clearInterval(sweepTimer)
        sweepTimer = undefined
      }
      ctx.retryLoop?.stop()
      ctx.turnQueue?.clear()
      ctx.streams?.closeAll()
      ctx.snapshots?.close()
      resetAgentSessionCache(ctx.agentHome)
      ctx.eventBus?.clear()

      ctx.dreams.stopTimer()
      try {
        await closeStepWithin({ label: "dream settle", run: () => ctx.dreams.settle() }, closeTimeoutMs, warn)

        await shutdownTurnsWithin(ctx.turns, closeTimeoutMs, warn)
      } finally {
        try {
          await closeStepWithin(
            {
              label: "http server close",
              run: () =>
                new Promise<void>((resolve) => {
                  server.closeAllConnections()
                  server.close(() => resolve())
                }),
            },
            closeTimeoutMs,
            warn,
          )
        } finally {
          ctx.memory.close()
        }
      }
    },
  }
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  publicDir: string,
): Promise<void> {
  try {
    applySecurityHeaders(response)
    const url = new URL(request.url ?? "/", "http://127.0.0.1")
    const pathname = url.pathname
    if (refuseUnsafeRequest(request, response, pathname, ctx.allowedHosts)) return
    const method = (request.method ?? "GET").toUpperCase()
    if (ctx.auth !== undefined && (await handleAuthRoutes(request, response, ctx.auth, url, method))) return
    if (
      ctx.auth !== undefined &&
      ctx.auth.required &&
      requiresAuthentication(pathname) &&
      !ctx.auth.isAuthenticated(request)
    ) {
      sendJson(response, 401, { error: "unauthorized" })
      return
    }
    if (await handleApiRequest(request, response, ctx)) return

    if (pathname.startsWith(MEDIA_PREFIX)) {
      await serveMedia(request, response, pathname, ctx.agentHome)
      return
    }

    await serveStatic(request, response, pathname, publicDir)
  } catch (error) {
    if (!response.headersSent) sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
    else if (!response.writableEnded) response.end()
  }
}
