import { cleanMemoryOrigin } from "./memories.ts"
import { createRecallTool, executeRecall, RECALL_TOOL_DESCRIPTION, RECALL_TOOL_PARAMETERS, RECALL_TOOL_NAME } from "./recall.ts"
import { createSharedRememberTool, rememberSharedMemory } from "./remember-tool.ts"
import type { MemoryDb } from "./store-sqlite.ts"

export const SHARED_MEMORY_TOOL_NAMES = [RECALL_TOOL_NAME, "remember"] as const

export const SHARED_MEMORY_MAIN_ORIGIN = "main"

export const SHARED_MEMORY_ENV_DB = "CTRL_MEMORY_DB"

export const SHARED_MEMORY_ENV_ORIGIN = "CTRL_MEMORY_ORIGIN"

export function focusMemoryOrigin(focusId: string): string {
  return `focus:${focusId}`
}

export function workerMemoryOrigin(jobId: string): string {
  return `worker:${jobId}`
}

export function sharedMemoryOriginFor(actor: string): string | undefined {
  return cleanMemoryOrigin(actor)
}

export interface SharedMemoryEnvConfig {
  dbPath?: string
  origin?: string
}

export function readSharedMemoryEnv(env: Record<string, string | undefined> = process.env): SharedMemoryEnvConfig {
  const dbPath = typeof env[SHARED_MEMORY_ENV_DB] === "string" ? env[SHARED_MEMORY_ENV_DB].trim() : ""
  const origin = cleanMemoryOrigin(env[SHARED_MEMORY_ENV_ORIGIN])
  return {
    ...(dbPath === "" ? {} : { dbPath }),
    ...(origin === undefined ? {} : { origin }),
  }
}

export interface SharedMemoryToolOptions {
  db: MemoryDb | undefined
  origin?: string
  now?: () => Date
}

export function createSharedMemoryTools(opts: SharedMemoryToolOptions) {
  return [
    createRecallTool({ db: opts.db, ...(opts.now === undefined ? {} : { now: opts.now }) }),
    createSharedRememberTool(opts),
  ]
}

export async function recallSharedMemory(
  db: MemoryDb | undefined,
  args: Record<string, unknown>,
  opts: { now?: () => Date; onHits?: (ids: string[]) => void } = {},
) {
  return await executeRecall(db, args, opts)
}

export {
  createSharedRememberTool,
  parseRememberArgs,
  rememberSharedMemory,
  REMEMBER_TOOL_DESCRIPTION,
  REMEMBER_TOOL_NAME,
  REMEMBER_TOOL_PARAMETERS,
} from "./remember-tool.ts"
export type { SharedRememberInput, SharedRememberOptions, SharedRememberParse } from "./remember-tool.ts"
export { RECALL_TOOL_DESCRIPTION, RECALL_TOOL_PARAMETERS, RECALL_TOOL_NAME }
