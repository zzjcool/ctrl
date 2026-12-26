import { statSync } from "node:fs"
import { actorFocusViewState } from "../kernel/focus/actor-state.ts"
import type { IncomingMessage, ServerResponse } from "node:http"
import { isDirectory } from "../jobs/git-inspect.ts"
import { liveJobUsage } from "../jobs/live-usage.ts"
import { clampTranscriptBefore, clampTranscriptSince, jobTranscriptDelta, jobTranscriptPage } from "../jobs/session-transcript.ts"
import { jobPaths, readJob, readJobLogRaw, resolveJobSession } from "../jobs/store.ts"
import { renderStream } from "../jobs/stream.ts"
import type { JobState, JobUsage, JobView } from "../jobs/store.ts"
import { listActorFocuses } from "../memory/focus-actor-ledger.ts"
import type { ActorFocusRecord } from "../memory/focus-actor-ledger.ts"
import type { FocusActorView } from "../focus/service.ts"
import { emptyFocusActorUsage } from "../ports/focus-actor.ts"
import type { FocusActorUsage } from "../ports/focus-actor.ts"
import { isWorkerSteerMode } from "../ports/worker.ts"
import type { WorkerImage, WorkerSteerMode } from "../ports/worker.ts"
import { getIntSetting } from "../settings/settings.ts"
import { noteSwallowed } from "./agent-routes.ts"
import { readJson, sendJson } from "./http.ts"
import { ORPHAN_JOBS_SEGMENT, ORPHAN_RESTORE_SEGMENT, handleOrphanJobsRoute } from "./jobs-orphans.ts"
import { intParam, methodNotAllowed } from "./route-shared.ts"
import type { AppContext, SummaryCache } from "./route-shared.ts"
import { oneLine } from "../shared/strings.ts"
import { cachedHot, invalidateHotCache, jobsSignature, listJobsCached, memorySignature } from "./hot-cache.ts"

const SUMMARY_MAX_LINES = 15
const SUMMARY_MAX_CHARS = 3_000
const SUMMARY_TASK_CHARS = 2_000
const TRUNCATION_MARK = "…"

export const DETAIL_MAX_CHARS = 60_000

const DETAIL_TAIL_CHARS = 400

const DETAIL_RAW_FACTOR = 4

const JOB_SUMMARY_CACHE_MAX = 512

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

export function lastLineOf(output: string): string {
  const lines = output.replace(/\r\n?/g, "\n").split("\n")
  const prefix = "assistant:"
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = oneLine(lines[index] ?? "")
    if (!line.startsWith(prefix)) continue
    const said = line.slice(prefix.length).trim()
    if (said !== "") return said
  }
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = oneLine(lines[index] ?? "")
    if (line !== "" && line !== prefix) return line
  }
  return ""
}

function logStamp(agentHome: string, id: string): string {
  try {
    const info = statSync(jobPaths(agentHome, id).logPath)
    return `${info.size}:${Math.floor(info.mtimeMs)}`
  } catch (error) {
    return noteSwallowed(`the log stamp for ${id}`, error, "")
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

export function clampDetailOffset(raw: string | null): number {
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
  if (method !== "GET" && method !== "HEAD") invalidateHotCache()
  if (id === ORPHAN_JOBS_SEGMENT && (action === "" || action === ORPHAN_RESTORE_SEGMENT) && request !== undefined) {
    await handleOrphanJobsRoute(request, response, ctx, method, url, action)
    return
  }
  if (id !== "" && action !== "") {
    await handleJobAction(response, ctx, method, id, action, request)
    return
  }
  if (method !== "GET") {
    methodNotAllowed(response, method)
    return
  }
  if (id !== "") {
    handleJobDetail(response, ctx, id, url)
    return
  }
  const limit = clampListLimit(url?.searchParams.get("limit") ?? null)
  const offset = clampListOffset(url?.searchParams.get("offset") ?? null)
  const payload = await cachedHot(ctx, jobsListCacheKey(ctx, limit, offset), () => ({
    jobs: listJobsCached(ctx.agentHome, { limit, offset }).map((job) => jobSummary(job, ctx.agentHome, ctx.jobSummaries)),
    focusActors: runningFocusActorSummaries(ctx),
  }))
  sendJson(response, 200, payload)
}

function jobsListCacheKey(ctx: AppContext, limit: number, offset: number): string | undefined {
  const agentHome = typeof ctx.agentHome === "string" ? ctx.agentHome : ""
  const jobs = jobsSignature(agentHome)
  if (jobs === undefined) return undefined
  let memory: string | undefined
  try {
    memory = memorySignature(ctx.memory.handle())
  } catch {
    return undefined
  }
  if (memory === undefined) return undefined
  return `jobs:${limit}:${offset}:${jobs}:${memory}`
}

type FocusActorSnapshot = ActorFocusRecord | FocusActorView

function isRunningFocusActor(actor: FocusActorSnapshot): boolean {
  return actorFocusViewState(actor.actorState, actor.actorStatus) === "doing"
}

function focusActorSnapshots(ctx: AppContext): FocusActorSnapshot[] {
  const service = ctx.focusActors
  if (service !== undefined) {
    try {
      return service.inspectFocus()
    } catch (error) {
      noteSwallowed("focus actors", error, undefined)
    }
  }
  try {
    const db = ctx.memory.handle()
    return db === undefined ? [] : listActorFocuses(db)
  } catch (error) {
    return noteSwallowed("focus actors", error, [])
  }
}

export function runningFocusActorCount(ctx: AppContext): number {
  return focusActorSnapshots(ctx).filter(isRunningFocusActor).length
}

function focusActorUsageOf(actor: FocusActorSnapshot): FocusActorUsage {
  return "usage" in actor && actor.usage !== undefined ? actor.usage : emptyFocusActorUsage()
}

function runningFocusActorSummaries(ctx: AppContext): Record<string, unknown>[] {
  return focusActorSnapshots(ctx)
    .filter(isRunningFocusActor)
    .map((actor) => ({
      focusId: actor.id,
      title: actor.title,
      status: actor.actorStatus,
      stageSummary: typeof actor.stageSummary === "string" ? actor.stageSummary : "",
      repo: typeof actor.repo === "string" ? actor.repo : "",
      usage: focusActorUsageOf(actor),
      updatedAt: actor.updatedAt,
      kind: "focus_actor",
    }))
}

const JOB_ACTIONS: readonly string[] = ["stop", "continue", "steer"]

async function handleJobAction(
  response: ServerResponse,
  ctx: AppContext,
  method: string,
  id: string,
  action: string,
  request?: IncomingMessage,
): Promise<void> {
  if (!JOB_ACTIONS.includes(action)) {
    sendJson(response, 404, { error: `no such job action: ${action}` })
    return
  }
  const job = readJob(ctx.agentHome, id)
  if (job === undefined) {
    sendJson(response, 404, { error: `no such job: ${id}` })
    return
  }
  if (action === "continue") {
    await continueJob(response, ctx, method, job, request)
    return
  }
  if (action === "steer") {
    await steerJob(response, ctx, method, job, request)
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

async function continueJob(
  response: ServerResponse,
  ctx: AppContext,
  method: string,
  job: JobView,
  request?: IncomingMessage,
): Promise<void> {
  if (method !== "POST") {
    methodNotAllowed(response, method, ["POST"])
    return
  }
  const body = request === undefined ? {} : await readJson(request)
  const message = typeof body.message === "string" ? body.message.trim() : ""
  if (message === "") {
    sendJson(response, 400, { error: "continue requires a non-empty message" })
    return
  }
  if (isStoppableState(job.state)) {
    sendJson(response, 409, {
      error: `job ${job.id} is still ${job.state} — wait for it to exit or stop it, then continue it`,
    })
    return
  }
  const sessionPath = resolveJobSession(ctx.agentHome, job.id)
  if (sessionPath === undefined) {
    sendJson(response, 409, {
      error: `job ${job.id} has no pi session to continue (dispatch a fresh worker instead)`,
    })
    return
  }
  const cwd = typeof job.worktree === "string" && isDirectory(job.worktree) ? job.worktree : job.cwd
  const reply = ctx.jobs.continueJob({ parent: job, message, sessionPath, cwd })
  if (!reply.ok) {
    sendJson(response, 409, { error: reply.output })
    return
  }
  sendJson(response, 200, { id: reply.id, state: reply.state })
}

async function steerJob(
  response: ServerResponse,
  ctx: AppContext,
  method: string,
  job: JobView,
  request?: IncomingMessage,
): Promise<void> {
  if (method !== "POST") {
    methodNotAllowed(response, method, ["POST"])
    return
  }
  const body = request === undefined ? {} : await readJson(request)
  const text = typeof body.text === "string" ? body.text.trim() : ""
  if (text === "") {
    sendJson(response, 400, { ok: false, id: job.id, error: "steer requires a non-empty text" })
    return
  }
  const mode = steerModeOf(body.mode)
  if (mode === undefined) {
    sendJson(response, 400, { ok: false, id: job.id, error: "mode must be steer or follow_up" })
    return
  }
  const images = workerImages(body.images)
  if (images === undefined) {
    sendJson(response, 400, { ok: false, id: job.id, error: "images must be a list of { data, mimeType }" })
    return
  }
  const ack = await ctx.jobs.steer(job.id, { text, mode, ...(images.length === 0 ? {} : { images }) })
  if (ack.ok) {
    sendJson(response, 200, { ok: true, id: job.id, mode, disposition: ack.disposition })
    return
  }
  sendJson(response, 409, {
    ok: false,
    id: job.id,
    reason: ack.reason,
    error: ack.error ?? `job ${job.id} cannot take a ${mode} (${ack.reason})`,
  })
}

function steerModeOf(value: unknown): WorkerSteerMode | undefined {
  if (value === undefined) return "steer"
  return isWorkerSteerMode(value) ? value : undefined
}

function workerImages(value: unknown): WorkerImage[] | undefined {
  if (value === undefined) return []
  if (!Array.isArray(value)) return undefined
  const images: WorkerImage[] = []
  for (const item of value) {
    if (typeof item !== "object" || item === null) return undefined
    const record = item as Record<string, unknown>
    if (typeof record.data !== "string" || typeof record.mimeType !== "string") return undefined
    images.push({ data: record.data, mimeType: record.mimeType })
  }
  return images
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

function handleJobDetail(response: ServerResponse, ctx: AppContext, id: string, url?: URL): void {
  const job = readJob(ctx.agentHome, id)
  if (job === undefined) {
    sendJson(response, 404, { error: `no such job: ${id}` })
    return
  }
  const offset = clampDetailOffset(url?.searchParams.get("offset") ?? null)
  const full = renderStream(readJobLogRaw(ctx.agentHome, id, DETAIL_MAX_CHARS * DETAIL_RAW_FACTOR), { maxLines: 0 }).trimEnd()
  const lines = full === "" ? [] : full.split("\n")
  const page = offset === 0 ? full : detailPage(ctx.agentHome, id, offset)
  const end = Math.max(0, page.length - offset)
  const start = Math.max(0, end - DETAIL_MAX_CHARS)
  const clipped = end === 0 ? "" : page.slice(start, end)
  const hasMore = start > 0
  const sinceRaw = url?.searchParams.get("transcriptSince") ?? null
  const since = clampTranscriptSince(sinceRaw)
  if (since !== undefined) {
    const delta = jobTranscriptDelta(ctx.agentHome, id, since)
    if (delta !== undefined) {
      sendJson(response, 200, {
        job: jobSummary(job, ctx.agentHome, undefined, true),
        lines: lines.length,
        transcript: delta,
      })
      return
    }
  }
  const beforeRaw = url?.searchParams.get("transcriptBefore") ?? url?.searchParams.get("before") ?? null
  const transcript = jobTranscriptPage(ctx.agentHome, id, clampTranscriptBefore(beforeRaw))
  sendJson(response, 200, {
    job: jobSummary(job, ctx.agentHome, undefined, true),
    log: clipped,
    lines: lines.length,
    truncated: hasMore,
    tail: lines.slice(-DETAIL_TAIL_CHARS).join("\n"),
    offset,
    hasMore,
    ...(transcript === undefined ? {} : { transcript }),
  })
}

function detailPage(agentHome: string, id: string, offset: number): string {
  const raw = readJobLogRaw(agentHome, id, (DETAIL_MAX_CHARS + offset) * DETAIL_RAW_FACTOR)
  return renderStream(raw, { maxLines: 0 }).trimEnd()
}

function summaryModel(job: JobView, live: JobUsage | undefined): string | null {
  if (typeof job.model === "string" && job.model !== "") return job.model
  const usage = live ?? job.usage
  if (usage !== undefined && typeof usage.model === "string" && usage.model !== "") return usage.model
  return null
}

function summaryTokens(job: JobView, live: JobUsage | undefined): number | null {
  const usage = live ?? job.usage
  if (usage === undefined) return null
  const total = usage.promptTokens + usage.completionTokens
  return total > 0 ? total : null
}

export function jobSummary(job: JobView, agentHome?: string, cache?: SummaryCache, fullTask = false): Record<string, unknown> {
  const live = liveJobUsage(agentHome, job)
  const summary: Record<string, unknown> = {
    id: job.id,
    state: job.state,
    task: fullTask || job.task.length <= SUMMARY_TASK_CHARS ? job.task : job.task.slice(0, SUMMARY_TASK_CHARS) + TRUNCATION_MARK,
    startedAt: job.startedAt,
    elapsedMs: job.elapsedMs,
    queuedMs: typeof job.queuedMs === "number" ? job.queuedMs : null,
    finishedAt: typeof job.exitedAt === "string" && job.exitedAt !== "" ? job.exitedAt : typeof job.settledAt === "string" && job.settledAt !== "" ? job.settledAt : null,
    code: typeof job.code === "number" ? job.code : null,
    focusId: typeof job.focusId === "string" && job.focusId !== "" ? job.focusId : null,
    model: summaryModel(job, live),
    role: typeof job.role === "string" && job.role !== "" ? job.role : null,
    branch: typeof job.branch === "string" && job.branch !== "" ? job.branch : null,
    tokens: summaryTokens(job, live),
  }

  if (agentHome === undefined) {
    summary.output = ""
    summary.lastLine = ""
    return summary
  }
  const stamp = logStamp(agentHome, job.id)
  const key = `${job.id}\u0000${stamp}`
  if (cache !== undefined && stamp !== "") {
    const hit = cache.get(key)
    if (hit !== undefined && typeof hit.output === "string") {
      summary.output = hit.output
      summary.lastLine = typeof hit.lastLine === "string" ? hit.lastLine : lastLineOf(hit.output)
      return summary
    }
  }
  const full = renderStream(readJobLogRaw(agentHome, job.id, 64 * 1024), { maxLines: 0 }).trimEnd()
  const lines = full === "" ? [] : full.split("\n")
  const byLines = lines.length > SUMMARY_MAX_LINES ? lines.slice(-SUMMARY_MAX_LINES).join("\n") : full
  const byChars = byLines.length > SUMMARY_MAX_CHARS ? byLines.slice(-SUMMARY_MAX_CHARS) : byLines
  const truncated = lines.length > SUMMARY_MAX_LINES || byChars.length < byLines.length
  summary.output = truncated && !byChars.startsWith(TRUNCATION_MARK) ? `${TRUNCATION_MARK}${byChars}` : byChars
  summary.lastLine = lastLineOf(String(summary.output))
  if (cache !== undefined && stamp !== "") cache.set(key, { output: summary.output, lastLine: summary.lastLine })
  return summary
}
