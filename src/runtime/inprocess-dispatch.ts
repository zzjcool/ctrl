import type { SettledFrame, WorkerCommandAck, WorkerSteerInput } from "../ports/worker.ts"
import type { DaemonWorkerRequester } from "./focus-worker-client.ts"
import {
  daemonWorkerStatus,
  startDaemonWorker,
  steerDaemonWorker,
  stopDaemonWorker,
} from "./focus-worker-client.ts"
import type { FocusDaemonWorkerStartSpec } from "./focus-protocol.ts"
import { delegateInWorktree, delegatePromptText, isDelegateRefusal } from "../jobs/delegate-worktree.ts"
import { BUILDER_SYSTEM_PROMPT, REVIEWER_SYSTEM_PROMPT, SCOUT_SYSTEM_PROMPT, workerRole } from "../jobs/roles.ts"
import type { JobRunner } from "../jobs/runner.ts"
import { createJobPaths, listJobIds, readJobMeta, updateJobMeta, writeJobMeta } from "../jobs/store.ts"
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

  constructor(options: InProcessWorkerOptions) {
    this.runtime = options.runtime
    this.jobs = options.jobs
    this.agentHome = options.agentHome
    this.dbPath = options.memoryDbPath
    this.timeoutMs = options.timeoutMs
    this.idleTimeoutMs = options.idleTimeoutMs
    this.runtime.setWorkerSettledHandler?.((frame) => this.onSettled(frame))
  }

  async dispatch(input: InProcessWorkerInput): Promise<InProcessWorkerReply> {
    const isolation = await delegateInWorktree({
      cwd: input.cwd,
      task: input.task,
      mode: "auto",
      agentHome: this.agentHome,
    })
    if (isDelegateRefusal(isolation)) return { ok: false, error: isolation.refused }
    const prompt = delegatePromptText(isolation)
    const paths = createJobPaths(this.agentHome)
    const role = workerRole(input.role)
    const readOnly = input.readOnly === true || role === "scout" || role === "reviewer"
    const daemonPid = this.runtime.daemonPid ?? 0
    const model = input.model?.trim() ?? ""
    const thinking = input.thinking?.trim() ?? ""
    const startedAt = new Date().toISOString()
    writeJobMeta(this.agentHome, {
      id: paths.id,
      task: prompt,
      cwd: isolation.cwd,
      model,
      thinking,
      startedAt,
      pid: daemonPid,
      focusId: input.focusId,
      backend: "inprocess",
      ...(role === undefined ? {} : { role }),
      ...(isolation.worktree === undefined ? {} : { worktree: isolation.worktree }),
      ...(isolation.branch === undefined ? {} : { branch: isolation.branch }),
      ...(isolation.root === undefined ? {} : { repoRoot: isolation.root }),
    })
    this.jobs.attachWorker(paths.id, this.handleFor(paths.id, daemonPid))
    const spec = this.startSpec(paths, input, prompt, isolation.cwd, readOnly, role, model, thinking)
    const started = await this.startDaemon(spec)
    if (!started.ok) {
      await this.jobs.settleWorker(paths.id, this.failureFrame(paths.id, started.error ?? "worker_start failed"), undefined)
      return { ok: false, error: started.error ?? "worker_start failed", jobId: paths.id }
    }
    return {
      ok: true,
      output: `in-process worker ${paths.id}${isolation.worktree === undefined ? "" : ` in ${isolation.worktree}`}`,
      jobId: paths.id,
      id: paths.id,
      state: "running",
    }
  }

  private startSpec(
    paths: ReturnType<typeof createJobPaths>,
    input: InProcessWorkerInput,
    prompt: string,
    cwd: string,
    readOnly: boolean,
    role: ReturnType<typeof workerRole>,
    model: string,
    thinking: string,
  ): FocusDaemonWorkerStartSpec {
    const append = rolePrompt(role, readOnly)
    return {
      jobId: paths.id,
      focusId: input.focusId,
      cwd,
      task: prompt,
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
      ...(spec.timeoutMs === undefined || spec.timeoutMs <= 0 ? {} : { timeoutMs: spec.timeoutMs }),
      ...(spec.idleTimeoutMs === undefined || spec.idleTimeoutMs <= 0 ? {} : { idleTimeoutMs: spec.idleTimeoutMs }),
      ...(append === undefined ? {} : { appendSystemPrompt: append }),
    }
    return await this.startDaemon(daemonSpec)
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
