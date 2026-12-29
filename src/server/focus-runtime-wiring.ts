import { openSession } from "../engine/durable.ts"
import { FocusGuardrails, SubagentScopeGuard } from "../focus/guardrails.ts"
import type { SubagentLimits } from "../focus/guardrails.ts"
import { InProcessWorkers } from "../runtime/inprocess-dispatch.ts"
import { dataRootOfAgentHome } from "../shared/data-dirs.ts"
import { memoryDbPath } from "../memory/db.ts"
import { resolveFocusPiConfig } from "../runtime/pi-config.ts"
import { SHARED_MEMORY_ENV_DB } from "../memory/shared-memory.ts"
import { readJobLog } from "../jobs/store.ts"
import { renderStream } from "../jobs/stream.ts"
import { getIntSetting } from "../settings/settings.ts"
import { createFocusActorService } from "../focus/service.ts"
import { checkDaemonBuild } from "../focus/daemon-recovery.ts"
import type { FocusActorService, FocusActorServiceDeps, FocusNotice, FocusNoticeKind } from "../focus/service.ts"
import { allocateFocusWorktreeSlot } from "../focus/worktree.ts"
import type { JobRunner } from "../jobs/runner.ts"
import { listJobs, readJob } from "../jobs/store.ts"
import type { JobView } from "../jobs/store.ts"
import { focusDeliverableReply } from "../kernel/events/notice.ts"
import type { FocusNoticeData, FocusNoticeKind as KernelFocusNoticeKind } from "../kernel/events/notice.ts"
import { getActorFocus } from "../memory/focus-actor-ledger.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"
import type { FocusActorEvent, FocusActorRuntime } from "../ports/focus-actor.ts"
import { DaemonFocusActorRuntime } from "../runtime/focus-client.ts"
import { LOG_ID } from "./agents.ts"
import type { EventBus } from "./event-bus.ts"
import { FocusSpeedTracker } from "./token-speed.ts"
import type { GlobalTokenSpeed } from "./token-speed.ts"
import { writeFocusNotice } from "./focus-notice.ts"
import type { FocusNoticeWriter } from "./focus-notice.ts"
import { verifyChecksGate } from "./focus-verify.ts"
import type { AppContext } from "./route-shared.ts"
import { noticeWriter } from "./wake.ts"
import { notifyQuestion, questionNotification } from "./notify.ts"
import { errorMessage } from "../shared/strings.ts"
import { annotateAttachmentMentions } from "../media/names.ts"

interface ServerFocusActorsInput {
  ctx?: AppContext
  db?: MemoryDb
  agentHome?: string
  workspace?: string
  eventBus?: EventBus
  speed?: GlobalTokenSpeed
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
  speed: GlobalTokenSpeed | undefined
  focusSpeed: FocusSpeedTracker | undefined
  jobs: JobRunner | undefined
  guardrails: FocusGuardrails
  runtime: FocusActorRuntime
  ctrlRoot?: string
}

function kernelNoticeKind(kind: FocusNoticeKind): KernelFocusNoticeKind | undefined {
  if (kind === "done") return "done"
  if (kind === "dropped") return "dropped"
  if (kind === "stalled") return "stalled"
  if (kind === "budget_exceeded") return "stopped"
  if (kind === "waiting_human" || kind === "blocked_user") return "blocked_user"
  if (kind === "human_message" || kind === "review") return "review"
  if (kind === "error") return "failed"
  return undefined
}

export function serviceNoticeData(notice: FocusNotice, db: MemoryDb): FocusNoticeData | undefined {
  const kind = kernelNoticeKind(notice.kind)
  if (kind === undefined) return undefined
  const record = getActorFocus(db, notice.focusId)
  const finalReply = kind === "done" && record?.triggerId !== undefined ? focusDeliverableReply(record.deliverable) : undefined
  return {
    focusId: notice.focusId,
    kind,
    title: record?.title ?? notice.focusId,
    summary: notice.text,
    ...(notice.questionId === undefined ? {} : { questionId: notice.questionId }),
    ...(notice.evidence === undefined ? {} : { evidence: notice.evidence }),
    ...(finalReply === undefined ? {} : { finalReply }),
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
  if (data.questionId !== undefined || (notice.kind === "waiting_human" && notice.questionId !== undefined)) {
    notifyQuestion(questionNotification(notice.text, data.title))
  }
}

export const FOCUS_EVENT_COALESCE_MS = 250

const FOCUS_EVENT_FAST_KINDS = new Set(["turn_end", "error", "hibernated", "woken"])

const FOCUS_UPDATE_SKIP_KINDS = new Set(["tool_delta", "text", "thinking", "usage"])

interface FocusEventPublisher {
  event(event: FocusActorEvent): void
}

function focusUpdateSignature(db: MemoryDb, focusId: string): string {
  const record = getActorFocus(db, focusId)
  if (record === undefined) return ""
  const item = record as unknown as Record<string, unknown>
  return [
    String(item.state ?? ""),
    String(item.actorState ?? ""),
    String(item.actorStatus ?? ""),
    String(item.stage ?? ""),
    String(item.stageCurrent ?? ""),
    String(item.stageSummary ?? ""),
    String(item.updatedAt ?? ""),
  ].join("\u0001")
}

function createFocusEventPublisher(eventBus: EventBus | undefined, db: MemoryDb): FocusEventPublisher {
  const lastSentAt = new Map<string, number>()
  const pending = new Map<string, FocusActorEvent>()
  const timers = new Map<string, NodeJS.Timeout>()
  const lastUpdate = new Map<string, string>()

  const send = (event: FocusActorEvent): void => {
    lastSentAt.set(event.focusId, Date.now())
    eventBus?.publish("focus.actor.event", event)
  }

  const flushPending = (focusId: string): void => {
    const timer = timers.get(focusId)
    if (timer !== undefined) {
      clearTimeout(timer)
      timers.delete(focusId)
    }
    const queued = pending.get(focusId)
    if (queued === undefined) return
    pending.delete(focusId)
    send(queued)
  }

  const maybeUpdate = (event: FocusActorEvent): void => {
    if (FOCUS_UPDATE_SKIP_KINDS.has(event.kind)) return
    const signature = focusUpdateSignature(db, event.focusId)
    if (lastUpdate.get(event.focusId) === signature) return
    lastUpdate.set(event.focusId, signature)
    eventBus?.publish("focus.update", { id: event.focusId, actorEvent: event.kind })
  }

  return {
    event(event) {
      const focusId = event.focusId
      maybeUpdate(event)
      if (eventBus === undefined) return
      const milestone =
        FOCUS_EVENT_FAST_KINDS.has(event.kind) ||
        (event.kind === "text" && event.data !== undefined && typeof event.data.messageId === "string" && event.data.delta === undefined)
      if (milestone) {
        flushPending(focusId)
        send(event)
        return
      }
      const now = Date.now()
      const elapsed = now - (lastSentAt.get(focusId) ?? 0)
      if (elapsed >= FOCUS_EVENT_COALESCE_MS) {
        flushPending(focusId)
        send(event)
        return
      }
      pending.set(focusId, event)
      if (timers.has(focusId)) return
      const timer = setTimeout(() => flushPending(focusId), FOCUS_EVENT_COALESCE_MS - elapsed)
      timer.unref?.()
      timers.set(focusId, timer)
    },
  }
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

function focusSubagentLimits(): SubagentLimits {
  return { maxConcurrent: 0, maxPerFocus: getIntSetting("focusMaxPerFocus") }
}

function dispatchInProcess(
  workers: InProcessWorkers,
  input: Parameters<FocusActorServiceDeps["dispatchSubagent"]>[0],
  agentHome: string,
): Promise<FocusActorServiceDeps["dispatchSubagent"] extends (value: never) => Promise<infer T> ? T : never> {
  return workers.dispatch({
    task: annotateAttachmentMentions(input.task, agentHome),
    cwd: input.cwd,
    focusId: input.focusId,
    ...(input.readOnly === undefined ? {} : { readOnly: input.readOnly }),
    ...(input.role === undefined ? {} : { role: input.role }),
    ...(input.model === undefined ? {} : { model: input.model }),
    ...(input.thinking === undefined ? {} : { thinking: input.thinking }),
    ...(input.machineId === undefined ? {} : { machineId: input.machineId }),
    ...(input.machineName === undefined ? {} : { machineName: input.machineName }),
    ...(input.roleId === undefined ? {} : { roleId: input.roleId }),
  })
}

function dispatchSubagentWith(
  parts: WiringParts,
  workers: InProcessWorkers | undefined,
): FocusActorServiceDeps["dispatchSubagent"] {
  if (workers === undefined) {
    return async () => ({ ok: false, error: "in-process worker runtime is unavailable" })
  }
  return async (input) => {
    if (!(await runtimeSupportsWorkers(parts.runtime))) {
      return { ok: false, error: "in-process worker runtime is unavailable" }
    }
    try {
      return await dispatchInProcess(workers, input, parts.agentHome)
    } catch (error) {
      return { ok: false, error: errorMessage(error) }
    }
  }
}

async function runtimeSupportsWorkers(runtime: FocusActorRuntime): Promise<boolean> {
  if (!(runtime instanceof DaemonFocusActorRuntime)) return false
  return await runtime.workersSupported()
}

function inProcessWorkersFor(parts: WiringParts): InProcessWorkers | undefined {
  const runtime = parts.runtime
  if (!(runtime instanceof DaemonFocusActorRuntime)) return undefined
  const jobs = parts.jobs
  if (jobs === undefined) return undefined
  const stallMs = jobs.stallMs
  const workers = new InProcessWorkers({
    runtime,
    jobs,
    agentHome: parts.agentHome,
    memoryDbPath: memoryDbPath(parts.agentHome),
    ...(parts.ctrlRoot === undefined ? {} : { ctrlRoot: parts.ctrlRoot }),
    timeoutMs: jobs.jobTimeoutMs,
    ...(stallMs > 0 ? { idleTimeoutMs: stallMs + getIntSetting("stallGraceMs") } : {}),
  })
  jobs.setWorkerLauncher(workers)
  return workers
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
    : { ...ctx.env, CTRL_DATA_DIR: ctx.root, CTRL_ROOT: ctx.root, [SHARED_MEMORY_ENV_DB]: memoryDbPath(agentHome) }
  const runtime =
    input.runtime ??
    input.focusRuntime ??
    new DaemonFocusActorRuntime({ agentHome, ...(daemonEnv === undefined ? {} : { env: daemonEnv }) })
  const globalMaxTokens = envGlobalTokenBudget(ctx?.env)
  const speed = input.speed ?? ctx?.speed
  const focusSpeed = speed === undefined ? undefined : new FocusSpeedTracker(speed)
  if (ctx !== undefined && focusSpeed !== undefined) ctx.focusSpeed = focusSpeed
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
    speed,
    focusSpeed,
    jobs: input.jobs ?? ctx?.jobs,
    guardrails,
    runtime,
    ctrlRoot: ctx?.root ?? dataRootOfAgentHome(agentHome) ?? agentHome,
  }
}

function defaultAutoSettle(runtime: FocusActorRuntime): boolean {
  return runtime instanceof DaemonFocusActorRuntime && runtime.daemonBackend !== "echo"
}

function wireStartupReattach(service: FocusActorService, workers: InProcessWorkers | undefined, runtime: FocusActorRuntime): void {
  if (workers === undefined) return
  const reattach = service.reattachActive.bind(service)
  service.reattachActive = async () => {
    await checkDaemonBuild(runtime, "server-startup")
    try {
      await workers.reattach()
    } catch (error) {
      process.stderr.write(`ctrl: could not reattach the in-process workers: ${errorMessage(error)}\n`)
    }
    return await reattach()
  }
}

function wireDaemonRecovery(parts: WiringParts, service: FocusActorService, workers: InProcessWorkers | undefined): void {
  if (!(parts.runtime instanceof DaemonFocusActorRuntime)) return
  const runtime = parts.runtime
  let crashTimer: NodeJS.Timeout | undefined
  let crashFailures = 0
  let crashLastAt = 0
  const scheduleCrashRecovery = (error?: Error): void => {
    const now = Date.now()
    if (now - crashLastAt > 30_000) crashFailures = 0
    crashLastAt = now
    if (crashTimer !== undefined) return
    const delayMs = Math.min(30_000, 250 * 2 ** Math.min(crashFailures, 6))
    process.stderr.write(`ctrl: focus-daemon connection lost (${error?.message ?? "socket closed"}); recovery in ${delayMs}ms\n`)
    crashTimer = setTimeout(() => {
      crashTimer = undefined
      void service.reconcileDaemon?.("daemon-crash").then(() => {
        crashFailures = 0
      }).catch((failure: unknown) => {
        crashFailures += 1
        process.stderr.write(`ctrl: focus-daemon crash recovery failed: ${errorMessage(failure)}\n`)
        scheduleCrashRecovery(failure instanceof Error ? failure : undefined)
      })
    }, delayMs)
    crashTimer.unref?.()
  }
  runtime.setDaemonCrashHandler((error) => scheduleCrashRecovery(error))
  const closeService = service.close.bind(service)
  service.close = async () => {
    if (crashTimer !== undefined) {
      clearTimeout(crashTimer)
      crashTimer = undefined
    }
    await closeService()
  }
  runtime.setDaemonReplacedHandler(() => {
    void (async () => {
      try {
        await workers?.reattach()
      } catch (error) {
        process.stderr.write(`ctrl: could not reattach the in-process workers after daemon change: ${errorMessage(error)}\n`)
      }
      await service.recoverIdleActive({ immediate: true })
    })().catch((error: unknown) => {
      process.stderr.write(`ctrl: focus recovery after daemon change failed: ${errorMessage(error)}\n`)
    })
  })
  runtime.setToolExecutor(async (focusId, name, args) => {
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

export function createServerFocusActors(input: ServerFocusActorsInput): FocusActorService {
  const parts = resolveParts(input)
  if (parts.runtime instanceof DaemonFocusActorRuntime) {
    parts.runtime.setSpeedHandler((tps) => parts.speed?.setRemoteTps(tps))
    if (parts.focusSpeed !== undefined) {
      parts.runtime.setEventSpeedHandler((event) => parts.focusSpeed?.event(event))
      parts.runtime.setWorkerSpeedHandler((focusId, tps) => parts.focusSpeed?.setRemoteRate(focusId, tps))
      parts.runtime.setWorkerSpeedResetHandler(() => parts.focusSpeed?.clearRemoteRates())
    }
  }
  releaseOnExit(parts.jobs, parts.guardrails)
  const autoSettleOnIdle = input.autoSettleOnIdle ?? defaultAutoSettle(parts.runtime)
  const workers = inProcessWorkersFor(parts)
  const publisher = createFocusEventPublisher(parts.eventBus, parts.db)
  const service = createFocusActorService({
    db: parts.db,
    agentHome: parts.agentHome,
    defaultWorkspace: parts.workspace,
    capabilityConfig: input.ctx === undefined ? undefined : resolveFocusPiConfig({ ctrlRoot: input.ctx.root, env: input.ctx.env }),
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
      publisher.event(event)
      input.onEvent?.(event)
    },
    ...(input.now === undefined ? {} : { now: input.now }),
  })
  wireStartupReattach(service, workers, parts.runtime)
  wireDaemonRecovery(parts, service, workers)
  return service
}
