import { existsSync, mkdirSync, readFileSync } from "node:fs"
import net from "node:net"
import type { Socket } from "node:net"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { FOCUS_ACTOR_PROTOCOL_VERSION, emptyFocusActorUsage } from "../ports/focus-actor.ts"
import type {
  FocusActorEvent,
  FocusActorEventKind,
  FocusActorMessage,
  FocusActorSpec,
  FocusActorStatus,
  FocusActorSummary,
  FocusActorUsage,
  FocusSendAck,
  FocusSendDisposition,
} from "../ports/focus-actor.ts"
import { createSpeedMeter, TokenSpeedWindow } from "../shared/token-speed.ts"
import type { SpeedMeter } from "../shared/token-speed.ts"
import { createFocusDaemonPiResources, resolveFocusPiConfig } from "./pi-config.ts"
import type { FocusDaemonPiResources, FocusPiConfig, FocusPiResources } from "./pi-config.ts"
import { createRemoteFocusTools, createRemoteToolHub } from "./focus-tool-bridge.ts"
import type { RemoteToolCallRequest } from "./focus-tool-bridge.ts"
import {
  clearFocusRuntimePid,
  clearFocusSocket,
  encodeFocusFrame,
  focusRuntimeSocketPath,
  isFocusDaemonRequest,
  writeFocusRuntimePid,
  parseFocusDaemonConfig,
  parseFocusFrame,
  splitFocusFrames,
} from "./focus-protocol.ts"
import type {
  FocusDaemonConfig,
  FocusDaemonEventPush,
  FocusDaemonPingData,
  FocusDaemonFrame,
  FocusDaemonRequest,
} from "./focus-protocol.ts"
import { createEchoFocusSessionFactory, createPiFocusSessionFactory } from "./focus-session.ts"
import type { FocusCustomToolsFactory, FocusSessionBackend, FocusSessionFactory } from "./focus-session.ts"
import { DaemonWorkerHost, createPiWorkerSession } from "./inprocess-worker.ts"
import type { WorkerSessionFactory } from "./inprocess-worker.ts"
const FOCUS_DEFAULT_EVENT_BUFFER = 256
const FOCUS_SHUTDOWN_DELAY_MS = 30
interface FocusDaemonOptions {
  socketPath: string
  agentHome: string
  idleHibernateMs?: number
  eventBufferSize?: number
  sessionFactory?: FocusSessionFactory
  customToolsFactory?: FocusCustomToolsFactory
  workerFactory?: WorkerSessionFactory
  piConfig?: FocusPiConfig
  resources?: FocusPiResources
  reconnectWaitMs?: number
  onShutdownRequested?: () => void
}
interface FocusDaemonServer {
  readonly socketPath: string
  readonly agentHome: string
  readonly pid: number
  close(): Promise<void>
  activeFocusIds(): string[]
}
interface ManagedFocusInit {
  spec: FocusActorSpec
  sessionFactory: FocusSessionFactory
  config: FocusPiConfig
  resources: FocusPiResources
  customToolsFactory: FocusCustomToolsFactory | undefined
  idleHibernateMs: number | undefined
  eventBufferSize: number
  onEvent: (event: FocusActorEvent) => void
  speed: SpeedMeter
}
interface DaemonClient {
  socket: Socket
  buffer: string
  attached: Set<string>
}
class FocusDaemonRequestError extends Error {
  readonly code: string
  constructor(code: string) {
    super(code)
    this.name = "FocusDaemonRequestError"
    this.code = code
  }
}
class ManagedFocus {
  readonly spec: FocusActorSpec
  private readonly sessionFactory: FocusSessionFactory
  private readonly config: FocusPiConfig
  private readonly resources: FocusPiResources
  private readonly customToolsFactory: FocusCustomToolsFactory | undefined
  private readonly idleHibernateMs: number | undefined
  private readonly eventBufferSize: number
  private readonly onEvent: (event: FocusActorEvent) => void
  private readonly speed: SpeedMeter
  private statusValue: FocusActorStatus = "idle"
  private usageValue: FocusActorUsage = emptyFocusActorUsage()
  private activeSubagentsValue = 0
  private seq = 0
  private lastActivityAt = new Date().toISOString()
  private readonly buffer: FocusActorEvent[] = []
  private backend: FocusSessionBackend | undefined
  private unsubscribeBackend: (() => void) | undefined
  private idleTimer: NodeJS.Timeout | undefined
  private promptToken = 0
  private stepCredited = false
  private chain: Promise<unknown> = Promise.resolve()
  constructor(init: ManagedFocusInit) {
    this.spec = init.spec
    this.sessionFactory = init.sessionFactory
    this.config = init.config
    this.resources = init.resources
    this.customToolsFactory = init.customToolsFactory
    this.idleHibernateMs = resolveIdleHibernateMs(init.spec, init.idleHibernateMs)
    this.eventBufferSize = init.eventBufferSize
    this.onEvent = init.onEvent
    this.speed = init.speed
  }
  async start(): Promise<void> {
    await this.openBackend(false)
    this.armIdleTimer()
  }
  status(): FocusActorStatus {
    return this.statusValue
  }
  summary(): FocusActorSummary {
    return {
      focusId: this.spec.focusId,
      status: this.statusValue,
      activeSubagents: this.activeSubagentsValue,
      usage: { ...this.usageValue },
      lastActivityAt: this.lastActivityAt,
    }
  }
  snapshot(sinceSeq?: number): Record<string, unknown> {
    const events = sinceSeq === undefined || sinceSeq <= 0
      ? [...this.buffer]
      : this.buffer.filter((event) => event.seq > sinceSeq)
    return {
      ...this.summary(),
      seq: this.seq,
      events,
      spec: this.spec,
    }
  }
  async send(message: FocusActorMessage): Promise<FocusSendAck> {
    return await this.exclusive(async () => await this.sendLocked(message))
  }
  async abort(reason?: string): Promise<void> {
    await this.exclusive(async () => {
      if (this.statusValue !== "running") return
      this.promptToken += 1
      this.clearIdleTimer()
      const backend = this.backend
      if (backend !== undefined) {
        try {
          await backend.abort(reason)
        } catch {}
      }
      if (this.statusValue === "running") {
        this.statusValue = "idle"
        const data: Record<string, unknown> = { aborted: true }
        if (reason !== undefined) data.reason = reason
        this.emit("turn_end", data)
      }
      this.armIdleTimer()
    })
  }
  async hibernate(): Promise<void> {
    await this.exclusive(async () => {
      if (this.statusValue === "dead" || this.statusValue === "hibernated") return
      this.clearIdleTimer()
      await this.abortAndDisposeBackend()
      this.statusValue = "hibernated"
      this.emit("hibernated", {})
    })
  }
  private async sendLocked(message: FocusActorMessage): Promise<FocusSendAck> {
    if (this.statusValue === "dead") return { ok: false, reason: "dead" }
    const budget = this.budgetError()
    if (budget !== undefined) return { ok: false, reason: "budget_exceeded", error: budget }
    const wasHibernated = this.statusValue === "hibernated"
    try {
      await this.openBackend(wasHibernated)
    } catch (error) {
      return { ok: false, reason: "rejected", error: errorText(error) }
    }
    this.clearIdleTimer()
    if (wasHibernated) {
      this.statusValue = "idle"
      this.emit("woken", { reason: "message", messageId: message.id })
      return this.beginDispatch(message, "woken")
    }
    if (this.statusValue === "running") return await this.sendWhileRunning(message)
    return this.beginDispatch(message, "started")
  }
  private beginDispatch(message: FocusActorMessage, disposition: FocusSendDisposition): FocusSendAck {
    try {
      this.startPrompt(message)
      return { ok: true, disposition }
    } catch (error) {
      return { ok: false, reason: "rejected", error: errorText(error) }
    }
  }
  private async sendWhileRunning(message: FocusActorMessage): Promise<FocusSendAck> {
    const backend = this.backend
    if (backend === undefined) return { ok: false, reason: "rejected", error: "focus backend unavailable" }
    try {
      if (message.mode === "redirect") {
        this.promptToken += 1
        await backend.abort("redirect")
        if (this.statusValue === "running") this.statusValue = "idle"
        this.startPrompt(message)
        return { ok: true, disposition: "started" }
      }
      if (message.mode === "steer") {
        await backend.steer(message)
        return { ok: true, disposition: "steered" }
      }
      await backend.followUp(message)
      return { ok: true, disposition: "queued" }
    } catch (error) {
      return { ok: false, reason: "rejected", error: errorText(error) }
    }
  }
  private startPrompt(message: FocusActorMessage): void {
    const backend = this.backend
    if (backend === undefined) throw new Error("focus backend unavailable")
    const token = ++this.promptToken
    this.statusValue = "running"
    this.clearIdleTimer()
    let pending: Promise<void>
    try {
      pending = backend.prompt(message)
    } catch (error) {
      this.statusValue = "idle"
      this.emit("error", { message: errorText(error) })
      this.armIdleTimer()
      throw error
    }
    void Promise.resolve(pending).then(
      () => {
        if (token !== this.promptToken) return
        if (this.statusValue !== "running") return
        this.statusValue = "idle"
        this.armIdleTimer()
      },
      (error: unknown) => {
        if (token !== this.promptToken) return
        if (this.statusValue === "dead" || this.statusValue === "hibernated") return
        this.statusValue = "idle"
        this.emit("error", { message: errorText(error) })
        this.armIdleTimer()
      },
    )
  }
  private async openBackend(restored: boolean): Promise<void> {
    if (this.backend !== undefined) return
    const customTools = this.customToolsFactory === undefined ? undefined : await this.customToolsFactory(this.spec)
    const created = await this.sessionFactory.create({
      spec: this.spec,
      config: this.config,
      resources: this.resources,
      restored,
      ...(customTools === undefined ? {} : { customTools }),
    })
    this.backend = created
    this.unsubscribeBackend = created.subscribe((event) => this.recordEvent(event.kind, event.data))
  }
  private async abortAndDisposeBackend(): Promise<void> {
    const backend = this.backend
    if (backend === undefined) return
    this.promptToken += 1
    if (this.statusValue === "running") {
      try {
        await backend.abort("hibernated")
      } catch {}
      if (this.statusValue === "running") {
        this.statusValue = "idle"
        this.emit("turn_end", { aborted: true, reason: "hibernated" })
      }
    }
    const unsubscribe = this.unsubscribeBackend
    this.unsubscribeBackend = undefined
    this.backend = undefined
    if (unsubscribe !== undefined) unsubscribe()
    try {
      await backend.dispose()
    } catch {}
  }
  private recordEvent(kind: FocusActorEventKind, data: Record<string, unknown>): void {
    if (this.statusValue === "dead") return
    if (kind === "text" || kind === "thinking") {
      if (typeof data.delta === "string") this.speed.delta(data.delta.length)
    } else if (kind === "usage") {
      if (data.source !== "compaction" && typeof data.completionTokens === "number") this.speed.finish(data.completionTokens)
    } else if (kind === "turn_start" || kind === "turn_end") this.speed.reset()
    if (kind === "turn_start") {
      this.statusValue = "running"
      this.usageValue.calls += 1
      this.usageValue.steps += 1
      this.stepCredited = true
      this.clearIdleTimer()
    } else if (kind === "progress" && data.phase === "step_start") {
      if (this.stepCredited) this.stepCredited = false
      else this.usageValue.steps += 1
    } else if (kind === "turn_end") {
      this.statusValue = "idle"
    }
    this.emit(kind, data)
    if (kind === "turn_end") this.armIdleTimer()
  }
  private emit(kind: FocusActorEventKind, data: Record<string, unknown>): void {
    this.seq += 1
    const at = new Date().toISOString()
    const event: FocusActorEvent = {
      focusId: this.spec.focusId,
      seq: this.seq,
      kind,
      at,
      data: { ...data },
    }
    this.buffer.push(event)
    if (this.buffer.length > this.eventBufferSize) {
      this.buffer.splice(0, this.buffer.length - this.eventBufferSize)
    }
    this.lastActivityAt = at
    if (kind === "usage") accumulateUsage(this.usageValue, data)
    else if (kind === "subagent_update") this.applySubagents(data)
    this.onEvent(event)
  }
  private applySubagents(data: Record<string, unknown>): void {
    if (typeof data.activeSubagents === "number" && Number.isFinite(data.activeSubagents)) {
      this.activeSubagentsValue = Math.max(0, Math.trunc(data.activeSubagents))
      return
    }
    if (typeof data.delta === "number" && Number.isFinite(data.delta)) {
      this.activeSubagentsValue = Math.max(0, this.activeSubagentsValue + Math.trunc(data.delta))
    }
  }
  private budgetError(): string | undefined {
    const limits = this.spec.limits
    if (limits === undefined) return undefined
    const maxTokens = limits.maxTokens
    if (maxTokens !== undefined && maxTokens > 0) {
      const used = this.usageValue.promptTokens + this.usageValue.completionTokens
      if (used >= maxTokens) return `token budget ${maxTokens} exceeded (${used})`
    }
    const maxSteps = limits.maxSteps
    if (maxSteps !== undefined && maxSteps > 0 && this.usageValue.steps >= maxSteps) {
      return `step budget ${maxSteps} exceeded (${this.usageValue.steps})`
    }
    return undefined
  }

  private armIdleTimer(): void {
    this.clearIdleTimer()
    if (this.idleHibernateMs === undefined) return
    if (this.statusValue !== "idle") return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      if (this.statusValue !== "idle") return
      void this.hibernate()
    }, this.idleHibernateMs)
    this.idleTimer.unref?.()
  }

  private clearIdleTimer(): void {
    if (this.idleTimer === undefined) return
    clearTimeout(this.idleTimer)
    this.idleTimer = undefined
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn)
    this.chain = next.then(() => undefined, () => undefined)
    return next
  }
}

class FocusDaemon implements FocusDaemonServer {
  readonly socketPath: string
  readonly agentHome: string
  readonly pid = process.pid
  private readonly sessionFactory: FocusSessionFactory
  private readonly config: FocusPiConfig
  private readonly resources: FocusDaemonPiResources
  private readonly customToolsFactory: FocusCustomToolsFactory | undefined
  private readonly idleHibernateMs: number | undefined
  private readonly eventBufferSize: number
  private readonly onShutdownRequested: (() => void) | undefined
  private readonly focuses = new Map<string, ManagedFocus>()
  private readonly workers: DaemonWorkerHost
  private readonly clients = new Map<Socket, DaemonClient>()
  private readonly toolHub: ReturnType<typeof createRemoteToolHub>
  private readonly speed = new TokenSpeedWindow()
  private lastSpeed = 0
  private speedTimer: NodeJS.Timeout | undefined
  private server: net.Server | undefined
  private closing = false
  private closePromise: Promise<void> | undefined

  constructor(options: FocusDaemonOptions, deps: DaemonDeps) {
    this.socketPath = options.socketPath
    this.agentHome = options.agentHome
    this.toolHub = createRemoteToolHub(
      options.reconnectWaitMs === undefined ? {} : { reconnectWaitMs: options.reconnectWaitMs },
    )
    this.sessionFactory = deps.sessionFactory
    this.config = deps.config
    this.resources = deps.resources
    this.workers = new DaemonWorkerHost(
      deps.workerFactory,
      deps.resources.worker,
      (frame) => {
        for (const client of [...this.clients.values()]) this.writeFrame(client.socket, { push: "worker_settled", frame })
      },
      (tokens) => this.speed.add(tokens, Date.now()),
    )
    this.customToolsFactory =
      options.customToolsFactory ??
      ((spec) =>
        createRemoteFocusTools(spec.focusId, (focusId, name, args) =>
          this.toolHub.invoke(focusId, name, args, (frame) => this.sendToolCall(focusId, frame)),
        ))
    this.idleHibernateMs = positive(options.idleHibernateMs)
    this.eventBufferSize = Math.max(1, Math.trunc(options.eventBufferSize ?? FOCUS_DEFAULT_EVENT_BUFFER))
    this.onShutdownRequested = options.onShutdownRequested
  }

  async start(): Promise<void> {
    const server = net.createServer((socket) => this.onClient(socket))
    this.server = server
    await listenOnSocket(server, this.socketPath)
    try {
      writeFocusRuntimePid(this.agentHome, this.pid)
    } catch {}
    server.on("error", (error: Error) => {
      if (!this.closing) process.stderr.write(`ctrl-focus-daemon: socket error: ${error.message}\n`)
    })
    this.speedTimer = setInterval(() => this.tickSpeed(), 500)
    this.speedTimer.unref?.()
  }

  activeFocusIds(): string[] {
    return [...this.focuses.keys()].sort()
  }

  async close(): Promise<void> {
    if (this.closePromise !== undefined) return await this.closePromise
    this.closePromise = this.performClose()
    return await this.closePromise
  }

  private async performClose(): Promise<void> {
    this.closing = true
    if (this.speedTimer !== undefined) {
      clearInterval(this.speedTimer)
      this.speedTimer = undefined
    }
    for (const focus of [...this.focuses.values()]) {
      try {
        await focus.hibernate()
      } catch {}
    }
    this.focuses.clear()
    await this.workers.closeAll("daemon_shutdown")
    for (const client of [...this.clients.values()]) {
      try {
        client.socket.destroy()
      } catch {}
    }
    this.clients.clear()
    const server = this.server
    this.server = undefined
    if (server !== undefined) {
      const closer = server as net.Server & { closeAllConnections?: () => void }
      closer.closeAllConnections?.()
      await new Promise<void>((resolve) => {
        try {
          server.close(() => resolve())
        } catch {
          resolve()
        }
      })
    }
    clearFocusSocket(this.socketPath)
    clearFocusRuntimePid(this.agentHome)
  }

  private onClient(socket: Socket): void {
    const client: DaemonClient = { socket, buffer: "", attached: new Set() }
    this.clients.set(socket, client)
    if (this.lastSpeed > 0) this.writeFrame(socket, { push: "speed", tps: this.lastSpeed })
    socket.on("data", (chunk: Buffer) => this.onClientData(client, chunk))
    socket.on("error", () => this.dropClient(client))
    socket.on("close", () => this.dropClient(client))
  }

  private dropClient(client: DaemonClient): void {
    this.clients.delete(client.socket)
    client.attached.clear()
  }

  private onClientData(client: DaemonClient, chunk: Buffer): void {
    const split = splitFocusFrames(`${client.buffer}${chunk.toString("utf8")}`)
    client.buffer = split.rest
    for (const line of split.frames) {
      const frame = parseFocusFrame(line)
      if (frame === undefined || !isFocusDaemonRequest(frame)) continue
      void this.onRequest(client, frame)
    }
  }

  private async onRequest(client: DaemonClient, request: FocusDaemonRequest): Promise<void> {
    if (request.op === "shutdown") {
      this.writeFrame(client.socket, { id: request.id, ok: true, data: { ok: true } })
      this.scheduleClose()
      return
    }
    try {
      const data = await this.handleRequest(client, request)
      this.writeFrame(client.socket, { id: request.id, ok: true, data })
    } catch (error) {
      const message = error instanceof FocusDaemonRequestError ? error.code : errorText(error)
      this.writeFrame(client.socket, { id: request.id, ok: false, error: message })
    }
  }

  private async handleRequest(client: DaemonClient, request: FocusDaemonRequest): Promise<unknown> {
    if (request.op === "open") {
      const focus = await this.openFocus(request.spec)
      client.attached.add(request.spec.focusId)
      this.toolHub.flushPending((frame) => this.sendToolCall(frame.focusId, frame))
      return focus.snapshot()
    }
    if (request.op === "attach") {
      const focus = this.requireFocus(request.focusId)
      client.attached.add(request.focusId)
      this.toolHub.flushPending((frame) => this.sendToolCall(frame.focusId, frame))
      return focus.snapshot(request.sinceSeq)
    }
    if (request.op === "send") {
      const focus = this.focuses.get(request.focusId)
      return focus === undefined ? { ok: false, reason: "not_found" } : await focus.send(request.message)
    }
    if (request.op === "abort") {
      const focus = this.focuses.get(request.focusId)
      if (focus !== undefined) await focus.abort(request.reason)
      return { ok: true }
    }
    if (request.op === "hibernate") {
      const focus = this.focuses.get(request.focusId)
      if (focus !== undefined) await focus.hibernate()
      return { ok: true }
    }
    if (request.op === "list_active") return this.summaries()
    if (request.op === "ping") {
      this.toolHub.flushPending((frame) => this.sendToolCall(frame.focusId, frame))
      return this.pingData()
    }
    if (request.op === "tool_result") {
      this.toolHub.resolve({ callId: request.callId, ok: request.ok, output: request.output })
      return { ok: true }
    }
    return (await this.workers.handle(request)) ?? { ok: true }
  }

  private async openFocus(spec: FocusActorSpec): Promise<ManagedFocus> {
    const existing = this.focuses.get(spec.focusId)
    if (existing !== undefined) return existing
    const focus = new ManagedFocus({
      spec,
      sessionFactory: this.sessionFactory,
      config: this.config,
      resources: this.resources.focus,
      customToolsFactory: this.customToolsFactory,
      idleHibernateMs: this.idleHibernateMs,
      eventBufferSize: this.eventBufferSize,
      onEvent: (event) => this.broadcastEvent(event),
      speed: createSpeedMeter((tokens) => this.speed.add(tokens, Date.now())),
    })
    this.focuses.set(spec.focusId, focus)
    try {
      await focus.start()
    } catch (error) {
      this.focuses.delete(spec.focusId)
      throw error
    }
    return focus
  }

  private requireFocus(focusId: string): ManagedFocus {
    const focus = this.focuses.get(focusId)
    if (focus === undefined) throw new FocusDaemonRequestError("not_found")
    return focus
  }

  private summaries(): FocusActorSummary[] {
    return [...this.focuses.values()]
      .filter((focus) => focus.status() !== "dead")
      .map((focus) => focus.summary())
      .sort((left, right) => left.focusId.localeCompare(right.focusId))
  }

  private pingData(): FocusDaemonPingData {
    return { pid: process.pid, version: FOCUS_ACTOR_PROTOCOL_VERSION, active: this.focuses.size, workers: true }
  }

  private tickSpeed(): void {
    const tps = Math.max(0, Math.round(this.speed.rate()))
    if (tps > 0 || this.lastSpeed > 0) {
      for (const client of [...this.clients.values()]) this.writeFrame(client.socket, { push: "speed", tps })
    }
    this.lastSpeed = tps
  }

  private broadcastEvent(event: FocusActorEvent): void {
    const frame: FocusDaemonEventPush = { push: "event", event }
    for (const client of [...this.clients.values()]) {
      if (!client.attached.has(event.focusId)) continue
      this.writeFrame(client.socket, frame)
    }
  }

  private sendToolCall(focusId: string, frame: RemoteToolCallRequest): boolean {
    const target = [...this.clients.values()].find((client) => !client.socket.destroyed && client.attached.has(focusId))
      ?? [...this.clients.values()].find((client) => !client.socket.destroyed)
    if (target === undefined) return false
    this.writeFrame(target.socket, frame)
    return true
  }

  private writeFrame(socket: Socket, frame: FocusDaemonFrame | RemoteToolCallRequest): void {
    if (socket.destroyed) return
    try {
      socket.write(encodeFocusFrame(frame))
    } catch {}
  }

  private scheduleClose(): void {
    const timer = setTimeout(() => {
      void this.close()
      this.onShutdownRequested?.()
    }, FOCUS_SHUTDOWN_DELAY_MS)
    timer.unref?.()
  }
}

interface DaemonDeps {
  sessionFactory: FocusSessionFactory
  config: FocusPiConfig
  resources: FocusDaemonPiResources
  workerFactory: WorkerSessionFactory
}

export async function startFocusDaemon(options: FocusDaemonOptions): Promise<FocusDaemonServer> {
  const config = options.piConfig ?? resolveFocusPiConfig()
  const daemon = new FocusDaemon(options, {
    sessionFactory: options.sessionFactory ?? createPiFocusSessionFactory(),
    config,
    resources: createFocusDaemonPiResources(config, options.resources),
    workerFactory: options.workerFactory ?? createPiWorkerSession,
  })
  await daemon.start()
  return daemon
}

export function parseFocusDaemonConfigArg(arg: string): FocusDaemonConfig | undefined {
  const trimmed = arg.trim()
  if (trimmed === "") return undefined
  if (trimmed.startsWith("{")) return parseConfigText(trimmed)
  try {
    return parseConfigText(readFileSync(arg, "utf8"))
  } catch {
    return undefined
  }
}

function focusDaemonIsMainModule(argv1: string | undefined, moduleUrl: string = import.meta.url): boolean {
  if (argv1 === undefined || argv1 === "") return false
  return moduleUrl === pathToFileURL(path.resolve(argv1)).href
}

function parseConfigText(text: string): FocusDaemonConfig | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  return parseFocusDaemonConfig(parsed)
}

function listenOnSocket(server: net.Server, socketPath: string): Promise<void> {
  mkdirSync(path.dirname(socketPath), { recursive: true })
  clearFocusSocket(socketPath)
  return new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening)
      reject(error)
    }
    const onListening = (): void => {
      server.off("error", onError)
      resolve()
    }
    server.once("error", onError)
    server.once("listening", onListening)
    server.listen(socketPath)
  })
}

function resolveIdleHibernateMs(spec: FocusActorSpec, daemonDefault: number | undefined): number | undefined {
  const specValue = positive(spec.limits?.idleHibernateMs)
  if (specValue !== undefined) return specValue
  return positive(daemonDefault)
}

function positive(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined
  return Math.floor(value)
}

function accumulateUsage(usage: FocusActorUsage, data: Record<string, unknown>): void {
  const nested = data.usage
  const source =
    typeof nested === "object" && nested !== null && !Array.isArray(nested)
      ? (nested as Record<string, unknown>)
      : data
  addTokenCount(usage, "promptTokens", source.promptTokens)
  addTokenCount(usage, "completionTokens", source.completionTokens)
  addTokenCount(usage, "cachedTokens", source.cachedTokens)
}

function addTokenCount(
  usage: FocusActorUsage,
  key: "promptTokens" | "completionTokens" | "cachedTokens",
  value: unknown,
): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return
  usage[key] += value
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function runDaemonMain(argv: string[]): Promise<void> {
  process.on("SIGHUP", () => undefined)
  process.on("SIGPIPE", () => undefined)
  const config = parseFocusDaemonConfigArg(argv[0] ?? "")
  if (config === undefined) {
    process.stderr.write(`ctrl-focus-daemon: cannot read the daemon config ${String(argv[0])}\n`)
    process.exit(2)
    return
  }
  const socketPath = config.socketPath ?? focusRuntimeSocketPath(config.agentHome)
  const sessionFactory = config.backend === "echo"
    ? createEchoFocusSessionFactory()
    : createPiFocusSessionFactory()
  const server = await startFocusDaemon({
    socketPath,
    agentHome: config.agentHome,
    ...(config.idleHibernateMs === undefined ? {} : { idleHibernateMs: config.idleHibernateMs }),
    ...(config.eventBufferSize === undefined ? {} : { eventBufferSize: config.eventBufferSize }),
    sessionFactory,
    onShutdownRequested: () => shutdown(),
  })
  const shutdown = (): void => {
    clearInterval(homeWatch)
    setTimeout(() => process.exit(0), 5_000)
    void server.close().then(() => process.exit(0), () => process.exit(1))
  }
  const homeWatch = setInterval(() => {
    if (!existsSync(config.agentHome) || !existsSync(socketPath)) shutdown()
  }, 5_000)
  homeWatch.unref?.()
  process.on("SIGTERM", shutdown)
  process.on("SIGINT", shutdown)
}

if (focusDaemonIsMainModule(process.argv[1])) {
  void runDaemonMain(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`ctrl-focus-daemon: ${errorText(error)}\n`)
    process.exit(1)
  })
}
