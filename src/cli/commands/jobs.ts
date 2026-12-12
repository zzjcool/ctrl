import { API_ROOT } from "../../shared/protocol.ts"
import { errorMessage } from "../../shared/strings.ts"
import { apiRequest, flatLine, requestOf, writers } from "../http.ts"
import type { ClientOptions } from "../http.ts"

export const JOBS_PATH = `${API_ROOT}/jobs`

export const DEFAULT_JOB_LINES = 40

const JOB_TASK_CHARS = 120

export interface CliJob {
  id?: string
  state?: string
  task?: string
  startedAt?: string
  elapsedMs?: number
  queuedMs?: number | null
  code?: number | null
  focusId?: string | null
  output?: string
}

export interface CliJobsPayload {
  jobs?: CliJob[]
}

export interface CliJobDetail {
  job?: CliJob
  log?: string
  lines?: number
  truncated?: boolean
  tail?: string
  offset?: number
  hasMore?: boolean
}

export interface CliJobStop {
  stopped?: boolean
  id?: string
  state?: string
  error?: string
}

export interface CliJobSteer {
  ok?: boolean
  id?: string
  mode?: string
  disposition?: string
  reason?: string
  error?: string
}

export interface JobsListOptions extends ClientOptions {
  state?: string
}

export interface JobTargetOptions extends ClientOptions {
  id: string
}

export interface JobShowOptions extends JobTargetOptions {
  lines?: number
}

export interface JobSteerOptions extends JobTargetOptions {
  text: string
  followUp?: boolean
}

export function jobPath(id: string): string {
  return `${JOBS_PATH}/${encodeURIComponent(id)}`
}

export function jobStopPath(id: string): string {
  return `${jobPath(id)}/stop`
}

export function jobSteerPath(id: string): string {
  return `${jobPath(id)}/steer`
}

export async function runJobsListCommand(options: JobsListOptions): Promise<number> {
  const { out, err } = writers(options)
  try {
    const payload = await apiRequest<CliJobsPayload>(JOBS_PATH, requestOf(options))
    out(options.json ? JSON.stringify(payload, null, 2) : formatJobs(payload, options.state))
    return 0
  } catch (error) {
    err(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

export async function runJobsShowCommand(options: JobShowOptions): Promise<number> {
  const { out, err } = writers(options)
  const lines = options.lines ?? DEFAULT_JOB_LINES
  try {
    const payload = await apiRequest<CliJobDetail>(jobPath(options.id), requestOf(options))
    out(options.json ? JSON.stringify(payload, null, 2) : formatJobDetail(payload, lines))
    return 0
  } catch (error) {
    err(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

export async function runJobsStopCommand(options: JobTargetOptions): Promise<number> {
  const { out, err } = writers(options)
  try {
    const reply = await apiRequest<CliJobStop>(jobStopPath(options.id), { ...requestOf(options), method: "POST" })
    out(options.json ? JSON.stringify(reply, null, 2) : formatJobStop(reply, options.id))
    return 0
  } catch (error) {
    err(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

export async function runJobsSteerCommand(options: JobSteerOptions): Promise<number> {
  const { out, err } = writers(options)
  const mode = options.followUp === true ? "follow_up" : "steer"
  try {
    const reply = await apiRequest<CliJobSteer>(jobSteerPath(options.id), {
      ...requestOf(options),
      method: "POST",
      body: { text: options.text, mode },
    })
    out(options.json ? JSON.stringify(reply, null, 2) : formatJobSteer(reply, options.id, mode))
    return 0
  } catch (error) {
    err(`ctrl: ${errorMessage(error)}`)
    return 1
  }
}

export function formatJobs(payload: CliJobsPayload, state?: string): string {
  const jobs = filterState(payload.jobs ?? [], state)
  if (jobs.length === 0) return state === undefined ? "no jobs" : `no jobs in state ${state}`
  const stateWidth = Math.max(...jobs.map((job) => (job.state ?? "unknown").length))
  return jobs
    .map((job) => {
      const elapsed = typeof job.elapsedMs === "number" ? formatDuration(job.elapsedMs) : "-"
      const focus = job.focusId === undefined || job.focusId === null ? "" : `  focus ${job.focusId}`
      return `${job.id ?? "?"}  ${(job.state ?? "unknown").padEnd(stateWidth)}  ${elapsed.padStart(7)}  ${flatLine(job.task ?? "", JOB_TASK_CHARS)}${focus}`
    })
    .join("\n")
}

export function formatJobDetail(payload: CliJobDetail, lines: number): string {
  const job = payload.job ?? {}
  const out = [`${job.id ?? "job"} — ${job.state ?? "unknown"}`]
  out.push(`  task: ${flatLine(job.task ?? "", JOB_TASK_CHARS)}`)
  out.push(`  started: ${job.startedAt ?? "-"}   elapsed: ${typeof job.elapsedMs === "number" ? formatDuration(job.elapsedMs) : "-"}   code: ${job.code ?? "-"}`)
  const body = payload.log !== undefined && payload.log !== "" ? payload.log : (payload.tail ?? "")
  const rows = body === "" ? [] : body.split("\n")
  const tail = rows.slice(-Math.max(1, lines))
  out.push(`  log: last ${tail.length} of ${rows.length} line${rows.length === 1 ? "" : "s"}${payload.truncated === true ? " (the server clipped the rest)" : ""}`)
  for (const row of tail) out.push(`    ${row}`)
  return out.join("\n")
}

export function formatJobStop(reply: CliJobStop, id: string): string {
  const jobId = reply.id ?? id
  if (reply.stopped === true) return `stopped ${jobId}`
  return `${jobId} is not running (state ${reply.state ?? "unknown"})`
}

export function formatJobSteer(reply: CliJobSteer, id: string, mode: string): string {
  const jobId = reply.id ?? id
  if (reply.ok === true) return `steered ${jobId} (${mode}, ${reply.disposition ?? "queued"})`
  const reason = reply.reason ?? "rejected"
  return `${jobId} cannot take a ${mode}: ${reason}${reply.error === undefined ? "" : ` — ${reply.error}`}`
}

function filterState(jobs: readonly CliJob[], state: string | undefined): CliJob[] {
  const wanted = state?.trim().toLowerCase()
  if (wanted === undefined || wanted === "") return [...jobs]
  return jobs.filter((job) => (job.state ?? "").toLowerCase() === wanted)
}

function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1_000))
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}m${seconds % 60 === 0 ? "" : `${seconds % 60}s`}`
  const hours = Math.floor(seconds / 3_600)
  const minutes = Math.floor((seconds % 3_600) / 60)
  return `${hours}h${minutes === 0 ? "" : `${minutes}m`}`
}
