import { spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import type { DatabaseSync } from "node:sqlite"
import { closeSync, openSync } from "node:fs"
import type { SettledFrame } from "../ports/worker.ts"
import { registerTask } from "../server/task-registry.ts"
import { getIntSetting } from "../settings/settings.ts"
import { errorMessage } from "../shared/strings.ts"
import { startWorker } from "../workers/supervisor.ts"
import { logFilterArgv } from "./log-filter.ts"
import { roleArgv, workerRole, type WorkerRole } from "./roles.ts"
import { RepoLedger } from "./repo-ledger.ts"
import type { LedgerOptions } from "./repo-ledger.ts"
import {
  appendNote,
  lastModifiedMs,
  nonEmpty,
  resolveBinary,
  resolveCwd,
  resolveWorkerProtocol,
  sessionOwnerId,
  signalGroup,
  sleep,
  warnExit,
} from "./runner-support.ts"
import { prepareSession } from "./session-resume.ts"
import {
  countRunning,
  createJobPaths,
  isFinalizing,
  isJobId,
  isProcessGroupAlive,
  jobPaths,
  listJobs,
  normalizeJobUsage,
  readJob,
  readJobMeta,
  resolveJobSession,
  updateJobMeta,
  writeJobMeta,
} from "./store.ts"
import type { JobMeta, JobPaths, JobState, JobUsage, JobView } from "./store.ts"
import { collectJobUsage, mergeJobUsage, recordWorkerUsage } from "./usage.ts"
import type { WorkerProtocol } from "./limits.ts"
import { V1Job, cancelV1Job, settledExit, settledPatch } from "./v1-worker.ts"
import type { V1WorkerFactory } from "./v1-worker.ts"

export { resolveWorkerProtocol }

export const DEFAULT_PI_BIN = "pi"

export const DEFAULT_PI_PROVIDER = ""

export {
  DEFAULT_JOB_TIMEOUT_MINUTES,
  DEFAULT_MAX_QUEUED_JOBS,
  DEFAULT_MAX_WORKERS,
  DEFAULT_STALL_MINUTES,
  STALL_GRACE_MS,
} from "./limits.ts"

export const STOP_TIMEOUT_MS = 3_000
const STOP_POLL_MS = 50

export interface RunnerConfig {

  agentHome: string
  piBin?: string
  piProvider?: string

  model?: string

  thinking?: string

  onExit?: (job: JobView) => void

  usageDb?: () => DatabaseSync | undefined

  repoLedger?: LedgerOptions

  workerFactory?: V1WorkerFactory
}

export interface DelegateInput {
  task: string
  cwd?: string
  model?: string
  thinking?: string
  role?: WorkerRole
  focusId?: string
  continuedFrom?: string
  sessionPath?: string
}

export interface RunnerReply {
  ok: boolean
  output: string

  id?: string

  state?: JobState
}

interface QueuedTask {
  task: string
  cwd: string
  model?: string
  thinking?: string
  role?: WorkerRole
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

export class JobRunner {
  readonly agentHome: string
  readonly piBin: string
  readonly piProvider: string

  get maxWorkers(): number {
    return getIntSetting("maxWorkers")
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
  private readonly workerProtocol: WorkerProtocol
  private readonly workerFactory: V1WorkerFactory

  private readonly children = new Map<string, number>()

  private readonly v1Jobs = new Map<string, V1Job>()

  private readonly finalizeWait = new Map<string, Promise<void>>()

  private readonly abandoned = new Set<string>()

  constructor(config: RunnerConfig) {
    this.agentHome = config.agentHome
    this.piBin = nonEmpty(config.piBin) ?? DEFAULT_PI_BIN
    this.piProvider = nonEmpty(config.piProvider) ?? DEFAULT_PI_PROVIDER
    this.onExit = config.onExit
    this.model = nonEmpty(config.model)
    this.thinking = nonEmpty(config.thinking)
    this.usageDb = config.usageDb
    this.repoLedger = new RepoLedger(config.agentHome, config.repoLedger ?? {})
    this.workerProtocol = resolveWorkerProtocol()
    this.workerFactory = config.workerFactory ?? startWorker
    const resume = setImmediate(() => this.resumeQueue())
    resume.unref()
  }

  get jobTimeoutMs(): number {
    return this.jobTimeoutMinutes * 60_000
  }

  get stallMs(): number {
    return this.stallMinutes * 60_000
  }

  get protocol(): WorkerProtocol {
    return this.workerProtocol
  }

  livePids(): Set<number> {
    const pids = new Set(this.children.values())
    for (const worker of this.v1Jobs.values()) {
      if (worker.pid !== undefined) pids.add(worker.pid)
    }
    return pids
  }

  liveJobIds(): Set<string> {
    return new Set([...this.children.keys(), ...this.v1Jobs.keys()])
  }

  workerArgv(input: {
    id: string
    task: string
    model?: string
    thinking?: string
    role?: WorkerRole
    sessionPath?: string
  }): string[] {
    const argv = ["-p", input.task]
    const provider = nonEmpty(this.piProvider)
    if (provider !== undefined) argv.push("--provider", provider)
    const model = nonEmpty(input.model) ?? nonEmpty(this.model)
    if (model !== undefined) argv.push("--model", model)
    const thinking = nonEmpty(input.thinking) ?? nonEmpty(this.thinking)
    if (thinking !== undefined) argv.push("--thinking", thinking)
    argv.push("--mode", "json")
    const session = nonEmpty(input.sessionPath)
    if (session !== undefined) argv.push("--session", session)
    argv.push("--session-dir", jobPaths(this.agentHome, input.id).piDir)
    const role = input.role === undefined ? undefined : workerRole(input.role)
    if (input.role !== undefined && role === undefined) {
      throw new Error(`unknown worker role: ${String(input.role)}`)
    }
    if (role !== undefined) argv.push(...roleArgv(role))
    return argv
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
    if (resolveBinary(this.piBin) === undefined) {
      return { ok: false, output: `pi binary not found or not executable: ${this.piBin} (check --pi-bin)` }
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
      ...(focusId === undefined ? {} : { focusId }),
      continuedFrom: input.parent.id,
      sessionPath,
    }
    const running = this.runningCount()
    if (running >= this.maxWorkers) return this.enqueueJob(queued, running)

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
    if (task === undefined) return { ok: false, output: "delegate requires a non-empty task" }

    const cwd = resolveCwd(input.cwd, fallbackCwd)
    if (cwd === undefined) return { ok: false, output: `delegate cwd does not exist: ${input.cwd ?? fallbackCwd}` }

    if (resolveBinary(this.piBin) === undefined) {
      return { ok: false, output: `pi binary not found or not executable: ${this.piBin} (check --pi-bin)` }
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
    const lineage = {
      ...(focusId === undefined ? {} : { focusId }),
      ...(continuedFrom === undefined ? {} : { continuedFrom }),
      ...(sessionPath === undefined ? {} : { sessionPath }),
    }
    const running = this.runningCount()
    if (running >= this.maxWorkers) {
      return this.enqueueJob({ task, cwd, model, thinking, ...(role === undefined ? {} : { role }), ...lineage }, running)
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

  pumpQueue(): string[] {
    if (countQueuedJobs(this.agentHome) === 0) return []
    const started: string[] = []
    for (const job of this.queuedJobs()) {
      if (this.runningCount() >= this.maxWorkers) break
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
        ...(job.focusId === undefined ? {} : { focusId: job.focusId }),
        ...(job.continuedFrom === undefined ? {} : { continuedFrom: job.continuedFrom }),
        ...(sessionPath === undefined ? {} : { sessionPath }),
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

  private runningCount(): number {
    return Math.max(countRunning(this.agentHome), this.children.size + this.v1Jobs.size)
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

    const limit = this.maxQueuedJobs
    if (limit <= 0) {
      return {
        ok: false,
        output:
          "every worker slot is busy and the queue is off (maxQueuedJobs is 0) — " +
          "wait for a running job to finish, then delegate again",
      }
    }

    if (queued.length >= limit) {
      return {
        ok: false,
        output:
          `the queue is full (${limit} jobs already waiting) — ` +
          "look at them with job_status, then delegate again",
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
        pid: 0,
        queuedAt,
        ...(input.focusId === undefined ? {} : { focusId: input.focusId }),
        ...(input.continuedFrom === undefined ? {} : { continuedFrom: input.continuedFrom }),
      })
    } catch (error) {
      return { ok: false, output: `could not queue the job: ${errorMessage(error)}` }
    }

    return {
      ok: true,
      output:
        `queued job ${paths.id} — ${running} workers already running; it starts by itself when one exits ` +
        "(job_status shows where it is in line)",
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
    const binary = resolveBinary(this.piBin)
    if (binary === undefined) {
      return { ok: false, output: `pi binary not found or not executable: ${this.piBin} (check --pi-bin)` }
    }

    const paths = jobPaths(this.agentHome, input.id)
    const waiting = readJobMeta(this.agentHome, input.id)?.queuedAt
    const repoStart = this.repoLedger.start(input.id, input.cwd)
    const spawned =
      this.workerProtocol === "v1" ? this.spawnV1(input, binary, paths) : this.spawnPiJson(input, binary, paths)
    if ("error" in spawned) return { ok: false, output: spawned.error }

    const pid = spawned.pid
    if (repoStart.warning !== undefined) appendNote(paths.logPath, `ctrl: ${repoStart.warning}`)
    if (repoStart.alert !== undefined) appendNote(paths.logPath, repoStart.alert)

    const meta: JobMeta = {
      id: input.id,
      task: input.task,
      cwd: input.cwd,
      model: input.model ?? "",
      thinking: input.thinking ?? "",
      ...(input.role === undefined ? {} : { role: input.role }),
      startedAt: input.startedAt,
      pid,
      protocol: this.workerProtocol,
      ...(waiting === undefined ? {} : { queuedAt: waiting }),
      ...(input.focusId === undefined ? {} : { focusId: input.focusId }),
      ...(input.continuedFrom === undefined ? {} : { continuedFrom: input.continuedFrom }),
      ...(repoStart.alert === undefined ? {} : { repoStartAlert: repoStart.alert }),
    }
    try {
      writeJobMeta(this.agentHome, meta)
    } catch (error) {
      if (pid > 0) {
        this.children.delete(input.id)
        this.abandoned.add(input.id)
        signalGroup(pid, "SIGKILL")
      }
      const worker = this.v1Jobs.get(input.id)
      if (worker !== undefined) {
        this.v1Jobs.delete(input.id)
        this.abandoned.add(input.id)
        worker.cancel("startup failed")
        worker.close()
      }
      return { ok: false, output: `started pid ${pid} but could not write meta.json: ${errorMessage(error)}` }
    }

    return { ok: true, output: `started job ${input.id} — poll with job_status`, id: input.id, state: "running" }
  }

  private spawnPiJson(
    input: StartJobInput,
    binary: string,
    paths: JobPaths,
  ): { pid: number } | { error: string } {
    const args = this.workerArgv(input)
    let child: ChildProcess
    let logFd: number
    try {
      logFd = openSync(paths.logPath, "a")
    } catch (error) {
      return { error: `could not open ${paths.logPath}: ${errorMessage(error)}` }
    }
    try {
      child = spawn(process.execPath, logFilterArgv(binary, args), {
        cwd: input.cwd,
        detached: true,
        stdio: ["ignore", logFd, logFd],
      })
    } catch (error) {
      closeSync(logFd)
      return { error: `failed to start ${this.piBin}: ${errorMessage(error)}` }
    }

    closeSync(logFd)
    const pid = child.pid ?? 0
    if (pid > 0) this.children.set(input.id, pid)

    child.on("exit", (code, signal) => {
      void this.finalize(input.id, { code: code ?? null, signal: signal ?? null }).catch((error: unknown) => warnExit(error))
    })
    child.on("error", (error) => {
      appendNote(paths.logPath, `ctrl: failed to start ${this.piBin}: ${errorMessage(error)}`)
      void this.finalize(input.id, { code: 127, signal: null }).catch((cause: unknown) => warnExit(cause))
    })
    child.unref()
    return { pid }
  }

  private spawnV1(input: StartJobInput, binary: string, paths: JobPaths): { pid: number } | { error: string } {
    let worker: V1Job
    try {
      worker = V1Job.start({
        jobId: input.id,
        task: input.task,
        cwd: input.cwd,
        piBin: binary,
        logPath: paths.logPath,
        sessionDir: paths.piDir,
        sessionPath: input.sessionPath,
        role: input.role,
        provider: this.piProvider,
        model: input.model ?? this.model,
        thinking: input.thinking ?? this.thinking,
        timeoutMs: this.jobTimeoutMs,
        idleTimeoutMs: this.stallMs,
        create: this.workerFactory,
        onSettled: (frame, usage) => this.onWorkerSettled(input.id, frame, usage),
      })
    } catch (error) {
      return { error: errorMessage(error) }
    }
    this.v1Jobs.set(input.id, worker)
    return { pid: worker.pid ?? 0 }
  }

  private onWorkerSettled(id: string, frame: SettledFrame, usage: JobUsage | undefined): void {
    try {
      updateJobMeta(this.agentHome, id, settledPatch(frame, usage))
    } catch (error) {
      process.stderr.write(`ctrl: could not record the settled frame of job ${id}: ${errorMessage(error)}\n`)
    }
    void this.finalize(id, settledExit(frame)).catch((error: unknown) => warnExit(error))
  }

  async stop(id: string): Promise<RunnerReply> {
    if (!isJobId(id)) return { ok: false, output: `invalid job id: ${id}` }
    const job = readJob(this.agentHome, id)
    if (job === undefined) return { ok: false, output: `no such job: ${id}` }
    if (job.state === "queued") return this.cancelQueued(job)
    if (job.state !== "running") return { ok: false, output: `job ${id} is not running (${job.state})` }

    const worker = this.v1Jobs.get(id)
    if (worker !== undefined) return cancelV1Job(this.agentHome, id, worker)

    signalGroup(job.pid, "SIGTERM")
    const deadline = Date.now() + STOP_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (!isProcessGroupAlive(job.pid)) {

        await this.finalize(id, { code: null, signal: "SIGTERM" })
        return { ok: true, output: `stopped ${id}` }
      }
      await sleep(STOP_POLL_MS)
    }
    signalGroup(job.pid, "SIGKILL")
    const hardDeadline = Date.now() + 2_000
    while (Date.now() < hardDeadline) {
      if (!isProcessGroupAlive(job.pid)) {
        await this.finalize(id, { code: null, signal: "SIGKILL" })
        return { ok: true, output: `stopped ${id} (SIGKILL)` }
      }
      await sleep(STOP_POLL_MS)
    }
    return { ok: false, output: `job ${id} did not stop within ${Math.round(STOP_TIMEOUT_MS / 1000)}s (pid ${job.pid})` }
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
    this.children.delete(id)
    const worker = this.v1Jobs.get(id)
    if (worker !== undefined) {
      this.v1Jobs.delete(id)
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
      if (usage !== undefined) this.recordUsage(id, usage)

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

  private recordUsage(id: string, usage: JobUsage): void {
    try {
      const db = this.usageDb?.()
      if (db === undefined) return
      recordWorkerUsage(db, id, usage)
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
        appendNote(logPath, `ctrl: no output for ${Math.floor(quietMs / 60_000)}m — stopped`)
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
