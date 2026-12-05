import { statSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { jobPaths, listJobs, readJob, readJobLogRaw } from "../jobs/store.ts"
import { renderStream } from "../jobs/stream.ts"
import type { JobState, JobView } from "../jobs/store.ts"
import { getIntSetting } from "../settings/settings.ts"
import { sendJson } from "./http.ts"
import { ORPHAN_JOBS_SEGMENT, ORPHAN_RESTORE_SEGMENT, handleOrphanJobsRoute } from "./jobs-orphans.ts"
import { intParam, methodNotAllowed } from "./route-shared.ts"
import type { AppContext, SummaryCache } from "./route-shared.ts"

const SUMMARY_MAX_LINES = 15
const SUMMARY_MAX_CHARS = 3_000
const TRUNCATION_MARK = "…"

export const DETAIL_MAX_CHARS = 60_000

export const DETAIL_TAIL_CHARS = 400

export const JOB_SUMMARY_CACHE_MAX = 512

export class JobSummaryStore implements SummaryCache {
  private readonly entries = new Map<string, Record<string, unknown>>()

  private readonly limit: number

  constructor(limit: number = JOB_SUMMARY_CACHE_MAX) {
    this.limit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : JOB_SUMMARY_CACHE_MAX
  }

  get(key: string): Record<string, unknown> | undefined {
    const hit = this.entries.get(key)
    if (hit === undefined) return undefined
    this.entries.delete(key)
    this.entries.set(key, hit)
    return hit
  }

  set(key: string, value: Record<string, unknown>): void {
    this.entries.delete(key)
    while (this.entries.size >= this.limit) {
      const oldest = this.entries.keys().next()
      if (oldest.done === true) break
      this.entries.delete(oldest.value)
    }
    this.entries.set(key, value)
  }

  size(): number {
    return this.entries.size
  }

  clear(): void {
    this.entries.clear()
  }
}

function logStamp(agentHome: string, id: string): string {
  try {
    const info = statSync(jobPaths(agentHome, id).logPath)
    return `${info.size}:${Math.floor(info.mtimeMs)}`
  } catch {
    return ""
  }
}

export function clampListLimit(raw: string | null): number {
  const parsed = intParam(raw)
  if (parsed === undefined || parsed <= 0) return getIntSetting("jobsListLimit")
  return Math.min(parsed, getIntSetting("jobsListLimitMax"))
}

export function clampListOffset(raw: string | null): number {
  const parsed = intParam(raw)
  return parsed === undefined || parsed <= 0 ? 0 : parsed
}

export function isStoppableState(state: JobState): boolean {
  return state === "running" || state === "queued"
}

export async function handleJobsRoute(
  response: ServerResponse,
  ctx: AppContext,
  method: string,
  id = "",
  url?: URL,
  action = "",
  request?: IncomingMessage,
): Promise<void> {
  if (id === ORPHAN_JOBS_SEGMENT && (action === "" || action === ORPHAN_RESTORE_SEGMENT) && request !== undefined) {
    await handleOrphanJobsRoute(request, response, ctx, method, url, action)
    return
  }
  if (id !== "" && action !== "") {
    await handleJobAction(response, ctx, method, id, action)
    return
  }
  if (method !== "GET") {
    methodNotAllowed(response, method)
    return
  }
  if (id !== "") {
    handleJobDetail(response, ctx, id)
    return
  }
  const limit = clampListLimit(url?.searchParams.get("limit") ?? null)
  const offset = clampListOffset(url?.searchParams.get("offset") ?? null)
  sendJson(response, 200, {
    jobs: listJobs(ctx.agentHome, { limit, offset }).map((job) => jobSummary(job, ctx.agentHome, ctx.jobSummaries)),
  })
}

async function handleJobAction(
  response: ServerResponse,
  ctx: AppContext,
  method: string,
  id: string,
  action: string,
): Promise<void> {
  if (action !== "stop") {
    sendJson(response, 404, { error: `no such job action: ${action}` })
    return
  }
  const job = readJob(ctx.agentHome, id)
  if (job === undefined) {
    sendJson(response, 404, { error: `no such job: ${id}` })
    return
  }
  if (method === "GET") {
    sendJson(response, 200, { id: job.id, state: job.state, stoppable: isStoppableState(job.state) })
    return
  }
  if (method !== "POST") {
    methodNotAllowed(response, method)
    return
  }
  await stopJob(response, ctx, id)
}

async function stopJob(response: ServerResponse, ctx: AppContext, id: string): Promise<void> {
  const reply = await ctx.jobs.stop(id)
  if (reply.ok) {
    ctx.wake?.suppress(id)
    sendJson(response, 200, { stopped: true, id })
    return
  }
  const after = readJob(ctx.agentHome, id)
  const state = after?.state ?? "lost"
  if (!isStoppableState(state)) {
    sendJson(response, 200, { stopped: false, id, state })
    return
  }
  sendJson(response, 409, { stopped: false, id, state, error: reply.output })
}

function handleJobDetail(response: ServerResponse, ctx: AppContext, id: string): void {
  const job = readJob(ctx.agentHome, id)
  if (job === undefined) {
    sendJson(response, 404, { error: `no such job: ${id}` })
    return
  }
  const raw = readJobLogRaw(ctx.agentHome, id, DETAIL_MAX_CHARS * 4)
  const full = renderStream(raw, { maxLines: 0 }).trimEnd()
  const lines = full === "" ? [] : full.split("\n")
  const clipped = full.length > DETAIL_MAX_CHARS ? full.slice(full.length - DETAIL_MAX_CHARS) : full
  const truncated = clipped.length < full.length
  sendJson(response, 200, {
    job: jobSummary(job, ctx.agentHome),
    log: clipped,
    lines: lines.length,
    truncated,
    tail: lines.slice(-DETAIL_TAIL_CHARS).join("\n"),
  })
}

export function jobSummary(job: JobView, agentHome?: string, cache?: SummaryCache): Record<string, unknown> {
  const summary: Record<string, unknown> = {
    id: job.id,
    state: job.state,
    task: job.task,
    startedAt: job.startedAt,
    elapsedMs: job.elapsedMs,
    queuedMs: typeof job.queuedMs === "number" ? job.queuedMs : null,
    code: typeof job.code === "number" ? job.code : null,
    focusId: typeof job.focusId === "string" && job.focusId !== "" ? job.focusId : null,
  }

  if (agentHome === undefined) {
    summary.output = ""
    return summary
  }
  const stamp = logStamp(agentHome, job.id)
  const key = `${job.id}\u0000${stamp}`
  if (cache !== undefined && stamp !== "") {
    const hit = cache.get(key)
    if (hit !== undefined && typeof hit.output === "string") {
      summary.output = hit.output
      return summary
    }
  }
  const full = renderStream(readJobLogRaw(agentHome, job.id, 64 * 1024), { maxLines: 0 }).trimEnd()
  const lines = full === "" ? [] : full.split("\n")
  const byLines = lines.length > SUMMARY_MAX_LINES ? lines.slice(-SUMMARY_MAX_LINES).join("\n") : full
  const byChars = byLines.length > SUMMARY_MAX_CHARS ? byLines.slice(-SUMMARY_MAX_CHARS) : byLines
  const truncated = lines.length > SUMMARY_MAX_LINES || byChars.length < byLines.length
  summary.output = truncated && !byChars.startsWith(TRUNCATION_MARK) ? `${TRUNCATION_MARK}${byChars}` : byChars
  if (cache !== undefined && stamp !== "") cache.set(key, { output: summary.output })
  return summary
}
