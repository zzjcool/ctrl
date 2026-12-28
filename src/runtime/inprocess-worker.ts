import { closeSync, existsSync, mkdirSync, openSync, writeSync } from "node:fs"
import type { AgentSessionEvent, CreateAgentSessionOptions } from "@earendil-works/pi-coding-agent"
import { memoryDbPath } from "../memory/db.ts"
import { ensureLlmRequestsTables, recordLlmRequest } from "../memory/llm-requests.ts"
import { openDatabaseSync } from "../memory/store-sqlite.ts"
import { workerMemoryOrigin } from "../memory/shared-memory.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"
import { workerMemoryToolDefinitions } from "./worker-memory-tools.ts"
import { WORKER_PROTOCOL_VERSION } from "../ports/worker.ts"
import type { EventFrame, EventKind, SettledFrame, WorkerCommandAck, WorkerSteerInput, WorkerUsage } from "../ports/worker.ts"
import type { FocusDaemonRequest } from "./focus-protocol.ts"
import { createSpeedMeter } from "../shared/token-speed.ts"
import { workerBatchAndCodemodePrompt } from "../shared/batch-prompt.ts"
import type { SpeedMeter } from "../shared/token-speed.ts"
import { openWorkerLog } from "../workers/log.ts"
import type { WorkerLog } from "../workers/log.ts"
import { FOCUS_SESSION_EXCLUDED_TOOLS, resolvePiModel, withAppendSystemPrompt } from "./focus-session.ts"
import { createRemoteCodingToolDefinitions, remoteCodingExcludedTools, remoteToolProfile } from "../machines/remote-tools.ts"
import type { RemoteToolProfile } from "../machines/remote-tools.ts"
import type { FocusPiResources } from "./pi-config.ts"
import {
  FOCUS_AGENT_CODING_TOOLS,
  FOCUS_AGENT_CODEMODE_TOOL,
  FOCUS_AGENT_MEMORY_TOOLS,
  FOCUS_AGENT_READ_ONLY_TOOLS,
} from "../shared/focus-agent-tools.ts"

const WORKER_READ_ONLY_TOOLS = FOCUS_AGENT_READ_ONLY_TOOLS

const WORKER_FULL_TOOLS = FOCUS_AGENT_CODING_TOOLS

const WORKER_MEMORY_TOOLS = FOCUS_AGENT_MEMORY_TOOLS

const WORKER_CODEMODE_TOOL = FOCUS_AGENT_CODEMODE_TOOL

export const WORKER_SYSTEM_PROMPT = [
  "你是 focus 派出的 worker：任务由 focus 通过 dispatch_subagent / dispatch_workers 派发，你与所属 focus 共用同一个工作目录（cwd），不要切换 git 分支或切到主仓库/别的目录；并发执行时只修改 task 明确分配给你的文件，避免触碰其它文件。",
  "按 task 文案里写明的交付物与回报格式交付；回报默认纯文本，不写 HTML 报告（只有 task 明确要求可视化/长分析 HTML 报告或确需图表/截图/前后对比时才写 .previews/<name>.html，<300KB 自包含、无外链/CDN、不覆盖别人的报告）；小任务/查询/改配置/简单数据操作不写报告。结束前必须回报：① 改了什么文件（路径 + 一句话说明）② 跑了什么测试/命令及结果 ③ 证据（file:line、命令输出或 diff 要点）④ 未决项。",
  "需要过去的事实/决定/失败结论时先用 search_context 搜原始事件日志并引用 seq；remember 优先写 refs 指针（事件 seq + 一句 note）。",
  "验收检查以 task 文案为准；改完自查无误再结束，不要重新派别的 worker（你不能再委派）。",
].join("\n")

export const WORKER_READ_ONLY_SYSTEM_PROMPT = [
  "只读侦察/审查 worker：可用 read/grep/find/ls + codemode + search_context/recall/remember（多文件查读与批量搜索优先用 codemode 或同轮并行），禁止修改任何文件，不要跑写命令、构建或提交。",
  "回报「结论 → 证据（file:line）→ 未确认项」，不要提案、不要动手实现。",
].join("\n")

export interface WorkerRunSpec {
  jobId: string
  focusId?: string
  cwd: string
  task: string
  readOnly: boolean
  model?: string
  thinking?: string
  sessionDir: string
  sessionPath?: string
  logPath: string
  timeoutMs?: number
  idleTimeoutMs?: number
  appendSystemPrompt?: string
  memoryDbPath?: string
  machineId?: string
  machineName?: string
  roleId?: string
  ctrlRoot?: string
}

export interface WorkerSessionLike {
  prompt(text: string): Promise<void>
  steer(text: string): Promise<void>
  followUp(text: string): Promise<void>
  abort(): Promise<void>
  subscribe(listener: (event: AgentSessionEvent) => void): () => void
  dispose(): void
}

interface WorkerSessionCreateInput {
  spec: WorkerRunSpec
  resources: FocusPiResources
}

export type WorkerSessionFactory = (input: WorkerSessionCreateInput) => Promise<WorkerSessionLike>

export { workerMemoryToolDefinitions } from "./worker-memory-tools.ts"

export function workerToolNames(spec: WorkerRunSpec): string[] {
  const base = spec.readOnly ? WORKER_READ_ONLY_TOOLS : WORKER_FULL_TOOLS
  return [...base, ...WORKER_MEMORY_TOOLS, WORKER_CODEMODE_TOOL]
}

export interface WorkerToolPlan {
  tools: string[]
  excludeTools: string[]
}

export function workerSessionToolPlan(spec: WorkerRunSpec, remoteProfile: RemoteToolProfile | undefined): WorkerToolPlan {
  const base = spec.readOnly ? WORKER_READ_ONLY_TOOLS : WORKER_FULL_TOOLS
  const baseTools = remoteProfile === undefined
    ? [...base]
    : base.filter((tool) => remoteProfile.allowedCoding.includes(tool))
  const codemodeAllowed = remoteProfile === undefined || remoteProfile.codemode
  return {
    tools: [
      ...baseTools,
      ...WORKER_MEMORY_TOOLS,
      ...(codemodeAllowed ? [WORKER_CODEMODE_TOOL] : []),
    ],
    excludeTools: [
      ...FOCUS_SESSION_EXCLUDED_TOOLS,
      ...(remoteProfile === undefined ? [] : remoteCodingExcludedTools(remoteProfile)),
    ],
  }
}

export function workerSystemAppend(spec: WorkerRunSpec): string {
  const parts: string[] = [WORKER_SYSTEM_PROMPT]
  if (spec.machineId !== undefined && spec.machineId !== "") {
    parts.push(
      [
        "[执行位置]",
        `machine: ${spec.machineName ?? spec.machineId} (${spec.machineId}, ssh)`,
        `workdir: ${spec.cwd}`,
        "所有 read/write/edit/bash/grep/find/ls 都在该机器执行；远端失败不会回落本机。不要切换机器或 cwd。",
      ].join("\n"),
    )
  }
  if (spec.readOnly) parts.push(WORKER_READ_ONLY_SYSTEM_PROMPT)
  const extra = spec.appendSystemPrompt?.trim() ?? ""
  if (extra !== "") parts.push(extra)
  parts.push(workerBatchAndCodemodePrompt(spec.readOnly))
  return parts.join("\n\n")
}

function workerSessionManager(
  pi: typeof import("@earendil-works/pi-coding-agent"),
  spec: WorkerRunSpec,
): ReturnType<typeof import("@earendil-works/pi-coding-agent").SessionManager.create> {
  mkdirSync(spec.sessionDir, { recursive: true })
  const resume = spec.sessionPath?.trim() ?? ""
  if (resume !== "") return pi.SessionManager.open(resume, spec.sessionDir, spec.cwd)
  return pi.SessionManager.create(spec.cwd, spec.sessionDir)
}
type PiThinkingLevel = NonNullable<CreateAgentSessionOptions["thinkingLevel"]>
type PiCustomTools = NonNullable<CreateAgentSessionOptions["customTools"]>

export async function createPiWorkerSession(input: WorkerSessionCreateInput): Promise<WorkerSessionLike> {
  const pi = await import("@earendil-works/pi-coding-agent")
  const spec = input.spec
  const services = await input.resources.services(spec.cwd)
  const resourceLoader = withAppendSystemPrompt(services.resourceLoader, workerSystemAppend(spec))
  const dbPath = spec.memoryDbPath ?? memoryDbPath(spec.cwd)
  const remoteRuntime = spec.machineId === undefined || spec.machineId === ""
    ? undefined
    : {
        machineId: spec.machineId,
        roleId: spec.roleId,
        focusId: spec.focusId,
        cwd: spec.cwd,
        ctrlRoot: spec.ctrlRoot ?? "",
        dbPath,
      }
  const remoteProfile = remoteRuntime === undefined ? undefined : remoteToolProfile(remoteRuntime)
  const remoteTools = remoteRuntime === undefined ? [] : createRemoteCodingToolDefinitions(pi, remoteRuntime)
  const { tools, excludeTools } = workerSessionToolPlan(spec, remoteProfile)
  const memoryTools = workerMemoryToolDefinitions(dbPath, workerMemoryOrigin(spec.jobId))
  const created = await pi.createAgentSessionFromServices({
    services: { ...services, resourceLoader },
    sessionManager: workerSessionManager(pi, spec),
    tools,
    excludeTools,
    customTools: [...memoryTools, ...remoteTools] as unknown as PiCustomTools,
  })
  await created.session.bindExtensions({})
  const model = resolvePiModel(services.modelRuntime, spec.model)
  if (model !== undefined) await created.session.setModel(model)
  const thinking = spec.thinking?.trim() ?? ""
  if (thinking !== "") created.session.setThinkingLevel(thinking as PiThinkingLevel)
  return {
    prompt: async (text) => await created.session.prompt(text, { expandPromptTemplates: false, streamingBehavior: "followUp" }),
    steer: async (text) => {
      await created.session.steer(text)
    },
    followUp: async (text) => {
      await created.session.followUp(text)
    },
    abort: async () => await created.session.abort(),
    subscribe: (listener) => created.session.subscribe(listener),
    dispose: () => created.session.dispose(),
  }
}

interface DaemonWorkerOptions {
  spec: WorkerRunSpec
  session: WorkerSessionLike
  onSettled?: (frame: SettledFrame) => void
  now?: () => Date
  usageDb?: MemoryDb | (() => MemoryDb | undefined)
  speed?: SpeedMeter
}

type WorkerState = "running" | "settled"

class DaemonWorker {
  readonly jobId: string
  readonly focusId: string | undefined
  private readonly spec: WorkerRunSpec
  private readonly session: WorkerSessionLike
  private readonly onSettled: ((frame: SettledFrame) => void) | undefined
  private readonly now: () => Date
  private readonly log: WorkerLog
  private readonly logPath: string
  private readonly usageDb: MemoryDb | (() => MemoryDb | undefined) | undefined
  private readonly speed: SpeedMeter | undefined
  private unsubscribe: (() => void) | undefined
  private state: WorkerState = "running"
  private settledFrame: SettledFrame | undefined
  private stopReason: string | undefined
  private stopRequested = false
  private timedOut = false
  private wallTimer: NodeJS.Timeout | undefined
  private idleTimer: NodeJS.Timeout | undefined
  private sequence = 0
  private usage: WorkerUsage | undefined
  private requestSeq = 0
  private requestStartedAt = Date.now()

  constructor(options: DaemonWorkerOptions) {
    this.jobId = options.spec.jobId
    this.spec = options.spec
    this.session = options.session
    this.onSettled = options.onSettled
    this.now = options.now ?? (() => new Date())
    this.logPath = options.spec.logPath
    this.usageDb = options.usageDb
    this.speed = options.speed
    this.requestStartedAt = Date.now()
    this.log = openWorkerLog(options.spec.logPath)
    this.unsubscribe = options.session.subscribe((event) => this.onEvent(event))
  }

  start(): void {
    this.requestStartedAt = Date.now()
    this.armTimers()
    void this.run()
  }

  status(): WorkerState {
    return this.state
  }

  settled(): SettledFrame | undefined {
    return this.settledFrame
  }

  async steer(input: WorkerSteerInput): Promise<WorkerCommandAck> {
    if (this.state !== "running") return { ok: false, reason: "exited" }
    const text = input.text.trim()
    if (text === "") return { ok: false, reason: "rejected", error: "steer requires non-empty text" }
    try {
      if (input.mode === "follow_up") await this.session.followUp(text)
      else await this.session.steer(text)
      this.emit("steer", { text, mode: input.mode ?? "steer" })
      return { ok: true, disposition: "queued" }
    } catch (error) {
      return { ok: false, reason: "rejected", error: errorText(error) }
    }
  }

  async abort(reason?: string): Promise<WorkerCommandAck> {
    if (this.state !== "running") return { ok: false, reason: "exited" }
    this.stopRequested = true
    this.stopReason = reason ?? "SIGTERM"
    this.clearTimers()
    try {
      await this.session.abort()
    } catch {

    }
    return { ok: true, disposition: "handled" }
  }

  dispose(): void {
    this.clearTimers()
    this.speed?.reset()
    const unsubscribe = this.unsubscribe
    this.unsubscribe = undefined
    if (unsubscribe !== undefined) unsubscribe()
    try {
      this.session.dispose()
    } catch {

    }
    this.log.close()
  }

  private async run(): Promise<void> {
    try {
      await this.session.prompt(this.spec.task)
      this.settle(this.normalOutcome())
    } catch (error) {
      if (this.stopRequested) this.settle(this.stopOutcome())
      else this.settle({ outcome: "failed", code: 1, reason: errorText(error) })
    }
  }

  private normalOutcome(): { outcome: "exited" | "failed" | "killed"; code: number | null; reason?: string } {
    if (this.timedOut) return { outcome: "failed", code: null, reason: "timeout" }
    if (this.stopRequested) return this.stopOutcome()
    return { outcome: "exited", code: 0 }
  }

  private stopOutcome(): { outcome: "killed"; code: null; reason: string } {
    return { outcome: "killed", code: null, reason: this.stopReason ?? "SIGTERM" }
  }

  private settle(input: { outcome: "exited" | "failed" | "killed"; code: number | null; reason?: string }): void {
    if (this.state === "settled") return
    this.state = "settled"
    this.clearTimers()
    this.speed?.reset()
    const at = this.now().toISOString()
    const frame: SettledFrame = {
      v: WORKER_PROTOCOL_VERSION,
      type: "settled",
      jobId: this.jobId,
      outcome: input.outcome,
      code: input.code,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
      ...(this.usage === undefined ? {} : { usage: { ...this.usage } }),
      at,
    }
    if (input.reason !== undefined && input.outcome !== "exited") {
      this.appendText(`ctrl: worker ${this.jobId} settled ${input.outcome}: ${input.reason}\n`)
    }
    this.settledFrame = frame
    this.log.close()
    const unsubscribe = this.unsubscribe
    this.unsubscribe = undefined
    if (unsubscribe !== undefined) unsubscribe()
    try {
      this.session.dispose()
    } catch {

    }
    try {
      this.onSettled?.(frame)
    } catch {

    }
  }

  private armTimers(): void {
    const wall = this.spec.timeoutMs
    if (typeof wall === "number" && wall > 0) {
      this.wallTimer = setTimeout(() => {
        this.timedOut = true
        void this.session.abort().catch(() => undefined)
      }, wall)
      this.wallTimer.unref?.()
    }
    const idle = this.spec.idleTimeoutMs
    if (typeof idle === "number" && idle > 0) this.armIdleTimer(idle)
  }

  private armIdleTimer(idleMs: number): void {
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      if (this.state !== "running") return
      this.timedOut = true
      void this.session.abort().catch(() => undefined)
    }, idleMs)
    this.idleTimer.unref?.()
  }

  private clearTimers(): void {
    if (this.wallTimer !== undefined) clearTimeout(this.wallTimer)
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer)
    this.wallTimer = undefined
    this.idleTimer = undefined
  }

  private onEvent(event: AgentSessionEvent): void {
    if (this.state !== "running") return
    const idle = this.spec.idleTimeoutMs
    if (typeof idle === "number" && idle > 0) this.armIdleTimer(idle)
    const record = event as unknown as Record<string, unknown>
    const type = typeof record.type === "string" ? record.type : ""
    if (type === "message_update") return this.onMessageUpdate(record)
    if (type === "message_end") return this.onMessageEnd(record)
    if (type === "compaction_end") return this.onCompactionEnd(record)
    if (type === "tool_execution_start") return this.onToolStart(record)
    if (type === "tool_execution_end") {
      this.requestStartedAt = Date.now()
      return this.onToolEnd(record)
    }
    if (type === "turn_start") {
      this.requestStartedAt = Date.now()
      this.emit("turn_start", {})
    }
    if (type === "message_start" || type === "compaction_start") this.requestStartedAt = Date.now()
    if (type === "turn_end" || type === "agent_end") this.emit("turn_end", {})
  }

  private onMessageUpdate(record: Record<string, unknown>): void {
    const update = asRecord(record.assistantMessageEvent)
    if (update === undefined) return
    const delta = typeof update.delta === "string" ? update.delta : ""
    if (delta === "") return
    if (update.type === "text_delta") {
      this.speed?.delta(delta.length)
      this.emit("text", { text: delta })
    } else if (update.type === "thinking_delta") {
      this.speed?.delta(delta.length)
      this.emit("thinking", { text: delta })
    } else if (update.type === "toolcall_delta") {
      this.speed?.delta(delta.length)
    }
  }

  private onMessageEnd(record: Record<string, unknown>): void {
    const message = asRecord(record.message)
    if (message === undefined || message.role !== "assistant") return
    const usage = usageOfMessage(message)
    if (usage !== undefined) {
      this.speed?.finish(usage.completionTokens ?? 0)
      this.usage = mergeUsage(this.usage, usage)
      const raw = asRecord(message.usage)
      if (raw !== undefined) {
        this.recordRequest({
          kind: "worker",
          agentKind: "worker",
          raw,
          model: usage.model,
          provider: nonEmptyText(message.provider) ?? "pi",
          stopReason: nonEmptyText(message.stopReason),
          error: nonEmptyText(message.errorMessage),
        })
      }
    }
    const content = message.content
    if (Array.isArray(content)) {
      for (const part of content) {
        const block = asRecord(part)
        if (block === undefined || block.type !== "text" || typeof block.text !== "string") continue
        if (block.text !== "") this.appendText(`assistant: ${block.text}\n`)
      }
    }
  }

  private onCompactionEnd(record: Record<string, unknown>): void {
    const compaction = compactionUsageInfo(record)
    if (compaction === undefined) return
    this.usage = mergeUsage(this.usage, compaction.usage)
    this.recordRequest({
      kind: "worker_compaction",
      agentKind: "compaction",
      raw: compaction.raw,
      model: compaction.model,
      provider: compaction.provider,
      stopReason: compaction.stopReason ?? (compaction.error === undefined ? undefined : "error"),
      error: compaction.error,
    })
  }

  private resolveUsageDb(): MemoryDb | undefined {
    const source = this.usageDb
    if (source === undefined) return undefined
    return typeof source === "function" ? source() : source
  }

  private recordRequest(input: {
    kind: string
    agentKind: string
    raw: Record<string, unknown>
    model: string | undefined
    provider: string
    stopReason: string | undefined
    error: string | undefined
  }): void {
    const db = this.resolveUsageDb()
    if (db === undefined) return
    const promptTokens =
      countTokens(input.raw.input) + countTokens(input.raw.cacheRead) + countTokens(input.raw.cacheWrite)
    const completionTokens = countTokens(input.raw.output)
    const cachedTokens = countTokens(input.raw.cacheRead)
    const thoughtTokens =
      countTokens(input.raw.reasoning) || countTokens(input.raw.reasoningTokens) || countTokens(input.raw.thoughtTokens)
    this.requestSeq += 1
    recordLlmRequest(db, {
      id: `worker:${this.spec.jobId}:${this.requestSeq}`,
      kind: input.kind,
      agentKind: input.agentKind,
      focusId: this.spec.focusId ?? null,
      jobId: this.spec.jobId,
      model: input.model ?? null,
      provider: input.provider,
      inputTokens: promptTokens,
      outputTokens: completionTokens,
      cachedTokens,
      thoughtTokens,
      totalTokens: promptTokens + completionTokens,
      durationMs: Math.max(0, Date.now() - this.requestStartedAt),
      ttftMs: null,
      ok: input.stopReason !== "error",
      error: input.error ?? null,
      httpStatus: input.stopReason === "error" ? null : 200,
      retries: 0,
    })
  }

  private onToolStart(record: Record<string, unknown>): void {
    const name = typeof record.toolName === "string" && record.toolName !== "" ? record.toolName : "tool"
    this.emit("tool_call", {
      toolName: name,
      args: record.args,
      ...(typeof record.toolCallId === "string" ? { toolCallId: record.toolCallId } : {}),
      ...this.toolLocationData(),
    })
  }

  private onToolEnd(record: Record<string, unknown>): void {
    this.emit("tool_result", {
      result: record.result,
      isError: record.isError === true,
      ...(typeof record.toolName === "string" ? { toolName: record.toolName } : {}),
      ...(typeof record.toolCallId === "string" ? { toolCallId: record.toolCallId } : {}),
      ...this.toolLocationData(),
    })
  }

  private toolLocationData(): Record<string, unknown> {
    if (this.spec.machineId === undefined || this.spec.machineId === "") return {}
    return {
      machineId: this.spec.machineId,
      ...(this.spec.machineName === undefined ? {} : { machineName: this.spec.machineName }),
      cwd: this.spec.cwd,
    }
  }

  private emit(kind: EventKind, data: Record<string, unknown>): void {
    this.sequence += 1
    const frame: EventFrame = {
      v: WORKER_PROTOCOL_VERSION,
      type: "event",
      jobId: this.jobId,
      seq: this.sequence,
      kind,
      at: this.now().toISOString(),
      data,
    }
    this.log.frame(frame)
  }

  private appendText(text: string): void {
    try {
      const fd = openSync(this.logPath, "a")
      try {
        writeSync(fd, text)
      } finally {
        closeSync(fd)
      }
    } catch {

    }
  }
}

function usageOfMessage(message: Record<string, unknown>): WorkerUsage | undefined {
  const raw = asRecord(message.usage)
  if (raw === undefined) return undefined
  const model = nonEmptyText(message.responseModel) ?? nonEmptyText(message.model)
  return usageOfRaw(raw, model)
}

interface CompactionUsageInfo {
  raw: Record<string, unknown>
  usage: WorkerUsage
  model: string | undefined
  provider: string
  stopReason: string | undefined
  error: string | undefined
}

function compactionUsageInfo(record: Record<string, unknown>): CompactionUsageInfo | undefined {
  if (record.aborted === true) return undefined
  const result = asRecord(record.result)
  const raw = asRecord(result?.usage) ?? asRecord(record.usage)
  if (raw === undefined) return undefined
  const model = nonEmptyText(record.model) ?? nonEmptyText(result?.model)
  const usage = usageOfRaw(raw, model)
  if (usage === undefined) return undefined
  const error =
    nonEmptyText(record.errorMessage) ?? nonEmptyText(result?.errorMessage) ?? nonEmptyText(record.error)
  const stopReason = nonEmptyText(record.stopReason) ?? nonEmptyText(result?.stopReason)
  return {
    raw,
    usage,
    model,
    provider: nonEmptyText(record.provider) ?? nonEmptyText(result?.provider) ?? "pi",
    stopReason,
    error,
  }
}

function usageOfRaw(raw: Record<string, unknown>, model: string | undefined): WorkerUsage | undefined {
  const cachedTokens = countTokens(raw.cacheRead)
  const cacheWriteTokens = countTokens(raw.cacheWrite)
  const promptTokens = countTokens(raw.input) + cachedTokens + cacheWriteTokens
  const completionTokens = countTokens(raw.output)
  if (promptTokens + completionTokens === 0) return undefined
  return {
    calls: 1,
    promptTokens,
    completionTokens,
    cachedTokens,
    ...(model === undefined ? {} : { model }),
  }
}

function nonEmptyText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed === "" ? undefined : trimmed
}

function mergeUsage(first: WorkerUsage | undefined, second: WorkerUsage): WorkerUsage {
  if (first === undefined) return { ...second }
  const model = second.model ?? first.model
  return {
    calls: (first.calls ?? 0) + (second.calls ?? 0),
    promptTokens: (first.promptTokens ?? 0) + (second.promptTokens ?? 0),
    completionTokens: (first.completionTokens ?? 0) + (second.completionTokens ?? 0),
    cachedTokens: (first.cachedTokens ?? 0) + (second.cachedTokens ?? 0),
    ...(model === undefined ? {} : { model }),
  }
}

function countTokens(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const WORKER_SETTLED_MEMORY_LIMIT = 256

export class DaemonWorkerHost {
  private readonly factory: WorkerSessionFactory
  private readonly resources: FocusPiResources
  private readonly onSettled: (frame: SettledFrame) => void
  private readonly workers = new Map<string, DaemonWorker>()
  private readonly settled = new Map<string, SettledFrame>()
  private readonly usageDbs = new Map<string, MemoryDb>()
  private closed = false

  private readonly speedSink: ((tokens: number, focusId?: string) => void) | undefined

  constructor(
    factory: WorkerSessionFactory,
    resources: FocusPiResources,
    onSettled: (frame: SettledFrame) => void,
    speedSink?: (tokens: number, focusId?: string) => void,
  ) {
    this.factory = factory
    this.resources = resources
    this.onSettled = onSettled
    this.speedSink = speedSink
  }

  async handle(request: FocusDaemonRequest): Promise<Record<string, unknown> | undefined> {
    if (request.op === "worker_start") return await this.start(request.spec)
    if (request.op === "worker_stop") return await this.stop(request.jobId, request.reason)
    if (request.op === "worker_steer") return await this.steer(request.jobId, request.text, request.mode)
    if (request.op === "worker_status") return this.status(request.jobId)
    if (request.op === "worker_list") return this.list()
    return undefined
  }

  async start(spec: WorkerRunSpec): Promise<Record<string, unknown>> {
    if (this.workers.has(spec.jobId)) throw new Error(`worker ${spec.jobId} is already running`)
    const session = await this.factory({ spec, resources: this.resources })
    const memoryDbPath = spec.memoryDbPath?.trim() ?? ""
    const focusId = spec.focusId?.trim() ?? ""
    const speed =
      this.speedSink === undefined
        ? undefined
        : createSpeedMeter((tokens) => this.speedSink?.(tokens, focusId === "" ? undefined : focusId))
    const worker = new DaemonWorker({
      spec,
      session,
      onSettled: (frame) => this.recordSettled(spec.jobId, frame),
      ...(memoryDbPath === "" ? {} : { usageDb: () => this.usageDbFor(memoryDbPath) }),
      ...(speed === undefined ? {} : { speed }),
    })
    this.workers.set(spec.jobId, worker)
    worker.start()
    return { ok: true, jobId: spec.jobId }
  }

  async stop(jobId: string, reason?: string): Promise<Record<string, unknown>> {
    const worker = this.workers.get(jobId)
    if (worker === undefined) return { ok: false, reason: "exited" }
    return { ...(await worker.abort(reason)) }
  }

  async steer(jobId: string, text: string, mode?: "steer" | "follow_up"): Promise<Record<string, unknown>> {
    const worker = this.workers.get(jobId)
    if (worker === undefined) return { ok: false, reason: "exited" }
    return { ...(await worker.steer({ text, mode: mode ?? "steer" })) }
  }

  status(jobId: string): Record<string, unknown> {
    const worker = this.workers.get(jobId)
    if (worker !== undefined) return { state: worker.status() }
    const settled = this.settled.get(jobId)
    return settled === undefined ? { state: "unknown" } : { state: "settled", frame: settled }
  }

  list(): Record<string, unknown> {
    return {
      jobIds: [...this.workers.values()].filter((worker) => worker.status() === "running").map((worker) => worker.jobId),
      settledJobIds: [...this.settled.keys()],
    }
  }

  async closeAll(reason: string): Promise<void> {
    this.closed = true
    for (const worker of [...this.workers.values()]) {
      try {
        await worker.abort(reason)
      } catch {

      }
      try {
        worker.dispose()
      } catch {

      }
    }
    this.workers.clear()
    this.settled.clear()
    for (const db of this.usageDbs.values()) {
      try {
        db.close()
      } catch {

      }
    }
    this.usageDbs.clear()
  }

  private usageDbFor(memoryDbPath: string | undefined): MemoryDb | undefined {
    if (this.closed) return undefined
    const file = memoryDbPath?.trim() ?? ""
    if (file === "") return undefined
    const cached = this.usageDbs.get(file)
    if (cached !== undefined) return cached
    if (!existsSync(file)) return undefined
    try {
      const db = openDatabaseSync(file)
      db.exec("PRAGMA busy_timeout = 4000")
      ensureLlmRequestsTables(db)
      this.usageDbs.set(file, db)
      return db
    } catch (error) {
      process.stderr.write(`ctrl: worker usage db open failed: ${errorText(error)}\n`)
      return undefined
    }
  }

  private recordSettled(jobId: string, frame: SettledFrame): void {
    this.workers.delete(jobId)
    this.settled.set(jobId, frame)
    while (this.settled.size > WORKER_SETTLED_MEMORY_LIMIT) {
      const oldest = this.settled.keys().next()
      if (oldest.done === true) break
      this.settled.delete(oldest.value)
    }
    try {
      this.onSettled(frame)
    } catch {

    }
  }
}
