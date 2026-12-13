import { realpathSync, statSync } from "node:fs"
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
  gitWorktreeRemove,
  runCommand,
} from "../selfedit/git.ts"
import type { WorktreeEntry } from "../selfedit/git.ts"
import { containedStrict, sameDirectory } from "../util/path.ts"
import { clip } from "../shared/strings.ts"

export const WORKTREE_GC_LAST_AT = "worktree_gc_last_at"

export const WORKTREE_GC_INTERVAL_MS = 60 * 60_000

export const WORKTREE_GC_ROOTS: readonly string[] = ["/tmp", "/private/tmp"]

export const WORKTREE_GC_PS_TIMEOUT_MS = 15_000

export const DEFAULT_WORKTREE_GC_GRACE_MS = 10 * 60_000

export const WORKTREE_RECYCLE_GRACE_MS = 15 * 60_000

export const WORKTREE_GC_AGENT_SUBDIRS: readonly string[] = ["worktrees", "delegate"]

export interface WorktreeGcSkip {
  path: string
  branch?: string
  reason: string
}

export interface WorktreeGcSweep {
  reclaimed: string[]
  deleted: string[]
  skipped: WorktreeGcSkip[]
}

export interface WorktreeRecycleInput {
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

export interface WorktreeRecycle {
  recycled: string[]
  preserved: string[]
  deleted: string[]
  skipped: WorktreeGcSkip[]
}

export interface WorktreeSweepInput {
  repoRoot: string
  baseBranch: string
  roots: readonly string[]
  protectedBranches?: Iterable<string>
  busyDirs?: Iterable<string>
  graceMs?: number
  now?: Date
  warn?: (message: string) => void
}

export type ScheduledWorktreeGcReason = "swept" | "throttled" | "in-flight" | "overlapping" | "failed"

export interface ScheduledWorktreeGcResult {
  ran: boolean
  reason: ScheduledWorktreeGcReason
  reclaimed: string[]
  deleted: string[]
  skipped: WorktreeGcSkip[]
  recycled: string[]
  preserved: string[]
}

export interface ScheduledWorktreeGcInput {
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

export function worktreeGcDue(db: DatabaseSync, now: Date): boolean {
  const lastAt = readMeta(db, WORKTREE_GC_LAST_AT)
  if (lastAt === undefined) return true
  const at = Date.parse(lastAt)
  if (!Number.isFinite(at)) return true
  return now.getTime() - at >= WORKTREE_GC_INTERVAL_MS
}

let sweeping = false

export async function runScheduledWorktreeGc(input: ScheduledWorktreeGcInput): Promise<ScheduledWorktreeGcResult> {
  const warn = input.warn ?? ((message: string) => process.stderr.write(`ctrl: ${message}\n`))
  const idle = (reason: ScheduledWorktreeGcReason): ScheduledWorktreeGcResult => ({
    ran: false,
    reason,
    reclaimed: [],
    deleted: [],
    skipped: [],
    recycled: [],
    preserved: [],
  })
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
    const liveBranches = liveFocusBranches(input.db, jobs, warn)
    if (liveBranches === undefined) return { ran: true, reason: "swept", ...swept, recycled: [], preserved: [] }
    const recycled = await recycleSettledWorktrees({
      repoRoot: input.repoRoot,
      roots: agentScratchRoots(input.agentHome),
      jobs,
      baseBranch: input.baseBranch,
      protectedBranches: new Set([...protectedBranches, ...liveBranches]),
      busyDirs,
      now,
      warn,
    })
    return { ran: true, reason: "swept", ...swept, recycled: recycled.recycled, preserved: recycled.preserved }
  } catch (error) {
    warn(`worktree gc failed: ${errorMessage(error)}`)
    return idle("failed")
  } finally {
    sweeping = false
  }
}

export async function sweepWorktrees(input: WorktreeSweepInput): Promise<WorktreeGcSweep> {
  const warn = input.warn ?? (() => {})
  const result: WorktreeGcSweep = { reclaimed: [], deleted: [], skipped: [] }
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
  warn: (message: string) => void
}

export async function recycleSettledWorktrees(input: WorktreeRecycleInput): Promise<WorktreeRecycle> {
  const warn = input.warn ?? (() => {})
  const result: WorktreeRecycle = { recycled: [], preserved: [], deleted: [], skipped: [] }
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
    scope.result.skipped.push({ path: real, ...(branch === undefined ? {} : { branch }), reason })
  }
  if (entry === undefined) return skip("unregistered")
  if (entry.locked !== undefined) return skip("locked")
  if (branch === undefined) return skip("detached")
  if (branch === scope.current) return skip("current")
  if (scope.protectedBranches.has(branch)) return skip("protected")
  if (scope.busy.some((dir) => sameDirectory(dir, real))) return skip("in-flight")
  if (!settledLongEnough(job, scope.input.now, scope.grace)) return skip("fresh")
  const status = await gitStatusPorcelain(real)
  if (!status.ok) return skip("status-failed")
  if (status.stdout.trim() !== "") {
    if (!(await preserveLeftovers(real, job.id))) return skip("preserve-failed")
    scope.result.preserved.push(real)
  }
  const removed = await gitWorktreeRemove(scope.input.repoRoot, real, { force: false })
  if (!removed.ok) {
    const why = clip(removed.stderr)
    scope.warn(`worktree gc left ${real} in place: ${why === "" ? "git refused to remove the worktree" : why}`)
    return skip("remove-refused")
  }
  scope.result.recycled.push(real)
  await deleteMergedBranch(scope, branch)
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

async function preserveLeftovers(dir: string, jobId: string): Promise<boolean> {
  const added = await gitAddAll(dir)
  if (!added.ok) return false
  const committed = await gitCommit(dir, `wip: preserve leftover worktree ${jobId} before reclamation`)
  return committed.ok
}

function reportWorktreeRecycle(result: WorktreeRecycle, warn: (message: string) => void): void {
  if (result.recycled.length === 0 && result.skipped.length === 0) return
  const reasons = new Map<string, number>()
  for (const entry of result.skipped) reasons.set(entry.reason, (reasons.get(entry.reason) ?? 0) + 1)
  const skipped = [...reasons].map(([reason, count]) => `${reason} ${count}`).join(", ")
  const preserved = result.preserved.length === 0 ? "" : `, preserved ${result.preserved.length} as wip commits`
  const noun = result.recycled.length === 1 ? "checkout" : "checkouts"
  const tail = skipped === "" ? "" : ` (${skipped})`
  warn(`worktree gc recycled ${result.recycled.length} settled ${noun}${preserved}, skipped ${result.skipped.length}${tail}`)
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
  if (listed === undefined) return "busy-unknown"
  if (pathInCommands(real, entry.path, listed) || cwdInside(real)) return "busy"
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

function pathInCommands(real: string, recorded: string, listed: readonly string[]): boolean {
  const needles = [real, recorded, worktreePathAlias(real), worktreePathAlias(recorded)]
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
