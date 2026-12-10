export const DEFAULT_MAX_WORKERS = 3

export const DEFAULT_MAX_QUEUED_JOBS = 8

export const DEFAULT_JOB_TIMEOUT_MINUTES = 30

export const DEFAULT_STALL_MINUTES = 8

export const STALL_GRACE_MS = 120_000

export const DEFAULT_LIST_LIMIT = 20

export const MAX_LIST_LIMIT = 200

export const WORKER_PROTOCOL_SETTING = "workerProtocol"

export const WORKER_PROTOCOL_ENV = "CTRL_WORKER_PROTOCOL"

export const WORKER_PROTOCOLS = ["pi-json", "v1"] as const

export type WorkerProtocol = (typeof WORKER_PROTOCOLS)[number]

export const DEFAULT_WORKER_PROTOCOL: WorkerProtocol = "pi-json"

export function isWorkerProtocol(value: unknown): value is WorkerProtocol {
  return typeof value === "string" && (WORKER_PROTOCOLS as readonly string[]).includes(value)
}
