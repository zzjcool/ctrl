import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { memoryDbPath, openMemoryDb } from "../memory/db.ts"
import { isJobId } from "./store.ts"

export const ORPHAN_MIN_AGE_MS = 7 * 24 * 60 * 60 * 1000

export const ORPHAN_MAX_IDS = 200

const DAY_MS = 24 * 60 * 60 * 1000

const JOB_ID_STAMP = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-/

export type JobDirClass = "preLedger" | "unrecorded"

export interface JobLedger {
  ids: Set<string>
  startMs: number | null
}

export function jobIdStartMs(id: string): number | undefined {
  const hit = JOB_ID_STAMP.exec(id)
  if (hit === null) return undefined
  const ms = Date.UTC(
    Number(hit[1]),
    Number(hit[2]) - 1,
    Number(hit[3]),
    Number(hit[4]),
    Number(hit[5]),
    Number(hit[6]),
  )
  return Number.isFinite(ms) ? ms : undefined
}

export function classifyJobDir(id: string, ledgerStartMs: number | null): JobDirClass {
  const started = jobIdStartMs(id)
  if (started === undefined) return "preLedger"
  if (ledgerStartMs === null) return "preLedger"
  return started < ledgerStartMs ? "preLedger" : "unrecorded"
}

export function jobLedger(agentHome: string): JobLedger {
  const file = memoryDbPath(agentHome)
  if (!existsSync(file)) throw new Error(`no memory database at ${file}`)
  const db = openJobsDb(file)
  try {
    const rows = ledgerRows(db)
    const ids = new Set<string>()
    let startMs: number | null = null
    for (const raw of rows) {
      const row = asRecord(raw)
      const id = typeof row?.id === "string" ? row.id : ""
      if (row === undefined || id === "") continue
      ids.add(id)
      const at = ledgerRowStartMs(row)
      if (at === undefined) continue
      if (startMs === null || at < startMs) startMs = at
    }
    return { ids, startMs }
  } finally {
    db.close()
  }
}

function ledgerRows(db: DatabaseSync): unknown[] {
  try {
    return db.prepare("SELECT id, started_at FROM jobs").all() as unknown[]
  } catch {
    return db.prepare("SELECT id FROM jobs").all() as unknown[]
  }
}

function ledgerRowStartMs(row: Record<string, unknown>): number | undefined {
  const raw = row.started_at
  if (typeof raw === "string" && raw !== "") {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  const id = typeof row.id === "string" ? row.id : ""
  return jobIdStartMs(id)
}

function openJobsDb(file: string): DatabaseSync {
  try {
    return new DatabaseSync(file, { readOnly: true })
  } catch {
    return openMemoryDb(file)
  }
}

export function idProblem(id: string): string | undefined {
  if (id === "") return "empty id"
  if (path.isAbsolute(id)) return "absolute path"
  if (id === "." || id === ".." || id.includes("/") || id.includes("\\") || id.includes("\u0000")) {
    return "path traversal"
  }
  if (!isJobId(id)) return "not a job id"
  return undefined
}

export function dirProblem(root: string, id: string, now: number): string | undefined {
  const dir = path.join(root, id)
  let info
  try {
    info = lstatSync(dir)
  } catch {
    return "missing"
  }
  if (info.isSymbolicLink()) return "symlink"
  if (!info.isDirectory()) return "not a directory"
  const realRoot = realPath(root)
  const real = realPath(dir)
  if (realRoot === undefined || real === undefined) return "unresolvable path"
  if (real !== path.join(realRoot, id)) return "outside the jobs dir"
  if (!isUnderPath(realRoot, real)) return "outside the jobs dir"
  const newest = Math.max(info.mtimeMs, newestChildMtime(dir))
  if (now - newest < ORPHAN_MIN_AGE_MS) {
    return `modified less than ${Math.round(ORPHAN_MIN_AGE_MS / DAY_MS)} days ago`
  }
  return undefined
}

function newestChildMtime(dir: string): number {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  let newest = 0
  for (const entry of entries) {
    try {
      newest = Math.max(newest, lstatSync(path.join(dir, entry.name)).mtimeMs)
    } catch {
      continue
    }
  }
  return newest
}

function realPath(target: string): string | undefined {
  try {
    return realpathSync(target)
  } catch {
    return undefined
  }
}

function isUnderPath(root: string, candidate: string): boolean {
  if (!candidate.startsWith("/")) return false
  if (candidate === root) return false
  return candidate.startsWith(root.endsWith("/") ? root : `${root}/`)
}

export function mtimeOf(target: string): number {
  try {
    return lstatSync(target).mtimeMs
  } catch {
    return 0
  }
}

export function directoryBytes(target: string): number {
  let entries
  try {
    entries = readdirSync(target, { withFileTypes: true })
  } catch {
    return 0
  }
  let total = 0
  for (const entry of entries) {
    const full = path.join(target, entry.name)
    if (entry.isDirectory()) {
      total += directoryBytes(full)
      continue
    }
    if (!entry.isFile()) continue
    try {
      total += statSync(full).size
    } catch {
      total += 0
    }
  }
  return total
}

export function countEntries(target: string): number {
  let entries
  try {
    entries = readdirSync(target, { withFileTypes: true })
  } catch {
    return 0
  }
  let total = 1
  for (const entry of entries) {
    total += entry.isDirectory() ? countEntries(path.join(target, entry.name)) : 1
  }
  return total
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}
