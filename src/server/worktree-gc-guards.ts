import { lstatSync, readdirSync, readlinkSync } from "node:fs"
import { join } from "node:path"
import { runCommand } from "../selfedit/git.ts"
import { containedStrict } from "../util/path.ts"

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

export function cwdHeldByProcess(real: string): boolean {
  if (process.platform !== "linux") return false
  let pids: string[]
  try {
    pids = readdirSync("/proc")
  } catch {
    return false
  }
  for (const pid of pids) {
    if (!/^\d+$/.test(pid)) continue
    let cwd: string
    try {
      cwd = readlinkSync(`/proc/${pid}/cwd`)
    } catch {
      continue
    }
    if (cwd === real || containedStrict(real, cwd)) return true
  }
  return false
}
