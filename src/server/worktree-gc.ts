import { realpathSync } from "node:fs"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { listJobs } from "../jobs/store.ts"
import type { JobView } from "../jobs/store.ts"
import { readMeta, writeMeta } from "../memory/db.ts"
import { listPendingEdits } from "../memory/pending-edits.ts"
import {
  errorMessage,
  gitBranch,
  gitBranchExists,
  gitDeleteBranch,
  gitIsAncestor,
  gitStatusPorcelain,
  gitWorktreeList,
  gitWorktreeRemove,
  runCommand,
} from "../selfedit/git.ts"
import type { WorktreeEntry } from "../selfedit/git.ts"

export const WORKTREE_GC_LAST_AT = "worktree_gc_last_at"

export const WORKTREE_GC_INTERVAL_MS = 60 * 60_000

export const WORKTREE_GC_ROOTS: readonly string[] = ["/tmp", "/private/tmp"]

export const WORKTREE_GC_PS_TIMEOUT_MS = 15_000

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

export interface WorktreeSweepInput {
  repoRoot: string
  baseBranch: string
  roots: readonly string[]
  protectedBranches?: Iterable<string>
  busyDirs?: Iterable<string>
  warn?: (message: string) => void
}

export type ScheduledWorktreeGcReason = "swept" | "throttled" | "in-flight" | "overlapping" | "failed"

export interface ScheduledWorktreeGcResult {
  ran: boolean
  reason: ScheduledWorktreeGcReason
  reclaimed: string[]
  deleted: string[]
  skipped: WorktreeGcSkip[]
}

export interface ScheduledWorktreeGcInput {
  db: DatabaseSync
  agentHome: string
  repoRoot: string
  baseBranch: string
  now?: Date
  warn?: (message: string) => void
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
): string[] {
  if (agentHome === undefined) return []
  const jobs = readJobs(agentHome, now, warn)
  if (jobs === undefined) return []
  const dirs: string[] = []
  for (const job of jobs) {
    if (job.state !== "running") continue
    if (job.worktree !== undefined) dirs.push(job.worktree)
  }
  return dirs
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
    writeMeta(input.db, WORKTREE_GC_LAST_AT, now.toISOString())
    const busyDirs = new Set<string>()
    for (const job of jobs) {
      if (job.state !== "running" && job.state !== "queued") continue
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
      warn,
    })
    return { ran: true, reason: "swept", ...swept }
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
  for (const entry of candidates) {
    const skip = (reason: string): void => {
      result.skipped.push({ path: entry.path, ...(entry.branch !== undefined ? { branch: entry.branch } : {}), reason })
    }
    const real = realDirectory(entry.path)
    if (real === undefined) {
      skip("missing")
      continue
    }
    if (found !== undefined && real === found) {
      skip("main")
      continue
    }
    if (found !== undefined && isUnderPath(found, real)) {
      skip("inside-repo")
      continue
    }
    if (!roots.some((root) => isUnderPath(root, real))) {
      skip("outside")
      continue
    }
    if (entry.locked !== undefined) {
      skip("locked")
      continue
    }
    if (entry.branch !== undefined && entry.branch === current) {
      skip("current")
      continue
    }
    if (entry.branch !== undefined && protectedBranches.has(entry.branch)) {
      skip("protected")
      continue
    }
    if (busy.some((dir) => sameDirectory(dir, real))) {
      skip("in-flight")
      continue
    }
    const status = await gitStatusPorcelain(real)
    if (!status.ok) {
      skip("status-failed")
      continue
    }
    if (status.stdout.trim() !== "") {
      skip("dirty")
      continue
    }
    if (listed === undefined) {
      skip("busy-unknown")
      continue
    }
    if (pathInCommands(real, entry.path, listed) || cwdInside(real)) {
      skip("busy")
      continue
    }
    const merged = await worktreeMerged(input.repoRoot, input.baseBranch, entry)
    if (merged !== true) {
      skip("unmerged")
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
  return cwd === real || isUnderPath(real, cwd)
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

function isUnderPath(root: string, candidate: string): boolean {
  if (!candidate.startsWith("/")) return false
  if (candidate === root) return false
  return candidate.startsWith(root.endsWith("/") ? root : `${root}/`)
}

function worktreePathAlias(path: string): string {
  if (path.startsWith("/private/tmp/")) return path.slice("/private".length)
  if (path.startsWith("/tmp/")) return `/private${path}`
  return path
}

function sameDirectory(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b)
  } catch {
    return a === b
  }
}

function clip(text: string, max = 500): string {
  const flat = text.trim()
  return flat.length <= max ? flat : flat.slice(0, max)
}
