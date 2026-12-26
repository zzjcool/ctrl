import type { DatabaseSync } from "node:sqlite"
import { closeSync, openSync } from "node:fs"
import type { SettledFrame, SettledOutcome, WorkerCommandAck, WorkerSteerInput } from "../ports/worker.ts"
import { registerTask } from "../shared/task-registry.ts"
import { getIntSetting } from "../settings/settings.ts"
import { errorMessage } from "../shared/strings.ts"
import { workerRole, type WorkerRole } from "./roles.ts"
import { RepoLedger } from "./repo-ledger.ts"
import { listJobRecords } from "./records.ts"
import type { LedgerOptions } from "./repo-ledger.ts"
import { appendNote, lastModifiedMs, nonEmpty, resolveCwd, sessionOwnerId, sleep, warnExit } from "./runner-support.ts"
import { prepareSession } from "./session-resume.ts"
import { createJobPaths, isFinalizing, isJobId, jobPaths, listJobs, normalizeJobUsage, readJob, readJobMeta, resolveJobSession, updateJobMeta, writeJobMeta } from "./store.ts"
import { workerMachineFields, resolveDispatchCwd, type WorkerMachineFields } from "./machine-fields.ts"
import { failureFrame, settledExit, settledPatch } from "./runner-frames.ts"
import type { JobMeta, JobState, JobUsage, JobView } from "./store.ts"
import { collectJobUsage, mergeJobUsage, recordWorkerUsage, workerDurationMs } from "./usage.ts"
import type { JobWorkerHandle, JobWorkerLauncher, JobWorkerStartSpec } from "./worker-handle.ts"

export {
  DEFAULT_JOB_TIMEOUT_MINUTES,
  DEFAULT_MAX_QUEUED_JOBS,
  DEFAULT_STALL_MINUTES,
  STALL_GRACE_MS,
} from "./limits.ts"

const STOP_TIMEOUT_MS = 3_000

const STOP_POLL_MS = 50
const WORKER_STOP_BUDGET_MS = STOP_TIMEOUT_MS + 5_000

interface RunnerConfig {
  agentHome: string
  ctrlRoot?: string
  model?: string
  thinking?: string
  onExit?: (job: JobView) => void
  usageDb?: () => DatabaseSync | undefined
  repoLedger?: LedgerOptions
  workerLauncher?: JobWorkerLauncher
}

interface DelegateInput {
  task: string
  cwd?: string
  model?: string
  thinking?: string
  role?: WorkerRole
  readOnly?: boolean
  focusId?: string
  continuedFrom?: string
  sessionPath?: string
}

interface DispatchFocusWorkerInput extends WorkerMachineFields {
  task: string
  cwd: string
  focusId: string
  readOnly?: boolean
  role?: string
  model?: string
  thinking?: string
}

export interface RunnerReply {
  ok: boolean
  output: string
  id?: string
  state?: JobState
}

interface QueuedTask extends WorkerMachineFields {
  task: string
  cwd: string
  model?: string
  thinking?: string
  role?: WorkerRole
  readOnly?: boolean
  focusId?: string
  continuedFrom?: string
  sessionPath?: string
}

interface StartJobInput extends QueuedTask {
  id: string
  startedAt: string
}

export interface ContinueJobInput {
  parent: JobView
  message: string
  sessionPath: string
  cwd?: string
}

export function jobIdsByFocus(db: DatabaseSync, focusId: string, limit: number): string[] {
  return listJobRecords(db, { focusId, limit }).map((record) => record.id)
}

export class JobRunner {
  readonly agentHome: string

  get focusMaxPerFocus(): number {
    return getIntSetting("focusMaxPerFocus")
  }

  get maxQueuedJobs(): number {
    return getIntSetting("maxQueuedJobs")
  }

  get jobTimeoutMinutes(): number {
    return getIntSetting("jobTimeoutMinutes")
  }

  get stallMinutes(): number {
    return getIntSetting("stallMinutes")
  }

  onExit?: (job: JobView) => void
  private readonly model: string | undefined
  private readonly thinking: string | undefined
  private readonly repoLedger: RepoLedger
  private readonly usageDb: (() => DatabaseSync | undefined) | undefined
  private workerLauncher: JobWorkerLauncher | undefined
  private readonly workers = new Map<string, JobWorkerHandle>()
  private readonly finalizeWait = new Map<string, Promise<void>>()
  private readonly abandoned = new Set<string>()

  constructor(config: RunnerConfig) {
    this.agentHome = config.agentHome
    this.onExit = config.onExit
    this.model = nonEmpty(config.model)
    this.thinking = nonEmpty(config.thinking)
    this.usageDb = config.usageDb
    this.repoLedger = new RepoLedger(config.agentHome, config.repoLedger ?? {})
    this.workerLauncher = config.workerLauncher
    const resume = setImmediate(() => this.resumeQueue())
    resume.unref()
  }

  setWorkerLauncher(launcher: JobWorkerLauncher): void {
    this.workerLauncher = launcher
  }

  get jobTimeoutMs(): number {
    return this.jobTimeoutMinutes * 60_000
  }

  get stallMs(): number {
    return this.stallMinutes * 60_000
  }

  livePids(): Set<number> {
    const pids = new Set<number>()
    for (const worker of this.workers.values()) {
      if (worker.pid !== undefined) pids.add(worker.pid)
    }
    return pids
  }

  liveJobIds(): Set<string> {
    return new Set(this.workers.keys())
  }

  detachAll(): void {
    for (const worker of this.workers.values()) worker.detach()
    this.workers.clear()
  }

  async steer(jobId: string, input: WorkerSteerInput): Promise<WorkerCommandAck> {
    if (!isJobId(jobId)) return { ok: false, reason: "not-steerable" }
    const worker = this.workers.get(jobId)
    if (worker !== undefined) return await worker.steer(input)
    const job = readJob(this.agentHome, jobId)
    if (job === undefined) return { ok: false, reason: "exited" }
    if (job.state === "running" || job.state === "queued") return { ok: false, reason: "not-steerable" }
    return { ok: false, reason: "exited" }
  }

  async abortJob(jobId: string, opts?: { clearQueue?: boolean }): Promise<WorkerCommandAck> {
    if (!isJobId(jobId)) return { ok: false, reason: "not-steerable" }
    const worker = this.workers.get(jobId)
    if (worker !== undefined) return await worker.abort(opts)
    const job = readJob(this.agentHome, jobId)
    if (job === undefined) return { ok: false, reason: "exited" }
    if (job.state === "running" || job.state === "queued") return { ok: false, reason: "not-steerable" }
    return { ok: false, reason: "exited" }
  }

  attachWorker(jobId: string, worker: JobWorkerHandle): void {
    this.workers.set(jobId, worker)
  }

  hasWorker(jobId: string): boolean {
    return this.workers.has(jobId)
  }

  settleWorker(jobId: string, frame: SettledFrame, usage: JobUsage | undefined): Promise<void> {
    return this.onWorkerSettled(jobId, frame, usage)
  }

  queuePosition(id: string): number | undefined {
    const index = this.queuedJobs().findIndex((job) => job.id === id)
    return index < 0 ? undefined : index + 1
  }

  queueSize(): number {
    return this.queuedJobs().length
  }

  continueJob(input: ContinueJobInput): RunnerReply {
    const task = nonEmpty(input.message)
    if (task === undefined) return { ok: false, output: "job_continue requires a non-empty message" }
    const sessionPath = nonEmpty(input.sessionPath)
    if (sessionPath === undefined) return { ok: false, output: `job ${input.parent.id} has no pi session to continue` }
    const activeContinuation = this.activeJobForSession(sessionPath)
    if (activeContinuation !== undefined) {
      return {
        ok: false,
        output: `job ${input.parent.id} already has an active continuation (${activeContinuation.id}, state: ${activeContinuation.state}) — wait for it to finish before continuing again`,
      }
    }
    const cwd = resolveCwd(input.cwd ?? input.parent.cwd, input.parent.cwd)
    if (cwd === undefined) {
      return { ok: false, output: `job ${input.parent.id} cwd no longer exists: ${input.cwd ?? input.parent.cwd}` }
    }
    if (this.workerLauncher === undefined) {
      return { ok: false, output: "in-process worker runtime is unavailable" }
    }
    const model = nonEmpty(input.parent.model) ?? this.model
    const thinking = nonEmpty(input.parent.thinking) ?? this.thinking
    const focusId = nonEmpty(input.parent.focusId)
    const role = workerRole(input.parent.role)
    const queued: QueuedTask = {
      task,
      cwd,
      ...(model === undefined ? {} : { model }),
      ...(thinking === undefined ? {} : { thinking }),
      ...(role === undefined ? {} : { role }),
      ...(input.parent.readOnly === true ? { readOnly: true } : {}),
      ...(focusId === undefined ? {} : { focusId }),
      continuedFrom: input.parent.id,
      sessionPath,
    }
    if (focusId !== undefined && this.shouldQueueFocusWorker(focusId)) {
      return this.enqueueJob(queued, this.runningCountForFocus(focusId))
    }

    let paths: ReturnType<typeof createJobPaths>
    try {
      paths = createJobPaths(this.agentHome)
    } catch (error) {
      return { ok: false, output: `could not create a job directory: ${errorMessage(error)}` }
    }
    return this.startJob({ ...queued, id: paths.id, startedAt: new Date().toISOString() })
  }

  delegate(input: DelegateInput, fallbackCwd: string): RunnerReply {
    const task = nonEmpty(input.task)
    if (task === undefined) return { ok: false, output: "worker dispatch requires a non-empty task" }

    const cwd = resolveCwd(input.cwd, fallbackCwd)
    if (cwd === undefined) return { ok: false, output: `worker cwd does not exist: ${input.cwd ?? fallbackCwd}` }
    if (this.workerLauncher === undefined) {
      return { ok: false, output: "in-process worker runtime is unavailable" }
    }

    const model = nonEmpty(input.model) ?? this.model
    const thinking = nonEmpty(input.thinking) ?? this.thinking
    const role = input.role === undefined ? undefined : workerRole(input.role)
    if (input.role !== undefined && role === undefined) {
      return { ok: false, output: `unknown worker role: ${String(input.role)}` }
    }
    const focusId = nonEmpty(input.focusId)
    const sessionPath = nonEmpty(input.sessionPath)
    const continuedFrom = nonEmpty(input.continuedFrom) ?? sessionOwnerId(this.agentHome, sessionPath)
    const readOnly = input.readOnly === true
    const lineage = {
      ...(focusId === undefined ? {} : { focusId }),
      ...(readOnly ? { readOnly: true } : {}),
      ...(continuedFrom === undefined ? {} : { continuedFrom }),
      ...(sessionPath === undefined ? {} : { sessionPath }),
    }
    const queued: QueuedTask = {
      task,
      cwd,
      model,
      thinking,
      ...(role === undefined ? {} : { role }),
      ...lineage,
    }
    if (focusId !== undefined && this.shouldQueueFocusWorker(focusId)) {
      return this.enqueueJob(queued, this.runningCountForFocus(focusId))
    }

    let paths: ReturnType<typeof createJobPaths>
    try {
      paths = createJobPaths(this.agentHome)
    } catch (error) {
      return { ok: false, output: `could not create a job directory: ${errorMessage(error)}` }
    }

    const resumed =
      sessionPath === undefined ? undefined : prepareSession({ sessionPath, cwd, targetDir: jobPaths(this.agentHome, paths.id).piDir })

    return this.startJob({
      id: paths.id,
      task,
      cwd,
      model,
      thinking,
      ...(role === undefined ? {} : { role }),
      ...lineage,
      ...(resumed === undefined ? {} : { sessionPath: resumed }),
      startedAt: new Date().toISOString(),
    })
  }

  dispatchFocusWorker(input: DispatchFocusWorkerInput): RunnerReply {
    const task = nonEmpty(input.task)
    if (task === undefined) return { ok: false, output: "worker dispatch requires a non-empty task" }
    const resolvedCwd = resolveDispatchCwd(input.cwd, input.machineId)
    if (!resolvedCwd.ok) return { ok: false, output: resolvedCwd.output }
    const cwd = resolvedCwd.cwd
    if (this.workerLauncher === undefined) return { ok: false, output: "in-process worker runtime is unavailable" }
    const role = input.role === undefined ? undefined : workerRole(input.role)
    if (input.role !== undefined && role === undefined) return { ok: false, output: `unknown worker role: ${String(input.role)}` }
    const readOnly = input.readOnly === true || role === "scout" || role === "reviewer"
    const model = nonEmpty(input.model) ?? this.model
    const thinking = nonEmpty(input.thinking) ?? this.thinking
    const focusId = nonEmpty(input.focusId)
    if (focusId === undefined) return { ok: false, output: "focus worker dispatch requires a focusId" }
    const queued: QueuedTask = {
      task, cwd, ...(model === undefined ? {} : { model }), ...(thinking === undefined ? {} : { thinking }),
      ...(role === undefined ? {} : { role }), ...(readOnly ? { readOnly: true } : {}), focusId,
      ...workerMachineFields(input),
    }
    const running = this.runningCountForFocus(focusId)
    if (this.shouldQueueFocusWorker(focusId)) return this.enqueueJob(queued, running)
    let paths: ReturnType<typeof createJobPaths>
    try {
      paths = createJobPaths(this.agentHome)
    } catch (error) {
      return { ok: false, output: `could not create a job directory: ${errorMessage(error)}` }
    }
    return this.startJob({ ...queued, id: paths.id, startedAt: new Date().toISOString() })
  }

  pumpQueue(): string[] {
    if (countQueuedJobs(this.agentHome) === 0) return []
    const started: string[] = []
    for (const job of this.queuedJobs()) {
      if (job.focusId !== undefined) {
        const limit = this.focusMaxPerFocus
        if (limit > 0 && this.runningCountForFocus(job.focusId) >= limit) continue
        if (this.queuedJobsForFocus(job.focusId)[0]?.id !== job.id) continue
      }
      const sessionPath =
        job.continuedFrom === undefined
          ? undefined
          : resolveJobSession(this.agentHome, job.id)
      if (job.continuedFrom !== undefined && sessionPath === undefined) {
        this.failQueuedJob(job.id, `the pi session of job ${job.continuedFrom} is gone, so the continuation cannot resume`)
        continue
      }
      const jobRole = workerRole(job.role)
      const reply = this.startJob({
        id: job.id,
        task: job.task,
        cwd: job.cwd,
        model: job.model,
        thinking: job.thinking,
        ...(jobRole === undefined ? {} : { role: jobRole }),
        ...(job.readOnly === true ? { readOnly: true } : {}),
        ...(job.focusId === undefined ? {} : { focusId: job.focusId }),
        ...(job.continuedFrom === undefined ? {} : { continuedFrom: job.continuedFrom }),
        ...(sessionPath === undefined ? {} : { sessionPath }),
        ...(job.machineId === undefined ? {} : { machineId: job.machineId }),
        ...(job.machineName === undefined ? {} : { machineName: job.machineName }),
        ...(job.roleId === undefined ? {} : { roleId: job.roleId }),
        startedAt: new Date().toISOString(),
      })
      if (reply.ok) {
        started.push(job.id)
        continue
      }
      this.failQueuedJob(job.id, reply.output)
    }
    return started
  }

  private runningCountForFocus(focusId: string): number {
    const seen = new Set<string>()
    let count = 0
    for (const job of listJobs(this.agentHome, { limit: 0 })) {
      if (job.state === "running" && job.focusId === focusId) {
        seen.add(job.id)
        count += 1
      }
    }
    for (const id of this.workers.keys()) {
      if (seen.has(id)) continue
      const meta = readJobMeta(this.agentHome, id)
      if (meta?.focusId === focusId && typeof meta.startedAt === "string" && meta.startedAt !== "") count += 1
    }
    return count
  }

  private queuedJobsForFocus(focusId: string): JobView[] { return this.queuedJobs().filter((job) => job.focusId === focusId) }

  private shouldQueueFocusWorker(focusId: string): boolean {
    if (this.queuedJobsForFocus(focusId).length > 0) return true
    const limit = this.focusMaxPerFocus
    return limit > 0 && this.runningCountForFocus(focusId) >= limit
  }

  private queuedJobs(): JobView[] {
    return listJobs(this.agentHome, { limit: 0 })
      .filter((job) => job.state === "queued" && !isFinalizing(job) && !this.abandoned.has(job.id))
      .sort(queuedFirst)
  }

  private resumeQueue(): void {
    try {
      this.pumpQueue()
    } catch (error) {
      process.stderr.write(`ctrl: could not resume the queued jobs: ${errorMessage(error)}\n`)
    }
  }

  private enqueueJob(input: QueuedTask, running: number): RunnerReply {
    const queued = this.queuedJobs()
    const duplicate = queued.find(
      (job) =>
        job.task === input.task &&
        job.continuedFrom === input.continuedFrom &&
        job.focusId === input.focusId &&
        workerRole(job.role) === input.role,
    )
    if (duplicate !== undefined) {
      return {
        ok: true,
        output: `job ${duplicate.id} is already queued for this task — it starts by itself when a worker exits`,
        id: duplicate.id,
        state: "queued",
      }
    }

    let paths: ReturnType<typeof createJobPaths>
    try {
      paths = createJobPaths(this.agentHome)
    } catch (error) {
      return { ok: false, output: `could not create a job directory: ${errorMessage(error)}` }
    }

    if (input.sessionPath !== undefined) {
      prepareSession({ sessionPath: input.sessionPath, cwd: input.cwd, targetDir: paths.piDir })
    }

    const queuedAt = Math.max(Date.now(), (queued[queued.length - 1]?.queuedAt ?? 0) + 1)
    try {
      closeSync(openSync(paths.logPath, "a"))
      writeJobMeta(this.agentHome, {
        id: paths.id,
        task: input.task,
        cwd: input.cwd,
        model: input.model ?? "",
        thinking: input.thinking ?? "",
        ...(input.role === undefined ? {} : { role: input.role }),
        ...(input.readOnly === true ? { readOnly: true } : {}),
        pid: 0,
        queuedAt,
        ...(input.focusId === undefined ? {} : { focusId: input.focusId }),
        ...(input.continuedFrom === undefined ? {} : { continuedFrom: input.continuedFrom }),
        ...(input.machineId === undefined ? {} : { machineId: input.machineId }),
        ...(input.machineName === undefined ? {} : { machineName: input.machineName }),
        ...(input.roleId === undefined ? {} : { roleId: input.roleId }),
      })
    } catch (error) {
      return { ok: false, output: `could not queue the job: ${errorMessage(error)}` }
    }

    const focusNote = input.focusId === undefined ? "" : ` for focus ${input.focusId}`
    return {
      ok: true,
      output:
        `queued job ${paths.id}${focusNote} — ${running} workers already running; ` +
        "it starts by itself when a worker slot frees up (job_status shows where it is in line)",
      id: paths.id,
      state: "queued",
    }
  }

  private failQueuedJob(id: string, reason: string): void {
    appendNote(jobPaths(this.agentHome, id).logPath, `ctrl: could not start the queued job: ${reason}`)
    try {
      updateJobMeta(this.agentHome, id, {
        exitedAt: new Date().toISOString(),
        code: null,
        signal: null,
        startedAt: undefined,
      })
    } catch (error) {
      process.stderr.write(`ctrl: could not mark queued job ${id} as failed: ${errorMessage(error)}\n`)
      return
    }
    this.notifyExit(id)
  }

  private startJob(input: StartJobInput): RunnerReply {
    const launcher = this.workerLauncher
    if (launcher === undefined) return { ok: false, output: "in-process worker runtime is unavailable" }

    const paths = jobPaths(this.agentHome, input.id)
    const waiting = readJobMeta(this.agentHome, input.id)?.queuedAt
    try {
      closeSync(openSync(paths.logPath, "a"))
    } catch {

    }
    const repoStart: { warning?: string; alert?: string } = input.machineId === undefined ? this.repoLedger.start(input.id, input.cwd) : {}
    const handle = launcher.handle(input.id)
    const pid = handle.pid ?? 0
    if (repoStart.warning !== undefined) appendNote(paths.logPath, `ctrl: ${repoStart.warning}`)
    if (repoStart.alert !== undefined) appendNote(paths.logPath, repoStart.alert)

    const meta: JobMeta = {
      id: input.id,
      task: input.task,
      cwd: input.cwd,
      model: input.model ?? "",
      thinking: input.thinking ?? "",
      ...(input.role === undefined ? {} : { role: input.role }),
      ...(input.readOnly === true ? { readOnly: true } : {}),
      startedAt: input.startedAt,
      pid,
      backend: "inprocess",
      ...(waiting === undefined ? {} : { queuedAt: waiting }),
      ...(input.focusId === undefined ? {} : { focusId: input.focusId }),
      ...(input.continuedFrom === undefined ? {} : { continuedFrom: input.continuedFrom }),
      ...(input.machineId === undefined ? {} : { machineId: input.machineId }),
      ...(input.machineName === undefined ? {} : { machineName: input.machineName }),
      ...(input.roleId === undefined ? {} : { roleId: input.roleId }),
      ...(repoStart.alert === undefined ? {} : { repoStartAlert: repoStart.alert }),
    }
    try {
      writeJobMeta(this.agentHome, meta)
      this.workers.set(input.id, handle)
    } catch (error) {
      this.abandoned.add(input.id)
      return { ok: false, output: `could not write meta.json: ${errorMessage(error)}` }
    }

    const spec: JobWorkerStartSpec = {
      jobId: input.id,
      ...(input.focusId === undefined ? {} : { focusId: input.focusId }),
      task: input.task,
      cwd: input.cwd,
      readOnly: input.readOnly === true || input.role === "scout" || input.role === "reviewer",
      ...(input.role === undefined ? {} : { role: input.role }),
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.thinking === undefined ? {} : { thinking: input.thinking }),
      sessionDir: paths.piDir,
      ...(input.sessionPath === undefined ? {} : { sessionPath: input.sessionPath }),
      logPath: paths.logPath,
      ...(input.machineId === undefined ? {} : { machineId: input.machineId }),
      ...(input.machineName === undefined ? {} : { machineName: input.machineName }),
      ...(input.roleId === undefined ? {} : { roleId: input.roleId }),
      timeoutMs: this.jobTimeoutMs,
      idleTimeoutMs: this.stallMs,
    }
    void launcher.start(spec).then(
      (started) => {
        if (!started.ok) {
          return this.onWorkerSettled(
            input.id,
            failureFrame(input.id, started.error ?? "worker_start failed"),
            undefined,
          )
        }
        const current = readJobMeta(this.agentHome, input.id)
        if (current !== undefined && typeof current.exitedAt === "string" && current.exitedAt !== "") {
          handle.cancel("stop requested")
        }
      },
      (error: unknown) => this.onWorkerSettled(input.id, failureFrame(input.id, errorMessage(error)), undefined),
    )
    return { ok: true, output: `started job ${input.id} — poll with job_status`, id: input.id, state: "running" }
  }

  private onWorkerSettled(id: string, frame: SettledFrame, usage: JobUsage | undefined): Promise<void> {
    try {
      const patch = settledPatch(frame, usage)
      updateJobMeta(this.agentHome, id, patch)
    } catch (error) {
      process.stderr.write(`ctrl: could not record the settled frame of job ${id}: ${errorMessage(error)}\n`)
    }
    return this.finalize(id, settledExit(frame)).catch((error: unknown) => warnExit(error))
  }

  async stop(id: string): Promise<RunnerReply> {
    if (!isJobId(id)) return { ok: false, output: `invalid job id: ${id}` }
    const job = readJob(this.agentHome, id)
    if (job === undefined) return { ok: false, output: `no such job: ${id}` }
    if (job.state === "queued") return this.cancelQueued(job)
    if (job.state !== "running") return { ok: false, output: `job ${id} is not running (${job.state})` }

    const worker = this.workers.get(id) ?? this.workerLauncher?.handle(id, job.pid)
    if (worker !== undefined) return await this.cancelWorker(id, worker)
    return { ok: false, output: `job ${id} has no attached in-process worker` }
  }

  private async cancelWorker(id: string, worker: JobWorkerHandle): Promise<RunnerReply> {
    worker.cancel("stop requested")
    const deadline = Date.now() + WORKER_STOP_BUDGET_MS
    while (Date.now() < deadline) {
      const meta = readJobMeta(this.agentHome, id)
      if (meta === undefined) return { ok: true, output: `stopped ${id}` }
      if (typeof meta.exitedAt === "string" && meta.exitedAt !== "") return { ok: true, output: `stopped ${id}` }
      await sleep(STOP_POLL_MS)
    }
    return { ok: false, output: `job ${id} did not stop within ${Math.round(WORKER_STOP_BUDGET_MS / 1000)}s` }
  }

  private cancelQueued(job: JobView): RunnerReply {
    appendNote(jobPaths(this.agentHome, job.id).logPath, "ctrl: cancelled while queued — it never started")
    let updated: JobMeta | undefined
    try {
      updated = updateJobMeta(this.agentHome, job.id, {
        exitedAt: new Date().toISOString(),
        code: null,
        signal: "SIGTERM",
        startedAt: undefined,
      })
    } catch (error) {
      return { ok: false, output: `could not cancel queued job ${job.id}: ${errorMessage(error)}` }
    }
    if (updated === undefined) return { ok: false, output: `could not cancel queued job ${job.id}` }
    this.notifyExit(job.id)
    return { ok: true, output: `cancelled queued job ${job.id}` }
  }

  private notifyExit(id: string): void {
    const job = readJob(this.agentHome, id)
    if (job !== undefined) this.emitExit(job)
  }

  private finalize(id: string, exit: { code: number | null; signal: string | null }): Promise<void> {
    const worker = this.workers.get(id)
    if (worker !== undefined) {
      this.workers.delete(id)
      worker.close()
    }
    const inflight = this.finalizeWait.get(id)
    if (inflight !== undefined) return inflight
    const run = this.finalizeAsync(id, exit).finally(() => {
      this.finalizeWait.delete(id)
    })
    this.finalizeWait.set(id, run)
    return run
  }

  private async finalizeAsync(id: string, exit: { code: number | null; signal: string | null }): Promise<void> {
    try {
      const meta = readJobMeta(this.agentHome, id)
      if (meta === undefined) return
      if (typeof meta.exitedAt === "string" && meta.exitedAt !== "") return
      updateJobMeta(this.agentHome, id, { finalizingAt: new Date().toISOString() })
      const repoExit = await this.repoLedger.finishAsync(id, meta.cwd)
      if (repoExit.warning !== undefined) appendNote(jobPaths(this.agentHome, id).logPath, `ctrl: ${repoExit.warning}`)
      if (repoExit.alert !== undefined) appendNote(jobPaths(this.agentHome, id).logPath, `ctrl: ${repoExit.alert}`)
      const segment = collectJobUsage(this.agentHome, id, typeof meta.usageFrom === "number" ? meta.usageFrom : 0)
      const usage = mergeJobUsage(normalizeJobUsage(meta.usage), segment.usage)
      updateJobMeta(this.agentHome, id, {
        exitedAt: new Date().toISOString(),
        code: exit.code,
        signal: exit.signal,
        finalizingAt: undefined,
        usageFrom: segment.from,
        ...(usage === undefined ? {} : { usage }),
        ...(repoExit.alert === undefined ? {} : { repoAlert: repoExit.alert }),
      })
      if (usage !== undefined) this.recordUsage(id, usage, workerDurationMs(meta, Date.now()))

      this.notifyExit(id)
    } finally {
      this.abandoned.delete(id)
      this.resumeQueue()
    }
  }

  private activeJobForSession(sessionPath: string): JobView | undefined {
    for (const job of listJobs(this.agentHome, { limit: 200 })) {
      if (job.state !== "running" && job.state !== "queued") continue
      if (resolveJobSession(this.agentHome, job.id) === sessionPath) return job
    }
    return undefined
  }

  private recordUsage(id: string, usage: JobUsage, ms: number = 0): void {
    try {
      const db = this.usageDb?.()
      if (db === undefined) return
      recordWorkerUsage(db, id, usage, ms)
    } catch (error) {
      process.stderr.write(`ctrl: could not record worker usage for job ${id}: ${errorMessage(error)}\n`)
    }
  }

  private emitExit(job: JobView): void {
    const callback = this.onExit
    if (callback === undefined) return
    try {
      const returned: unknown = callback(job)
      if (returned !== null && typeof returned === "object" && "catch" in returned) {
        void (returned as Promise<unknown>).catch((error: unknown) => warnExit(error))
      }
    } catch (error) {
      warnExit(error)
    }
  }

  async sweepTimeouts(now: number = Date.now()): Promise<string[]> {
    const task = registerTask("sweep")
    try {
      const limitMs = this.jobTimeoutMs
      if (limitMs <= 0) return []
      const stopped: string[] = []
      for (const job of listJobs(this.agentHome, { limit: 0, now })) {
        if (job.state !== "running") continue
        if (job.elapsedMs <= limitMs) continue
        const logPath = jobPaths(this.agentHome, job.id).logPath
        appendNote(logPath, `ctrl: job exceeded ${this.jobTimeoutMinutes}m — stopped`)
        const reply = await this.stop(job.id)
        if (reply.ok) stopped.push(job.id)
      }
      return stopped
    } finally {
      task.unregister()
    }
  }

  async sweepStalls(now: number = Date.now()): Promise<string[]> {
    const task = registerTask("sweep")
    try {
      const stallMs = this.stallMs
      if (stallMs <= 0) return []
      const graceMs = getIntSetting("stallGraceMs")
      const stopped: string[] = []
      for (const job of listJobs(this.agentHome, { limit: 0, now })) {
        if (job.state !== "running") continue
        if (job.elapsedMs <= graceMs) continue
        const logPath = jobPaths(this.agentHome, job.id).logPath
        const lastWrite = lastModifiedMs(logPath)
        if (lastWrite === undefined) continue
        const quietMs = now - lastWrite
        if (quietMs <= stallMs) continue
        appendNote(logPath, `ctrl: no active output for ${Math.floor(quietMs / 60_000)}m — stopped`)
        const reply = await this.stop(job.id)
        if (reply.ok) stopped.push(job.id)
      }
      return stopped
    } finally {
      task.unregister()
    }
  }
}

export function countQueuedJobs(agentHome: string, now: number = Date.now()): number {
  return listJobs(agentHome, { limit: 0, now }).filter((job) => job.state === "queued" && !isFinalizing(job, now)).length
}

function queuedFirst(a: JobView, b: JobView): number {
  const left = a.queuedAt ?? 0
  const right = b.queuedAt ?? 0
  return left - right || a.id.localeCompare(b.id)
}
