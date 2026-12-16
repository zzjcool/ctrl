import { lstatSync, readdirSync } from "node:fs"
import { join, relative, resolve, sep } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { errorMessage, runCommand } from "../selfedit/git.ts"

export { cwdHeldByProcess } from "../util/process.ts"

export const FOCUS_WARM_SLOT_KEEP = 4

export const FOCUS_WORKTREE_SUBDIR = "focus"

export function focusSlotNumber(dir: string, roots: readonly string[]): number | undefined {
  const target = resolve(dir)
  for (const root of roots) {
    const parts = relative(resolve(root), target).split(sep)
    const slot = focusSlotFromParts(parts)
    if (slot !== undefined) return slot
  }
  return undefined
}

function focusSlotFromParts(parts: readonly string[]): number | undefined {
  if (parts.includes("..")) return undefined
  const name =
    parts.length === 2 && parts[0] === FOCUS_WORKTREE_SUBDIR
      ? parts[1]
      : parts.length === 3 && parts[0] === "worktrees" && parts[1] === FOCUS_WORKTREE_SUBDIR
        ? parts[2]
        : undefined
  if (name === undefined) return undefined
  const match = /^slot-([1-9]\d*)$/.exec(name)
  if (match === null) return undefined
  const slot = Number(match[1])
  return Number.isSafeInteger(slot) ? slot : undefined
}

export function isWarmFocusSlot(
  dir: string,
  roots: readonly string[],
  keepWarm: number = FOCUS_WARM_SLOT_KEEP,
): boolean {
  const slot = focusSlotNumber(dir, roots)
  return slot !== undefined && slot >= 1 && slot <= keepWarm
}

export function unsettledFocusCwds(db: DatabaseSync, warn: (message: string) => void): string[] {
  if (!focusHasCwdColumn(db, warn)) return []
  try {
    const rows = db
      .prepare("SELECT cwd FROM focus WHERE state IS NULL OR state NOT IN ('done', 'dropped')")
      .all() as Array<Record<string, unknown>>
    const cwds: string[] = []
    for (const row of rows) {
      const cwd = row.cwd
      if (typeof cwd !== "string" || cwd === "") continue
      if (!cwds.includes(cwd)) cwds.push(cwd)
    }
    return cwds
  } catch (error) {
    warn(`worktree gc could not read the unsettled focus cwds: ${errorMessage(error)}`)
    return []
  }
}

function focusHasCwdColumn(db: DatabaseSync, warn: (message: string) => void): boolean {
  try {
    const rows = db.prepare("PRAGMA table_info(focus)").all() as Array<Record<string, unknown>>
    return rows.some((row) => row.name === "cwd")
  } catch (error) {
    warn(`worktree gc could not inspect the focus table for cwd: ${errorMessage(error)}`)
    return false
  }
}

export const STUMP_ALLOWED_ENTRIES: readonly string[] = [
  "node_modules",
  "dist",
  "coverage",
  ".previews",
  ".audit-cwd",
  ".pi-subagents",
  ".keep",
  ".keep-probe",
  ".keep-cwd",
  ".keep-recovery",
  ".keep-recreated",
  ".cwd-restored",
  ".probe-cwd",
  ".session-cwd-recovery",
  ".worktree-restored",
  ".gitignore",
  ".pi",
  ".github",
  ".DS_Store",
]

export const PROCESS_LIST_TIMEOUT_MS = 15_000

export function pidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

export function hasGitMetadata(dir: string): boolean {
  try {
    lstatSync(join(dir, ".git"))
    return true
  } catch {
    return false
  }
}

export function stumpEntries(dir: string): string[] | undefined {
  try {
    return readdirSync(dir)
  } catch {
    return undefined
  }
}

export function stumpEntryAllowed(name: string): boolean {
  if (STUMP_ALLOWED_ENTRIES.includes(name)) return true
  return name.endsWith(".log") || name === "ctrl.jsonl"
}

export async function ignoredLeftovers(dir: string): Promise<string[] | undefined> {
  const listed = await runCommand("git", ["status", "--porcelain", "--ignored=matching"], {
    cwd: dir,
    timeoutMs: PROCESS_LIST_TIMEOUT_MS,
  })
  if (!listed.ok) return undefined
  const leftovers: string[] = []
  for (const line of listed.stdout.split("\n")) {
    if (!line.startsWith("!! ")) continue
    const path = line.slice(3).replace(/^"|"$/g, "")
    if (path === "") continue
    if (!ignoredEntryRegenerable(path)) leftovers.push(path)
  }
  return leftovers
}

function ignoredEntryRegenerable(path: string): boolean {
  const first = path.split("/")[0] ?? ""
  if (STUMP_ALLOWED_ENTRIES.includes(first)) return true
  return path.endsWith(".log") || path.endsWith(".DS_Store")
}

