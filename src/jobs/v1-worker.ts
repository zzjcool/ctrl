import { WORKER_PROTOCOL_VERSION } from "../ports/worker.ts"
import type {
  ControlFrame,
  SettledFrame,
  SettledOutcome,
  SubmitFrame,
  WorkerCommandAck,
  WorkerHandle,
  WorkerLimits,
  WorkerSession,
  WorkerSpawnSpec,
  WorkerSteerInput,
  WorkerUsage,
} from "../ports/worker.ts"
import { CTRL_PI_AGENT_ENV, CTRL_PI_TASK_ENV, piProviderExtensionPath } from "../shared/ctrl-pi.ts"
import { LEAF_SUBAGENT_EXCLUDED_TOOLS, embeddedPiCommand, memoryExtensionPath } from "../workers/embedded-pi.ts"
import { piSpawn } from "../workers/pi-adapter.ts"
import { startHostedWorker } from "../workers/host-client.ts"
import type { HostedWorkerHandle } from "../workers/host-client.ts"
import type { WorkerSupervisorOptions } from "../workers/supervisor.ts"
import { DEFAULT_KILL_GRACE_MS } from "../workers/supervisor.ts"
import { errorMessage } from "../shared/strings.ts"
import { roleSpec, workerRole } from "./roles.ts"
import type { WorkerRole } from "./roles.ts"
import { DEFAULT_PI_BIN, appendNote } from "./runner-support.ts"
import { normalizeJobUsage, readJobMeta } from "./store.ts"
import type { JobUsage } from "./store.ts"
import { mergeJobUsage } from "./usage.ts"
import { openWorkerLog } from "./v1-log.ts"
import type { WorkerLog } from "./v1-log.ts"

export const V1_STOP_BUDGET_MS = 3_000 + DEFAULT_KILL_GRACE_MS

const STOP_POLL_MS = 50

const SPAWN_GUARD_MS = 200

export type V1WorkerFactory = (spec: WorkerSpawnSpec, options: WorkerSupervisorOptions) => WorkerHandle

export interface V1FrameOptions {
  jobId: string
  task: string
  cwd: string
  sessionDir: string
  sessionPath?: string
  role?: WorkerRole
  provider: string
  model?: string
  thinking?: string
  timeoutMs: number
  idleTimeoutMs: number
}

export interface V1StartOptions extends V1FrameOptions {
  piBin: string
  spec?: WorkerSpawnSpec
  logPath: string
  create: V1WorkerFactory
  onSettled: (frame: SettledFrame, usage: JobUsage | undefined) => void
}

export interface V1HostedOptions extends V1FrameOptions {
  piBin: string
  spec?: WorkerSpawnSpec
  logPath: string
  jobDir: string
  onSettled: (frame: SettledFrame, usage: JobUsage | undefined) => void
}

export interface V1WorkerJob {
  readonly pid: number | undefined
  readonly steerable: boolean
  steer(input: WorkerSteerInput): Promise<WorkerCommandAck>
  abort(input?: { clearQueue?: boolean }): Promise<WorkerCommandAck>
  cancel(reason: string): void
  close(): void
  detach(): void
}

export class V1Job implements V1WorkerJob {
  readonly pid: number | undefined
  private readonly handle: WorkerHandle
  private readonly log: WorkerLog
  private readonly jobId: string
  private readonly logPath: string
  private readonly onSettled: (frame: SettledFrame, usage: JobUsage | undefined) => void
  private accumulated: JobUsage | undefined
  private closed = false

  static start(options: V1StartOptions): V1Job {
    const frame = v1SubmitFrame(options)
    let log: WorkerLog
    try {
      log = openWorkerLog(options.logPath)
    } catch (error) {
      throw new Error(`could not open ${options.logPath}: ${errorMessage(error)}`)
    }
    let handle: WorkerHandle
    try {
      const spec = options.spec ?? workerSpawnSpec(frame, options.piBin)
      handle = options.create(spec, {
        jobId: options.jobId,
        cwd: options.cwd,
        session: frame.session,
        stdinFrames: false,
        rpc: true,
        initialPrompt: options.task,
        ...(spec.env === undefined ? {} : { env: spec.env }),
      })
    } catch (error) {
      log.close()
      throw new Error(`failed to start ${options.piBin}: ${errorMessage(error)}`)
    }
    return new V1Job(options, handle, log)
  }

  private constructor(options: V1StartOptions, handle: WorkerHandle, log: WorkerLog) {
    this.handle = handle
    this.log = log
    this.jobId = options.jobId
    this.logPath = options.logPath
    this.onSettled = options.onSettled
    this.pid = handle.pid
    handle.onFrame((frame) => {
      if (frame.type === "event") {
        if (frame.kind === "heartbeat") {
          this.log.touch()
          return
        }
        if (frame.kind === "usage") this.accumulate(frame.data.usage)
        this.log.frame(frame)
        return
      }
      if (frame.type === "settled") {
        this.log.close()
        this.onSettled(frame, jobUsageOfWorkerUsage(frame.usage) ?? this.accumulated)
      }
    })
    if (handle.pid === undefined) this.guardSpawn()
  }

  cancel(reason: string): void {
    this.control("cancel", reason)
  }

  get steerable(): boolean {
    return this.handle.steerable
  }

  steer(input: WorkerSteerInput): Promise<WorkerCommandAck> {
    return this.handle.steer(input)
  }

  abort(input?: { clearQueue?: boolean }): Promise<WorkerCommandAck> {
    return this.handle.abort(input)
  }

  close(): void {
    this.closed = true
    this.log.close()
  }

  detach(): void {
    this.close()
  }

  private control(action: ControlFrame["action"], reason?: string): void {
    this.handle.control({
      v: WORKER_PROTOCOL_VERSION,
      type: "control",
      jobId: this.jobId,
      seq: 1,
      action,
      ...(reason === undefined ? {} : { reason }),
    })
  }

  private accumulate(usage: WorkerUsage | undefined): void {
    const next = mergeJobUsage(this.accumulated, jobUsageOfWorkerUsage(usage))
    if (next === undefined) return
    this.accumulated = next
  }

  private guardSpawn(): void {
    const timer = setTimeout(() => {
      if (this.closed) return
      appendNote(this.logPath, "ctrl: the worker supervisor never started a process")
      this.onSettled(
        {
          v: WORKER_PROTOCOL_VERSION,
          type: "settled",
          jobId: this.jobId,
          outcome: "failed",
          code: 127,
          reason: "spawn failed",
          at: new Date().toISOString(),
        },
        this.accumulated,
      )
    }, SPAWN_GUARD_MS)
    timer.unref?.()
  }
}

export function settledPatch(
  frame: SettledFrame,
  usage: JobUsage | undefined,
): {
  settledAt: string
  settleOutcome: SettledOutcome
  code: number | null
  signal: string | null
  usage?: JobUsage
} {
  const settledAt = typeof frame.at === "string" && frame.at !== "" ? frame.at : new Date().toISOString()
  const exit = settledExit(frame)
  return { settledAt, settleOutcome: frame.outcome, code: exit.code, signal: exit.signal, ...(usage === undefined ? {} : { usage }) }
}

export function settledExit(frame: SettledFrame): { code: number | null; signal: string | null } {
  if (frame.outcome === "exited" || frame.outcome === "failed") return { code: frame.code, signal: null }
  return { code: frame.code, signal: frame.reason ?? "SIGTERM" }
}

export class HostedJob implements V1WorkerJob {
  readonly hostPid: number
  readonly socketPath: string
  private readonly handle: HostedWorkerHandle

  static start(options: V1HostedOptions): HostedJob {
    try {
      openWorkerLog(options.logPath).close()
    } catch (error) {
      throw new Error(`could not open ${options.logPath}: ${errorMessage(error)}`)
    }
    const frame = v1SubmitFrame(options)
    const handle = startHostedWorker({
      jobId: options.jobId,
      jobDir: options.jobDir,
      cwd: options.cwd,
      logPath: options.logPath,
      spec: options.spec ?? workerSpawnSpec(frame, options.piBin),
      session: frame.session,
      initialPrompt: options.task,
      timeoutMs: options.timeoutMs,
      idleTimeoutMs: options.idleTimeoutMs,
      onSettled: (settled, usage) => options.onSettled(settled, normalizeJobUsage(usage)),
    })
    return new HostedJob(handle)
  }

  constructor(handle: HostedWorkerHandle) {
    this.handle = handle
    this.hostPid = handle.hostPid
    this.socketPath = handle.socketPath
  }

  get pid(): number {
    return this.hostPid
  }

  get steerable(): boolean {
    return this.handle.steerable
  }

  steer(input: WorkerSteerInput): Promise<WorkerCommandAck> {
    return this.handle.steer(input)
  }

  abort(input?: { clearQueue?: boolean }): Promise<WorkerCommandAck> {
    return this.handle.abort(input)
  }

  cancel(reason: string): void {
    this.handle.cancel(reason)
  }

  close(): void {
    void this.handle.close()
  }

  detach(): void {
    this.handle.detach()
  }
}

export async function cancelV1Job(
  agentHome: string,
  id: string,
  job: V1WorkerJob,
): Promise<{ ok: boolean; output: string }> {
  job.cancel("stop requested")
  const deadline = Date.now() + V1_STOP_BUDGET_MS
  while (Date.now() < deadline) {
    const meta = readJobMeta(agentHome, id)
    if (meta === undefined) return { ok: true, output: `stopped ${id}` }
    if (typeof meta.exitedAt === "string" && meta.exitedAt !== "") return { ok: true, output: `stopped ${id}` }
    await new Promise((resolve) => setTimeout(resolve, STOP_POLL_MS))
  }
  return { ok: false, output: `job ${id} did not stop within ${Math.round(V1_STOP_BUDGET_MS / 1000)}s` }
}

export function jobUsageOfWorkerUsage(usage: WorkerUsage | undefined): JobUsage | undefined {
  if (usage === undefined) return undefined
  return normalizeJobUsage({
    calls: usage.calls ?? 1,
    promptTokens: usage.promptTokens ?? 0,
    completionTokens: usage.completionTokens ?? 0,
    cachedTokens: usage.cachedTokens ?? 0,
    ...(usage.model === undefined ? {} : { model: usage.model }),
  })
}

export interface WorkerSpawnOptions {
  agentDir?: string
}

export function workerSpawnSpec(frame: SubmitFrame, piBin: string, opts: WorkerSpawnOptions = {}): WorkerSpawnSpec {
  const spec = piSpawn(frame, piBin)
  const extension = memoryExtensionPath()
  const provider = piProviderExtensionPath()
  const agentDir = opts.agentDir?.trim() ?? ""
  const isolation = ["-ne", "-ns", ...(agentDir === "" ? [] : ["--agent-dir", agentDir])]
  const env = {
    ...(spec.env ?? {}),
    [CTRL_PI_AGENT_ENV]: "worker",
    [CTRL_PI_TASK_ENV]: "job",
  }
  if (piBin !== DEFAULT_PI_BIN) {
    return {
      ...spec,
      env,
      args: [
        ...spec.args,
        ...isolation,
        "--extension",
        extension,
        "--extension",
        provider,
        "--extension",
        "builtin:codemode",
      ],
    }
  }
  const command = embeddedPiCommand(spec.args, {
    excludeTools: LEAF_SUBAGENT_EXCLUDED_TOOLS,
    ...(agentDir === "" ? {} : { agentDir }),
    noExtensions: true,
    noSkills: true,
    extensions: [extension, provider, "builtin:codemode"],
  })
  return { file: command.bin, args: command.argv, env }
}

export function v1SubmitFrame(options: V1FrameOptions): SubmitFrame {
  const role = workerRole(options.role)
  const spec = role === undefined ? undefined : roleSpec(role)
  const sessionPath = trimToUndefined(options.sessionPath)
  const model = trimToUndefined(options.model)
  const provider = trimToUndefined(options.provider)
  const thinking = trimToUndefined(options.thinking)
  const session: WorkerSession = {
    dir: options.sessionDir,
    ...(sessionPath === undefined ? {} : { path: sessionPath }),
    resume: sessionPath !== undefined,
  }
  const limits: WorkerLimits = {
    ...(options.timeoutMs > 0 ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.idleTimeoutMs > 0 ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
  }
  return {
    v: WORKER_PROTOCOL_VERSION,
    type: "submit",
    jobId: options.jobId,
    seq: 1,
    task: options.task,
    cwd: options.cwd,
    session,
    ...(role === undefined ? {} : { role }),
    ...(model === undefined ? {} : { model }),
    ...(provider === undefined ? {} : { provider }),
    ...(thinking === undefined ? {} : { thinking }),
    ...(spec?.tools === undefined ? {} : { tools: spec.tools }),
    ...(spec === undefined ? {} : { systemPromptAppend: spec.appendSystemPrompt }),
    ...(Object.keys(limits).length === 0 ? {} : { limits }),
    at: new Date().toISOString(),
  }
}

function trimToUndefined(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed === "" ? undefined : trimmed
}
