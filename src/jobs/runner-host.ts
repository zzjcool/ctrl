import type { SettledFrame, WorkerSpawnSpec } from "../ports/worker.ts"
import { sharedMemoryEnvForWorker } from "../workers/memory-env.ts"
import path from "node:path"
import { reattachHostedWorker } from "../workers/host-client.ts"
import type { HostedWorkerHandle } from "../workers/host-client.ts"
import { resolveHostSocketPath } from "../workers/host-protocol.ts"
import { errorMessage } from "../shared/strings.ts"
import { warnExit } from "./runner-support.ts"
import { isQueuedJob, jobPaths, listJobIds, normalizeJobUsage, readJobMeta } from "./store.ts"
import type { JobPaths, JobUsage } from "./store.ts"
import { HostedJob, V1Job, v1SubmitFrame, workerSpawnSpec } from "./v1-worker.ts"
import type { V1FrameOptions, V1WorkerFactory, V1WorkerJob } from "./v1-worker.ts"
import type { WorkerRole } from "./roles.ts"

export interface V1SpawnOptions {
  input: { id: string; task: string; cwd: string; sessionPath?: string; role?: WorkerRole }
  binary: string
  paths: JobPaths
  provider: string
  model?: string
  thinking?: string
  timeoutMs: number
  idleTimeoutMs: number
  factory?: V1WorkerFactory
  piAgentDir?: string
  useHost: boolean
  onSettled: (id: string, frame: SettledFrame, usage: JobUsage | undefined) => Promise<void>
}

export interface V1SpawnResult {
  job: V1WorkerJob
  pid: number
  hostPid?: number
  socketPath?: string
}

export function startV1Worker(options: V1SpawnOptions): V1SpawnResult {
  const frame: V1FrameOptions = {
    jobId: options.input.id,
    task: options.input.task,
    cwd: options.input.cwd,
    sessionDir: options.paths.piDir,
    ...(options.input.sessionPath === undefined ? {} : { sessionPath: options.input.sessionPath }),
    ...(options.input.role === undefined ? {} : { role: options.input.role }),
    provider: options.provider,
    model: options.model,
    thinking: options.thinking,
    timeoutMs: options.timeoutMs,
    idleTimeoutMs: options.idleTimeoutMs,
  }
  const baseSpec = workerSpawnSpec(
    v1SubmitFrame(frame),
    options.binary,
    options.piAgentDir === undefined ? {} : { agentDir: options.piAgentDir },
  )
  const agentHome = path.dirname(path.dirname(options.paths.dir))
  const spec: WorkerSpawnSpec = {
    ...baseSpec,
    env: sharedMemoryEnvForWorker(agentHome, options.input.id, baseSpec.env ?? {}),
  }
  const fill = { ...frame, piBin: options.binary, spec, logPath: options.paths.logPath }
  if (options.useHost) {
    const hosted = HostedJob.start({
      ...fill,
      jobDir: options.paths.dir,
      onSettled: (settled, usage) => options.onSettled(options.input.id, settled, usage),
    })
    return { job: hosted, pid: hosted.hostPid, hostPid: hosted.hostPid, socketPath: hosted.socketPath }
  }
  const create = options.factory
  if (create === undefined) throw new Error("no worker factory is configured")
  const worker = V1Job.start({
    ...fill,
    create,
    onSettled: (settled, usage) => options.onSettled(options.input.id, settled, usage),
  })
  return { job: worker, pid: worker.pid ?? 0 }
}

export interface ReattachHostsOptions {
  agentHome: string
  skip: (jobId: string) => boolean
  onAttached: (jobId: string, handle: HostedWorkerHandle) => void
  onSettled: (jobId: string, frame: SettledFrame, usage: JobUsage | undefined) => Promise<void>
  warn?: (message: string) => void
}

export interface ReattachResult {
  attached: string[]
  settled: string[]
}

export async function reattachHostedJobs(options: ReattachHostsOptions): Promise<ReattachResult> {
  const attached: string[] = []
  const settled: string[] = []
  for (const id of listJobIds(options.agentHome)) {
    if (options.skip(id)) continue
    const meta = readJobMeta(options.agentHome, id)
    if (meta === undefined) continue
    if (typeof meta.exitedAt === "string" && meta.exitedAt !== "") continue
    if (isQueuedJob(meta)) continue
    const hostPid = meta.hostPid
    if (hostPid === undefined) continue
    const paths = jobPaths(options.agentHome, id)
    try {
      const socketPath = meta.socketPath ?? resolveHostSocketPath(paths.dir)
      const outcome = await reattachOne(options, id, hostPid, socketPath, paths.settledPath)
      if (outcome === "attached") attached.push(id)
      if (outcome === "settled") settled.push(id)
    } catch (error) {
      warn(options, `could not reattach the worker host of job ${id}: ${errorMessage(error)}`)
    }
  }
  return { attached, settled }
}

async function reattachOne(
  options: ReattachHostsOptions,
  id: string,
  hostPid: number,
  socketPath: string,
  settledPath: string,
): Promise<"attached" | "settled" | undefined> {
  const pending: Array<Promise<void>> = []
  const result = await reattachHostedWorker({
    jobId: id,
    hostPid,
    socketPath,
    settledPath,
    onSettled: (frame, usage) => {
      pending.push(options.onSettled(id, frame, normalizeJobUsage(usage)))
    },
  })
  if (result.status === "attached") {
    options.onAttached(id, result.handle)
    return "attached"
  }
  if (result.status !== "settled") return undefined
  await Promise.all(pending.map((item) => item.catch((error: unknown) => warnExit(error))))
  return "settled"
}

export function detachAllJobs(jobs: Iterable<V1WorkerJob>): void {
  for (const job of jobs) job.detach()
}

function warn(options: ReattachHostsOptions, message: string): void {
  const sink = options.warn
  if (sink === undefined) {
    process.stderr.write(`ctrl: ${message}\n`)
    return
  }
  sink(message)
}
