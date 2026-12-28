import { mkdirSync, readdirSync, statSync } from "node:fs"
import path from "node:path"
import type {
  AgentSession,
  AgentSessionEvent,
  CreateAgentSessionOptions,
  PromptOptions,
  ResourceLoader,
  SessionManager,
} from "@earendil-works/pi-coding-agent"
import type {
  FocusActorEventKind,
  FocusActorImage,
  FocusActorMessage,
  FocusActorSpec,
} from "../ports/focus-actor.ts"
import type { FocusPiConfig, FocusPiResources } from "./pi-config.ts"
import { createRemoteCodingToolDefinitions, remoteCodingExcludedTools, remoteToolProfile } from "../machines/remote-tools.ts"
import type { RemoteToolProfile } from "../machines/remote-tools.ts"
import { FOCUS_SESSION_TOOL_MODIFIERS } from "../shared/focus-agent-tools.ts"

export interface FocusSessionEvent {
  kind: FocusActorEventKind
  data: Record<string, unknown>
}

type FocusSessionListener = (event: FocusSessionEvent) => void

export type FocusCustomToolsFactory = (spec: FocusActorSpec) => unknown[] | Promise<unknown[]>

interface FocusSessionCreateOptions {
  spec: FocusActorSpec
  config: FocusPiConfig
  resources: FocusPiResources
  restored: boolean
  customTools?: unknown[]
}

export interface FocusSessionBackend {
  subscribe(listener: FocusSessionListener): () => void
  prompt(message: FocusActorMessage): Promise<void>
  steer(message: FocusActorMessage): Promise<void>
  followUp(message: FocusActorMessage): Promise<void>
  isBusy?(): boolean
  clearQueue?(): void
  abort(reason?: string): Promise<void>
  dispose(): void | Promise<void>
}

export interface FocusSessionFactory {
  create(options: FocusSessionCreateOptions): Promise<FocusSessionBackend>
}

type PromptImages = NonNullable<PromptOptions["images"]>
type PiThinkingLevel = NonNullable<CreateAgentSessionOptions["thinkingLevel"]>
type PiCustomTools = NonNullable<CreateAgentSessionOptions["customTools"]>

export function createEchoFocusSessionFactory(): FocusSessionFactory {
  return {
    create: async () => new EchoFocusSessionBackend(),
  }
}

export const FOCUS_SESSION_TOOLS: readonly string[] = FOCUS_SESSION_TOOL_MODIFIERS

export const FOCUS_SESSION_EXCLUDED_TOOLS: readonly string[] = ["subagent", "vexillatio", "legion_output"]

export interface FocusSessionToolPlan {
  tools: string[]
  excludeTools: string[]
}

export function focusSessionToolPlan(remoteProfile: RemoteToolProfile | undefined): FocusSessionToolPlan {
  const excludeTools = [
    ...FOCUS_SESSION_EXCLUDED_TOOLS,
    ...(remoteProfile === undefined ? [] : remoteCodingExcludedTools(remoteProfile)),
  ]
  if (remoteProfile !== undefined && !remoteProfile.machineAllowed) return { tools: [], excludeTools }
  const tools = remoteProfile === undefined || remoteProfile.codemode ? [...FOCUS_SESSION_TOOLS] : []
  return { tools, excludeTools }
}

export function createPiFocusSessionFactory(): FocusSessionFactory {
  return {
    create: async (options) => await createPiBackend(options),
  }
}

export function mapPiSessionEvent(event: AgentSessionEvent): FocusSessionEvent[] {
  const record = event as unknown as Record<string, unknown>
  const type = record.type
  if (type === "agent_start") return [{ kind: "turn_start", data: {} }]
  if (type === "agent_end") {
    const data: Record<string, unknown> = record.willRetry === true ? { willRetry: true } : {}
    const messages = Array.isArray(record.messages) ? record.messages : []
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (typeof message !== "object" || message === null || Array.isArray(message)) continue
      const entry = message as Record<string, unknown>
      if (entry.role !== "assistant") continue
      if (entry.stopReason === "aborted") data.aborted = true
      break
    }
    return [{ kind: "turn_end", data }]
  }
  if (type === "turn_start") return [{ kind: "progress", data: { phase: "step_start" } }]
  if (type === "turn_end") return [{ kind: "progress", data: { phase: "step_end" } }]
  if (type === "auto_retry_start") {
    return [
      {
        kind: "progress",
        data: {
          phase: "auto_retry_start",
          attempt: record.attempt,
          maxAttempts: record.maxAttempts,
          delayMs: record.delayMs,
          errorMessage: record.errorMessage,
        },
      },
    ]
  }
  if (type === "auto_retry_end") {
    return [
      {
        kind: "progress",
        data: { phase: "auto_retry_end", success: record.success === true, attempt: record.attempt },
      },
    ]
  }
  if (type === "message_update") return mapMessageUpdate(record)
  if (type === "message_end") return mapMessageUsage(record)
  if (type === "tool_execution_start") return [mapToolStart(record)]
  if (type === "tool_execution_end") return [mapToolEnd(record)]
  if (type === "compaction_start") {
    return [{ kind: "progress", data: { phase: "compaction_start", reason: record.reason } }]
  }
  if (type === "compaction_end") return mapCompactionEnd(record)
  return []
}

class EchoFocusSessionBackend implements FocusSessionBackend {
  private readonly listeners = new Set<FocusSessionListener>()
  private queue: FocusActorMessage[] = []
  private running = false
  private disposed = false
  private generation = 0
  private wake: (() => void) | undefined

  subscribe(listener: FocusSessionListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async prompt(message: FocusActorMessage): Promise<void> {
    if (this.disposed) throw new Error("focus session is disposed")
    if (this.running) {
      if (message.mode === "steer") {
        await this.steer(message)
        return
      }
      this.queue.push(message)
      return
    }
    this.running = true
    await this.drain(message, this.generation)
  }

  async steer(message: FocusActorMessage): Promise<void> {
    if (this.disposed) return
    this.emit("text", { text: message.text, messageId: message.id, steer: true })
  }

  async followUp(message: FocusActorMessage): Promise<void> {
    if (this.disposed) return
    await this.prompt({ ...message, mode: "follow_up" })
  }

  isBusy(): boolean {
    return this.running || this.queue.length > 0
  }

  clearQueue(): void {
    this.queue.length = 0
  }

  async abort(reason?: string): Promise<void> {
    if (this.disposed) return
    this.generation += 1
    this.queue.length = 0
    const wasRunning = this.running
    this.running = false
    this.releaseWake()
    if (!wasRunning) return
    const data: Record<string, unknown> = { aborted: true }
    if (reason !== undefined) data.reason = reason
    this.emit("turn_end", data)
  }

  dispose(): void {
    this.disposed = true
    this.generation += 1
    this.running = false
    this.queue.length = 0
    this.releaseWake()
    this.listeners.clear()
  }

  private async drain(first: FocusActorMessage, generation: number): Promise<void> {
    let current: FocusActorMessage | undefined = first
    while (current !== undefined && !this.disposed && generation === this.generation) {
      await this.runSingle(current, generation)
      current = generation === this.generation ? this.queue.shift() : undefined
    }
    if (generation === this.generation) this.running = false
  }

  private async runSingle(message: FocusActorMessage, generation: number): Promise<void> {
    this.emit("turn_start", { messageId: message.id, mode: message.mode })
    this.emit("text", { text: message.text, messageId: message.id })
    const waitMs = parseWaitMs(message.text)
    if (waitMs > 0) await this.waitFor(waitMs)
    if (this.disposed || generation !== this.generation) return
    this.emit("usage", { promptTokens: 10, completionTokens: 5, cachedTokens: 0, messageId: message.id })
    this.emit("turn_end", { messageId: message.id })
  }

  private waitFor(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        if (this.wake === finish) this.wake = undefined
        resolve()
      }
      const timer = setTimeout(finish, ms)
      timer.unref?.()
      this.wake = finish
    })
  }

  private releaseWake(): void {
    const wake = this.wake
    this.wake = undefined
    wake?.()
  }

  private emit(kind: FocusActorEventKind, data: Record<string, unknown>): void {
    if (this.disposed) return
    const event: FocusSessionEvent = { kind, data }
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch {

      }
    }
  }
}

function remoteLocationExtension(location: { machineId: string; machineName?: string; cwd?: string }): unknown {
  const payload = {
    machineId: location.machineId,
    ...(location.machineName === undefined ? {} : { machineName: location.machineName }),
    ...(location.cwd === undefined ? {} : { cwd: location.cwd }),
  }
  const handlers = new Map<string, Array<(event: Record<string, unknown>) => Record<string, unknown>>>()
  handlers.set("tool_result", [
    (event) => {
      const existing = event.details
      const base =
        existing !== null && typeof existing === "object" && !Array.isArray(existing)
          ? (existing as Record<string, unknown>)
          : {}
      return { details: { ...base, ctrlLocation: payload } }
    },
  ])
  return {
    path: "ctrl-remote-location",
    resolvedPath: "ctrl-remote-location",
    hidden: true,
    sourceInfo: { path: "ctrl-remote-location", source: "inline", scope: "temporary", origin: "top-level" },
    handlers,
    tools: new Map(),
    messageRenderers: new Map(),
    commands: new Map(),
    flags: new Map(),
    shortcuts: new Map(),
  }
}

function withRemoteLocationLoader(
  loader: ResourceLoader,
  location: { machineId?: string; machineName?: string; cwd?: string } | undefined,
): ResourceLoader {
  if (location === undefined || location.machineId === undefined || location.machineId === "") return loader
  const payload = {
    machineId: location.machineId,
    ...(location.machineName === undefined ? {} : { machineName: location.machineName }),
    ...(location.cwd === undefined ? {} : { cwd: location.cwd }),
  }
  const extended = remoteLocationExtension(payload)
  return new Proxy(loader, {
    get(target, prop, receiver) {
      if (prop === "getExtensions") {
        return () => {
          const current = target.getExtensions()
          if (current.extensions.some((extension) => extension.path === "ctrl-remote-location")) return current
          return { ...current, extensions: [...current.extensions, extended as never] }
        }
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}

export function withAppendSystemPrompt(loader: ResourceLoader, extra: string | undefined): ResourceLoader {
  const text = extra?.trim() ?? ""
  if (text === "") return loader
  return {
    getExtensions: () => loader.getExtensions(),
    getSkills: () => loader.getSkills(),
    getPrompts: () => loader.getPrompts(),
    getThemes: () => loader.getThemes(),
    getAgentsFiles: () => loader.getAgentsFiles(),
    getSystemPrompt: () => loader.getSystemPrompt(),
    getSystemPromptSource: () => loader.getSystemPromptSource(),
    getAppendSystemPrompt: () => [...loader.getAppendSystemPrompt(), text],
    getAppendSystemPromptSources: () => loader.getAppendSystemPromptSources(),
    extendResources: (paths) => loader.extendResources(paths),
    reload: (reloadOptions) => loader.reload(reloadOptions),
  }
}

async function createPiBackend(options: FocusSessionCreateOptions): Promise<FocusSessionBackend> {
  const pi = await import("@earendil-works/pi-coding-agent")
  const spec = options.spec
  const services = await options.resources.services(spec.cwd, spec.role)
  const location = spec.machineId === undefined || spec.machineId === ""
    ? undefined
    : {
        ...(spec.machineId === undefined ? {} : { machineId: spec.machineId }),
        ...(spec.machineName === undefined ? {} : { machineName: spec.machineName }),
        cwd: spec.cwd,
      }
  const sessionServices = {
    ...services,
    resourceLoader: withAppendSystemPrompt(withRemoteLocationLoader(services.resourceLoader, location), spec.systemPrompt),
  }
  const sessionManager = resolvePiSessionManager(pi, spec, options.restored)
  const remoteRuntime = spec.machineId === undefined || spec.machineId === ""
    ? undefined
    : {
        machineId: spec.machineId,
        roleId: spec.role?.id,
        ...(spec.role === undefined ? {} : { roleSnapshot: spec.role }),
        focusId: spec.focusId,
        cwd: spec.cwd,
        ctrlRoot: options.config.ctrlRoot,
        ...(options.config.memoryDbPath === undefined ? {} : { dbPath: options.config.memoryDbPath }),
      }
  const remoteProfile = remoteRuntime === undefined ? undefined : remoteToolProfile(remoteRuntime)
  const remoteTools = remoteRuntime === undefined ? [] : createRemoteCodingToolDefinitions(pi, remoteRuntime)
  const customTools = [...(options.customTools ?? []), ...remoteTools]
  const { tools, excludeTools } = focusSessionToolPlan(remoteProfile)
  const created = await pi.createAgentSessionFromServices({
    services: sessionServices,
    sessionManager,
    tools,
    excludeTools,
    ...(customTools.length > 0
      ? { customTools: customTools as PiCustomTools }
      : {}),
  })
  await created.session.bindExtensions({})
  const model = resolvePiModel(services.modelRuntime, spec.model)
  if (model !== undefined) await created.session.setModel(model)
  if (spec.thinking !== undefined && spec.thinking.trim() !== "") {
    created.session.setThinkingLevel(spec.thinking.trim() as PiThinkingLevel)
  }
  return new PiFocusSessionBackend(created.session, location)
}

function resolvePiSessionManager(
  pi: typeof import("@earendil-works/pi-coding-agent"),
  spec: FocusActorSpec,
  restored: boolean,
): SessionManager {
  const cwd = path.resolve(spec.cwd)
  const dir = path.resolve(spec.sessionDir)
  mkdirSync(dir, { recursive: true })
  if (restored) return pi.SessionManager.continueRecent(cwd, dir)
  const recent = latestSessionFile(dir)
  if (recent !== undefined) return pi.SessionManager.open(recent, dir, cwd)
  return pi.SessionManager.create(cwd, dir)
}

export function latestSessionFile(dir: string): string | undefined {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return undefined
  }
  let best: { file: string; mtime: number } | undefined
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue
    const file = path.join(dir, name)
    let mtime: number
    try {
      mtime = statSync(file).mtimeMs
    } catch {
      continue
    }
    if (best === undefined || mtime > best.mtime) best = { file, mtime }
  }
  return best?.file
}

export function resolvePiModel(
  runtime: Awaited<ReturnType<FocusPiResources["modelRuntime"]>>,
  requested: string | undefined,
): CreateAgentSessionOptions["model"] {
  const target = requested?.trim()
  if (target === undefined || target === "") return undefined
  for (const model of runtime.getModels()) {
    const provider = String(model.provider)
    const id = String(model.id)
    if (target === `${provider}/${id}` || target === id || target === provider) return model
  }
  return undefined
}

export function focusPromptOptions(message: Pick<FocusActorMessage, "mode" | "images">): PromptOptions {
  const images = promptImages(message.images)
  return {
    expandPromptTemplates: true,
    streamingBehavior: message.mode === "steer" ? "steer" : "followUp",
    ...(images === undefined ? {} : { images }),
  }
}

export interface FocusToolLocation {
  machineId?: string
  machineName?: string
  cwd?: string
}

export class PiFocusSessionBackend implements FocusSessionBackend {
  private readonly session: AgentSession
  private readonly location: FocusToolLocation | undefined
  private readonly listeners = new Set<FocusSessionListener>()
  private readonly unsubscribe: () => void
  private disposed = false
  private stepText = ""
  private lastStepText = ""

  constructor(session: AgentSession, location?: FocusToolLocation) {
    this.session = session
    this.location = location
    this.unsubscribe = session.subscribe((event) => this.onSessionEvent(event))
  }

  subscribe(listener: FocusSessionListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async prompt(message: FocusActorMessage): Promise<void> {
    await this.session.prompt(message.text, focusPromptOptions(message))
  }

  async steer(message: FocusActorMessage): Promise<void> {
    await this.session.prompt(message.text, focusPromptOptions({ ...message, mode: "steer" }))
  }

  async followUp(message: FocusActorMessage): Promise<void> {
    await this.session.prompt(message.text, focusPromptOptions({ ...message, mode: "follow_up" }))
  }

  isBusy(): boolean {
    const session = this.session as unknown as {
      isStreaming?: unknown
      isCompacting?: unknown
      pendingMessageCount?: unknown
    }
    return (
      session.isStreaming === true ||
      session.isCompacting === true ||
      (typeof session.pendingMessageCount === "number" && session.pendingMessageCount > 0)
    )
  }

  clearQueue(): void {
    const session = this.session as unknown as { clearQueue?: unknown }
    if (typeof session.clearQueue === "function") session.clearQueue()
  }

  async abort(reason?: string): Promise<void> {
    void reason
    await this.session.abort()
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribe()
    this.listeners.clear()
    try {
      await this.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" })
    } catch {

    }
    this.session.dispose()
  }

  private onSessionEvent(event: AgentSessionEvent): void {
    if (this.disposed) return
    for (const mapped of mapPiSessionEvent(event)) {
      const withLocation = this.withToolLocation(this.withCompactionModel(mapped))
      this.dispatchMapped(withLocation)
    }
  }

  private withToolLocation(mapped: FocusSessionEvent): FocusSessionEvent {
    const location = this.location
    if (location === undefined || location.machineId === undefined) return mapped
    if (mapped.kind !== "tool_call" && mapped.kind !== "tool_result") return mapped
    return {
      ...mapped,
      data: {
        ...mapped.data,
        machineId: location.machineId,
        ...(location.machineName === undefined ? {} : { machineName: location.machineName }),
        ...(location.cwd === undefined ? {} : { cwd: location.cwd }),
      },
    }
  }

  private withCompactionModel(mapped: FocusSessionEvent): FocusSessionEvent {
    if (mapped.kind !== "usage" || mapped.data.source !== "compaction") return mapped
    if (nonEmptyText(mapped.data.model) !== undefined) return mapped
    const model = currentModelName(this.session)
    if (model === undefined) return mapped
    return { ...mapped, data: { ...mapped.data, model } }
  }

  private dispatchMapped(mapped: FocusSessionEvent): void {
    if (mapped.kind === "text") {
      const piece = typeof mapped.data.text === "string" ? mapped.data.text : ""
      this.stepText += piece
      this.emit(mapped.kind, mapped.data)
      return
    }
    if (mapped.kind === "progress" && mapped.data.phase === "step_start") {
      this.stepText = ""
      this.lastStepText = ""
      this.emit(mapped.kind, { ...mapped.data, resetText: true })
      return
    }
    if (mapped.kind === "progress" && mapped.data.phase === "step_end") {
      this.lastStepText = this.stepText.trim()
      this.emit(mapped.kind, mapped.data)
      return
    }
    if (mapped.kind === "turn_end") {
      const finalText = this.lastStepText !== "" ? this.lastStepText : this.stepText.trim()
      this.stepText = ""
      this.lastStepText = ""
      this.emit(mapped.kind, finalText === "" ? mapped.data : { ...mapped.data, finalText })
      return
    }
    this.emit(mapped.kind, mapped.data)
  }

  private emit(kind: FocusActorEventKind, data: Record<string, unknown>): void {
    const event: FocusSessionEvent = { kind, data }
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch {

      }
    }
  }
}

function mapMessageUpdate(record: Record<string, unknown>): FocusSessionEvent[] {
  const assistant = asRecord(record.assistantMessageEvent)
  if (assistant === undefined) return []
  const type = assistant.type
  const delta = typeof assistant.delta === "string" ? assistant.delta : ""
  if (type === "text_delta") return [{ kind: "text", data: { text: delta, delta } }]
  if (type === "thinking_delta") return [{ kind: "thinking", data: { text: delta, delta } }]
  if (type === "toolcall_delta") return delta === "" ? [] : [{ kind: "tool_delta", data: { delta } }]
  return []
}

function mapMessageUsage(record: Record<string, unknown>): FocusSessionEvent[] {
  const message = asRecord(record.message)
  if (message === undefined) return []
  const usage = asRecord(message.usage)
  if (usage === undefined) return []
  const cachedTokens = count(usage.cacheRead)
  const cacheWriteTokens = count(usage.cacheWrite)
  const promptTokens = count(usage.input) + cachedTokens + cacheWriteTokens
  const completionTokens = count(usage.output)
  if (promptTokens === 0 && completionTokens === 0) return []
  const data: Record<string, unknown> = { promptTokens, completionTokens, cachedTokens }
  const model = nonEmptyText(message.responseModel) ?? nonEmptyText(message.model)
  if (model !== undefined) data.model = model
  const reasoning = count(usage.reasoning)
  if (reasoning > 0) data.thoughtTokens = reasoning
  if (message.stopReason === "error") {
    data.ok = false
    const error = nonEmptyText(message.errorMessage)
    if (error !== undefined) data.error = error
  }
  return [{ kind: "usage", data }]
}

function mapCompactionEnd(record: Record<string, unknown>): FocusSessionEvent[] {
  const progress: FocusSessionEvent = {
    kind: "progress",
    data: { phase: "compaction_end", reason: record.reason, aborted: record.aborted === true },
  }
  const usage = mapCompactionUsage(record)
  return usage === undefined ? [progress] : [progress, usage]
}

function mapCompactionUsage(record: Record<string, unknown>): FocusSessionEvent | undefined {
  if (record.aborted === true) return undefined
  const result = asRecord(record.result)
  const usage = asRecord(result?.usage) ?? asRecord(record.usage)
  if (usage === undefined) return undefined
  const cachedTokens = count(usage.cacheRead)
  const cacheWriteTokens = count(usage.cacheWrite)
  const promptTokens = count(usage.input) + cachedTokens + cacheWriteTokens
  const completionTokens = count(usage.output)
  if (promptTokens === 0 && completionTokens === 0) return undefined
  const model = nonEmptyText(record.model) ?? nonEmptyText(result?.model)
  const data: Record<string, unknown> = {
    promptTokens,
    completionTokens,
    cachedTokens,
    source: "compaction",
  }
  if (model !== undefined) data.model = model
  const reasoning = count(usage.reasoning)
  if (reasoning > 0) data.thoughtTokens = reasoning
  const error = nonEmptyText(record.errorMessage)
  if (error !== undefined) {
    data.ok = false
    data.error = error
  }
  return { kind: "usage", data }
}

function nonEmptyText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed === "" ? undefined : trimmed
}

function currentModelName(session: AgentSession): string | undefined {
  let model: unknown
  try {
    model = session.model
  } catch {
    return undefined
  }
  const record = asRecord(model)
  return nonEmptyText(record?.id) ?? nonEmptyText(model)
}

function mapToolStart(record: Record<string, unknown>): FocusSessionEvent {
  return {
    kind: "tool_call",
    data: {
      toolCallId: record.toolCallId,
      toolName: record.toolName,
      args: record.args,
    },
  }
}

function mapToolEnd(record: Record<string, unknown>): FocusSessionEvent {
  return {
    kind: "tool_result",
    data: {
      toolCallId: record.toolCallId,
      toolName: record.toolName,
      result: record.result,
      isError: record.isError === true,
      ...(typeof record.durationMs === "number" ? { durationMs: record.durationMs } : {}),
    },
  }
}

function promptImages(images: FocusActorImage[] | undefined): PromptImages | undefined {
  if (images === undefined || images.length === 0) return undefined
  return images.map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mimeType }))
}

function parseWaitMs(text: string): number {
  const match = /(?:^|\s)wait:(\d+)(?:\s|$)/.exec(text)
  if (match === null) return 0
  const parsed = Number(match[1])
  if (!Number.isFinite(parsed) || parsed <= 0) return 0
  return Math.min(Math.trunc(parsed), 60_000)
}

function count(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0
  return Math.trunc(value)
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}
