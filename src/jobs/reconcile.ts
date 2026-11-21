import { isProcessAlive, listJobIds, readJobMeta, updateJobMeta } from "./store.ts"

export const ORPHAN_REASON = "server restarted while the job was running"

export interface ReconcileOptions {
  agentHome: string

  livePids?: () => Set<number>

  warn?: (message: string) => void

  dryRun?: boolean
}

interface OrphanCandidate {
  id: string
  pid: number
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function defaultWarn(message: string): void {
  process.stderr.write(`ctrl: ${message}\n`)
}

function livePidSet(livePids: (() => Set<number>) | undefined, warn: (message: string) => void): Set<number> {
  if (livePids === undefined) return new Set()
  try {
    return livePids()
  } catch (error) {
    warn(`could not read the live job pids: ${errorMessage(error)}`)
    return new Set()
  }
}

function orphanCandidates(agentHome: string, live: Set<number>): OrphanCandidate[] {
  const candidates: OrphanCandidate[] = []
  for (const id of listJobIds(agentHome)) {
    const meta = readJobMeta(agentHome, id)
    if (meta === undefined) continue
    if (typeof meta.exitedAt === "string" && meta.exitedAt !== "") continue
    if (meta.orphaned === true) continue
    if (isProcessAlive(meta.pid)) continue
    if (live.has(meta.pid)) continue
    candidates.push({ id, pid: meta.pid })
  }
  return candidates
}

export function reconcileOrphanedJobs(opts: ReconcileOptions): string[] {
  const warn = opts.warn ?? defaultWarn
  const live = livePidSet(opts.livePids, warn)
  const marked: string[] = []
  for (const candidate of orphanCandidates(opts.agentHome, live)) {
    warn(`job ${candidate.id} pid=${candidate.pid} was left running by a restart; ${
      opts.dryRun === true ? "would be marked orphaned (dry run)" : "marked orphaned"
    }`)
    if (opts.dryRun === true) {
      marked.push(candidate.id)
      continue
    }
    try {
      const updated = updateJobMeta(opts.agentHome, candidate.id, {
        exitedAt: new Date().toISOString(),
        code: null,
        signal: null,
        orphaned: true,
        orphanReason: ORPHAN_REASON,
      })
      if (updated === undefined) {
        warn(`could not read job ${candidate.id} back after marking it orphaned`)
        continue
      }
      marked.push(candidate.id)
    } catch (error) {
      warn(`could not mark job ${candidate.id} as orphaned: ${errorMessage(error)}`)
    }
  }
  return marked
}
