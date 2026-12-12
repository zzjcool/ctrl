import type { DatabaseSync } from "node:sqlite"
import { DEFAULT_FOCUS_LEASE_MS } from "../kernel/focus/ticket.ts"
import { lastModifiedMs } from "../jobs/runner-support.ts"
import { elapsedMs, isJobActiveOnDisk, jobPaths, readJobMeta } from "../jobs/store.ts"
import { listFocus, renewFocusLease } from "../memory/focus.ts"
import { errorMessage } from "../shared/strings.ts"

export interface FocusLeaseRenewInput {
  db: DatabaseSync | undefined
  agentHome: string
  stallMs: number
  jobTimeoutMs: number
  now?: Date
  leaseMs?: number
  jobAlive?: (jobId: string) => boolean
  warn?: (line: string) => void
}

export function renewActiveFocusLeases(input: FocusLeaseRenewInput): string[] {
  const db = input.db
  if (db === undefined) return []
  const now = input.now ?? new Date()
  let items
  try {
    items = listFocus(db, { limit: "all", states: ["doing"] })
  } catch (error) {
    warn(input, `could not list the doing focus items for lease renewal: ${errorMessage(error)}`)
    return []
  }
  const renewed: string[] = []
  for (const item of items) {
    const jobId = item.leaseJobId
    if (jobId === undefined || jobId === "") continue
    try {
      if (!leaseHolderStillProducing(input, jobId, now)) continue
      renewFocusLease(db, item.id, jobId, input.leaseMs ?? DEFAULT_FOCUS_LEASE_MS, now)
      renewed.push(item.id)
    } catch (error) {
      warn(input, `could not renew the lease of focus ${item.id} on worker ${jobId}: ${errorMessage(error)}`)
    }
  }
  return renewed
}

export function leaseHolderStillProducing(
  input: FocusLeaseRenewInput,
  jobId: string,
  now: Date = input.now ?? new Date(),
): boolean {
  const alive = input.jobAlive?.(jobId) ?? isJobActiveOnDisk(input.agentHome, jobId)
  if (!alive) return false
  const meta = readJobMeta(input.agentHome, jobId)
  if (meta === undefined) return false
  if (input.jobTimeoutMs > 0 && elapsedMs(meta, now.getTime()) > input.jobTimeoutMs) return false
  if (input.stallMs <= 0) return true
  const lastWrite = lastModifiedMs(jobPaths(input.agentHome, jobId).logPath)
  if (lastWrite === undefined) return false
  return now.getTime() - lastWrite < input.stallMs
}

function warn(input: FocusLeaseRenewInput, line: string): void {
  input.warn?.(line)
}
