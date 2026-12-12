import { readMeta, writeMeta } from "./db.ts"
import type { MemoryDb } from "./store-focus.ts"
import type { BlockedRef } from "./focus-types.ts"
import { jobAllowsResume } from "../jobs/resume-flag.ts"
import { isJobId, readJobMeta, resolveJobSession } from "../jobs/store.ts"
import { DEFAULT_MAX_ORPHAN_AUTO_RESUMES } from "../kernel/focus/ticket.ts"
import type { TicketExitFacts } from "../kernel/focus/ticket.ts"

const ORPHAN_RESUME_KEY_PREFIX = "orphanResume:"

function orphanResumeKey(focusId: string): string {
  return `${ORPHAN_RESUME_KEY_PREFIX}${focusId}`
}

export function orphanResumeCount(db: MemoryDb, focusId: string): number {
  const raw = readMeta(db, orphanResumeKey(focusId))
  const parsed = raw === undefined ? 0 : Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

export function noteOrphanResume(db: MemoryDb, focusId: string): number {
  const next = orphanResumeCount(db, focusId) + 1
  writeMeta(db, orphanResumeKey(focusId), String(next))
  return next
}

export function orphanSessionResumable(agentHome: string, jobId: string): boolean {
  if (!isJobId(jobId)) return false
  if (!jobAllowsResume(agentHome, jobId)) return false
  if (readJobMeta(agentHome, jobId)?.orphaned !== true) return false
  return resolveJobSession(agentHome, jobId) !== undefined
}

export interface OrphanResumeProbe {
  db: MemoryDb
  agentHome: string
  focusId: string
  jobId: string
  orphaned: boolean
}

export function orphanResumeFacts(input: OrphanResumeProbe): Pick<
  TicketExitFacts,
  "resumableSession" | "orphanResumes" | "maxOrphanResumes"
> {
  if (!input.orphaned) return {}
  return {
    resumableSession: orphanSessionResumable(input.agentHome, input.jobId),
    orphanResumes: orphanResumeCount(input.db, input.focusId),
    maxOrphanResumes: DEFAULT_MAX_ORPHAN_AUTO_RESUMES,
  }
}

export function withoutJobRef(refs: BlockedRef[], jobId: string): BlockedRef[] {
  return refs.filter((ref) => !(ref.kind === "job" && ref.id === jobId))
}
