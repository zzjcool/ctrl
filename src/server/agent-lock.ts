import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { uptime } from "node:os"
import { join } from "node:path"

export const AGENT_LOCK_FILENAME = "lock"

export const SERVER_OWNER = "server"

export const COMPACTION_OWNER = "compaction"

export const BOOT_ID_PATH = "/proc/sys/kernel/random/boot_id"

export interface AgentLockRecord {
  pid: number
  startedAt: string
  owner: string
  bootId: string
}

export class AgentBusyError extends Error {
  readonly home: string
  readonly pid: number
  readonly startedAt: string
  readonly owner: string
  readonly bootId: string

  constructor(home: string, record: AgentLockRecord) {
    super(
      `another writer holds ${home}: ${record.owner} (pid ${record.pid}, started ${record.startedAt || "unknown"})`,
    )
    this.name = "AgentBusyError"
    this.home = home
    this.pid = record.pid
    this.startedAt = record.startedAt
    this.owner = record.owner
    this.bootId = record.bootId
  }
}

export function agentLockPath(home: string): string {
  return join(home, AGENT_LOCK_FILENAME)
}

let cachedBootId: string | undefined

export function currentBootId(): string {
  if (cachedBootId === undefined) cachedBootId = detectBootId()
  return cachedBootId
}

function detectBootId(): string {
  try {
    const raw = readFileSync(BOOT_ID_PATH, "utf8").trim()
    if (raw !== "") return raw
  } catch {}
  return `uptime:${Math.round((Date.now() / 1000 - uptime()) / 60)}`
}

export function isProcessAlive(pid: number, bootId?: string): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (bootId !== undefined && bootId !== "" && bootId !== currentBootId()) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

export function readAgentLock(home: string): AgentLockRecord | undefined {
  let raw: string
  try {
    raw = readFileSync(agentLockPath(home), "utf8")
  } catch {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof parsed !== "object" || parsed === null) return undefined
  const candidate = parsed as Partial<AgentLockRecord>
  if (typeof candidate.pid !== "number" || !Number.isInteger(candidate.pid) || candidate.pid <= 0) return undefined
  return {
    pid: candidate.pid,
    startedAt: typeof candidate.startedAt === "string" ? candidate.startedAt : "",
    owner: typeof candidate.owner === "string" && candidate.owner !== "" ? candidate.owner : "a writer",
    bootId: typeof candidate.bootId === "string" ? candidate.bootId : "",
  }
}

const ATTEMPTS = 3

const held = new Set<string>()

let exitWatched = false

export function acquireAgentLock(home: string, owner: string): AgentLockRecord {
  const record: AgentLockRecord = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    owner,
    bootId: currentBootId(),
  }
  mkdirSync(home, { recursive: true })
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    try {
      writeFileSync(agentLockPath(home), `${JSON.stringify(record)}\n`, { flag: "wx", mode: 0o600 })
      watchExit(home)
      return record
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    }
    const existing = readAgentLock(home)
    if (existing !== undefined && isProcessAlive(existing.pid, existing.bootId)) throw new AgentBusyError(home, existing)
    try {
      rmSync(agentLockPath(home), { force: true })
    } catch {
      continue
    }
  }
  const last = readAgentLock(home)
  if (last !== undefined) throw new AgentBusyError(home, last)
  throw new Error(`${agentLockPath(home)} could not be taken: another writer keeps recreating it`)
}

export function releaseAgentLock(home: string): boolean {
  const record = readAgentLock(home)
  if (record === undefined || record.pid !== process.pid) return false
  if (record.bootId !== "" && record.bootId !== currentBootId()) return false
  try {
    rmSync(agentLockPath(home), { force: true })
  } catch {
    return false
  }
  held.delete(home)
  return true
}

function watchExit(home: string): void {
  held.add(home)
  if (exitWatched) return
  exitWatched = true
  process.once("exit", () => {
    for (const path of [...held]) releaseAgentLock(path)
  })
}
