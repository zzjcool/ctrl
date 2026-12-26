import type { WorkerCommandAck, WorkerSteerInput } from "../ports/worker.ts"

export interface JobWorkerHandle {
  readonly pid: number | undefined
  readonly steerable: boolean
  steer(input: WorkerSteerInput): Promise<WorkerCommandAck>
  abort(input?: { clearQueue?: boolean }): Promise<WorkerCommandAck>
  cancel(reason: string): void
  close(): void
  detach(): void
}

export interface JobWorkerStartSpec {
  jobId: string
  focusId?: string
  task: string
  cwd: string
  readOnly: boolean
  role?: string
  model?: string
  thinking?: string
  sessionDir: string
  sessionPath?: string
  logPath: string
  timeoutMs?: number
  idleTimeoutMs?: number
  appendSystemPrompt?: string
  memoryDbPath?: string
  machineId?: string
  machineName?: string
  roleId?: string
  ctrlRoot?: string
}

export interface JobWorkerLauncher {
  handle(jobId: string, daemonPid?: number): JobWorkerHandle
  start(spec: JobWorkerStartSpec): Promise<{ ok: boolean; error?: string }>
}
