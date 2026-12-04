import { existsSync, lstatSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { isJobId, jobsDir } from "../jobs/store.ts"
import { memoryDbPath, openMemoryDb } from "../memory/db.ts"
import { HttpError, readJson, sendJson } from "./http.ts"
import { intParam, methodNotAllowed } from "./route-shared.ts"
import type { AppContext } from "./route-shared.ts"

export const ORPHAN_JOBS_SEGMENT = "orphans"

export const ORPHAN_SCAN_DEFAULT_LIMIT = 50

export const ORPHAN_SCAN_MAX_LIMIT = 500

export const ORPHAN_MAX_IDS = 200

export const ORPHAN_MIN_AGE_MS = 7 * 24 * 60 * 60 * 1000

const DAY_MS = 24 * 60 * 60 * 1000

export interface OrphanJobDir {
  id: string
  bytes: number
  mtimeMs: number
}

export interface OrphanJobScan {
  total: number
  orphan: number
  totalBytes: number
  orphanBytes: number
  orphans: OrphanJobDir[]
}

export interface OrphanJobDirRemoval {
  removed: string[]
  skipped: string[]
}

interface DiskJobDir {
  id: string
  path: string
  mtimeMs: number
}

export function scanOrphanJobDirs(agentHome: string, limit?: number): OrphanJobScan {
  const known = jobIdsInDb(agentHome)
  const dirs = jobDirsOnDisk(jobsDir(agentHome))
  const orphans: OrphanJobDir[] = []
  let totalBytes = 0
  let orphanBytes = 0
  for (const dir of dirs) {
    const bytes = directoryBytes(dir.path)
    totalBytes += bytes
    if (known.has(dir.id)) continue
    orphanBytes += bytes
    orphans.push({ id: dir.id, bytes, mtimeMs: dir.mtimeMs })
  }
  orphans.sort((left, right) => right.mtimeMs - left.mtimeMs || left.id.localeCompare(right.id))
  return {
    total: dirs.length,
    orphan: orphans.length,
    totalBytes,
    orphanBytes,
    orphans: orphans.slice(0, clampScanLimit(limit)),
  }
}

export function removeOrphanJobDirs(agentHome: string, ids: string[]): OrphanJobDirRemoval {
  const removed: string[] = []
  const skipped: string[] = []
  const root = jobsDir(agentHome)
  const now = Date.now()
  let known: Set<string> | undefined
  let unavailable = ""
  try {
    known = jobIdsInDb(agentHome)
  } catch (error) {
    unavailable = `job database unavailable: ${errorMessage(error)}`
  }
  const named = new Set<string>()
  const wanted = Array.isArray(ids) ? ids : []
  for (let index = 0; index < wanted.length; index += 1) {
    const raw: unknown = wanted[index]
    const id = typeof raw === "string" ? raw.trim() : ""
    const label = id === "" ? String(raw) : id
    if (id !== "" && named.has(id)) continue
    named.add(id)
    if (index >= ORPHAN_MAX_IDS) {
      skipped.push(`${label}: more than ${ORPHAN_MAX_IDS} ids in one call`)
      continue
    }
    const problem = idProblem(id)
    if (problem !== undefined) {
      skipped.push(`${label}: ${problem}`)
      continue
    }
    if (known === undefined) {
      skipped.push(`${id}: ${unavailable}`)
      continue
    }
    if (known.has(id)) {
      skipped.push(`${id}: still in the jobs table`)
      continue
    }
    const guard = dirProblem(root, id, now)
    if (guard !== undefined) {
      skipped.push(`${id}: ${guard}`)
      continue
    }
    try {
      rmSync(path.join(root, id), { recursive: true, force: false })
    } catch (error) {
      skipped.push(`${id}: remove failed: ${errorMessage(error)}`)
      continue
    }
    removed.push(id)
  }
  return { removed, skipped }
}

export async function handleOrphanJobsRoute(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  method: string,
  url: URL | undefined,
): Promise<void> {
  if (method === "GET") {
    const limit = clampScanLimit(intParam(url?.searchParams.get("limit") ?? null))
    let scan: OrphanJobScan
    try {
      scan = scanOrphanJobDirs(ctx.agentHome, limit)
    } catch (error) {
      throw new HttpError(503, `the job database could not be read: ${errorMessage(error)}`)
    }
    sendJson(response, 200, scan)
    return
  }
  if (method !== "POST") {
    methodNotAllowed(response, method)
    return
  }
  const ids = idsFromBody(await readJson(request))
  sendJson(response, 200, removeOrphanJobDirs(ctx.agentHome, ids))
}

export function clampScanLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit) || limit <= 0) return ORPHAN_SCAN_DEFAULT_LIMIT
  return Math.min(Math.floor(limit), ORPHAN_SCAN_MAX_LIMIT)
}

function idsFromBody(body: Record<string, unknown>): string[] {
  const value = body.ids
  if (!Array.isArray(value) || value.length === 0) {
    throw new HttpError(400, "ids must be a non-empty array of job ids")
  }
  if (value.length > ORPHAN_MAX_IDS) throw new HttpError(400, `at most ${ORPHAN_MAX_IDS} ids per call`)
  const ids: string[] = []
  for (const entry of value) {
    if (typeof entry !== "string" || !isJobId(entry)) throw new HttpError(400, `not a job id: ${String(entry)}`)
    ids.push(entry)
  }
  return ids
}

function jobIdsInDb(agentHome: string): Set<string> {
  const file = memoryDbPath(agentHome)
  if (!existsSync(file)) throw new Error(`no memory database at ${file}`)
  const db = openJobsDb(file)
  try {
    const rows = db.prepare("SELECT id FROM jobs").all() as unknown[]
    const ids = new Set<string>()
    for (const raw of rows) {
      const id = asRecord(raw)?.id
      if (typeof id === "string" && id !== "") ids.add(id)
    }
    return ids
  } finally {
    db.close()
  }
}

function openJobsDb(file: string): DatabaseSync {
  try {
    return new DatabaseSync(file, { readOnly: true })
  } catch {
    return openMemoryDb(file)
  }
}

function jobDirsOnDisk(root: string): DiskJobDir[] {
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }
  const dirs: DiskJobDir[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !isJobId(entry.name)) continue
    const full = path.join(root, entry.name)
    let info
    try {
      info = lstatSync(full)
    } catch {
      continue
    }
    if (!info.isDirectory()) continue
    dirs.push({ id: entry.name, path: full, mtimeMs: info.mtimeMs })
  }
  return dirs
}

function directoryBytes(target: string): number {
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

function idProblem(id: string): string | undefined {
  if (id === "") return "empty id"
  if (path.isAbsolute(id)) return "absolute path"
  if (id === "." || id === ".." || id.includes("/") || id.includes("\\") || id.includes("\u0000")) {
    return "path traversal"
  }
  if (!isJobId(id)) return "not a job id"
  return undefined
}

function dirProblem(root: string, id: string, now: number): string | undefined {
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

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
