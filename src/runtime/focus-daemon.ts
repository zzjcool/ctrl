import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs"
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
import { TokenSpeedWindow } from "../shared/token-speed.ts"
import { createFocusDaemonPiResources, resolveFocusPiConfig } from "./pi-config.ts"
import { memoryDbPath } from "../memory/db.ts"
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
import {
  FOCUS_PROMPT_RETRY_DELAY_MS,
  accumulateUsage,
  createFocusStepState,
  errorText,
  focusPromptErrorPayload,
  isTransientPromptError,
  observeFocusActorEvent,
  positive,
  resetFocusStepPrompt,
  resolveIdleHibernateMs,
} from "./focus-daemon-support.ts"
import { resolveFocusDaemonBuildId } from "./focus-build.ts"
import { ManagedFocus } from "./focus-managed-actor.ts"
import { DaemonWorkerHost, createPiWorkerSession } from "./inprocess-worker.ts"
import type { WorkerSessionFactory } from "./inprocess-worker.ts"
export { isTransientPromptError } from "./focus-daemon-support.ts"
const FOCUS_DEFAULT_EVENT_BUFFER = 256
const FOCUS_SHUTDOWN_DELAY_MS = 30
interface FocusDaemonOptions {
  socketPath: string
  agentHome: string
  idleHibernateMs?: number
  eventBufferSize?: number
  buildId?: string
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
  private readonly buildId: string
  private readonly onShutdownRequested: (() => void) | undefined
  private readonly focuses = new Map<string, ManagedFocus>()
  private readonly workers: DaemonWorkerHost
  private readonly clients = new Map<Socket, DaemonClient>()
  private readonly toolHub: ReturnType<typeof createRemoteToolHub>
  private readonly workerSpeed = new TokenSpeedWindow()
  private readonly workerFocusSpeed = new Map<string, TokenSpeedWindow>()
  private readonly lastWorkerFocusSpeed = new Map<string, number>()
  private lastWorkerSpeed = 0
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
      (tokens, focusId) => this.recordWorkerTokens(tokens, focusId),
    )
    this.customToolsFactory =
      options.customToolsFactory ??
      ((spec) =>
        createRemoteFocusTools(spec.focusId, (focusId, name, args, signal) =>
          this.toolHub.invoke(focusId, name, args, (frame) => this.sendToolCall(focusId, frame), signal),
        ))
    this.idleHibernateMs = positive(options.idleHibernateMs)
    this.eventBufferSize = Math.max(1, Math.trunc(options.eventBufferSize ?? FOCUS_DEFAULT_EVENT_BUFFER))
    this.buildId = options.buildId?.trim() || resolveFocusDaemonBuildId()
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
    this.workerFocusSpeed.clear()
    this.lastWorkerFocusSpeed.clear()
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
    if (this.lastWorkerSpeed > 0) this.writeFrame(socket, { push: "speed", tps: this.lastWorkerSpeed })
    for (const [focusId, tps] of this.lastWorkerFocusSpeed) {
      if (tps > 0) this.writeFrame(socket, { push: "worker_speed", focusId, tps })
    }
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
    const running = [...this.focuses.values()].filter((focus) => focus.status() === "running").length
    return {
      pid: process.pid,
      version: FOCUS_ACTOR_PROTOCOL_VERSION,
      active: this.focuses.size,
      running,
      workers: true,
      speed: true,
      buildId: this.buildId,
    }
  }

  private recordWorkerTokens(tokens: number, focusId: string | undefined): void {
    const at = Date.now()
    this.workerSpeed.add(tokens, at)
    const id = typeof focusId === "string" ? focusId.trim() : ""
    if (id === "") return
    const window = this.workerFocusSpeed.get(id) ?? new TokenSpeedWindow()
    window.add(tokens, at)
    this.workerFocusSpeed.set(id, window)
    while (this.workerFocusSpeed.size > 128) {
      const oldest = this.workerFocusSpeed.keys().next().value
      if (oldest === undefined) break
      this.workerFocusSpeed.delete(oldest)
      this.lastWorkerFocusSpeed.delete(oldest)
    }
  }

  private tickSpeed(): void {
    const at = Date.now()
    const tps = Math.max(0, Math.round(this.workerSpeed.rate(at)))
    if (tps > 0 || this.lastWorkerSpeed > 0) {
      for (const client of [...this.clients.values()]) this.writeFrame(client.socket, { push: "speed", tps })
    }
    this.lastWorkerSpeed = tps
    for (const [focusId, window] of [...this.workerFocusSpeed.entries()]) {
      const focusTps = Math.max(0, window.rate(at))
      const previous = this.lastWorkerFocusSpeed.get(focusId) ?? 0
      if (focusTps > 0 || previous > 0) {
        if (focusTps > 0) this.lastWorkerFocusSpeed.set(focusId, focusTps)
        else this.lastWorkerFocusSpeed.delete(focusId)
        for (const client of [...this.clients.values()]) {
          this.writeFrame(client.socket, { push: "worker_speed", focusId, tps: focusTps })
        }
      }
      if (focusTps === 0 && previous === 0) this.workerFocusSpeed.delete(focusId)
    }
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
  const base = options.piConfig ?? resolveFocusPiConfig()
  const config = base.memoryDbPath === undefined ? { ...base, memoryDbPath: memoryDbPath(options.agentHome) } : base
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
    ...(config.buildId === undefined ? {} : { buildId: config.buildId }),
    sessionFactory,
    onShutdownRequested: () => shutdown(),
  })
  const socketIno = (() => {
    try {
      return statSync(socketPath).ino
    } catch {
      return undefined
    }
  })()
  const shutdown = (): void => {
    clearInterval(homeWatch)
    setTimeout(() => process.exit(0), 5_000)
    void server.close().then(() => process.exit(0), () => process.exit(1))
  }
  const homeWatch = setInterval(() => {
    if (!existsSync(config.agentHome)) {
      shutdown()
      return
    }
    try {
      if (socketIno === undefined || statSync(socketPath).ino !== socketIno) shutdown()
    } catch {
      shutdown()
    }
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
