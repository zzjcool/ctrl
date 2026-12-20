import { spawn } from "node:child_process"
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs"
import { connect } from "node:net"
import type { Socket } from "node:net"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type {
  FocusActorEvent,
  FocusActorHandle,
  FocusActorMessage,
  FocusActorRuntime,
  FocusActorSpec,
  FocusActorStatus,
  FocusActorSummary,
  FocusActorUsage,
  FocusSendAck,
} from "../ports/focus-actor.ts"
import {
  encodeFocusFrame,
  focusRuntimeSocketPath,
  isFocusDaemonEventPush,
  isFocusDaemonResponse,
  isFocusDaemonSpeedPush,
  isFocusDaemonToolCallPush,
  isFocusDaemonWorkerSettledPush,
  parseFocusActorSnapshot,
  parseFocusActorSummary,
  parseFocusFrame,
  parseFocusSendAck,
  splitFocusFrames,
} from "./focus-protocol.ts"
import type {
  FocusActorSnapshot,
  FocusDaemonConfig,
  FocusDaemonFrame,
  FocusDaemonOp,
  FocusDaemonRequest,
  FocusDaemonToolCallPush,
} from "./focus-protocol.ts"
import type { SettledFrame } from "../ports/worker.ts"
import { DeferredHibernateScopes } from "./focus-tool-bridge.ts"
import type { RemoteToolExecutor } from "./focus-tool-bridge.ts"

const FOCUS_CLIENT_REQUEST_TIMEOUT_MS = 30_000
const FOCUS_CLIENT_PING_TIMEOUT_MS = 1_500
const FOCUS_CLIENT_SPAWN_TIMEOUT_MS = 12_000
const FOCUS_CLIENT_SPAWN_POLL_MS = 40

interface FocusClientDaemonConfig {
  idleHibernateMs?: number
  eventBufferSize?: number
  backend?: "pi" | "echo"
}

interface FocusClientOptions {
  agentHome: string
  socketPath?: string
  daemonEntry?: string
  daemonConfig?: FocusClientDaemonConfig
  env?: NodeJS.ProcessEnv
  cwd?: string
  requestTimeoutMs?: number
  pingTimeoutMs?: number
  spawnTimeoutMs?: number
  onDaemonCrash?: (error?: Error) => void
  toolExecutor?: RemoteToolExecutor
}

interface FocusDaemonPing {
  pid: number
  version: number
  active: number
  workers?: boolean
  speed?: boolean
}

export class FocusDaemonRequestError extends Error {
  readonly code: string

  constructor(code: string) {
    super(code)
    this.name = "FocusDaemonRequestError"
    this.code = code
  }
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

export function focusDaemonEntryPath(moduleUrl: string = import.meta.url): string {
  const self = fileURLToPath(moduleUrl)
  const extension = path.extname(self) === ".js" ? ".js" : ".ts"
  return path.join(path.dirname(self), `focus-daemon${extension}`)
}

function focusDaemonEntryArgv(entry: string, configJson: string): string[] {
  return entry.endsWith(".ts") ? ["--experimental-strip-types", entry, configJson] : [entry, configJson]
}

export class DaemonFocusActorRuntime implements FocusActorRuntime {
  readonly agentHome: string
  readonly socketPath: string
  private readonly options: FocusClientOptions
  private readonly requestTimeoutMs: number
  private readonly pingTimeoutMs: number
  private readonly spawnTimeoutMs: number
  private socket: Socket | undefined
  private connected = false
  private buffer = ""
  private readonly pending = new Map<string, PendingRequest>()
  private readonly handles = new Map<string, RemoteFocusHandle>()
  private readonly specs = new Map<string, FocusActorSpec>()
  private readonly orphanEvents = new Map<string, FocusActorEvent[]>()
  private requestSeq = 0
  private connectPromise: Promise<void> | undefined
  private closed = false
  private suppressCrash = false
  private daemonPidValue: number | undefined
  private toolExecutor: RemoteToolExecutor | undefined
  private workerSettledHandler: ((frame: SettledFrame) => void) | undefined
  private speedHandler: ((tps: number) => void) | undefined
  private eventSpeedHandler: ((event: FocusActorEvent) => void) | undefined
  private workerCapability: boolean | undefined
  private readonly deferredHibernates = new DeferredHibernateScopes()

  constructor(options: FocusClientOptions) {
    this.options = options
    this.toolExecutor = options.toolExecutor
    this.agentHome = path.resolve(options.agentHome)
    this.socketPath = options.socketPath ?? focusRuntimeSocketPath(this.agentHome)
    this.requestTimeoutMs = positive(options.requestTimeoutMs) ?? FOCUS_CLIENT_REQUEST_TIMEOUT_MS
    this.pingTimeoutMs = positive(options.pingTimeoutMs) ?? FOCUS_CLIENT_PING_TIMEOUT_MS
    this.spawnTimeoutMs = positive(options.spawnTimeoutMs) ?? FOCUS_CLIENT_SPAWN_TIMEOUT_MS
  }

  get   daemonPid(): number | undefined {
    return this.daemonPidValue
  }

  get daemonBackend(): "pi" | "echo" {
    return this.options.daemonConfig?.backend ?? "pi"
  }

  setToolExecutor(executor: RemoteToolExecutor): void {
    this.toolExecutor = executor
  }

  setWorkerSettledHandler(handler: ((frame: SettledFrame) => void) | undefined): void {
    this.workerSettledHandler = handler
  }

  setSpeedHandler(handler: ((tps: number) => void) | undefined): void {
    this.speedHandler = handler
  }

  setEventSpeedHandler(handler: ((event: FocusActorEvent) => void) | undefined): void {
    this.eventSpeedHandler = handler
  }

  async workerRequest<T>(op: FocusDaemonOp, fields: Record<string, unknown>): Promise<T> {
    await this.ensureReady()
    return await this.requestNow<T>(op, fields)
  }

  async open(spec: FocusActorSpec): Promise<FocusActorHandle> {
    await this.ensureReady()
    const data = await this.requestNow<unknown>("open", { spec })
    const snapshot = parseFocusActorSnapshot(data)
    if (snapshot === undefined) throw new Error("focus daemon returned an invalid snapshot")
    this.specs.set(spec.focusId, snapshot.spec ?? spec)
    return this.handleFor(snapshot, snapshot.events ?? [])
  }

  async attach(focusId: string): Promise<FocusActorHandle | undefined> {
    await this.ensureReady()
    const existing = this.handles.get(focusId)
    const fields: Record<string, unknown> = { focusId }
    if (existing !== undefined && existing.lastSeq > 0) fields.sinceSeq = existing.lastSeq
    let data: unknown
    try {
      data = await this.requestNow<unknown>("attach", fields)
    } catch (error) {
      if (error instanceof FocusDaemonRequestError && error.code === "not_found") return undefined
      throw error
    }
    const snapshot = parseFocusActorSnapshot(data)
    if (snapshot === undefined) throw new Error("focus daemon returned an invalid snapshot")
    if (snapshot.spec !== undefined) this.specs.set(focusId, snapshot.spec)
    return this.handleFor(snapshot, snapshot.events ?? [])
  }

  async listActive(): Promise<FocusActorSummary[]> {
    await this.ensureReady()
    const data = await this.requestNow<unknown>("list_active", {})
    if (!Array.isArray(data)) return []
    const summaries: FocusActorSummary[] = []
    for (const item of data) {
      const summary = parseFocusActorSummary(item)
      if (summary !== undefined) summaries.push(summary)
    }
    return summaries
  }

  async pingDaemon(): Promise<FocusDaemonPing> {
    await this.ensureReady()
    const data = await this.requestNow<unknown>("ping", {})
    const record = asRecord(data)
    const pid = typeof record?.pid === "number" ? record.pid : this.daemonPidValue ?? 0
    const version = typeof record?.version === "number" ? record.version : 0
    const active = typeof record?.active === "number" ? record.active : 0
    return {
      pid,
      version,
      active,
      ...(record?.workers === true ? { workers: true } : {}),
      ...(record?.speed === true ? { speed: true } : {}),
    }
  }

  async workersSupported(): Promise<boolean> {
    if (this.closed) return false
    if (this.workerCapability !== undefined) return this.workerCapability
    try {
      const ping = await this.pingDaemon()
      this.workerCapability = ping.workers === true
    } catch {
      return false
    }
    return this.workerCapability === true
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.suppressCrash = true
    this.deferredHibernates.clear()
    this.rejectPending(new Error("focus actor runtime is closed"))
    const socket = this.socket
    this.socket = undefined
    this.connected = false
    this.buffer = ""
    this.daemonPidValue = undefined
    if (socket !== undefined) {
      try {
        socket.destroy()
      } catch {}
    }
  }

  async shutdownDaemon(): Promise<void> {
    this.suppressCrash = true
    try {
      if (!this.connected || this.socket === undefined) {
        const adopted = await this.probeExisting()
        if (!adopted) return
      }
      await this.requestNow<unknown>("shutdown", {})
    } catch {} finally {
      await this.close()
    }
  }

  async sendFocus(focusId: string, message: FocusActorMessage): Promise<FocusSendAck> {
    this.deferredHibernates.clear(focusId)
    await this.ensureReady()
    const data = await this.requestNow<unknown>("send", { focusId, message })
    return parseFocusSendAck(data) ?? { ok: false, reason: "rejected", error: "invalid send ack" }
  }

  async abortFocus(focusId: string, reason?: string): Promise<void> {
    await this.ensureReady()
    await this.requestNow<unknown>("abort", {
      focusId,
      ...(reason === undefined ? {} : { reason }),
    })
  }

  async hibernateFocus(focusId: string): Promise<void> {
    if (this.deferredHibernates.defer(focusId)) return
    await this.ensureReady()
    await this.requestNow<unknown>("hibernate", { focusId })
  }

  private handleFor(snapshot: FocusActorSnapshot, events: FocusActorEvent[]): RemoteFocusHandle {
    const orphan = this.orphanEvents.get(snapshot.focusId) ?? []
    this.orphanEvents.delete(snapshot.focusId)
    const replay = mergeEvents(events, orphan)
    const existing = this.handles.get(snapshot.focusId)
    if (existing !== undefined) {
      existing.applySnapshot(snapshot, replay)
      return existing
    }
    const handle = new RemoteFocusHandle(this, snapshot, replay)
    this.handles.set(snapshot.focusId, handle)
    return handle
  }

  private async ensureReady(): Promise<void> {
    if (this.closed) throw new Error("focus actor runtime is closed")
    if (this.connected && this.socket !== undefined && !this.socket.destroyed) return
    if (this.connectPromise === undefined) {
      this.connectPromise = this.connectAndRecover().finally(() => {
        this.connectPromise = undefined
      })
    }
    await this.connectPromise
  }

  private async connectAndRecover(): Promise<void> {
    this.workerCapability = undefined
    const adopted = await this.probeExisting()
    if (!adopted) {
      this.spawnDaemon()
      await this.waitForDaemon()
    }
    await this.reopenRememberedFocuses()
  }

  private async reopenRememberedFocuses(): Promise<void> {
    for (const spec of [...this.specs.values()]) {
      const data = await this.requestNow<unknown>("open", { spec })
      const snapshot = parseFocusActorSnapshot(data)
      if (snapshot === undefined) continue
      const handle = this.handles.get(spec.focusId)
      if (handle !== undefined) handle.resetForNewDaemon(snapshot, snapshot.events ?? [])
    }
  }

  private async waitForDaemon(): Promise<void> {
    const deadline = Date.now() + this.spawnTimeoutMs
    while (Date.now() < deadline) {
      if (this.closed) throw new Error("focus actor runtime is closed")
      if (await this.probeExisting()) return
      await delay(FOCUS_CLIENT_SPAWN_POLL_MS)
    }
    throw new Error(`focus daemon did not start on ${this.socketPath}`)
  }

  private spawnDaemon(): void {
    const entry = this.options.daemonEntry ?? focusDaemonEntryPath()
    if (!existsSync(entry)) throw new Error(`focus daemon entry not found: ${entry}`)
    const base = this.options.daemonConfig ?? {}
    const config: FocusDaemonConfig = {
      agentHome: this.agentHome,
      socketPath: this.socketPath,
      ...(base.idleHibernateMs === undefined ? {} : { idleHibernateMs: base.idleHibernateMs }),
      ...(base.eventBufferSize === undefined ? {} : { eventBufferSize: base.eventBufferSize }),
      ...(base.backend === undefined ? {} : { backend: base.backend }),
    }
    const argv = focusDaemonEntryArgv(entry, JSON.stringify(config))
    let stderrFd: number | undefined
    try {
      mkdirSync(this.agentHome, { recursive: true })
      stderrFd = openSync(path.join(this.agentHome, "focus-daemon.log"), "a")
    } catch {
      stderrFd = undefined
    }
    const child = spawn(process.execPath, argv, {
      detached: true,
      stdio: stderrFd === undefined ? "ignore" : ["ignore", "ignore", stderrFd],
      env: this.options.env ?? process.env,
      cwd: this.options.cwd ?? process.cwd(),
    })
    if (stderrFd !== undefined) {
      try {
        closeSync(stderrFd)
      } catch {}
    }
    child.on("error", () => undefined)
    child.unref()
  }

  private probeExisting(): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let settled = false
      let adopted = false
      let buffer = ""
      const earlyFrames: FocusDaemonFrame[] = []
      let timer: NodeJS.Timeout | undefined
      const socket = connect(this.socketPath)
      const finish = (value: boolean): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        socket.removeListener("connect", onConnect)
        socket.removeListener("data", onData)
        socket.removeListener("error", onError)
        socket.removeListener("close", onClose)
        if (!value || !adopted) {
          try {
            socket.destroy()
          } catch {}
        }
        resolve(value)
      }
      const onConnect = (): void => {
        const id = this.nextId("probe")
        try {
          socket.write(encodeFocusFrame({ id, op: "ping" }))
        } catch {
          finish(false)
        }
      }
      const onData = (chunk: Buffer): void => {
        const split = splitFocusFrames(`${buffer}${chunk.toString("utf8")}`)
        buffer = split.rest
        for (const line of split.frames) {
          const frame = parseFocusFrame(line)
          if (frame === undefined) continue
          if (!isFocusDaemonResponse(frame)) {
            earlyFrames.push(frame)
            continue
          }
          if (!frame.ok) {
            finish(false)
            return
          }
          adopted = true
          this.daemonPidValue = parsePid(frame.data)
          this.adoptSocket(socket, split.rest)
          for (const early of earlyFrames) this.onFrame(early)
          earlyFrames.length = 0
          finish(true)
          return
        }
      }
      const onError = (): void => finish(false)
      const onClose = (): void => finish(false)
      timer = setTimeout(() => finish(false), this.pingTimeoutMs)
      timer.unref?.()
      socket.on("connect", onConnect)
      socket.on("data", onData)
      socket.on("error", onError)
      socket.on("close", onClose)
    })
  }

  private adoptSocket(socket: Socket, rest: string): void {
    this.socket = socket
    this.connected = true
    this.buffer = rest
    socket.removeAllListeners("connect")
    socket.removeAllListeners("data")
    socket.removeAllListeners("error")
    socket.removeAllListeners("close")
    socket.on("data", (chunk: Buffer) => this.onSocketData(chunk))
    socket.on("error", (error: Error) => this.onSocketClosed(socket, error))
    socket.on("close", () => this.onSocketClosed(socket))
  }

  private onSocketClosed(socket: Socket, error?: Error): void {
    if (socket !== this.socket) return
    this.socket = undefined
    this.connected = false
    this.buffer = ""
    this.daemonPidValue = undefined
    this.deferredHibernates.clear()
    this.rejectPending(error ?? new Error("focus daemon connection closed"))
    try {
      this.speedHandler?.(0)
    } catch {}
    if (this.closed || this.suppressCrash) return
    try {
      this.options.onDaemonCrash?.(error)
    } catch {}
  }

  private onSocketData(chunk: Buffer): void {
    const split = splitFocusFrames(`${this.buffer}${chunk.toString("utf8")}`)
    this.buffer = split.rest
    for (const line of split.frames) {
      const frame = parseFocusFrame(line)
      if (frame === undefined) continue
      this.onFrame(frame)
    }
  }

  private onFrame(frame: FocusDaemonFrame): void {
    if (isFocusDaemonResponse(frame)) {
      const pending = this.pending.get(frame.id)
      if (pending === undefined) return
      this.pending.delete(frame.id)
      clearTimeout(pending.timer)
      if (frame.ok) pending.resolve(frame.data)
      else pending.reject(new FocusDaemonRequestError(frame.error))
      return
    }
    if (isFocusDaemonEventPush(frame)) {
      try {
        this.eventSpeedHandler?.(frame.event)
      } catch {}
      this.dispatchEvent(frame.event)
      return
    }
    if (isFocusDaemonToolCallPush(frame)) {
      void this.dispatchToolCall(frame)
      return
    }
    if (isFocusDaemonWorkerSettledPush(frame)) {
      try {
        this.workerSettledHandler?.(frame.frame)
      } catch {}
      return
    }
    if (isFocusDaemonSpeedPush(frame)) {
      try {
        this.speedHandler?.(frame.tps)
      } catch {}
    }
  }

  private async executeToolCall(frame: FocusDaemonToolCallPush): Promise<{ ok: boolean; output: string }> {
    if (this.toolExecutor === undefined) {
      return { ok: false, output: `focus tool ${frame.name} is not wired on ctrl server` }
    }
    try {
      return await this.toolExecutor(frame.focusId, frame.name, frame.args)
    } catch (error) {
      return { ok: false, output: error instanceof Error ? error.message : String(error) }
    }
  }

  private async dispatchToolCall(frame: FocusDaemonToolCallPush): Promise<void> {
    const { value: result, hibernate: shouldHibernate } = await this.deferredHibernates.run(
      frame.focusId,
      () => this.executeToolCall(frame),
    )
    const reply = this.requestNow<unknown>("tool_result", {
      callId: frame.callId,
      ok: result.ok,
      output: result.output,
    }).catch(() => undefined)
    const hibernate = shouldHibernate
      ? this.requestNow<unknown>("hibernate", { focusId: frame.focusId }).catch(() => undefined)
      : undefined
    await reply
    if (hibernate !== undefined) await hibernate
  }

  private dispatchEvent(event: FocusActorEvent): void {
    const handle = this.handles.get(event.focusId)
    if (handle !== undefined) {
      handle.applyEvent(event)
      return
    }
    const list = this.orphanEvents.get(event.focusId) ?? []
    list.push(event)
    if (list.length > 512) list.splice(0, list.length - 512)
    this.orphanEvents.set(event.focusId, list)
  }

  private requestNow<T>(op: FocusDaemonOp, fields: Record<string, unknown>): Promise<T> {
    const socket = this.socket
    if (socket === undefined || !this.connected || socket.destroyed) {
      return Promise.reject(new Error("focus daemon is not connected"))
    }
    const id = this.nextId(op)
    const frame = { ...fields, id, op } as unknown as FocusDaemonRequest
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`focus daemon request timed out: ${op}`))
      }, this.requestTimeoutMs)
      timer.unref?.()
      this.pending.set(id, {
        resolve: (value: unknown) => resolve(value as T),
        reject,
        timer,
      })
      try {
        socket.write(encodeFocusFrame(frame))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private rejectPending(error: Error): void {
    for (const [id, pending] of [...this.pending.entries()]) {
      this.pending.delete(id)
      clearTimeout(pending.timer)
      pending.reject(error)
    }
  }

  private nextId(op: string): string {
    this.requestSeq += 1
    return `fc-${op}-${this.requestSeq}`
  }
}

class RemoteFocusHandle implements FocusActorHandle {
  readonly focusId: string
  private readonly runtime: DaemonFocusActorRuntime
  private statusValue: FocusActorStatus
  private usageValue: FocusActorUsage
  private activeSubagentsValue: number
  private stepCredited = false
  private lastSeqValue: number
  private readonly listeners = new Set<(event: FocusActorEvent) => void>()
  private backlog: FocusActorEvent[] = []

  constructor(runtime: DaemonFocusActorRuntime, snapshot: FocusActorSnapshot, events: FocusActorEvent[]) {
    this.runtime = runtime
    this.focusId = snapshot.focusId
    this.statusValue = snapshot.status
    this.usageValue = { ...snapshot.usage }
    this.activeSubagentsValue = snapshot.activeSubagents
    this.lastSeqValue = snapshot.seq
    this.backlog = sortEvents(events)
  }

  get lastSeq(): number {
    return this.lastSeqValue
  }

  async send(message: FocusActorMessage): Promise<FocusSendAck> {
    return await this.runtime.sendFocus(this.focusId, message)
  }

  async abort(reason?: string): Promise<void> {
    await this.runtime.abortFocus(this.focusId, reason)
  }

  async hibernate(): Promise<void> {
    await this.runtime.hibernateFocus(this.focusId)
  }

  onEvent(listener: (event: FocusActorEvent) => void): () => void {
    const replay = this.backlog
    this.backlog = []
    for (const event of replay) invokeListener(listener, event)
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  status(): FocusActorStatus {
    return this.statusValue
  }

  usage(): FocusActorUsage {
    return { ...this.usageValue }
  }

  applySnapshot(snapshot: FocusActorSnapshot, events: FocusActorEvent[]): void {
    this.statusValue = snapshot.status
    this.usageValue = { ...snapshot.usage }
    this.activeSubagentsValue = snapshot.activeSubagents
    this.lastSeqValue = snapshot.seq
    this.backlog = sortEvents(events)
  }

  resetForNewDaemon(snapshot: FocusActorSnapshot, events: FocusActorEvent[]): void {
    this.applySnapshot(snapshot, events)
  }

  applyEvent(event: FocusActorEvent): void {
    if (event.focusId !== this.focusId) return
    if (event.seq <= this.lastSeqValue) return
    this.lastSeqValue = event.seq
    this.observe(event)
    if (this.listeners.size === 0) {
      this.backlog.push(event)
      return
    }
    for (const listener of [...this.listeners]) invokeListener(listener, event)
  }

  private observe(event: FocusActorEvent): void {
    if (event.kind === "turn_start") {
      this.statusValue = "running"
      this.usageValue.calls += 1
      this.usageValue.steps += 1
      this.stepCredited = true
      return
    }
    if (event.kind === "progress" && event.data.phase === "step_start") {
      if (this.stepCredited) this.stepCredited = false
      else this.usageValue.steps += 1
      return
    }
    if (event.kind === "turn_end") {
      if (event.data.willRetry !== true) this.statusValue = "idle"
      return
    }
    if (event.kind === "hibernated") {
      this.statusValue = "hibernated"
      return
    }
    if (event.kind === "woken" && this.statusValue === "hibernated") {
      this.statusValue = "idle"
      return
    }
    if (event.kind === "subagent_update") {
      applySubagents(this, event.data)
      return
    }
    if (event.kind === "usage") accumulateUsage(this.usageValue, event.data)
  }

  applySubagentCount(value: number): void {
    this.activeSubagentsValue = value
  }

  activeSubagentCount(): number {
    return this.activeSubagentsValue
  }
}

function applySubagents(handle: RemoteFocusHandle, data: Record<string, unknown>): void {
  if (typeof data.activeSubagents === "number" && Number.isFinite(data.activeSubagents)) {
    handle.applySubagentCount(Math.max(0, Math.trunc(data.activeSubagents)))
    return
  }
  if (typeof data.delta === "number" && Number.isFinite(data.delta)) {
    handle.applySubagentCount(Math.max(0, handle.activeSubagentCount() + Math.trunc(data.delta)))
  }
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

function mergeEvents(first: FocusActorEvent[], second: FocusActorEvent[]): FocusActorEvent[] {
  const bySeq = new Map<number, FocusActorEvent>()
  for (const event of [...first, ...second]) bySeq.set(event.seq, event)
  return [...bySeq.values()].sort((left, right) => left.seq - right.seq)
}

function sortEvents(events: FocusActorEvent[]): FocusActorEvent[] {
  return [...events].sort((left, right) => left.seq - right.seq)
}

function invokeListener(listener: (event: FocusActorEvent) => void, event: FocusActorEvent): void {
  try {
    listener(event)
  } catch {}
}

function parsePid(data: unknown): number | undefined {
  const record = asRecord(data)
  if (record === undefined) return undefined
  const pid = record.pid
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return undefined
  return pid
}

function positive(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined
  return Math.floor(value)
}

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}
