import { readdirSync, statSync } from "node:fs"
import type { Dirent } from "node:fs"
import { join } from "node:path"
import { memoryDbPath } from "../memory/db.ts"
import { storeFile, resolvePaths } from "../engine/log.ts"
import type { ObserveDisk } from "./observe-types.ts"
import { emptyDisk } from "./observe-types.ts"

export const EVENTS_FILE_NAME = "events.jsonl"

export function fileBytes(file: string): number {
  try {
    const stat = statSync(file)
    return stat.isFile() ? stat.size : 0
  } catch {
    return 0
  }
}

export function directoryBytes(dir: string): number {
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  let total = 0
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) total += directoryBytes(full)
    else if (entry.isFile()) total += fileBytes(full)
  }
  return total
}

export function sessionsEventsBytes(agentHome: string): number {
  const sessions = join(agentHome, "sessions")
  let entries: Dirent[]
  try {
    entries = readdirSync(sessions, { withFileTypes: true })
  } catch {
    return 0
  }
  let total = 0
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    total += fileBytes(join(sessions, entry.name, EVENTS_FILE_NAME))
  }
  return total
}

export function agentDisk(agentHome: string): ObserveDisk {
  try {
    const paths = resolvePaths(agentHome)
    return {
      memoryDbBytes: fileBytes(memoryDbPath(agentHome)),
      storeSqliteBytes: fileBytes(storeFile(paths)),
      eventsJsonlBytes: sessionsEventsBytes(agentHome),
      jobsBytes: directoryBytes(join(agentHome, "jobs")),
      worktreesBytes: directoryBytes(join(agentHome, "worktrees")) + directoryBytes(join(agentHome, "delegate")),
    }
  } catch {
    return emptyDisk()
  }
}
