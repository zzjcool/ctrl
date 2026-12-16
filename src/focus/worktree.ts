import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, symlinkSync } from "node:fs"
import { join, resolve } from "node:path"
import { DELEGATE_SUPPORT_DIRS, DELEGATE_WORKTREE_TIMEOUT_MS, probeGitWorkTree } from "../jobs/delegate-worktree.ts"
import { isSettledActorFocusState } from "../kernel/focus/actor-state.ts"
import { listActorFocuses } from "../memory/focus-actor-ledger.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"
import {
  git,
  gitBranchExists,
  gitDeleteBranch,
  gitMergedBranches,
  gitStatusPorcelain,
  gitWorktreeAdd,
  gitWorktreeList,
} from "../selfedit/git.ts"
import type { CommandResult, GitOptions, RunCommandFn } from "../selfedit/git.ts"
import { errorMessage } from "../shared/strings.ts"
import { containedStrict, realOrResolvedSync } from "../util/path.ts"
import { cwdHeldByProcess } from "../util/process.ts"

export const FOCUS_WORKTREE_DIRNAME = "focus"

export const FOCUS_WORKTREE_SLOT_PREFIX = "slot-"

export const FOCUS_BRANCH_PREFIX = "focus/"

export const FOCUS_WORKTREE_MAX_SLOTS = 64

const allocationLocks = new Map<string, Promise<void>>()

const slotReservations = new Map<string, Map<string, string>>()

export interface FocusWorktreeAllocation {
  cwd: string
  branch?: string
  repoRoot?: string
  slot?: number
  reused?: boolean
  warnings: string[]
}

export interface AllocateFocusWorktreeInput {
  focusId: string
  cwd: string
  agentHome: string
  db?: MemoryDb
  run?: RunCommandFn
}

export function focusWorktreeRoot(agentHome: string): string {
  return join(agentHome, "worktrees", FOCUS_WORKTREE_DIRNAME)
}

export function focusWorktreeSlotPath(agentHome: string, slot: number): string {
  return join(focusWorktreeRoot(agentHome), `${FOCUS_WORKTREE_SLOT_PREFIX}${slot}`)
}

export function focusBranchName(focusId: string): string {
  const cleaned = focusId.trim().replace(/^foc-/, "").replace(/[^A-Za-z0-9_-]/gu, "")
  const short = cleaned.slice(0, 8)
  return `${FOCUS_BRANCH_PREFIX}${short === "" ? "unknown" : short}`
}

async function withAllocationLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = allocationLocks.get(key) ?? Promise.resolve()
  let release: () => void = () => undefined
  const current = new Promise<void>((done) => {
    release = done
  })
  const queued = previous.then(() => current)
  allocationLocks.set(key, queued)
  await previous
  try {
    return await task()
  } finally {
    release()
    if (allocationLocks.get(key) === queued) allocationLocks.delete(key)
  }
}

function reserveSlot(key: string, focusId: string, slotPath: string): void {
  let reservations = slotReservations.get(key)
  if (reservations === undefined) {
    reservations = new Map()
    slotReservations.set(key, reservations)
  }
  reservations.set(focusId, slotPath)
}

function addOccupied(occupied: Set<string>, target: string): void {
  occupied.add(resolve(target))
  occupied.add(realOrResolvedSync(target))
}

function occupiedSlots(input: AllocateFocusWorktreeInput, key: string): Set<string> {
  const occupied = new Set<string>()
  if (input.db === undefined) return occupied
  const records = listActorFocuses(input.db)
  const known = new Map(records.map((record) => [record.id, record]))
  const reservations = slotReservations.get(key)
  if (reservations !== undefined) {
    for (const [focusId, slotPath] of [...reservations]) {
      const record = known.get(focusId)
      if (record !== undefined && isSettledActorFocusState(record.actorState)) {
        reservations.delete(focusId)
        continue
      }
      addOccupied(occupied, slotPath)
    }
  }
  for (const record of records) {
    if (!isSettledActorFocusState(record.actorState) && record.cwd.trim() !== "") {
      addOccupied(occupied, record.cwd)
    }
  }
  return occupied
}

function slotOccupied(occupied: Set<string>, slotPath: string): boolean {
  return occupied.has(resolve(slotPath)) || occupied.has(realOrResolvedSync(slotPath))
}

function gitOptions(run: RunCommandFn | undefined): GitOptions {
  return {
    timeoutMs: DELEGATE_WORKTREE_TIMEOUT_MS,
    ...(run === undefined ? {} : { run }),
  }
}

function commandDetail(result: CommandResult): string {
  const text = result.stderr.trim() || result.stdout.trim()
  const line = text.split("\n")[0] ?? ""
  if (line !== "") return line.length > 200 ? `${line.slice(0, 199)}…` : line
  return result.timedOut ? "git timed out" : `git exit ${String(result.code)}`
}

async function resolveRepoHead(cwd: string, opts: GitOptions): Promise<{ repoRoot: string; headSha: string } | undefined> {
  const top = await git(cwd, ["rev-parse", "--show-toplevel"], opts)
  const rootText = top.stdout.trim()
  if (!top.ok || rootText === "") return undefined
  const head = await git(cwd, ["rev-parse", "HEAD"], opts)
  const sha = head.stdout.trim()
  if (!head.ok || sha === "") return undefined
  return { repoRoot: realOrResolvedSync(rootText), headSha: sha }
}

function linkSupportDirs(repoRoot: string, worktree: string, warnings: string[]): void {
  for (const name of DELEGATE_SUPPORT_DIRS) {
    const source = join(repoRoot, name)
    const target = join(worktree, name)
    if (!existsSync(source) || existsSync(target)) continue
    try {
      symlinkSync(source, target, "dir")
    } catch (error) {
      warnings.push(`could not link ${name} into ${worktree}: ${errorMessage(error)}`)
    }
  }
}

async function createSlot(
  input: AllocateFocusWorktreeInput,
  repoRoot: string,
  slotPath: string,
  opts: GitOptions,
  warnings: string[],
): Promise<{ branch: string } | undefined> {
  const branch = focusBranchName(input.focusId)
  let chosen = branch
  let added = await gitWorktreeAdd(repoRoot, slotPath, chosen, opts)
  if (!added.ok) {
    const exists = await gitBranchExists(repoRoot, branch, opts)
    if (!exists) {
      warnings.push(`could not create the focus worktree ${slotPath}: ${commandDetail(added)}`)
      return undefined
    }
    chosen = `${branch}-${randomBytes(2).toString("hex")}`
    added = await gitWorktreeAdd(repoRoot, slotPath, chosen, opts)
    if (!added.ok) {
      warnings.push(`could not create the focus worktree ${slotPath}: ${commandDetail(added)}`)
      return undefined
    }
  }
  linkSupportDirs(repoRoot, slotPath, warnings)
  return { branch: chosen }
}

async function switchSlotBranch(
  repoRoot: string,
  slotPath: string,
  branch: string,
  headSha: string,
  opts: GitOptions,
): Promise<string | undefined> {
  const first = await git(repoRoot, ["-C", slotPath, "checkout", "-B", branch, headSha], opts)
  if (first.ok) return branch
  const fallback = `${branch}-${randomBytes(2).toString("hex")}`
  const retry = await git(repoRoot, ["-C", slotPath, "checkout", "-B", fallback, headSha], opts)
  return retry.ok ? fallback : undefined
}

async function cleanupMergedBranch(
  repoRoot: string,
  oldBranch: string | undefined,
  newBranch: string,
  opts: GitOptions,
): Promise<void> {
  if (oldBranch === undefined || oldBranch === newBranch) return
  if (!oldBranch.startsWith(FOCUS_BRANCH_PREFIX)) return
  try {
    const merged = await gitMergedBranches(repoRoot, "HEAD", oldBranch, opts)
    if (!merged.includes(oldBranch)) return
    await gitDeleteBranch(repoRoot, oldBranch, opts)
  } catch {

  }
}

async function reuseSlot(
  input: AllocateFocusWorktreeInput,
  repoRoot: string,
  headSha: string,
  slot: number,
  slotPath: string,
  opts: GitOptions,
  warnings: string[],
): Promise<{ branch: string } | undefined> {
  const entries = await gitWorktreeList(repoRoot, opts)
  if (entries === undefined) return undefined
  const target = realOrResolvedSync(slotPath)
  const entry = entries.find((item) => realOrResolvedSync(item.path) === target)
  if (entry === undefined) return undefined
  if (cwdHeldByProcess(target)) {
    warnings.push(`slot ${slot} at ${slotPath} is held by a live process; skipped`)
    return undefined
  }
  const status = await gitStatusPorcelain(slotPath, opts)
  if (!status.ok || status.stdout.trim() !== "") {
    warnings.push(`slot ${slot} at ${slotPath} is not clean; skipped`)
    return undefined
  }
  const branch = focusBranchName(input.focusId)
  const switched = await switchSlotBranch(repoRoot, slotPath, branch, headSha, opts)
  if (switched === undefined) {
    warnings.push(`could not switch the focus worktree ${slotPath} to ${branch}`)
    return undefined
  }
  await cleanupMergedBranch(repoRoot, entry.branch, switched, opts)
  linkSupportDirs(repoRoot, slotPath, warnings)
  return { branch: switched }
}

async function allocateLocked(
  input: AllocateFocusWorktreeInput,
  key: string,
  warnings: string[],
): Promise<FocusWorktreeAllocation> {
  const opts = gitOptions(input.run)
  const probe = await probeGitWorkTree(input.cwd, {
    cwd: input.cwd,
    ...(input.run === undefined ? {} : { run: input.run }),
  })
  warnings.push(...probe.warnings)
  if (!probe.git) return { cwd: input.cwd, warnings }
  const rootPath = focusWorktreeRoot(input.agentHome)
  if (containedStrict(realOrResolvedSync(rootPath), realOrResolvedSync(input.cwd))) {
    return { cwd: input.cwd, warnings: [] }
  }
  const repo = await resolveRepoHead(input.cwd, opts)
  if (repo === undefined) {
    warnings.push(`could not resolve the git repository root or HEAD of ${input.cwd}; running in place`)
    return { cwd: input.cwd, warnings }
  }
  const occupied = occupiedSlots(input, key)
  for (let slot = 1; slot <= FOCUS_WORKTREE_MAX_SLOTS; slot += 1) {
    const slotPath = focusWorktreeSlotPath(input.agentHome, slot)
    if (slotOccupied(occupied, slotPath)) continue
    if (!existsSync(slotPath)) {
      try {
        mkdirSync(rootPath, { recursive: true })
      } catch (error) {
        warnings.push(`could not create the focus worktree root ${rootPath}: ${errorMessage(error)}`)
        return { cwd: input.cwd, warnings }
      }
      const created = await createSlot(input, repo.repoRoot, slotPath, opts, warnings)
      if (created === undefined) continue
      reserveSlot(key, input.focusId, slotPath)
      return { cwd: slotPath, branch: created.branch, repoRoot: repo.repoRoot, slot, reused: false, warnings }
    }
    const reused = await reuseSlot(input, repo.repoRoot, repo.headSha, slot, slotPath, opts, warnings)
    if (reused !== undefined) {
      reserveSlot(key, input.focusId, slotPath)
      return { cwd: slotPath, branch: reused.branch, repoRoot: repo.repoRoot, slot, reused: true, warnings }
    }
  }
  warnings.push(`no available focus worktree slot under ${rootPath}; running in place at ${input.cwd}`)
  return { cwd: input.cwd, warnings }
}

export async function allocateFocusWorktreeSlot(input: AllocateFocusWorktreeInput): Promise<FocusWorktreeAllocation> {
  const key = resolve(input.agentHome)
  return await withAllocationLock(key, async () => {
    const warnings: string[] = []
    try {
      return await allocateLocked(input, key, warnings)
    } catch (error) {
      warnings.push(`focus worktree allocation failed: ${errorMessage(error)}`)
      return { cwd: input.cwd, warnings }
    }
  })
}
