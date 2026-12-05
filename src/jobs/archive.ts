import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { isJobId, jobTimestamp, jobsDir } from "./store.ts"
import {
  classifyJobDir,
  countEntries,
  directoryBytes,
  dirProblem,
  idProblem,
  jobLedger,
  mtimeOf,
  ORPHAN_MAX_IDS,
  asRecord,
} from "./orphan-ledger.ts"
import type { JobLedger } from "./orphan-ledger.ts"

export const JOBS_ARCHIVE_DIRNAME = "jobs-archive"

export const JOB_ARCHIVE_VERSION = 1

export const JOB_ARCHIVE_NAME_PATTERN = /^\d{8}T\d{6}Z-\d+\.tar\.gz$/

export const JOB_ARCHIVE_SEQUENCE_MAX = 1_000

export const JOB_ARCHIVE_TIMEOUT_MS = 10 * 60 * 1000

export interface JobArchiveEntry {
  id: string
  path: string
  bytes: number
  entries: number
  mtimeMs: number
  verified: boolean
}

export interface JobArchiveManifest {
  version: number
  archive: string
  createdAt: string
  agentHome: string
  jobsDir: string
  restore: string
  ledgerStart: string | null
  bytes: number
  entries: JobArchiveEntry[]
}

export interface JobArchiveResult {
  archive: string | null
  manifest: string | null
  archived: string[]
  skipped: string[]
  bytes: number
  entries: number
}

export interface JobRestoreResult {
  archive: string
  restored: string[]
  skipped: string[]
}

interface ArchiveCandidate {
  id: string
  path: string
  mtimeMs: number
}

interface MeasuredCandidate extends ArchiveCandidate {
  bytes: number
  entries: number
}

interface ArchiveTarget {
  name: string
  file: string
  manifestName: string
  manifestFile: string
}

export function jobsArchiveDir(agentHome: string): string {
  return path.join(agentHome, JOBS_ARCHIVE_DIRNAME)
}

export async function archiveJobDirs(agentHome: string, ids: string[]): Promise<JobArchiveResult> {
  const root = jobsDir(agentHome)
  const skipped: string[] = []
  const ledger = ledgerForArchive(agentHome, ids, skipped)
  const chosen = pickArchiveDirs(root, ids, ledger, skipped)
  if (chosen.length === 0) return emptyArchiveResult(skipped)
  const measured = chosen.map((entry) => ({
    ...entry,
    bytes: directoryBytes(entry.path),
    entries: countEntries(entry.path),
  }))
  const target = nextArchiveTarget(agentHome)
  try {
    mkdirSync(path.dirname(target.file), { recursive: true })
    await runTar(["-czf", target.file, "-C", root, ...measured.map((entry) => entry.id)])
  } catch (error) {
    rmSync(target.file, { force: true })
    for (const entry of measured) skipped.push(`${entry.id}: archiving failed: ${errorMessage(error)}`)
    return emptyArchiveResult(skipped)
  }
  const counts = await tarEntryCounts(target.file)
  const entries = measured.map((entry) => ({
    id: entry.id,
    path: entry.path,
    bytes: entry.bytes,
    entries: entry.entries,
    mtimeMs: entry.mtimeMs,
    verified: verifiedMember(counts, entry),
  }))
  for (const entry of entries) {
    if (entry.verified) continue
    const inside = counts?.get(entry.id) ?? 0
    skipped.push(`${entry.id}: archive did not verify (${inside} of ${entry.entries} entries)`)
  }
  const keep = entries.filter((entry) => entry.verified)
  if (keep.length === 0) {
    rmSync(target.file, { force: true })
    return emptyArchiveResult(skipped)
  }
  const manifest = buildManifest(agentHome, root, target, ledger, keep)
  try {
    writeFileSync(target.manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, "utf8")
  } catch (error) {
    rmSync(target.file, { force: true })
    for (const entry of keep) skipped.push(`${entry.id}: manifest could not be written: ${errorMessage(error)}`)
    return emptyArchiveResult(skipped)
  }
  const archived = dropArchived(keep, skipped)
  return {
    archive: target.name,
    manifest: target.manifestName,
    archived,
    skipped,
    bytes: keep.reduce((total, entry) => total + entry.bytes, 0),
    entries: keep.reduce((total, entry) => total + entry.entries, 0),
  }
}

export async function restoreJobDirs(
  agentHome: string,
  archiveName: string,
  ids?: string[],
): Promise<JobRestoreResult> {
  const name = typeof archiveName === "string" ? archiveName.trim() : ""
  if (!JOB_ARCHIVE_NAME_PATTERN.test(name)) throw new Error(`not a job archive name: ${name}`)
  const root = jobsDir(agentHome)
  const file = path.join(jobsArchiveDir(agentHome), name)
  if (!existsSync(file)) throw new Error(`no job archive at ${file}`)
  const manifest = readJobArchiveManifest(agentHome, name)
  const skipped: string[] = []
  const chosen: JobArchiveEntry[] = []
  for (const id of restoreWanted(manifest, ids, skipped)) {
    const entry = manifest.entries.find((candidate) => candidate.id === id)
    if (entry === undefined) {
      skipped.push(`${id}: not in ${name}`)
      continue
    }
    if (existsSync(path.join(root, id))) {
      skipped.push(`${id}: already on disk`)
      continue
    }
    chosen.push(entry)
  }
  if (chosen.length === 0) return { archive: name, restored: [], skipped }
  await runTar(["-xzf", file, "-C", root, ...chosen.map((entry) => entry.id)])
  const restored: string[] = []
  for (const entry of chosen) {
    const back = path.join(root, entry.id)
    if (!existsSync(back)) {
      skipped.push(`${entry.id}: extraction left nothing behind`)
      continue
    }
    const inside = countEntries(back)
    if (inside !== entry.entries) {
      skipped.push(`${entry.id}: restored ${inside} of ${entry.entries} entries`)
      continue
    }
    restored.push(entry.id)
  }
  return { archive: name, restored, skipped }
}

export function readJobArchiveManifest(agentHome: string, archiveName: string): JobArchiveManifest {
  const manifestName = archiveName.replace(/\.tar\.gz$/, ".manifest.json")
  const file = path.join(jobsArchiveDir(agentHome), manifestName)
  let raw: string
  try {
    raw = readFileSync(file, "utf8")
  } catch (error) {
    throw new Error(`no manifest at ${file}: ${errorMessage(error)}`)
  }
  const parsed: unknown = JSON.parse(raw)
  const record = asRecord(parsed)
  if (record === undefined) throw new Error(`manifest at ${file} is not an object`)
  return {
    version: typeof record.version === "number" ? record.version : JOB_ARCHIVE_VERSION,
    archive: typeof record.archive === "string" ? record.archive : archiveName,
    createdAt: typeof record.createdAt === "string" ? record.createdAt : "",
    agentHome: typeof record.agentHome === "string" ? record.agentHome : agentHome,
    jobsDir: typeof record.jobsDir === "string" ? record.jobsDir : jobsDir(agentHome),
    restore: typeof record.restore === "string" ? record.restore : "",
    ledgerStart: typeof record.ledgerStart === "string" ? record.ledgerStart : null,
    bytes: typeof record.bytes === "number" ? record.bytes : 0,
    entries: manifestEntries(record.entries),
  }
}

function dropArchived(keep: JobArchiveEntry[], skipped: string[]): string[] {
  const archived: string[] = []
  for (const entry of keep) {
    try {
      rmSync(entry.path, { recursive: true, force: false })
    } catch (error) {
      skipped.push(`${entry.id}: archived but the directory could not be removed: ${errorMessage(error)}`)
      continue
    }
    archived.push(entry.id)
  }
  return archived
}

function ledgerForArchive(agentHome: string, ids: string[], skipped: string[]): JobLedger | undefined {
  try {
    return jobLedger(agentHome)
  } catch (error) {
    const reason = `job database unavailable: ${errorMessage(error)}`
    for (const raw of Array.isArray(ids) ? ids : []) skipped.push(`${String(raw)}: ${reason}`)
    return undefined
  }
}

function pickArchiveDirs(
  root: string,
  ids: string[],
  ledger: JobLedger | undefined,
  skipped: string[],
): ArchiveCandidate[] {
  const named = new Set<string>()
  const chosen: ArchiveCandidate[] = []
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
    if (ledger === undefined) continue
    if (ledger.ids.has(id)) {
      skipped.push(`${id}: still in the jobs table`)
      continue
    }
    const guard = dirProblem(root, id, Date.now())
    if (guard !== undefined) {
      skipped.push(`${id}: ${guard}`)
      continue
    }
    if (classifyJobDir(id, ledger.startMs) !== "preLedger") {
      skipped.push(`${id}: no jobs-table row after the ledger started, review it by hand`)
      continue
    }
    const dir = path.join(root, id)
    chosen.push({ id, path: dir, mtimeMs: mtimeOf(dir) })
  }
  return chosen
}

function verifiedMember(counts: Map<string, number> | undefined, entry: MeasuredCandidate): boolean {
  if (counts === undefined) return false
  const inside = counts.get(entry.id)
  return inside !== undefined && inside === entry.entries && entry.entries > 0
}

function emptyArchiveResult(skipped: string[]): JobArchiveResult {
  return { archive: null, manifest: null, archived: [], skipped, bytes: 0, entries: 0 }
}

function buildManifest(
  agentHome: string,
  root: string,
  target: ArchiveTarget,
  ledger: JobLedger | undefined,
  entries: JobArchiveEntry[],
): JobArchiveManifest {
  const startMs = ledger?.startMs ?? null
  return {
    version: JOB_ARCHIVE_VERSION,
    archive: target.name,
    createdAt: new Date().toISOString(),
    agentHome,
    jobsDir: root,
    restore: `tar -xzf ${target.file} -C ${root} <id>`,
    ledgerStart: startMs === null ? null : new Date(startMs).toISOString(),
    bytes: entries.reduce((total, entry) => total + entry.bytes, 0),
    entries,
  }
}

function restoreWanted(manifest: JobArchiveManifest, ids: string[] | undefined, skipped: string[]): string[] {
  if (ids === undefined) return manifest.entries.map((entry) => entry.id)
  const wanted: string[] = []
  for (const raw of ids) {
    const id = typeof raw === "string" ? raw.trim() : ""
    const problem = idProblem(id)
    if (problem !== undefined) {
      skipped.push(`${id === "" ? String(raw) : id}: ${problem}`)
      continue
    }
    wanted.push(id)
  }
  return wanted
}

function nextArchiveTarget(agentHome: string): ArchiveTarget {
  const root = jobsArchiveDir(agentHome)
  const stamp = jobTimestamp(new Date())
  for (let n = 1; n <= JOB_ARCHIVE_SEQUENCE_MAX; n += 1) {
    const name = `${stamp}-${n}.tar.gz`
    const manifestName = `${stamp}-${n}.manifest.json`
    const file = path.join(root, name)
    if (existsSync(file) || existsSync(path.join(root, manifestName))) continue
    return { name, file, manifestName, manifestFile: path.join(root, manifestName) }
  }
  throw new Error(`could not pick a free job archive name for ${stamp}`)
}

function manifestEntries(value: unknown): JobArchiveEntry[] {
  if (!Array.isArray(value)) return []
  const entries: JobArchiveEntry[] = []
  for (const raw of value) {
    const record = asRecord(raw)
    if (record === undefined) continue
    const id = typeof record.id === "string" ? record.id : ""
    if (!isJobId(id)) continue
    entries.push({
      id,
      path: typeof record.path === "string" ? record.path : "",
      bytes: count(record.bytes),
      entries: count(record.entries),
      mtimeMs: count(record.mtimeMs),
      verified: record.verified === true,
    })
  }
  return entries
}

function count(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.trunc(value))
  return 0
}

async function tarEntryCounts(file: string): Promise<Map<string, number> | undefined> {
  let listing: string
  try {
    listing = await runTar(["-tzf", file])
  } catch {
    return undefined
  }
  const counts = new Map<string, number>()
  for (const line of listing.split("\n")) {
    const name = line.trim()
    if (name === "") continue
    const id = name.split("/")[0] ?? ""
    if (!isJobId(id)) continue
    counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  return counts
}

function runTar(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("tar", args, { stdio: ["ignore", "pipe", "pipe"] })
    const timer = setTimeout(() => child.kill("SIGKILL"), JOB_ARCHIVE_TIMEOUT_MS)
    let stdout = ""
    let stderr = ""
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8")
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8")
    })
    child.on("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      if (code === 0) {
        resolve(stdout)
        return
      }
      reject(new Error(`${args[0] ?? "tar"} failed (${code ?? "signal"}): ${stderr.trim().slice(0, 300)}`))
    })
  })
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
