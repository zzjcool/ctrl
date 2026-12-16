import { openSession } from "../engine/durable.ts"
import { FocusGuardrails, SubagentScopeGuard } from "../focus/guardrails.ts"
import type { SubagentLimits } from "../focus/guardrails.ts"
import { InProcessWorkers } from "../runtime/inprocess-dispatch.ts"
import { memoryDbPath } from "../memory/db.ts"
import { SHARED_MEMORY_ENV_DB } from "../memory/shared-memory.ts"
import { readJobLog } from "../jobs/store.ts"
import { renderStream } from "../jobs/stream.ts"
import { getIntSetting, getSetting } from "../settings/settings.ts"
import { createFocusActorService } from "../focus/service.ts"
import type { FocusActorService, FocusActorServiceDeps, FocusNotice, FocusNoticeKind } from "../focus/service.ts"
import { allocateFocusWorktreeSlot } from "../focus/worktree.ts"
import { workerRole } from "../jobs/roles.ts"
import type { JobRunner } from "../jobs/runner.ts"
import { listJobs, readJob } from "../jobs/store.ts"
import type { JobView } from "../jobs/store.ts"
import type { FocusNoticeData, FocusNoticeKind as KernelFocusNoticeKind } from "../kernel/events/notice.ts"
import { getActorFocus } from "../memory/focus-actor-ledger.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"
import type { FocusActorEvent, FocusActorRuntime } from "../ports/focus-actor.ts"
import { DaemonFocusActorRuntime } from "../runtime/focus-client.ts"
import { LOG_ID } from "./agents.ts"
import type { EventBus } from "./event-bus.ts"
import { writeFocusNotice } from "./focus-notice.ts"
import type { FocusNoticeWriter } from "./focus-notice.ts"
import { verifyChecksGate } from "./focus-verify.ts"
import type { AppContext } from "./route-shared.ts"
import { noticeWriter } from "./wake.ts"
import { notifyQuestion, questionNotification } from "./notify.ts"
import { errorMessage } from "../shared/strings.ts"

export interface ServerFocusActorsInput {
  ctx?: AppContext
  db?: MemoryDb
  agentHome?: string
  workspace?: string
  eventBus?: EventBus
  jobs?: JobRunner
  runtime?: FocusActorRuntime
  focusRuntime?: FocusActorRuntime
  guardrails?: FocusGuardrails
  verifyChecks?: FocusActorServiceDeps["verifyChecks"]
  dispatchSubagent?: FocusActorServiceDeps["dispatchSubagent"]
  readSubagents?: FocusActorServiceDeps["readSubagents"]
  stopSubagent?: FocusActorServiceDeps["stopSubagent"]
  prepareFocusWorktree?: FocusActorServiceDeps["prepareFocusWorktree"]
  onNotice?: (notice: FocusNotice) => void
  onEvent?: (event: FocusActorEvent) => void
  autoSettleOnIdle?: boolean
  now?: () => Date
}

interface WiringParts {
  db: MemoryDb
  agentHome: string
  workspace: string
  eventBus: EventBus | undefined
  jobs: JobRunner | undefined
  guardrails: FocusGuardrails
  runtime: FocusActorRuntime
}

function kernelNoticeKind(kind: FocusNoticeKind): KernelFocusNoticeKind | undefined {
  if (kind === "done") return "done"
  if (kind === "dropped") return "dropped"
  if (kind === "stalled") return "stalled"
  if (kind === "waiting_human" || kind === "budget_exceeded" || kind === "blocked_user") return "blocked_user"
  if (kind === "human_message" || kind === "review") return "review"
  if (kind === "error") return "failed"
  return undefined
}

function serviceNoticeData(notice: FocusNotice, db: MemoryDb): FocusNoticeData | undefined {
  const kind = kernelNoticeKind(notice.kind)
  if (kind === undefined) return undefined
  const record = getActorFocus(db, notice.focusId)
  return {
    focusId: notice.focusId,
    kind,
    title: record?.title ?? notice.focusId,
    summary: notice.text,
    ...(notice.questionId === undefined ? {} : { questionId: notice.questionId }),
  }
}

function noticeSink(parts: WiringParts, ctx: AppContext | undefined): FocusNoticeWriter {
  if (ctx !== undefined) return noticeWriter(ctx)
  return {
    db: () => parts.db,
    session: () => openSession(LOG_ID, { home: parts.agentHome }),
    publish: (event) => {
      parts.eventBus?.publish("events.append", { seq: event.seq })
    },
    publishFocus: (item) => {
      parts.eventBus?.publish("focus.update", { id: item.id, state: item.state })
    },
    warn: (line) => process.stderr.write(`ctrl: ${line}\n`),
  }
}

function emitNotice(parts: WiringParts, ctx: AppContext | undefined, notice: FocusNotice): void {
  const data = serviceNoticeData(notice, parts.db)
  if (data === undefined) {
    parts.eventBus?.publish("focus.update", { id: notice.focusId, notice: notice.kind })
    return
  }
  const key = `${notice.focusId}:${notice.kind}:${notice.at}:${notice.text}`
  const result = writeFocusNotice(noticeSink(parts, ctx), data, key)
  if (result.kind === "failed") {
    process.stderr.write(`ctrl: the focus notice for ${notice.focusId} could not be written: ${result.error}\n`)
  }
  if (data.questionId !== undefined || notice.kind === "waiting_human") {
    notifyQuestion(questionNotification(notice.text, data.title))
  }
}

function emitEvent(eventBus: EventBus | undefined, event: FocusActorEvent): void {
  eventBus?.publish("focus.actor.event", event)
  eventBus?.publish("focus.update", { id: event.focusId, actorEvent: event.kind })
}

function subagentOutput(agentHome: string, jobId: string): string {
  try {
    const log = readJobLog(agentHome, jobId, { lines: 16 })
    const rendered = renderStream(log.text, { maxLines: 16 }).trim()
    return rendered.length <= 2_000 ? rendered : rendered.slice(rendered.length - 2_000)
  } catch {
    return ""
  }
}

function subagentView(job: JobView, agentHome?: string): Record<string, unknown> {
  return {
    jobId: job.id,
    id: job.id,
    ...(job.focusId === undefined ? {} : { focusId: job.focusId }),
    state: job.state,
    task: job.task,
    detail: job.task,
    startedAt: job.startedAt,
    elapsedMs: job.elapsedMs,
    ...(job.worktree === undefined ? {} : { worktree: job.worktree }),
    ...(job.branch === undefined ? {} : { branch: job.branch }),
    ...(job.backend === undefined ? {} : { backend: job.backend }),
    ...(job.usage === undefined ? {} : { usage: job.usage }),
    ...(agentHome === undefined ? {} : { output: subagentOutput(agentHome, job.id) }),
  }
}

function readSubagents(agentHome: string): FocusActorServiceDeps["readSubagents"] {
  return (jobId) => {
    if (jobId !== undefined && jobId !== "") {
      const job = readJob(agentHome, jobId)
      return job === undefined ? [] : [subagentView(job, agentHome)]
    }
    return listJobs(agentHome, { limit: 200 }).map((job) => subagentView(job))
  }
}

function dispatchThroughRunner(
  jobs: JobRunner | undefined,
): FocusActorServiceDeps["dispatchSubagent"] {
  return async (input) => {
    if (jobs === undefined) return { ok: false, error: "job runner is unavailable" }
    const rawRole = input.role
    let role: ReturnType<typeof workerRole>
    if (rawRole === undefined || rawRole === "worker") role = undefined
    else {
      role = workerRole(rawRole)
      if (role === undefined) return { ok: false, error: `unknown worker role: ${rawRole}` }
    }
    try {
      const reply = jobs.delegate(
        {
          task: input.task,
          cwd: input.cwd,
          focusId: input.focusId,
          ...(role === undefined ? {} : { role }),
          ...(input.model === undefined ? {} : { model: input.model }),
          ...(input.thinking === undefined ? {} : { thinking: input.thinking }),
        },
        input.cwd,
      )
      return {
        ok: reply.ok,
        output: reply.output,
        ...(reply.id === undefined ? {} : { jobId: reply.id, id: reply.id }),
        ...(reply.state === undefined ? {} : { state: reply.state }),
      }
    } catch (error) {
      return { ok: false, error: errorMessage(error) }
    }
  }
}

function focusSubagentLimits(): SubagentLimits {
  const focusCap = getIntSetting("focusMaxConcurrent")
  const workersCap = getIntSetting("maxWorkers")
  const maxConcurrent =
    focusCap > 0 && workersCap > 0 ? Math.min(focusCap, workersCap) : focusCap > 0 ? focusCap : workersCap
  return { maxConcurrent, maxPerFocus: getIntSetting("focusMaxPerFocus") }
}

function workerBackendSetting(): "inprocess" | "job" {
  return getSetting("workerBackend") === "job" ? "job" : "inprocess"
}

function dispatchInProcess(
  workers: InProcessWorkers,
  input: Parameters<FocusActorServiceDeps["dispatchSubagent"]>[0],
): Promise<FocusActorServiceDeps["dispatchSubagent"] extends (value: never) => Promise<infer T> ? T : never> {
  return workers.dispatch({
    task: input.task,
    cwd: input.cwd,
    focusId: input.focusId,
    ...(input.readOnly === undefined ? {} : { readOnly: input.readOnly }),
    ...(input.role === undefined ? {} : { role: input.role }),
    ...(input.model === undefined ? {} : { model: input.model }),
    ...(input.thinking === undefined ? {} : { thinking: input.thinking }),
  })
}

async function runtimeSupportsWorkers(runtime: FocusActorRuntime): Promise<boolean> {
  if (!(runtime instanceof DaemonFocusActorRuntime)) return false
  return await runtime.workersSupported()
}

function dispatchSubagentWith(
  parts: WiringParts,
  workers: InProcessWorkers | undefined,
): FocusActorServiceDeps["dispatchSubagent"] {
  const legacy = dispatchThroughRunner(parts.jobs)
  if (workers === undefined) return legacy
  return async (input) => {
    if (workerBackendSetting() === "job") return await legacy(input)
    if (!(await runtimeSupportsWorkers(parts.runtime))) return await legacy(input)
    try {
      return await dispatchInProcess(workers, input)
    } catch (error) {
      process.stderr.write(`ctrl: in-process worker dispatch failed, falling back to the job runner: ${errorMessage(error)}\n`)
      return await legacy(input)
    }
  }
}

function inProcessWorkersFor(parts: WiringParts): InProcessWorkers | undefined {
  const runtime = parts.runtime
  if (!(runtime instanceof DaemonFocusActorRuntime)) return undefined
  if (runtime.daemonBackend !== "pi" || parts.jobs === undefined) return undefined
  const jobs = parts.jobs
  const stallMs = jobs.stallMs
  return new InProcessWorkers({
    runtime,
    jobs,
    agentHome: parts.agentHome,
    memoryDbPath: memoryDbPath(parts.agentHome),
    timeoutMs: jobs.jobTimeoutMs,
    ...(stallMs > 0 ? { idleTimeoutMs: stallMs + getIntSetting("stallGraceMs") } : {}),
  })
}

function stopThroughRunner(jobs: JobRunner | undefined): FocusActorServiceDeps["stopSubagent"] {
  return async (jobId) => {
    if (jobs === undefined) return { ok: false, detail: "job runner is unavailable" }
    try {
      const reply = await jobs.stop(jobId)
      return { ok: reply.ok, detail: reply.output }
    } catch (error) {
      return { ok: false, detail: errorMessage(error) }
    }
  }
}

function releaseOnExit(jobs: JobRunner | undefined, guardrails: FocusGuardrails): void {
  if (jobs === undefined) return
  const prior = jobs.onExit
  jobs.onExit = (job) => {
    guardrails.scopes.releaseJob(job.id)
    prior?.(job)
  }
}

function envGlobalTokenBudget(env: NodeJS.ProcessEnv | undefined): number | undefined {
  const raw = (env?.CTRL_FOCUS_GLOBAL_TOKEN_BUDGET ?? "").trim()
  if (raw === "") return undefined
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

function resolveParts(input: ServerFocusActorsInput): WiringParts {
  const ctx = input.ctx
  const db = input.db ?? ctx?.memory.handle()
  if (db === undefined) throw new Error("focus actor wiring requires a memory database")
  const agentHome = input.agentHome ?? ctx?.agentHome
  if (agentHome === undefined || agentHome === "") throw new Error("focus actor wiring requires an agentHome")
  const workspace = input.workspace ?? ctx?.workspace ?? process.cwd()
  const daemonEnv = ctx === undefined
    ? undefined
    : { ...ctx.env, CTRL_ROOT: ctx.root, [SHARED_MEMORY_ENV_DB]: memoryDbPath(agentHome) }
  const runtime =
    input.runtime ??
    input.focusRuntime ??
    new DaemonFocusActorRuntime({ agentHome, ...(daemonEnv === undefined ? {} : { env: daemonEnv }) })
  const globalMaxTokens = envGlobalTokenBudget(ctx?.env)
  const guardrails =
    input.guardrails ??
    new FocusGuardrails({
      db,
      scopes: new SubagentScopeGuard({ limits: () => focusSubagentLimits() }),
      ...(globalMaxTokens === undefined ? {} : { globalMaxTokens }),
    })
  return {
    db,
    agentHome,
    workspace,
    eventBus: input.eventBus ?? ctx?.eventBus,
    jobs: input.jobs ?? ctx?.jobs,
    guardrails,
    runtime,
  }
}

function defaultAutoSettle(runtime: FocusActorRuntime): boolean {
  return runtime instanceof DaemonFocusActorRuntime && runtime.daemonBackend !== "echo"
}

export function createServerFocusActors(input: ServerFocusActorsInput): FocusActorService {
  const parts = resolveParts(input)
  releaseOnExit(parts.jobs, parts.guardrails)
  const autoSettleOnIdle = input.autoSettleOnIdle ?? defaultAutoSettle(parts.runtime)
  const workers = inProcessWorkersFor(parts)
  const service = createFocusActorService({
    db: parts.db,
    agentHome: parts.agentHome,
    defaultWorkspace: parts.workspace,
    runtime: parts.runtime,
    guardrails: parts.guardrails,
    verifyChecks: input.verifyChecks ?? verifyChecksGate,
    dispatchSubagent: input.dispatchSubagent ?? dispatchSubagentWith(parts, workers),
    readSubagents: input.readSubagents ?? readSubagents(parts.agentHome),
    stopSubagent: input.stopSubagent ?? stopThroughRunner(parts.jobs),
    prepareFocusWorktree:
      input.prepareFocusWorktree ??
      ((req) =>
        allocateFocusWorktreeSlot({
          focusId: req.focusId,
          cwd: req.cwd,
          agentHome: parts.agentHome,
          db: parts.db,
        })),
    autoSettleOnIdle,
    onNotice: (notice) => {
      emitNotice(parts, input.ctx, notice)
      input.onNotice?.(notice)
    },
    onEvent: (event) => {
      emitEvent(parts.eventBus, event)
      input.onEvent?.(event)
    },
    ...(input.now === undefined ? {} : { now: input.now }),
  })
  if (workers !== undefined) {
    const reattach = service.reattachActive.bind(service)
    service.reattachActive = async () => {
      try {
        await workers.reattach()
      } catch (error) {
        process.stderr.write(`ctrl: could not reattach the in-process workers: ${errorMessage(error)}\n`)
      }
      return await reattach()
    }
  }
  if (parts.runtime instanceof DaemonFocusActorRuntime) {
    parts.runtime.setToolExecutor(async (focusId, name, args) => {
      const record = getActorFocus(parts.db, focusId)
      const tools = service.createToolsForFocus(focusId)
      const tool = tools.find((entry) => entry.name === name)
      if (tool === undefined) return { ok: false, output: `unknown focus tool: ${name}` }
      return await tool.execute(args, {
        cwd: record?.cwd ?? parts.workspace,
        allowBash: false,
        timeoutMs: 600_000,
        maxOutputChars: 32_000,
        signal: new AbortController().signal,
      })
    })
  }
  return service
}
