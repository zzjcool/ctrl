import {
  executeRecall,
  RECALL_GREP_MAX_PATTERNS,
  RECALL_TOOL_DESCRIPTION,
  RECALL_TOOL_PARAMETERS,
  RECALL_TOOL_NAME,
} from "./recall.ts"
import type { MemoryDb } from "./store-sqlite.ts"

export const SHARED_MEMORY_ENV_DB = "CTRL_MEMORY_DB"

export function focusMemoryOrigin(focusId: string): string {
  return `focus:${focusId}`
}

export function workerMemoryOrigin(jobId: string): string {
  return `worker:${jobId}`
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
  parseRememberBatchArgs,
  rememberManySharedMemory,
  rememberSharedMemory,
  REMEMBER_BATCH_MAX,
  REMEMBER_TOOL_DESCRIPTION,
  REMEMBER_TOOL_NAME,
  REMEMBER_TOOL_PARAMETERS,
} from "./remember-tool.ts"
export type { SharedRememberBatchParse, SharedRememberInput } from "./remember-tool.ts"
export { RECALL_GREP_MAX_PATTERNS, RECALL_TOOL_DESCRIPTION, RECALL_TOOL_PARAMETERS, RECALL_TOOL_NAME }
