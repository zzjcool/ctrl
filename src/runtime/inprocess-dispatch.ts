import type { SettledFrame, WorkerCommandAck, WorkerSteerInput } from "../ports/worker.ts"
import type { DaemonWorkerRequester } from "./focus-worker-client.ts"
import {
  daemonWorkerStatus,
  startDaemonWorker,
  steerDaemonWorker,
  stopDaemonWorker,
} from "./focus-worker-client.ts"
import type { FocusDaemonWorkerStartSpec } from "./focus-protocol.ts"
import { BUILDER_SYSTEM_PROMPT, REVIEWER_SYSTEM_PROMPT, SCOUT_SYSTEM_PROMPT, workerRole } from "../jobs/roles.ts"
import type { JobRunner } from "../jobs/runner.ts"
import { createJobPaths, listJobIds, readJobMeta, updateJobMeta } from "../jobs/store.ts"
import { jobUsageOfWorkerUsage } from "../jobs/usage.ts"
import type { JobWorkerHandle, JobWorkerLauncher, JobWorkerStartSpec } from "../jobs/worker-handle.ts"

export interface InProcessWorkerInput {
  task: string
  cwd: string
  focusId: string
  readOnly?: boolean
  role?: string
  model?: string
  thinking?: string
}

export interface InProcessWorkerReply {
  ok: boolean
  output?: string
  error?: string
  jobId?: string
  id?: string
  state?: string
}

export interface InProcessWorkerRuntime extends DaemonWorkerRequester {
  readonly daemonPid?: number
  setWorkerSettledHandler?(handler: ((frame: SettledFrame) => void) | undefined): void
}

export interface InProcessWorkerOptions {
  runtime: InProcessWorkerRuntime
  jobs: JobRunner
  agentHome: string
  memoryDbPath: string
  timeoutMs?: number
  idleTimeoutMs?: number
}

function rolePrompt(role: string | undefined, readOnly: boolean): string | undefined {
  if (role === "scout") return SCOUT_SYSTEM_PROMPT
  if (role === "reviewer") return REVIEWER_SYSTEM_PROMPT
  if (role === "builder" || role === "worker") return readOnly ? undefined : BUILDER_SYSTEM_PROMPT
  return undefined
}

export class InProcessWorkers implements JobWorkerLauncher {
  private readonly runtime: InProcessWorkerRuntime
  private readonly jobs: JobRunner
  private readonly agentHome: string
  private readonly dbPath: string
  private readonly timeoutMs: number | undefined
  private readonly idleTimeoutMs: number | undefined
  private readonly starts = new Map<string, Promise<{ ok: boolean; error?: string }>>()

  constructor(options: InProcessWorkerOptions) {
    this.runtime = options.runtime
    this.jobs = options.jobs
    this.agentHome = options.agentHome
    this.dbPath = options.memoryDbPath
    this.timeoutMs = options.timeoutMs
    this.idleTimeoutMs = options.idleTimeoutMs
    this.jobs.setWorkerLauncher(this)
    this.runtime.setWorkerSettledHandler?.((frame) => this.onSettled(frame))
  }

  async dispatch(input: InProcessWorkerInput): Promise<InProcessWorkerReply> {
    const reply = this.jobs.dispatchFocusWorker({
      task: input.task,
      cwd: input.cwd,
      focusId: input.focusId,
      ...(input.readOnly === undefined ? {} : { readOnly: input.readOnly }),
      ...(input.role === undefined ? {} : { role: input.role }),
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.thinking === undefined ? {} : { thinking: input.thinking }),
    })
    if (!reply.ok) {
      return { ok: false, error: reply.output, ...(reply.id === undefined ? {} : { jobId: reply.id }) }
    }
    const id = reply.id
    if (id !== undefined && reply.state === "running") {
      const start = this.starts.get(id)
      if (start !== undefined) {
        const outcome = await start
        if (!outcome.ok) {
          return { ok: false, error: outcome.error ?? "worker_start failed", jobId: id }
        }
      }
      return {
        ok: true,
        output: `in-process worker ${id} in ${input.cwd}`,
        jobId: id,
        id,
        state: "running",
      }
    }
    return {
      ok: true,
      output: reply.output,
      ...(id === undefined ? {} : { jobId: id, id }),
      ...(reply.state === undefined ? {} : { state: reply.state }),
    }
  }
  private startSpec(
    paths: ReturnType<typeof createJobPaths>,
    input: InProcessWorkerInput,
    readOnly: boolean,
    role: ReturnType<typeof workerRole>,
    model: string,
    thinking: string,
  ): FocusDaemonWorkerStartSpec {
    const append = rolePrompt(role, readOnly)
    return {
      jobId: paths.id,
      focusId: input.focusId,
      cwd: input.cwd,
      task: input.task,
      readOnly,
      sessionDir: paths.piDir,
      logPath: paths.logPath,
      memoryDbPath: this.dbPath,
      ...(model === "" ? {} : { model }),
      ...(thinking === "" ? {} : { thinking }),
      ...(this.timeoutMs === undefined || this.timeoutMs <= 0 ? {} : { timeoutMs: this.timeoutMs }),
      ...(this.idleTimeoutMs === undefined || this.idleTimeoutMs <= 0 ? {} : { idleTimeoutMs: this.idleTimeoutMs }),
      ...(append === undefined ? {} : { appendSystemPrompt: append }),
    }
  }

  handle(jobId: string, daemonPid?: number): JobWorkerHandle {
    return this.handleFor(jobId, daemonPid ?? this.runtime.daemonPid ?? 0)
  }

  async start(spec: JobWorkerStartSpec): Promise<{ ok: boolean; error?: string }> {
    const role = workerRole(spec.role)
    const readOnly = spec.readOnly || role === "scout" || role === "reviewer"
    const append = spec.appendSystemPrompt ?? rolePrompt(role, readOnly)
    const timeoutMs = this.timeoutMs !== undefined && this.timeoutMs > 0 ? this.timeoutMs : spec.timeoutMs
    const idleTimeoutMs = this.idleTimeoutMs !== undefined && this.idleTimeoutMs > 0 ? this.idleTimeoutMs : spec.idleTimeoutMs
    const daemonSpec: FocusDaemonWorkerStartSpec = {
      jobId: spec.jobId,
      ...(spec.focusId === undefined ? {} : { focusId: spec.focusId }),
      cwd: spec.cwd,
      task: spec.task,
      readOnly,
      sessionDir: spec.sessionDir,
      logPath: spec.logPath,
      memoryDbPath: spec.memoryDbPath ?? this.dbPath,
      ...(spec.model === undefined || spec.model === "" ? {} : { model: spec.model }),
      ...(spec.thinking === undefined || spec.thinking === "" ? {} : { thinking: spec.thinking }),
      ...(spec.sessionPath === undefined ? {} : { sessionPath: spec.sessionPath }),
      ...(timeoutMs === undefined || timeoutMs <= 0 ? {} : { timeoutMs }),
      ...(idleTimeoutMs === undefined || idleTimeoutMs <= 0 ? {} : { idleTimeoutMs }),
      ...(append === undefined ? {} : { appendSystemPrompt: append }),
    }
    const run = this.startDaemon(daemonSpec)
    this.starts.set(spec.jobId, run)
    try {
      return await run
    } finally {
      if (this.starts.get(spec.jobId) === run) this.starts.delete(spec.jobId)
    }
  }

  private async startDaemon(spec: FocusDaemonWorkerStartSpec): Promise<{ ok: boolean; error?: string }> {
    const started = await startDaemonWorker(this.runtime, spec)
    if (started.ok) {
      const daemonPid = this.runtime.daemonPid
      if (daemonPid !== undefined && daemonPid > 0) {
        try {
          const meta = readJobMeta(this.agentHome, spec.jobId)
          if (meta !== undefined && meta.pid !== daemonPid) updateJobMeta(this.agentHome, spec.jobId, { pid: daemonPid })
        } catch {

        }
      }
    }
    return started
  }

  private failureFrame(jobId: string, reason: string): SettledFrame {
    return {
      v: 1,
      type: "settled",
      jobId,
      outcome: "failed",
      code: null,
      reason,
      at: new Date().toISOString(),
    }
  }

  private handleFor(jobId: string, daemonPid: number): JobWorkerHandle {
    const runtime = this.runtime
    return {
      pid: daemonPid,
      steerable: true,
      steer: async (input: WorkerSteerInput): Promise<WorkerCommandAck> =>
        await steerDaemonWorker(runtime, jobId, input.text, input.mode),
      abort: async (): Promise<WorkerCommandAck> => {
        const reply = await stopDaemonWorker(runtime, jobId, "abort")
        return reply.ok ? { ok: true, disposition: "handled" } : { ok: false, reason: "exited" }
      },
      cancel: (reason: string): void => {
        void stopDaemonWorker(runtime, jobId, reason)
      },
      close: (): void => undefined,
      detach: (): void => undefined,
    }
  }

  private onSettled(frame: SettledFrame): void {
    const meta = readJobMeta(this.agentHome, frame.jobId)
    if (meta === undefined || meta.backend !== "inprocess") return
    if (typeof meta.exitedAt === "string" && meta.exitedAt !== "") return
    void this.jobs
      .settleWorker(frame.jobId, frame, jobUsageOfWorkerUsage(frame.usage))
      .catch((error: unknown) => {
        process.stderr.write(`ctrl: could not settle the in-process worker ${frame.jobId}: ${errorText(error)}\n`)
      })
  }

  async reattach(): Promise<{ attached: string[]; settled: string[] }> {
    const attached: string[] = []
    const settled: string[] = []
    for (const id of listJobIds(this.agentHome)) {
      const meta = readJobMeta(this.agentHome, id)
      if (meta === undefined || meta.backend !== "inprocess") continue
      if (typeof meta.exitedAt === "string" && meta.exitedAt !== "") continue
      if (typeof meta.startedAt !== "string" || meta.startedAt === "") continue
      if (this.jobs.hasWorker(id)) continue
      const status = await daemonWorkerStatus(this.runtime, id)
      if (status.state === "running") {
        this.jobs.attachWorker(id, this.handleFor(id, meta.pid))
        attached.push(id)
        continue
      }
      if (status.state === "settled" && status.frame !== undefined) {
        this.onSettled(status.frame)
        settled.push(id)
        continue
      }
      if (status.state === "unknown") {
        try {
          updateJobMeta(this.agentHome, id, {
            exitedAt: new Date().toISOString(),
            code: null,
            signal: null,
            orphaned: true,
            orphanReason: "the focus daemon no longer knows this in-process worker",
          })
        } catch {

        }
      }
    }
    return { attached, settled }
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
