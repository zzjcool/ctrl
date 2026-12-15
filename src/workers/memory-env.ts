import { memoryDbPath } from "../memory/db.ts"

export const SHARED_MEMORY_ENV_DB = "CTRL_MEMORY_DB"

export const SHARED_MEMORY_ENV_ORIGIN = "CTRL_MEMORY_ORIGIN"

export function workerMemoryOrigin(jobId: string): string {
  return `worker:${jobId}`
}

export function sharedMemoryEnvForWorker(
  agentHome: string,
  jobId: string,
  env: Record<string, string> = {},
): Record<string, string> {
  return {
    ...env,
    [SHARED_MEMORY_ENV_DB]: memoryDbPath(agentHome),
    [SHARED_MEMORY_ENV_ORIGIN]: workerMemoryOrigin(jobId),
  }
}
