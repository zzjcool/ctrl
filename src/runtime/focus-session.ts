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

export interface FocusSessionEvent {
  kind: FocusActorEventKind
  data: Record<string, unknown>
}

export type FocusSessionListener = (event: FocusSessionEvent) => void

export type FocusCustomToolsFactory = (spec: FocusActorSpec) => unknown[] | Promise<unknown[]>

export interface FocusSessionCreateOptions {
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

export const FOCUS_SESSION_TOOLS: readonly string[] = ["+codemode"]

export const FOCUS_SESSION_EXCLUDED_TOOLS: readonly string[] = ["subagent", "vexillatio", "legion_output"]

export const FOCUS_EXCLUDED_SKILLS: readonly string[] = ["pi-legion"]

export function createPiFocusSessionFactory(): FocusSessionFactory {
  return {
    create: async (options) => await createPiBackend(options),
  }
}

export function mapPiSessionEvent(event: AgentSessionEvent): FocusSessionEvent[] {
  const record = event as unknown as Record<string, unknown>
  const type = record.type
  if (type === "agent_start") return [{ kind: "turn_start", data: {} }]
  if (type === "agent_end") return [{ kind: "turn_end", data: {} }]
  if (type === "turn_start") return [{ kind: "progress", data: { phase: "step_start" } }]
  if (type === "turn_end") return [{ kind: "progress", data: { phase: "step_end" } }]
  if (type === "message_update") return mapMessageUpdate(record)
  if (type === "message_end") return mapMessageUsage(record)
  if (type === "tool_execution_start") return [mapToolStart(record)]
  if (type === "tool_execution_end") return [mapToolEnd(record)]
  if (type === "compaction_start") {
    return [{ kind: "progress", data: { phase: "compaction_start", reason: record.reason } }]
  }
  if (type === "compaction_end") {
    return [
      {
        kind: "progress",
        data: { phase: "compaction_end", reason: record.reason, aborted: record.aborted === true },
      },
    ]
  }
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
      await this.followUp(message)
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
    if (this.running) {
      this.queue.push(message)
      return
    }
    this.running = true
    await this.drain(message, this.generation)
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

export function stripLegionDelegationSections(content: string): string {
  const lines = content.split("\n")
  const kept: string[] = []
  let skipping = false
  let skipLevel = 0
  for (const line of lines) {
    const heading = /^(#{1,6})\s+(.*)$/u.exec(line)
    if (heading !== null) {
      const level = heading[1]?.length ?? 0
      const text = heading[2] ?? ""
      if (skipping && level <= skipLevel) skipping = false
      if (!skipping && /子 ?agent 调度|pi-legion/iu.test(text)) {
        skipping = true
        skipLevel = level
        continue
      }
    }
    if (!skipping) kept.push(line)
  }
  return kept.join("\n").replace(/\n{3,}/gu, "\n\n").trim()
}

export function withFocusDelegationFilter(loader: ResourceLoader): ResourceLoader {
  return {
    getExtensions: () => loader.getExtensions(),
    getSkills: () => {
      const loaded = loader.getSkills()
      return {
        skills: loaded.skills.filter((skill) => !FOCUS_EXCLUDED_SKILLS.includes(skill.name)),
        diagnostics: loaded.diagnostics,
      }
    },
    getPrompts: () => loader.getPrompts(),
    getThemes: () => loader.getThemes(),
    getAgentsFiles: () => {
      const loaded = loader.getAgentsFiles()
      return {
        agentsFiles: loaded.agentsFiles
          .map((file) => ({ ...file, content: stripLegionDelegationSections(file.content) }))
          .filter((file) => file.content !== ""),
      }
    },
    getSystemPrompt: () => loader.getSystemPrompt(),
    getSystemPromptSource: () => loader.getSystemPromptSource(),
    getAppendSystemPrompt: () => loader.getAppendSystemPrompt(),
    getAppendSystemPromptSources: () => loader.getAppendSystemPromptSources(),
    extendResources: (paths) => loader.extendResources(paths),
    reload: (reloadOptions) => loader.reload(reloadOptions),
  }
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
  const services = await options.resources.services(spec.cwd)
  const sessionServices = {
    ...services,
    resourceLoader: withAppendSystemPrompt(
      withFocusDelegationFilter(services.resourceLoader),
      spec.systemPrompt,
    ),
  }
  const sessionManager = resolvePiSessionManager(pi, spec, options.restored)
  const created = await pi.createAgentSessionFromServices({
    services: sessionServices,
    sessionManager,
    tools: [...FOCUS_SESSION_TOOLS],
    excludeTools: [...FOCUS_SESSION_EXCLUDED_TOOLS],
    ...(options.customTools !== undefined && options.customTools.length > 0
      ? { customTools: options.customTools as PiCustomTools }
      : {}),
  })
  await created.session.bindExtensions({})
  const model = resolvePiModel(services.modelRuntime, spec.model)
  if (model !== undefined) await created.session.setModel(model)
  if (spec.thinking !== undefined && spec.thinking.trim() !== "") {
    created.session.setThinkingLevel(spec.thinking.trim() as PiThinkingLevel)
  }
  return new PiFocusSessionBackend(created.session)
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

class PiFocusSessionBackend implements FocusSessionBackend {
  private readonly session: AgentSession
  private readonly listeners = new Set<FocusSessionListener>()
  private readonly unsubscribe: () => void
  private disposed = false
  private stepText = ""
  private lastStepText = ""

  constructor(session: AgentSession) {
    this.session = session
    this.unsubscribe = session.subscribe((event) => this.onSessionEvent(event))
  }

  subscribe(listener: FocusSessionListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async prompt(message: FocusActorMessage): Promise<void> {
    const images = promptImages(message.images)
    const options: PromptOptions = {
      expandPromptTemplates: true,
      ...(images === undefined ? {} : { images }),
    }
    await this.session.prompt(message.text, options)
  }

  async steer(message: FocusActorMessage): Promise<void> {
    const images = promptImages(message.images)
    await this.session.steer(message.text, images)
  }

  async followUp(message: FocusActorMessage): Promise<void> {
    const images = promptImages(message.images)
    await this.session.followUp(message.text, images)
  }

  async abort(reason?: string): Promise<void> {
    void reason
    await this.session.abort()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribe()
    this.listeners.clear()
    this.session.dispose()
  }

  private onSessionEvent(event: AgentSessionEvent): void {
    if (this.disposed) return
    for (const mapped of mapPiSessionEvent(event)) this.dispatchMapped(mapped)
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
  return []
}

function mapMessageUsage(record: Record<string, unknown>): FocusSessionEvent[] {
  const message = asRecord(record.message)
  if (message === undefined) return []
  const usage = asRecord(message.usage)
  if (usage === undefined) return []
  const promptTokens = count(usage.input)
  const completionTokens = count(usage.output)
  const cachedTokens = count(usage.cacheRead)
  if (promptTokens === 0 && completionTokens === 0 && cachedTokens === 0) return []
  const data: Record<string, unknown> = { promptTokens, completionTokens, cachedTokens }
  if (typeof message.model === "string") data.model = message.model
  return [{ kind: "usage", data }]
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
