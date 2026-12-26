import { realpathSync, statSync } from "node:fs"
import { rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { listJobs } from "../jobs/store.ts"
import type { JobView } from "../jobs/store.ts"
import { readMeta, writeMeta } from "../memory/db.ts"
import { getFocus } from "../memory/focus.ts"
import { listPendingEdits } from "../memory/pending-edits.ts"
import {
  errorMessage,
  gitAddAll,
  gitBranch,
  gitBranchExists,
  gitCommit,
  gitDeleteBranch,
  gitIsAncestor,
  gitStatusPorcelain,
  gitWorktreeList,
  gitWorktreePrune,
  gitWorktreeRemove,
  runCommand,
} from "../selfedit/git.ts"
import type { WorktreeEntry } from "../selfedit/git.ts"
import { containedStrict, sameDirectory } from "../util/path.ts"
import { clip } from "../shared/strings.ts"
import { resolveTmpDir } from "../shared/data-dirs.ts"
import { cwdHeldByProcess, hasGitMetadata, ignoredLeftovers, isWarmFocusSlot, pidAlive, stumpEntries, stumpEntryAllowed, unsettledFocusCwds } from "./worktree-gc-guards.ts"

const WORKTREE_GC_LAST_AT = "worktree_gc_last_at"

const WORKTREE_GC_LAST = "worktree_gc_last"

export const WORKTREE_GC_INTERVAL_MS = 5 * 60_000

const WORKTREE_GC_ROOTS: readonly string[] = ["/tmp", "/private/tmp"]

const WORKTREE_GC_PS_TIMEOUT_MS = 15_000

export const DEFAULT_WORKTREE_GC_GRACE_MS = 10 * 60_000

export const WORKTREE_RECYCLE_GRACE_MS = 15 * 60_000

export const WORKTREE_RECYCLE_FAST_GRACE_MS = 2 * 60_000

const WORKTREE_GC_AGENT_SUBDIRS: readonly string[] = ["worktrees", "delegate"]


export interface WorktreeGcSkip {
  path: string
  branch?: string
  jobId?: string
  reason: string
}

interface WorktreeGcRemoval {
  path: string
  branch?: string
  jobId?: string
  action: "reclaimed" | "recycled" | "stump"
  preserved?: boolean
}

interface WorktreeGcAudit {
  at: string
  removals: WorktreeGcRemoval[]
  skipped: WorktreeGcSkip[]
}

interface WorktreeGcSweep {
  reclaimed: string[]
  deleted: string[]
  skipped: WorktreeGcSkip[]
  removals: WorktreeGcRemoval[]
}

interface WorktreeRecycleInput {
  repoRoot: string
  roots: readonly string[]
  jobs: readonly JobView[]
  baseBranch: string
  protectedBranches?: Iterable<string>
  busyDirs?: Iterable<string>
  now: Date
  graceMs?: number
  warn?: (message: string) => void
}

interface WorktreeRecycle {
  recycled: string[]
  preserved: string[]
  deleted: string[]
  skipped: WorktreeGcSkip[]
  stumps: string[]
  removals: WorktreeGcRemoval[]
}

interface WorktreeSweepInput {
  repoRoot: string
  baseBranch: string
  roots: readonly string[]
  protectedBranches?: Iterable<string>
  busyDirs?: Iterable<string>
  graceMs?: number
  now?: Date
  warn?: (message: string) => void
}

type ScheduledWorktreeGcReason = "swept" | "throttled" | "in-flight" | "overlapping" | "failed"

interface ScheduledWorktreeGcResult {
  ran: boolean
  reason: ScheduledWorktreeGcReason
  reclaimed: string[]
  deleted: string[]
  skipped: WorktreeGcSkip[]
  recycled: string[]
  preserved: string[]
  stumps: string[]
  removals: WorktreeGcRemoval[]
  audit: WorktreeGcAudit
}

interface ScheduledWorktreeGcInput {
  db: DatabaseSync
  agentHome: string
  repoRoot: string
  baseBranch: string
  now?: Date
  graceMs?: number
  warn?: (message: string) => void
}

interface FocusGuard {
  focusIds: Set<string>
  jobIds: Set<string>
}

export function agentScratchRoots(agentHome: string): string[] {
  return WORKTREE_GC_AGENT_SUBDIRS.map((subdir) => join(agentHome, subdir))
}

export function worktreeGcRoots(agentHome: string | undefined): string[] {
  const roots: string[] = [...WORKTREE_GC_ROOTS]
  const configuredTmp = resolveTmpDir()
  if (!roots.includes(configuredTmp)) roots.push(configuredTmp)
  if (agentHome === undefined) return roots
  for (const subdir of WORKTREE_GC_AGENT_SUBDIRS) roots.push(join(agentHome, subdir))
  return roots
}

export function runningJobWorktrees(
  agentHome: string | undefined,
  now: Date,
  warn: (message: string) => void,
  db?: DatabaseSync,
): string[] {
  if (agentHome === undefined) return []
  const jobs = readJobs(agentHome, now, warn)
  if (jobs === undefined) return []
  const dirs: string[] = []
  for (const job of jobs) {
    if (job.state === "running" || job.state === "queued") pushDir(dirs, job.worktree)
  }
  if (db === undefined) return dirs
  const guard = unsettledFocusGuard(db, warn)
  if (guard === undefined) return dirs
  for (const job of focusProtectedJobs(jobs, guard)) pushDir(dirs, job.worktree)
  for (const cwd of unsettledFocusCwds(db, warn)) pushDir(dirs, cwd)
  return dirs
}

function pushDir(dirs: string[], dir: string | undefined): void {
  if (dir !== undefined && !dirs.includes(dir)) dirs.push(dir)
}

function unsettledFocusGuard(db: DatabaseSync, warn: (message: string) => void): FocusGuard | undefined {
  try {
    const rows = db
      .prepare("SELECT id, lease_job_id FROM focus WHERE state IS NULL OR state NOT IN ('done', 'dropped')")
      .all() as Array<Record<string, unknown>>
    const guard: FocusGuard = { focusIds: new Set<string>(), jobIds: new Set<string>() }
    for (const row of rows) {
      if (typeof row.id === "string" && row.id !== "") guard.focusIds.add(row.id)
      if (typeof row.lease_job_id === "string" && row.lease_job_id !== "") guard.jobIds.add(row.lease_job_id)
    }
    return guard
  } catch (error) {
    warn(`worktree gc could not read the unsettled focus leases: ${errorMessage(error)}`)
    return undefined
  }
}

function focusProtectedJobs(jobs: readonly JobView[], guard: FocusGuard): JobView[] {
  return jobs.filter(
    (job) => guard.jobIds.has(job.id) || (job.focusId !== undefined && guard.focusIds.has(job.focusId)),
  )
}

function readJobs(agentHome: string, now: Date, warn: (message: string) => void): JobView[] | undefined {
  try {
    return listJobs(agentHome, { limit: 0, now: now.getTime() })
  } catch (error) {
    warn(`worktree gc could not read the jobs: ${errorMessage(error)}`)
    return undefined
  }
}

function worktreeGcDue(db: DatabaseSync, now: Date): boolean {
  const lastAt = readMeta(db, WORKTREE_GC_LAST_AT)
  if (lastAt === undefined) return true
  const at = Date.parse(lastAt)
  if (!Number.isFinite(at)) return true
  return now.getTime() - at >= WORKTREE_GC_INTERVAL_MS
}

let sweeping = false

function idleSweep(reason: ScheduledWorktreeGcReason, now: Date): ScheduledWorktreeGcResult {
  return {
    ran: false,
    reason,
    reclaimed: [],
    deleted: [],
    skipped: [],
    recycled: [],
    preserved: [],
    stumps: [],
    removals: [],
    audit: { at: now.toISOString(), removals: [], skipped: [] },
  }
}

export async function runScheduledWorktreeGc(input: ScheduledWorktreeGcInput): Promise<ScheduledWorktreeGcResult> {
  const warn = input.warn ?? ((message: string) => process.stderr.write(`ctrl: ${message}\n`))
  const idle = (reason: ScheduledWorktreeGcReason): ScheduledWorktreeGcResult =>
    idleSweep(reason, input.now ?? new Date())
  if (sweeping) return idle("overlapping")
  sweeping = true
  try {
    const now = input.now ?? new Date()
    const jobs = readJobs(input.agentHome, now, warn)
    if (jobs === undefined) return idle("in-flight")
    if (!worktreeGcDue(input.db, now)) return idle("throttled")
    const proposalBranches = openProposalBranches(input.db, warn)
    if (proposalBranches === undefined) {
      warn("worktree gc skipped this round: the open proposal branches could not be read, so a branch could be deleted blind")
      return idle("failed")
    }
    const guard = unsettledFocusGuard(input.db, warn)
    if (guard === undefined) {
      warn("worktree gc skipped this round: the unsettled focus leases could not be read, so a live worktree could be deleted blind")
      return idle("failed")
    }
    writeMeta(input.db, WORKTREE_GC_LAST_AT, now.toISOString())
    const busyDirs = new Set<string>()
    for (const job of jobs) {
      if (job.state !== "running" && job.state !== "queued") continue
      if (job.worktree !== undefined) busyDirs.add(job.worktree)
      if (job.cwd !== undefined) busyDirs.add(job.cwd)
    }
    for (const job of focusProtectedJobs(jobs, guard)) {
      if (job.worktree !== undefined) busyDirs.add(job.worktree)
      if (job.cwd !== undefined) busyDirs.add(job.cwd)
    }
    for (const cwd of unsettledFocusCwds(input.db, warn)) busyDirs.add(cwd)
    const protectedBranches = new Set<string>(proposalBranches)
    for (const row of listPendingEdits(input.db)) {
      protectedBranches.add(row.branch)
      if (row.worktree !== undefined) busyDirs.add(row.worktree)
    }
    const swept = await sweepWorktrees({
      repoRoot: input.repoRoot,
      baseBranch: input.baseBranch,
      roots: worktreeGcRoots(input.agentHome),
      protectedBranches,
      busyDirs,
      now,
      ...(input.graceMs === undefined ? {} : { graceMs: input.graceMs }),
      warn,
    })
    const recycled = (await recyclePhase(input, jobs, protectedBranches, busyDirs, now, warn)) ?? emptyRecycle()
    const audit = mergeAudit(jobs, swept, recycled, now)
    writeWorktreeGcAudit(input.db, audit)
    return {
      ran: true,
      reason: "swept",
      ...swept,
      recycled: recycled.recycled,
      preserved: recycled.preserved,
      stumps: recycled.stumps,
      removals: audit.removals,
      audit,
    }
  } catch (error) {
    warn(`worktree gc failed: ${errorMessage(error)}`)
    return idle("failed")
  } finally {
    sweeping = false
  }
}

function emptyRecycle(): WorktreeRecycle {
  return { recycled: [], preserved: [], deleted: [], skipped: [], stumps: [], removals: [] }
}

async function recyclePhase(
  input: ScheduledWorktreeGcInput,
  jobs: readonly JobView[],
  protectedBranches: Set<string>,
  busyDirs: Set<string>,
  now: Date,
  warn: (message: string) => void,
): Promise<WorktreeRecycle | undefined> {
  const liveBranches = liveFocusBranches(input.db, jobs, warn)
  if (liveBranches === undefined) return undefined
  return await recycleSettledWorktrees({
    repoRoot: input.repoRoot,
    roots: agentScratchRoots(input.agentHome),
    jobs,
    baseBranch: input.baseBranch,
    protectedBranches: new Set([...protectedBranches, ...liveBranches]),
    busyDirs,
    now,
    warn,
  })
}

function mergeAudit(
  jobs: readonly JobView[],
  swept: WorktreeGcSweep,
  recycled: WorktreeRecycle,
  now: Date,
): WorktreeGcAudit {
  const withJob = <T extends { path: string; branch?: string; jobId?: string }>(entry: T): T =>
    entry.jobId === undefined ? { ...entry, ...jobOfRemoval(jobs, entry) } : entry
  return {
    at: now.toISOString(),
    removals: [...swept.removals, ...recycled.removals].map(withJob),
    skipped: [...swept.skipped, ...recycled.skipped].map(withJob),
  }
}

export async function sweepWorktrees(input: WorktreeSweepInput): Promise<WorktreeGcSweep> {
  const warn = input.warn ?? (() => {})
  const result: WorktreeGcSweep = { reclaimed: [], deleted: [], skipped: [], removals: [] }
  const entries = await gitWorktreeList(input.repoRoot)
  if (entries === undefined) {
    warn("worktree gc could not list the registered worktrees")
    return result
  }
  const candidates = entries.filter((entry) => !entry.bare && !sameDirectory(entry.path, input.repoRoot))
  if (candidates.length === 0) return result
  const found = realDirectory(input.repoRoot)
  const current = await gitBranch(input.repoRoot)
  const roots: string[] = []
  for (const root of input.roots) {
    const real = realDirectory(root)
    if (real !== undefined && !roots.includes(real)) roots.push(real)
  }
  const protectedBranches = new Set(input.protectedBranches ?? [])
  const busyDirs = new Set(input.busyDirs ?? [])
  const busy = [...busyDirs].map((dir) => realDirectory(dir) ?? dir)
  const listed = await processCommands(input.repoRoot)
  const scope: CandidateScope = {
    found,
    roots,
    current,
    protectedBranches,
    busy,
    now: (input.now ?? new Date()).getTime(),
    graceMs: Math.max(0, Math.trunc(input.graceMs ?? DEFAULT_WORKTREE_GC_GRACE_MS)),
  }
  for (const entry of candidates) {
    const skip = (reason: string): void => {
      result.skipped.push({ path: entry.path, ...(entry.branch !== undefined ? { branch: entry.branch } : {}), reason })
    }
    const real = realDirectory(entry.path)
    if (real === undefined) {
      skip("missing")
      continue
    }
    const early = scopeSkip(entry, real, scope)
    if (early !== undefined) {
      skip(early)
      continue
    }
    const blocked = await contentSkip(real, entry, listed, input.repoRoot, input.baseBranch)
    if (blocked !== undefined) {
      skip(blocked)
      continue
    }
    if (tooYoung(real, scope.now, scope.graceMs)) {
      skip("too-young")
      continue
    }
    const removed = await gitWorktreeRemove(input.repoRoot, real, { force: false })
    if (!removed.ok) {
      const why = clip(removed.stderr)
      warn(`worktree gc left ${real} in place: ${why === "" ? "git refused to remove the worktree" : why}`)
      skip("remove-refused")
      continue
    }
    result.reclaimed.push(real)
    result.removals.push({
      path: real,
      ...(entry.branch === undefined ? {} : { branch: entry.branch }),
      action: "reclaimed",
    })
    if (entry.branch === undefined) continue
    if (!(await gitBranchExists(input.repoRoot, entry.branch))) continue
    const deleted = await gitDeleteBranch(input.repoRoot, entry.branch)
    if (deleted.ok) result.deleted.push(entry.branch)
    else warn(`worktree gc could not delete ${entry.branch}: ${clip(deleted.stderr)}`)
  }
  reportWorktreeGc(result, warn)
  return result
}

interface RecycleScope {
  input: WorktreeRecycleInput
  result: WorktreeRecycle
  registered: Map<string, WorktreeEntry>
  roots: string[]
  protectedBranches: Set<string>
  busy: string[]
  current: string | undefined
  grace: number
  seen: Set<string>
  listed: readonly string[] | undefined
  warn: (message: string) => void
}

export async function recycleSettledWorktrees(input: WorktreeRecycleInput): Promise<WorktreeRecycle> {
  const warn = input.warn ?? (() => {})
  const result: WorktreeRecycle = { recycled: [], preserved: [], deleted: [], skipped: [], stumps: [], removals: [] }
  const roots: string[] = []
  for (const root of input.roots) {
    const real = realDirectory(root)
    if (real !== undefined && !roots.includes(real)) roots.push(real)
  }
  if (roots.length === 0) return result
  const entries = await gitWorktreeList(input.repoRoot)
  if (entries === undefined) {
    warn("worktree gc could not list the registered worktrees to recycle the settled ones")
    return result
  }
  const registered = new Map<string, WorktreeEntry>()
  for (const entry of entries) {
    const real = realDirectory(entry.path)
    if (real !== undefined) registered.set(real, entry)
  }
  const scope: RecycleScope = {
    input,
    result,
    registered,
    roots,
    protectedBranches: new Set(input.protectedBranches ?? []),
    busy: [...new Set(input.busyDirs ?? [])].map((dir) => realDirectory(dir) ?? dir),
    current: await gitBranch(input.repoRoot),
    grace: Math.max(0, input.graceMs ?? WORKTREE_RECYCLE_GRACE_MS),
    seen: new Set<string>(),
    listed: await processCommands(input.repoRoot),
    warn,
  }
  for (const job of input.jobs) await recycleCheckout(scope, job)
  reportWorktreeRecycle(result, warn)
  return result
}

async function recycleCheckout(scope: RecycleScope, job: JobView): Promise<void> {
  if (job.state === "running" || job.state === "queued") return
  const recorded = job.worktree
  if (recorded === undefined || recorded === "") return
  const real = realDirectory(recorded)
  if (real === undefined || scope.seen.has(real)) return
  scope.seen.add(real)
  if (!scope.roots.some((root) => containedStrict(root, real))) return
  const entry = scope.registered.get(real)
  const branch = entry?.branch?.replace(/^refs\/heads\//, "")
  const skip = (reason: string): void => {
    scope.result.skipped.push({ path: real, ...(branch === undefined ? {} : { branch }), jobId: job.id, reason })
  }
  const repoRoot = realDirectory(scope.input.repoRoot)
  if (real === repoRoot || (repoRoot !== undefined && containedStrict(real, repoRoot))) return skip("contains-repo")
  if (entry?.locked !== undefined) return skip("locked")
  if (!hasGitMetadata(real)) return await recycleStump(scope, job, real, skip)
  if (entry === undefined) return skip("unregistered")
  if (branch === undefined) return skip("detached")
  if (branch === scope.current) return skip("current")
  if (scope.protectedBranches.has(branch)) return skip("protected")
  if (scope.busy.some((dir) => sameDirectory(dir, real))) return skip("in-flight")
  if (cwdHeldByProcess(real)) return skip("cwd-held")
  if (scope.listed === undefined) return skip("busy-unknown")
  if (pathInCommands(real, recorded, scope.listed)) return skip("busy")
  const status = await gitStatusPorcelain(real)
  if (!status.ok) return skip("status-failed")
  const dirty = status.stdout.trim() !== ""
  const ignored = await ignoredLeftovers(real)
  if (ignored === undefined) return skip("status-failed")
  if (ignored.length > 0) {
    scope.warn(`worktree gc left ${real} (job ${job.id}) in place: ignored leftovers ${clip(ignored.join(", "), 200)}`)
    return skip("ignored-leftovers")
  }
  if (!settledLongEnough(job, scope.input.now, settledGrace(job, scope.grace, !dirty))) return skip("fresh")
  if (dirty) {
    if (!(await preserveLeftovers(real, job.id))) return skip("preserve-failed")
    scope.result.preserved.push(real)
  }
  scope.warn(`worktree gc recycling the checkout of job ${job.id} at ${real} (branch ${branch})`)
  const removed = await gitWorktreeRemove(scope.input.repoRoot, real, { force: false })
  if (!removed.ok) {
    const why = clip(removed.stderr)
    scope.warn(`worktree gc left ${real} in place: ${why === "" ? "git refused to remove the worktree" : why}`)
    return skip("remove-refused")
  }
  scope.result.recycled.push(real)
  scope.result.removals.push({ path: real, branch, jobId: job.id, action: "recycled", preserved: dirty })
  await deleteMergedBranch(scope, branch)
  const kept = (await gitBranchExists(scope.input.repoRoot, branch)) ? "kept" : "deleted"
  scope.warn(`worktree gc recycled the checkout of job ${job.id} at ${real}; branch ${branch} ${kept}`)
}

async function recycleStump(
  scope: RecycleScope,
  job: JobView,
  real: string,
  skip: (reason: string) => void,
): Promise<void> {
  if (job.branch === undefined || job.repoRoot === undefined) return skip("unowned")
  if (scope.busy.some((dir) => sameDirectory(dir, real))) return skip("in-flight")
  if (cwdHeldByProcess(real)) return skip("cwd-held")
  if (scope.listed === undefined) return skip("busy-unknown")
  if (pathInCommands(real, undefined, scope.listed)) return skip("busy")
  const entries = stumpEntries(real)
  if (entries === undefined) return skip("unreadable")
  if (!entries.every(stumpEntryAllowed)) return skip("stump-content")
  if (!settledLongEnough(job, scope.input.now, settledGrace(job, scope.grace, true))) return skip("fresh")
  scope.warn(`worktree gc removing the leftover directory of job ${job.id} at ${real} (no git metadata left)`)
  try {
    await rm(real, { recursive: true, force: true })
  } catch (error) {
    scope.warn(`worktree gc could not remove the leftover directory ${real}: ${errorMessage(error)}`)
    return skip("remove-refused")
  }
  scope.result.stumps.push(real)
  scope.result.removals.push({ path: real, ...(job.branch === undefined ? {} : { branch: job.branch }), jobId: job.id, action: "stump" })
  await gitWorktreePrune(scope.input.repoRoot)
  scope.warn(`worktree gc removed the leftover directory of job ${job.id} at ${real}`)
}

async function deleteMergedBranch(scope: RecycleScope, branch: string): Promise<void> {
  const repoRoot = scope.input.repoRoot
  if (!(await gitBranchExists(repoRoot, branch))) return
  if (!(await gitIsAncestor(repoRoot, branch, scope.input.baseBranch))) return
  const deleted = await gitDeleteBranch(repoRoot, branch)
  if (deleted.ok) scope.result.deleted.push(branch)
  else scope.warn(`worktree gc could not delete ${branch}: ${clip(deleted.stderr)}`)
}

function liveFocusBranches(
  db: DatabaseSync,
  jobs: readonly JobView[],
  warn: (message: string) => void,
): Set<string> | undefined {
  const branches = new Set<string>()
  const states = new Map<string, string | undefined>()
  try {
    for (const job of jobs) {
      if (job.focusId === undefined || job.branch === undefined) continue
      if (!states.has(job.focusId)) states.set(job.focusId, getFocus(db, job.focusId)?.state)
      const state = states.get(job.focusId)
      if (state === undefined) continue
      if (state === "done" || state === "dropped") continue
      branches.add(job.branch)
    }
  } catch (error) {
    warn(`worktree gc could not read the focus of the settled jobs: ${errorMessage(error)}`)
    return undefined
  }
  return branches
}

function settledLongEnough(job: JobView, now: Date, graceMs: number): boolean {
  const stamp = job.exitedAt ?? job.settledAt
  if (stamp === undefined) return false
  const at = Date.parse(stamp)
  if (!Number.isFinite(at)) return false
  return now.getTime() - at >= graceMs
}

function settledGrace(job: JobView, graceMs: number, clean: boolean): number {
  if (!clean || graceMs <= WORKTREE_RECYCLE_FAST_GRACE_MS) return graceMs
  return pidAlive(job.pid) ? graceMs : WORKTREE_RECYCLE_FAST_GRACE_MS
}

async function preserveLeftovers(dir: string, jobId: string): Promise<boolean> {
  const added = await gitAddAll(dir)
  if (!added.ok) return false
  const committed = await gitCommit(dir, `wip: preserve leftover worktree ${jobId} before reclamation`)
  return committed.ok
}

function reportWorktreeRecycle(result: WorktreeRecycle, warn: (message: string) => void): void {
  if (result.recycled.length === 0 && result.stumps.length === 0 && result.skipped.length === 0) return
  const reasons = new Map<string, number>()
  for (const entry of result.skipped) reasons.set(entry.reason, (reasons.get(entry.reason) ?? 0) + 1)
  const skipped = [...reasons].map(([reason, count]) => `${reason} ${count}`).join(", ")
  const preserved = result.preserved.length === 0 ? "" : `, preserved ${result.preserved.length} as wip commits`
  const stumps = result.stumps.length === 0 ? "" : `, removed ${result.stumps.length} leftover director${result.stumps.length === 1 ? "y" : "ies"}`
  const noun = result.recycled.length === 1 ? "checkout" : "checkouts"
  const tail = skipped === "" ? "" : ` (${skipped})`
  warn(`worktree gc recycled ${result.recycled.length} settled ${noun}${stumps}${preserved}, skipped ${result.skipped.length}${tail}`)
}

function writeWorktreeGcAudit(db: DatabaseSync, audit: WorktreeGcAudit): void {
  const capped: WorktreeGcAudit = {
    at: audit.at,
    removals: audit.removals.slice(0, 200),
    skipped: audit.skipped.slice(0, 200),
  }
  try {
    writeMeta(db, WORKTREE_GC_LAST, JSON.stringify(capped))
  } catch {}
}

export function readWorktreeGcAudit(db: DatabaseSync): WorktreeGcAudit | undefined {
  const raw = readMeta(db, WORKTREE_GC_LAST)
  if (raw === undefined) return undefined
  try {
    const parsed = JSON.parse(raw) as WorktreeGcAudit
    if (typeof parsed.at !== "string") return undefined
    return {
      at: parsed.at,
      removals: Array.isArray(parsed.removals) ? parsed.removals : [],
      skipped: Array.isArray(parsed.skipped) ? parsed.skipped : [],
    }
  } catch {
    return undefined
  }
}

function jobOfRemoval(
  jobs: readonly JobView[],
  entry: { path: string; branch?: string },
): { jobId?: string } {
  const real = realDirectory(entry.path) ?? entry.path
  for (const job of jobs) {
    if (entry.branch !== undefined && job.branch === entry.branch) return { jobId: job.id }
    if (job.worktree !== undefined && (realDirectory(job.worktree) ?? job.worktree) === real) return { jobId: job.id }
  }
  return {}
}

function openProposalBranches(db: DatabaseSync, warn: (message: string) => void): string[] | undefined {
  try {
    const rows = db
      .prepare("SELECT branch FROM proposals WHERE status IN ('open', 'failed')")
      .all() as Array<Record<string, unknown>>
    const branches: string[] = []
    for (const row of rows) {
      if (typeof row.branch === "string" && row.branch !== "") branches.push(row.branch)
    }
    return branches
  } catch (error) {
    warn(`worktree gc could not read the open proposals: ${errorMessage(error)}`)
    return undefined
  }
}

interface CandidateScope {
  found: string | undefined
  roots: readonly string[]
  current: string | undefined
  protectedBranches: Set<string>
  busy: readonly string[]
  now: number
  graceMs: number
}

function scopeSkip(entry: WorktreeEntry, real: string, scope: CandidateScope): string | undefined {
  if (scope.found !== undefined && real === scope.found) return "main"
  if (scope.found !== undefined && containedStrict(scope.found, real)) return "inside-repo"
  if (!scope.roots.some((root) => containedStrict(root, real)) && !besideCheckout(scope.found, real)) return "outside"
  if (entry.locked !== undefined) return "locked"
  if (entry.branch !== undefined && entry.branch === scope.current) return "current"
  if (entry.branch !== undefined && scope.protectedBranches.has(entry.branch)) return "protected"
  if (scope.busy.some((dir) => sameDirectory(dir, real))) return "in-flight"
  if (isWarmFocusSlot(real, scope.roots)) return "focus-slot"
  return undefined
}

async function contentSkip(
  real: string,
  entry: WorktreeEntry,
  listed: readonly string[] | undefined,
  repoRoot: string,
  baseBranch: string,
): Promise<string | undefined> {
  const status = await gitStatusPorcelain(real)
  if (!status.ok) return "status-failed"
  if (status.stdout.trim() !== "") return "dirty"
  const ignored = await ignoredLeftovers(real)
  if (ignored === undefined) return "status-failed"
  if (ignored.length > 0) return "ignored-leftovers"
  if (listed === undefined) return "busy-unknown"
  if (pathInCommands(real, entry.path, listed) || cwdInside(real)) return "busy"
  if (cwdHeldByProcess(real)) return "cwd-held"
  if ((await worktreeMerged(repoRoot, baseBranch, entry)) !== true) return "unmerged"
  return undefined
}

function tooYoung(real: string, now: number, graceMs: number): boolean {
  if (graceMs <= 0) return false
  const mtime = newestMtime(join(real, ".git"), real)
  return mtime !== undefined && now - mtime < graceMs
}

function newestMtime(...paths: string[]): number | undefined {
  let newest: number | undefined
  for (const path of paths) {
    try {
      const at = statSync(path).mtimeMs
      if (newest === undefined || at > newest) newest = at
    } catch {}
  }
  return newest
}

async function worktreeMerged(repoRoot: string, baseBranch: string, entry: WorktreeEntry): Promise<boolean | undefined> {
  if (entry.branch !== undefined) {
    if (!(await gitBranchExists(repoRoot, entry.branch))) return true
    return await gitIsAncestor(repoRoot, entry.branch, baseBranch)
  }
  if (entry.head === undefined) return undefined
  return await gitIsAncestor(repoRoot, entry.head, baseBranch)
}

async function processCommands(repoRoot: string): Promise<string[] | undefined> {
  const listed = await runCommand("ps", ["-eo", "pid=,command="], {
    cwd: repoRoot,
    timeoutMs: WORKTREE_GC_PS_TIMEOUT_MS,
  })
  if (!listed.ok) return undefined
  const lines = listed.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
  return lines.length === 0 ? undefined : lines
}

function pathInCommands(real: string, recorded: string | undefined, listed: readonly string[]): boolean {
  const needles = [real, worktreePathAlias(real)]
  if (recorded !== undefined && recorded !== "") needles.push(recorded, worktreePathAlias(recorded))
  return listed.some((line) => needles.some((needle) => line.includes(needle)))
}

function cwdInside(real: string): boolean {
  const cwd = realDirectory(process.cwd()) ?? process.cwd()
  return cwd === real || containedStrict(real, cwd)
}

function reportWorktreeGc(result: WorktreeGcSweep, warn: (message: string) => void): void {
  if (result.reclaimed.length === 0 && result.skipped.length === 0) return
  const reasons = new Map<string, number>()
  for (const entry of result.skipped) reasons.set(entry.reason, (reasons.get(entry.reason) ?? 0) + 1)
  const skipped = [...reasons].map(([reason, count]) => `${reason} ${count}`).join(", ")
  const reclaimed = result.reclaimed.length === 0 ? "" : ` (${result.reclaimed.join(", ")})`
  warn(
    `worktree gc reclaimed ${result.reclaimed.length}${reclaimed}, skipped ${result.skipped.length}${skipped === "" ? "" : ` (${skipped})`}`,
  )
}

function realDirectory(path: string): string | undefined {
  try {
    return realpathSync(path)
  } catch {
    return undefined
  }
}

function besideCheckout(checkout: string | undefined, real: string): boolean {
  if (checkout === undefined) return false
  const parent = realDirectory(dirname(real))
  if (parent === undefined) return false
  return parent === dirname(checkout)
}

function worktreePathAlias(path: string): string {
  if (path.startsWith("/private/tmp/")) return path.slice("/private".length)
  if (path.startsWith("/tmp/")) return `/private${path}`
  return path
}
