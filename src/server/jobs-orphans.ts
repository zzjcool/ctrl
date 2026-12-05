import { existsSync, readdirSync, rmSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import path from "node:path"
import {
  classifyJobDir,
  dirProblem,
  idProblem,
  jobLedger,
  mtimeOf,
  ORPHAN_MAX_IDS,
  ORPHAN_MIN_AGE_MS,
} from "../jobs/orphan-ledger.ts"
import type { JobLedger } from "../jobs/orphan-ledger.ts"
import { directoryBytes } from "../jobs/orphan-ledger.ts"
import { JOB_ARCHIVE_NAME_PATTERN, archiveJobDirs, jobsArchiveDir, restoreJobDirs } from "../jobs/archive.ts"
import type { JobRestoreResult } from "../jobs/archive.ts"
import { isJobId, jobsDir } from "../jobs/store.ts"
import { HttpError, readJson, sendJson } from "./http.ts"
import { intParam, methodNotAllowed } from "./route-shared.ts"
import type { AppContext } from "./route-shared.ts"

export { ORPHAN_MAX_IDS, ORPHAN_MIN_AGE_MS } from "../jobs/orphan-ledger.ts"

export { JOBS_ARCHIVE_DIRNAME, JOB_ARCHIVE_NAME_PATTERN } from "../jobs/archive.ts"
export type { JobArchiveEntry, JobArchiveManifest, JobArchiveResult } from "../jobs/archive.ts"

export const ORPHAN_JOBS_SEGMENT = "orphans"

export const ORPHAN_RESTORE_SEGMENT = "restore"

export const ORPHAN_SCAN_DEFAULT_LIMIT = 50

export const ORPHAN_SCAN_MAX_LIMIT = 500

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
  unrecorded: number
  unrecordedBytes: number
  preLedger: number
  preLedgerBytes: number
  preLedgerDirs: OrphanJobDir[]
  ledgerStart: string | null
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
  const ledger = jobLedger(agentHome)
  const dirs = jobDirsOnDisk(jobsDir(agentHome))
  const cap = clampScanLimit(limit)
  const preLedgerDirs: OrphanJobDir[] = []
  const unrecordedDirs: OrphanJobDir[] = []
  let totalBytes = 0
  let preLedgerBytes = 0
  let unrecordedBytes = 0
  for (const dir of dirs) {
    const bytes = directoryBytes(dir.path)
    totalBytes += bytes
    if (ledger.ids.has(dir.id)) continue
    const entry: OrphanJobDir = { id: dir.id, bytes, mtimeMs: dir.mtimeMs }
    if (classifyJobDir(dir.id, ledger.startMs) === "preLedger") {
      preLedgerBytes += bytes
      preLedgerDirs.push(entry)
      continue
    }
    unrecordedBytes += bytes
    unrecordedDirs.push(entry)
  }
  sortNewestFirst(preLedgerDirs)
  sortNewestFirst(unrecordedDirs)
  return {
    total: dirs.length,
    orphan: unrecordedDirs.length,
    totalBytes,
    orphanBytes: unrecordedBytes,
    orphans: unrecordedDirs.slice(0, cap),
    unrecorded: unrecordedDirs.length,
    unrecordedBytes,
    preLedger: preLedgerDirs.length,
    preLedgerBytes,
    preLedgerDirs: preLedgerDirs.slice(0, cap),
    ledgerStart: ledger.startMs === null ? null : new Date(ledger.startMs).toISOString(),
  }
}

export function removeOrphanJobDirs(agentHome: string, ids: string[]): OrphanJobDirRemoval {
  const removed: string[] = []
  const skipped: string[] = []
  const root = jobsDir(agentHome)
  const now = Date.now()
  let ledger: JobLedger | undefined
  let unavailable = ""
  try {
    ledger = jobLedger(agentHome)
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
    if (ledger === undefined) {
      skipped.push(`${id}: ${unavailable}`)
      continue
    }
    if (ledger.ids.has(id)) {
      skipped.push(`${id}: still in the jobs table`)
      continue
    }
    const guard = dirProblem(root, id, now)
    if (guard !== undefined) {
      skipped.push(`${id}: ${guard}`)
      continue
    }
    if (classifyJobDir(id, ledger.startMs) === "preLedger") {
      skipped.push(`${id}: pre-ledger history, archive it instead`)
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
  action = "",
): Promise<void> {
  if (action === ORPHAN_RESTORE_SEGMENT) {
    await handleRestoreRoute(request, response, ctx, method)
    return
  }
  if (action !== "") {
    methodNotAllowed(response, method)
    return
  }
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
  sendJson(response, 200, await archiveJobDirs(ctx.agentHome, ids))
}

async function handleRestoreRoute(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  method: string,
): Promise<void> {
  if (method !== "POST") {
    methodNotAllowed(response, method)
    return
  }
  const body = await readJson(request)
  const archive = typeof body.archive === "string" ? body.archive.trim() : ""
  if (!JOB_ARCHIVE_NAME_PATTERN.test(archive)) {
    throw new HttpError(400, "archive must name a job archive such as 20260101T000000Z-1.tar.gz")
  }
  if (!existsSync(path.join(jobsArchiveDir(ctx.agentHome), archive))) {
    throw new HttpError(404, `no job archive named ${archive}`)
  }
  const ids = body.ids === undefined ? undefined : idsFromBody(body)
  let result: JobRestoreResult
  try {
    result = await restoreJobDirs(ctx.agentHome, archive, ids)
  } catch (error) {
    throw new HttpError(500, `the archive could not be restored: ${errorMessage(error)}`)
  }
  sendJson(response, 200, result)
}

export function clampScanLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit) || limit <= 0) return ORPHAN_SCAN_DEFAULT_LIMIT
  return Math.min(Math.floor(limit), ORPHAN_SCAN_MAX_LIMIT)
}

function sortNewestFirst(entries: OrphanJobDir[]): void {
  entries.sort((left, right) => right.mtimeMs - left.mtimeMs || left.id.localeCompare(right.id))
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
    dirs.push({ id: entry.name, path: full, mtimeMs: mtimeOf(full) })
  }
  return dirs
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
