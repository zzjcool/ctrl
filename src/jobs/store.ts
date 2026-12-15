import { randomBytes } from "node:crypto"
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, renameSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { isSettledOutcome } from "../ports/worker.ts"
import type { SettledOutcome } from "../ports/worker.ts"
import { getIntSetting } from "../settings/settings.ts"
import { HOST_CONFIG_FILENAME, HOST_SETTLED_FILENAME } from "../workers/host-protocol.ts"
import { errorMessage, oneLine, utcStamp } from "../shared/strings.ts"
import { workerRole } from "./roles.ts"

export const JOBS_DIRNAME = "jobs"
export const META_FILENAME = "meta.json"
export const LOG_FILENAME = "out.log"
export const OUTCOME_FILENAME = "outcome.json"
export const PI_DIRNAME = "pi"

export const JOB_ID_PATTERN = /^\d{8}T\d{6}Z-[a-z0-9]{6}$/

export const MAX_OUTPUT_CHARS = 20_000

export const DEFAULT_TAIL_LINES = 40

export { DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT } from "./limits.ts"

export const DEFAULT_STATUS_LIST = 10

export type JobState = "queued" | "running" | "exited" | "failed" | "killed" | "lost"

export interface JobUsage {
  calls: number
  promptTokens: number
  completionTokens: number
  cachedTokens: number
  model?: string
}

export function countTokens(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.trunc(value))
  if (typeof value === "bigint") return Math.max(0, Number(value))
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number.parseInt(value.trim(), 10)
  return 0
}

export function normalizeJobUsage(value: unknown): JobUsage | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const candidate = value as Record<string, unknown>
  const usage: JobUsage = {
    calls: countTokens(candidate.calls),
    promptTokens: countTokens(candidate.promptTokens),
    completionTokens: countTokens(candidate.completionTokens),
    cachedTokens: countTokens(candidate.cachedTokens),
  }
  const model = typeof candidate.model === "string" ? candidate.model.trim() : ""
  if (model !== "") usage.model = model
  if (usage.calls === 0 && usage.promptTokens + usage.completionTokens === 0) return undefined
  return usage
}

export type JobBackend = "job" | "inprocess"

export interface JobMeta {
  id: string
  task: string
  cwd: string
  model: string
  thinking: string
  backend?: JobBackend
  role?: string
  startedAt?: string
  pid: number

  queuedAt?: number

  focusId?: string

  worktree?: string

  branch?: string

  repoRoot?: string

  continuedFrom?: string

  usageFrom?: number

  usage?: JobUsage

  settledAt?: string

  settleOutcome?: SettledOutcome

  exitedAt?: string
  code?: number | null
  signal?: string | null
  finalizingAt?: string

  notifiedAt?: string

  hostPid?: number

  socketPath?: string

  orphaned?: boolean

  orphanReason?: string

  recovered?: boolean

  repoAlert?: string

  repoStartAlert?: string
}

export interface JobView extends Omit<JobMeta, "startedAt"> {
  startedAt: string
  state: JobState
  elapsedMs: number

  queuedMs?: number

  neverStarted?: boolean
}

export interface JobPaths {
  id: string
  dir: string
  metaPath: string
  logPath: string
  piDir: string
  hostConfigPath: string
  settledPath: string
}

export function jobsDir(agentHome: string): string {
  return path.join(agentHome, JOBS_DIRNAME)
}

export function isJobId(value: unknown): value is string {
  return typeof value === "string" && JOB_ID_PATTERN.test(value)
}

export function jobTimestamp(date: Date): string {
  return utcStamp(date)
}

export function jobSuffix(): string {
  return randomBytes(4).toString("hex").slice(0, 6)
}

export function newJobId(now: Date = new Date(), suffix: string = jobSuffix()): string {
  return `${jobTimestamp(now)}-${suffix}`
}

export function jobPaths(agentHome: string, id: string): JobPaths {
  if (!isJobId(id)) throw new Error(`invalid job id: ${id}`)
  const dir = path.join(jobsDir(agentHome), id)
  return {
    id,
    dir,
    metaPath: path.join(dir, META_FILENAME),
    logPath: path.join(dir, LOG_FILENAME),
    piDir: path.join(dir, PI_DIRNAME),
    hostConfigPath: path.join(dir, HOST_CONFIG_FILENAME),
    settledPath: path.join(dir, HOST_SETTLED_FILENAME),
  }
}

export function createJobPaths(
  agentHome: string,
  now: Date = new Date(),
  newId: () => string = () => newJobId(now),
): JobPaths {
  mkdirSync(jobsDir(agentHome), { recursive: true })
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const id = newId()
    const paths = jobPaths(agentHome, id)
    try {
      mkdirSync(paths.dir, { recursive: false })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue
      throw error
    }
    mkdirSync(paths.piDir, { recursive: true })
    return paths
  }
  throw new Error("could not allocate a job id (8 collisions in one second?)")
}

export function writeJobMeta(agentHome: string, meta: JobMeta): JobMeta {
  const paths = jobPaths(agentHome, meta.id)
  mkdirSync(paths.dir, { recursive: true })
  const record: JobMeta = {
    id: meta.id,
    task: meta.task,
    cwd: meta.cwd,
    model: meta.model,
    thinking: meta.thinking,
    pid: meta.pid,
  }
  const role = workerRole(meta.role)
  if (role !== undefined) record.role = role
  if (meta.backend === "inprocess" || meta.backend === "job") record.backend = meta.backend
  if (typeof meta.startedAt === "string" && meta.startedAt !== "") record.startedAt = meta.startedAt
  if (typeof meta.queuedAt === "number" && Number.isFinite(meta.queuedAt)) record.queuedAt = meta.queuedAt
  if (typeof meta.focusId === "string" && meta.focusId !== "") record.focusId = meta.focusId
  if (typeof meta.worktree === "string" && meta.worktree !== "") record.worktree = meta.worktree
  if (typeof meta.branch === "string" && meta.branch !== "") record.branch = meta.branch
  if (typeof meta.repoRoot === "string" && meta.repoRoot !== "") record.repoRoot = meta.repoRoot
  if (typeof meta.continuedFrom === "string" && meta.continuedFrom !== "") record.continuedFrom = meta.continuedFrom
  if (typeof meta.usageFrom === "number" && Number.isFinite(meta.usageFrom) && meta.usageFrom >= 0) {
    record.usageFrom = Math.floor(meta.usageFrom)
  }
  const usage = normalizeJobUsage(meta.usage)
  if (usage !== undefined) record.usage = usage
  if (typeof meta.settledAt === "string" && meta.settledAt !== "") record.settledAt = meta.settledAt
  if (isSettledOutcome(meta.settleOutcome)) record.settleOutcome = meta.settleOutcome
  if (typeof meta.exitedAt === "string" && meta.exitedAt !== "") record.exitedAt = meta.exitedAt
  if (meta.code !== undefined) record.code = meta.code
  if (meta.signal !== undefined) record.signal = meta.signal
  if (typeof meta.finalizingAt === "string" && meta.finalizingAt !== "") record.finalizingAt = meta.finalizingAt
  if (typeof meta.notifiedAt === "string" && meta.notifiedAt !== "") record.notifiedAt = meta.notifiedAt
  if (typeof meta.hostPid === "number" && Number.isInteger(meta.hostPid) && meta.hostPid > 0) record.hostPid = meta.hostPid
  if (typeof meta.socketPath === "string" && meta.socketPath !== "") record.socketPath = meta.socketPath
  if (meta.orphaned === true) record.orphaned = true
  if (typeof meta.orphanReason === "string" && meta.orphanReason !== "") record.orphanReason = meta.orphanReason
  if (meta.recovered === true) record.recovered = true
  if (typeof meta.repoAlert === "string" && meta.repoAlert !== "") record.repoAlert = meta.repoAlert
  if (typeof meta.repoStartAlert === "string" && meta.repoStartAlert !== "") record.repoStartAlert = meta.repoStartAlert

  const tmp = `${paths.metaPath}.tmp`
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, "utf8")
  renameSync(tmp, paths.metaPath)
  return record
}

export function readJobMeta(agentHome: string, id: string): JobMeta | undefined {
  if (!isJobId(id)) return undefined
  let raw: string
  try {
    raw = readFileSync(jobPaths(agentHome, id).metaPath, "utf8")
  } catch {
    return undefined
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== "object" || parsed === null) return undefined
    const candidate = parsed as Partial<JobMeta>
    const startedAt = typeof candidate.startedAt === "string" && candidate.startedAt !== "" ? candidate.startedAt : undefined
    const queuedAt = typeof candidate.queuedAt === "number" && Number.isFinite(candidate.queuedAt) ? candidate.queuedAt : undefined
    if (startedAt === undefined && queuedAt === undefined) return undefined
    const meta: JobMeta = {
      id,
      task: typeof candidate.task === "string" ? candidate.task : "",
      cwd: typeof candidate.cwd === "string" ? candidate.cwd : "",
      model: typeof candidate.model === "string" ? candidate.model : "",
      thinking: typeof candidate.thinking === "string" ? candidate.thinking : "",
      pid: typeof candidate.pid === "number" && Number.isInteger(candidate.pid) ? candidate.pid : 0,
    }
    const role = workerRole(candidate.role)
    if (role !== undefined) meta.role = role
    if (candidate.backend === "inprocess" || candidate.backend === "job") meta.backend = candidate.backend
    if (startedAt !== undefined) meta.startedAt = startedAt
    if (queuedAt !== undefined) meta.queuedAt = queuedAt
    if (typeof candidate.focusId === "string" && candidate.focusId !== "") meta.focusId = candidate.focusId
    if (typeof candidate.worktree === "string" && candidate.worktree !== "") meta.worktree = candidate.worktree
    if (typeof candidate.branch === "string" && candidate.branch !== "") meta.branch = candidate.branch
    if (typeof candidate.repoRoot === "string" && candidate.repoRoot !== "") meta.repoRoot = candidate.repoRoot
    if (typeof candidate.continuedFrom === "string" && candidate.continuedFrom !== "") {
      meta.continuedFrom = candidate.continuedFrom
    }
    if (typeof candidate.usageFrom === "number" && Number.isFinite(candidate.usageFrom) && candidate.usageFrom >= 0) {
      meta.usageFrom = Math.floor(candidate.usageFrom)
    }
    const usage = normalizeJobUsage(candidate.usage)
    if (usage !== undefined) meta.usage = usage
    if (typeof candidate.settledAt === "string" && candidate.settledAt !== "") meta.settledAt = candidate.settledAt
    if (isSettledOutcome(candidate.settleOutcome)) meta.settleOutcome = candidate.settleOutcome
    if (typeof candidate.exitedAt === "string" && candidate.exitedAt !== "") meta.exitedAt = candidate.exitedAt
    if (typeof candidate.code === "number" || candidate.code === null) meta.code = candidate.code
    if (typeof candidate.signal === "string" || candidate.signal === null) meta.signal = candidate.signal
    if (typeof candidate.finalizingAt === "string" && candidate.finalizingAt !== "") meta.finalizingAt = candidate.finalizingAt
    if (typeof candidate.notifiedAt === "string" && candidate.notifiedAt !== "") meta.notifiedAt = candidate.notifiedAt
    if (typeof candidate.hostPid === "number" && Number.isInteger(candidate.hostPid) && candidate.hostPid > 0) {
      meta.hostPid = candidate.hostPid
    }
    if (typeof candidate.socketPath === "string" && candidate.socketPath !== "") meta.socketPath = candidate.socketPath
    if (candidate.orphaned === true) meta.orphaned = true
    if (typeof candidate.orphanReason === "string" && candidate.orphanReason !== "") meta.orphanReason = candidate.orphanReason
    if (candidate.recovered === true) meta.recovered = true
    if (typeof candidate.repoAlert === "string" && candidate.repoAlert !== "") meta.repoAlert = candidate.repoAlert
    if (typeof candidate.repoStartAlert === "string" && candidate.repoStartAlert !== "") meta.repoStartAlert = candidate.repoStartAlert
    return meta
  } catch {
    return undefined
  }
}

export function updateJobMeta(agentHome: string, id: string, patch: Partial<Omit<JobMeta, "id">>): JobMeta | undefined {
  const meta = readJobMeta(agentHome, id)
  if (meta === undefined) return undefined
  return writeJobMeta(agentHome, { ...meta, ...patch })
}

export function recordDelegateWorktree(agentHome: string, id: string, worktree: string | undefined): string[] {
  if (worktree === undefined) return []
  try {
    updateJobMeta(agentHome, id, { worktree })
  } catch (error) {
    return [`could not record the worktree in the job meta: ${errorMessage(error)}`]
  }
  return []
}

export interface DelegateRefs {
  worktree?: string
  branch?: string
  repoRoot?: string
}

export function recordDelegateRefs(agentHome: string, id: string, refs: DelegateRefs): string[] {
  if (refs.worktree === undefined) return []
  const patch: Partial<Omit<JobMeta, "id">> = { worktree: refs.worktree }
  if (refs.branch !== undefined) patch.branch = refs.branch
  if (refs.repoRoot !== undefined) patch.repoRoot = refs.repoRoot
  if (Object.keys(patch).length === 0) return []
  try {
    updateJobMeta(agentHome, id, patch)
  } catch (error) {
    return [`could not record the worktree refs in the job meta: ${errorMessage(error)}`]
  }
  return []
}

export function jobSessionFiles(agentHome: string, id: string): string[] {
  if (!isJobId(id)) return []
  const dir = jobPaths(agentHome, id).piDir
  let names: string[]
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(".jsonl"))
  } catch {
    return []
  }
  return names.map((name) => path.join(dir, name)).sort()
}

export function latestJobSession(agentHome: string, id: string): string | undefined {
  let newest: { file: string; mtime: number } | undefined
  for (const file of jobSessionFiles(agentHome, id)) {
    let mtime: number
    try {
      mtime = statSync(file).mtimeMs
    } catch {
      continue
    }
    if (newest === undefined || mtime > newest.mtime) newest = { file, mtime }
  }
  return newest?.file
}

export function resolveJobSession(
  agentHome: string,
  id: string,
  depth: number = 0,
  visited: Set<string> = new Set(),
): string | undefined {
  if (visited.has(id)) return undefined
  visited.add(id)
  const own = latestJobSession(agentHome, id)
  if (own !== undefined) return own
  if (depth >= 64) return undefined
  const parent = readJobMeta(agentHome, id)?.continuedFrom
  if (parent === undefined || !isJobId(parent)) return undefined
  return resolveJobSession(agentHome, parent, depth + 1, visited)
}

export function jobStart(meta: JobMeta): string {
  if (typeof meta.startedAt === "string" && meta.startedAt !== "") return meta.startedAt
  if (typeof meta.queuedAt !== "number" || !Number.isFinite(meta.queuedAt)) return ""
  const date = new Date(meta.queuedAt)
  return Number.isFinite(date.getTime()) ? date.toISOString() : ""
}

export function isQueuedJob(meta: JobMeta): boolean {
  if (typeof meta.startedAt === "string" && meta.startedAt !== "") return false
  if (typeof meta.exitedAt === "string" && meta.exitedAt !== "") return false
  if (meta.pid !== 0) return false
  return typeof meta.queuedAt === "number" && Number.isFinite(meta.queuedAt)
}

export function queueWaitMs(meta: JobMeta): number | undefined {
  if (isQueuedJob(meta)) return undefined
  if (typeof meta.queuedAt !== "number" || !Number.isFinite(meta.queuedAt)) return undefined
  if (typeof meta.startedAt !== "string" || meta.startedAt === "") return undefined
  const started = Date.parse(meta.startedAt)
  if (!Number.isFinite(started)) return undefined
  return Math.max(0, started - meta.queuedAt)
}

export interface JobOutcome {
  state: "done" | "partial" | "dropped"
  detail: string
  at: string
  step?: string
}

export const JOB_OUTCOME_STATES = ["done", "partial", "dropped"] as const

export const JOB_OUTCOME_DETAIL_MAX = 160

export function isJobOutcomeState(value: unknown): value is JobOutcome["state"] {
  return typeof value === "string" && (JOB_OUTCOME_STATES as readonly string[]).includes(value)
}

export function jobOutcomePath(agentHome: string, id: string): string {
  return path.join(jobPaths(agentHome, id).dir, OUTCOME_FILENAME)
}

export function writeJobOutcome(
  agentHome: string,
  id: string,
  outcome: { state: JobOutcome["state"]; detail?: string; step?: string; now?: Date },
): JobOutcome | undefined {
  if (!isJobId(id)) return undefined
  const detail = oneLine(outcome.detail ?? "")
  const record: JobOutcome = {
    state: outcome.state,
    detail: detail.length > JOB_OUTCOME_DETAIL_MAX ? `${detail.slice(0, JOB_OUTCOME_DETAIL_MAX)}…` : detail,
    at: (outcome.now ?? new Date()).toISOString(),
  }
  if (typeof outcome.step === "string" && outcome.step.trim() !== "") record.step = outcome.step.trim()
  const file = jobOutcomePath(agentHome, id)
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, "utf8")
  renameSync(tmp, file)
  return record
}

export function readJobOutcome(agentHome: string, id: string): JobOutcome | undefined {
  if (!isJobId(id)) return undefined
  let raw: string
  try {
    raw = readFileSync(jobOutcomePath(agentHome, id), "utf8")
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
  const candidate = parsed as Partial<JobOutcome>
  if (!isJobOutcomeState(candidate.state)) return undefined
  const record: JobOutcome = {
    state: candidate.state,
    detail: typeof candidate.detail === "string" ? candidate.detail : "",
    at: typeof candidate.at === "string" ? candidate.at : "",
  }
  if (typeof candidate.step === "string" && candidate.step !== "") record.step = candidate.step
  return record
}

export function isJobActiveOnDisk(agentHome: string, id: string): boolean {
  const meta = readJobMeta(agentHome, id)
  if (meta === undefined) return false
  const state = deriveState(meta)
  return state === "queued" || state === "running"
}

export function hasSettledFrame(agentHome: string, id: string): boolean {
  if (!isJobId(id)) return false
  try {
    return statSync(jobPaths(agentHome, id).settledPath).isFile()
  } catch {
    return false
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

export function isProcessGroupAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return true
    return isProcessAlive(pid)
  }
}

export const FINALIZING_GRACE_MS = 30_000

export function isFinalizing(meta: JobMeta, now: number = Date.now()): boolean {
  if (typeof meta.finalizingAt !== "string" || meta.finalizingAt === "") return false
  const since = Date.parse(meta.finalizingAt)
  if (!Number.isFinite(since)) return false
  return now - since < FINALIZING_GRACE_MS
}

function settledState(meta: JobMeta): JobState | undefined {
  if (typeof meta.settledAt !== "string" || meta.settledAt === "") return undefined
  switch (meta.settleOutcome) {
    case "exited":
      return "exited"
    case "failed":
      return "failed"
    case "killed":
    case "cancelled":
      return "killed"
    default:
      return undefined
  }
}

export function deriveState(meta: JobMeta, now: number = Date.now()): JobState {
  if (meta.orphaned === true) return "exited"
  if (meta.recovered === true) return "exited"
  const settled = settledState(meta)
  if (settled !== undefined) return settled
  const finished = typeof meta.exitedAt === "string" && meta.exitedAt !== ""
  if (finished) {
    if (typeof meta.signal === "string" && meta.signal !== "") return "killed"
    if (meta.code === 0) return "exited"

    return "failed"
  }
  if (isFinalizing(meta, now)) {
    return typeof meta.startedAt === "string" && meta.startedAt !== "" ? "running" : "queued"
  }
  if (isQueuedJob(meta)) return "queued"

  return isProcessAlive(meta.pid) ? "running" : "lost"
}

export function elapsedMs(meta: JobMeta, now: number = Date.now()): number {
  const started = Date.parse(jobStart(meta))
  if (!Number.isFinite(started)) return 0
  const end = typeof meta.exitedAt === "string" && meta.exitedAt !== "" ? Date.parse(meta.exitedAt) : now
  const span = (Number.isFinite(end) ? end : now) - started
  return span > 0 ? span : 0
}

interface MetaCacheEntry {
  key: string
  meta: JobMeta | undefined
}

const META_CACHE_LIMIT = 8_192

const metaCache = new Map<string, MetaCacheEntry>()

export function jobMetaCacheSize(): number {
  return metaCache.size
}

export function __resetJobMetaCacheForTests(): void {
  metaCache.clear()
}

export function readJobMetaCached(agentHome: string, id: string): JobMeta | undefined {
  if (!isJobId(id)) return undefined
  const file = jobPaths(agentHome, id).metaPath
  let key: string
  try {
    const info = statSync(file)
    key = `${info.ino}:${info.mtimeMs}:${info.size}`
  } catch {
    metaCache.delete(file)
    return undefined
  }
  const hit = metaCache.get(file)
  if (hit !== undefined && hit.key === key) return hit.meta
  const meta = readJobMeta(agentHome, id)
  if (metaCache.size >= META_CACHE_LIMIT) metaCache.clear()
  metaCache.set(file, { key, meta })
  return meta
}

export function readJob(agentHome: string, id: string, now: number = Date.now()): JobView | undefined {
  return viewOfMeta(readJobMeta(agentHome, id), now)
}

function readJobCached(agentHome: string, id: string, now: number): JobView | undefined {
  return viewOfMeta(readJobMetaCached(agentHome, id), now)
}

function viewOfMeta(meta: JobMeta | undefined, now: number): JobView | undefined {
  if (meta === undefined) return undefined
  const view: JobView = {
    ...meta,
    startedAt: jobStart(meta),
    state: deriveState(meta, now),
    elapsedMs: elapsedMs(meta, now),
  }
  const queuedMs = queueWaitMs(meta)
  if (queuedMs !== undefined) view.queuedMs = queuedMs
  if (typeof meta.startedAt !== "string" || meta.startedAt === "") view.neverStarted = true
  return view
}

export function listJobIds(agentHome: string): string[] {
  let names: string[]
  try {
    names = readdirSync(jobsDir(agentHome), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && isJobId(entry.name))
      .map((entry) => entry.name)
  } catch {
    return []
  }
  return names.sort().reverse()
}

export interface FocusJobRef {
  id: string
  state: JobState
  task: string
  startedAt: string
  elapsedMs: number
}

export function jobsByFocus(agentHome: string, now: number = Date.now()): Map<string, FocusJobRef[]> {
  const index = new Map<string, FocusJobRef[]>()
  for (const id of listJobIds(agentHome)) {
    const meta = readJobMetaCached(agentHome, id)
    const focusId = meta?.focusId
    if (meta === undefined || focusId === undefined) continue
    const ref: FocusJobRef = {
      id: meta.id,
      state: deriveState(meta, now),
      task: meta.task,
      startedAt: jobStart(meta),
      elapsedMs: elapsedMs(meta, now),
    }
    const bucket = index.get(focusId)
    if (bucket === undefined) index.set(focusId, [ref])
    else bucket.push(ref)
  }
  for (const bucket of index.values()) {
    bucket.sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id))
  }
  return index
}

export function listJobs(
  agentHome: string,
  opts: { limit?: number; offset?: number; now?: number } = {},
): JobView[] {
  const now = opts.now ?? Date.now()
  const limit = opts.limit !== undefined && Number.isFinite(opts.limit) ? Math.floor(opts.limit) : getIntSetting("jobsListLimit")
  const offset = opts.offset !== undefined && Number.isFinite(opts.offset) ? Math.max(0, Math.floor(opts.offset)) : 0
  const jobs = listJobIds(agentHome)
    .map((id) => readJobCached(agentHome, id, now))
    .filter((job): job is JobView => job !== undefined)
  jobs.sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id))
  const window = offset > 0 ? jobs.slice(offset) : jobs
  return limit > 0 ? window.slice(0, limit) : window
}

export function countRunning(agentHome: string, now: number = Date.now()): number {
  return listJobs(agentHome, { limit: 0, now }).filter((job) => job.state === "running").length
}

export interface JobLog {
  text: string

  truncated: boolean
}

export function jobOutputBytes(agentHome: string, id: string): number {
  if (!isJobId(id)) return 0
  try {
    return statSync(jobPaths(agentHome, id).logPath).size
  } catch {
    return 0
  }
}

export function hasJobOutput(agentHome: string, id: string): boolean {
  return jobOutputBytes(agentHome, id) > 0
}

export function readJobLogRaw(agentHome: string, id: string, maxBytes: number = MAX_OUTPUT_CHARS * 100): string {
  if (!isJobId(id)) return ""
  try {
    return readTailText(jobPaths(agentHome, id).logPath, maxBytes).text
  } catch {
    return ""
  }
}

const TAIL_CACHE_LIMIT = 64
const tailCache = new Map<string, { key: string; text: string; truncated: boolean }>()

function readTailText(file: string, maxBytes: number): { text: string; truncated: boolean } {
  const stat = statSync(file)
  const key = `${stat.size}:${stat.mtimeMs}:${maxBytes}`
  const cached = tailCache.get(file)
  if (cached !== undefined && cached.key === key) return { text: cached.text, truncated: cached.truncated }
  const fd = openSync(file, "r")
  try {
    const size = stat.size
    const start = size > maxBytes ? size - maxBytes : 0
    const buffer = Buffer.alloc(size - start)
    readSync(fd, buffer, 0, buffer.length, start)
    const text = buffer.toString("utf8")
    const newline = start === 0 ? -1 : text.indexOf("\n")
    const result = { text: newline === -1 ? text : text.slice(newline + 1), truncated: start > 0 }
    tailCache.set(file, { key, ...result })
    if (tailCache.size > TAIL_CACHE_LIMIT) {
      const oldest = tailCache.keys().next().value
      if (oldest !== undefined) tailCache.delete(oldest)
    }
    return result
  } finally {
    closeSync(fd)
  }
}

export function readJobLog(
  agentHome: string,
  id: string,
  opts: { lines?: number; full?: boolean } = {},
): JobLog {
  if (!isJobId(id)) return { text: "", truncated: false }
  let raw: string
  let fileTruncated = false
  try {
    const tail = readTailText(jobPaths(agentHome, id).logPath, MAX_OUTPUT_CHARS * 100)
    raw = tail.text
    fileTruncated = tail.truncated
  } catch {
    return { text: "", truncated: false }
  }
  if (opts.full === true) {
    if (raw.length <= MAX_OUTPUT_CHARS) return { text: raw, truncated: fileTruncated }

    return { text: raw.slice(raw.length - MAX_OUTPUT_CHARS), truncated: true }
  }
  const lines = opts.lines !== undefined && Number.isFinite(opts.lines) ? Math.floor(opts.lines) : DEFAULT_TAIL_LINES
  return { text: tailLines(raw, lines), truncated: false }
}

export function tailLines(text: string, lines: number): string {
  if (!Number.isFinite(lines) || lines <= 0) return text
  const all = text.split("\n")
  if (all.length > 0 && all[all.length - 1] === "") all.pop()
  return all.slice(Math.max(0, all.length - Math.floor(lines))).join("\n")
}
