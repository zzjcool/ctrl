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
  FocusActorOpenOptions,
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
  isFocusDaemonWorkerSpeedPush,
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
import { resolveFocusDaemonBuildId } from "./focus-build.ts"
import { focusDaemonLogPath } from "../shared/data-dirs.ts"
import { RemoteFocusHandle, mergeEvents } from "./focus-client-handle.ts"
import { parsePingData, probeFocusDaemon, rawFocusDaemonRequest } from "./focus-client-transport.ts"
import type { DaemonProbe, FocusDaemonPing } from "./focus-client-transport.ts"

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
  buildId?: string
  upgradePollMs?: number
  requestTimeoutMs?: number
  pingTimeoutMs?: number
  spawnTimeoutMs?: number
  onDaemonCrash?: (error?: Error) => void
  toolExecutor?: RemoteToolExecutor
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
  private readonly buildIdValue: string
  private readonly upgradePollMs: number
  private upgradeTimer: NodeJS.Timeout | undefined
  private upgradePromise: Promise<void> | undefined
  private stalePing: FocusDaemonPing | undefined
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
  private daemonReplacedHandler: (() => void | Promise<void>) | undefined
  private speedHandler: ((tps: number) => void) | undefined
  private eventSpeedHandler: ((event: FocusActorEvent) => void) | undefined
  private workerSpeedHandler: ((focusId: string, tps: number) => void) | undefined
  private workerSpeedResetHandler: (() => void) | undefined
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
    this.buildIdValue = options.buildId?.trim() || resolveFocusDaemonBuildId()
    this.upgradePollMs = positive(options.upgradePollMs) ?? 1_000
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

  setDaemonReplacedHandler(handler: (() => void | Promise<void>) | undefined): void {
    this.daemonReplacedHandler = handler
  }

  setSpeedHandler(handler: ((tps: number) => void) | undefined): void {
    this.speedHandler = handler
  }

  setEventSpeedHandler(handler: ((event: FocusActorEvent) => void) | undefined): void {
    this.eventSpeedHandler = handler
  }

  setWorkerSpeedHandler(handler: ((focusId: string, tps: number) => void) | undefined): void {
    this.workerSpeedHandler = handler
  }

  setWorkerSpeedResetHandler(handler: (() => void) | undefined): void {
    this.workerSpeedResetHandler = handler
  }

  async workerRequest<T>(op: FocusDaemonOp, fields: Record<string, unknown>): Promise<T> {
    await this.ensureReady()
    return await this.requestNow<T>(op, fields)
  }

  async ensureCurrentBuild(): Promise<void> {
    await this.ensureReady()
    if (this.stalePing === undefined) return
    if (this.upgradePromise !== undefined) {
      await this.upgradePromise
      if (this.stalePing === undefined) return
    }
    const ping = this.stalePing
    if (ping === undefined) return
    this.upgradePromise = (async () => {
      try {
        await this.retireStaleDaemon(ping)
        this.spawnDaemon()
        await this.waitForDaemon()
        await this.reopenRememberedFocuses()
        this.notifyDaemonReplaced()
      } finally {
        this.upgradePromise = undefined
        this.stopStaleUpgradeWatcher()
      }
    })()
    await this.upgradePromise
  }

  async open(spec: FocusActorSpec, options?: FocusActorOpenOptions): Promise<FocusActorHandle> {
    await this.ensureReady()
    if (options?.allowStaleDaemon !== true) await this.ensureCurrentBuild()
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
    return parsePingData(data, this.daemonPidValue) ?? { pid: this.daemonPidValue ?? 0, version: 0, active: 0 }
  }

  get buildId(): string {
    return this.buildIdValue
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
    this.stopStaleUpgradeWatcher()
    this.deferredHibernates.clear()
    this.rejectPending(new Error("focus actor runtime is closed"))
    try {
      this.workerSpeedResetHandler?.()
    } catch {}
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
    this.stopStaleUpgradeWatcher()
    this.suppressCrash = true
    try {
      if (this.upgradePromise !== undefined) await this.upgradePromise.catch(() => undefined)
      if (this.connected && this.socket !== undefined) {
        await this.requestNow<unknown>("shutdown", {}).catch(() => undefined)
      } else {
        await this.rawDaemonRequest("shutdown", {}, 2_000).catch(() => undefined)
      }
    } finally {
      await this.close()
    }
  }

  async sendFocus(focusId: string, message: FocusActorMessage): Promise<FocusSendAck> {
    this.deferredHibernates.clear(focusId)
    await this.ensureReady()
    if (this.stalePing !== undefined) {
      const active = await this.listActive().catch(() => [])
      if (active.find((item) => item.focusId === focusId)?.status !== "running") await this.ensureCurrentBuild()
    }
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
    if (this.upgradePromise !== undefined) await this.upgradePromise
    if (this.connected && this.socket !== undefined && !this.socket.destroyed) return
    if (this.connectPromise === undefined) {
      this.connectPromise = this.connectAndRecover().finally(() => {
        this.connectPromise = undefined
      })
    }
    await this.connectPromise
  }

  private isCompatiblePing(ping: FocusDaemonPing): boolean {
    return ping.buildId === this.buildIdValue
  }

  private async connectAndRecover(): Promise<void> {
    this.workerCapability = undefined
    let probe = await this.probeDaemon()
    if (probe.status === "stale" && probe.socket !== undefined) {
      const ping = probe.ping
      const busy = ping !== undefined && await this.daemonHasRunningFocus(ping)
      if (busy && ping !== undefined) {
        this.adoptProbe(probe)
        this.markStaleDaemon(ping)
      } else {
        probe.socket.destroy()
        if (ping !== undefined) await this.retireStaleDaemon(ping)
        this.spawnDaemon()
        await this.waitForDaemon()
      }
    } else if (probe.status === "compatible" && probe.socket !== undefined) {
      this.adoptProbe(probe)
    } else {
      if (probe.socket !== undefined) probe.socket.destroy()
      this.spawnDaemon()
      await this.waitForDaemon()
    }
    await this.reopenRememberedFocuses()
    this.notifyDaemonReplaced()
  }

  private notifyDaemonReplaced(): void {
    try {
      const result = this.daemonReplacedHandler?.()
      if (result !== undefined) void Promise.resolve(result).catch(() => undefined)
    } catch {}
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
      const probe = await this.probeDaemon()
      if (probe.status === "compatible" && probe.socket !== undefined) {
        this.adoptProbe(probe)
        return
      }
      if (probe.socket !== undefined) probe.socket.destroy()
      await delay(FOCUS_CLIENT_SPAWN_POLL_MS)
    }
    throw new Error(`focus daemon did not start on ${this.socketPath}`)
  }

  private async daemonHasRunningFocus(ping: FocusDaemonPing): Promise<boolean> {
    if (typeof ping.running === "number") return ping.running > 0
    try {
      const data = await this.rawDaemonRequest("list_active", {}, this.pingTimeoutMs)
      if (!Array.isArray(data)) return true
      return data.some((item) => asRecord(item)?.status === "running")
    } catch {
      return true
    }
  }

  private markStaleDaemon(ping: FocusDaemonPing): void {
    this.stalePing = ping
    this.scheduleStaleUpgrade()
  }

  private scheduleStaleUpgrade(): void {
    if (this.upgradeTimer !== undefined || this.closed) return
    this.upgradeTimer = setInterval(() => {
      void this.upgradeStaleIfIdle()
    }, this.upgradePollMs)
    this.upgradeTimer.unref?.()
  }

  private stopStaleUpgradeWatcher(): void {
    if (this.upgradeTimer === undefined) return
    clearInterval(this.upgradeTimer)
    this.upgradeTimer = undefined
  }

  private async upgradeStaleIfIdle(): Promise<void> {
    if (this.upgradePromise !== undefined || this.closed || this.stalePing === undefined) return
    let ping: FocusDaemonPing
    try {
      ping = await this.pingDaemon()
    } catch {
      return
    }
    if (this.isCompatiblePing(ping)) {
      this.stalePing = undefined
      this.stopStaleUpgradeWatcher()
      return
    }
    if (await this.daemonHasRunningFocus(ping)) {
      this.stalePing = ping
      return
    }
    this.upgradePromise = (async () => {
      try {
        await this.retireStaleDaemon(ping)
        this.spawnDaemon()
        await this.waitForDaemon()
        await this.reopenRememberedFocuses()
        this.notifyDaemonReplaced()
      } catch {

      } finally {
        this.upgradePromise = undefined
        this.stopStaleUpgradeWatcher()
      }
    })()
    await this.upgradePromise
  }

  private async retireStaleDaemon(ping: FocusDaemonPing): Promise<void> {
    this.suppressCrash = true
    try {
      await this.rawDaemonRequest("shutdown", {}, 2_000).catch(() => undefined)
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline) {
        const probe = await this.probeDaemon()
        if (probe.ping !== undefined && probe.ping.pid !== ping.pid) {
          if (probe.socket !== undefined) probe.socket.destroy()
          break
        }
        if (probe.socket !== undefined) probe.socket.destroy()
        if (probe.status === "none") {
          if (ping.pid !== process.pid) {
            try {
              process.kill(ping.pid, 0)
            } catch {
              break
            }
          } else {
            break
          }
        }
        await delay(50)
      }
      const socket = this.socket
      this.socket = undefined
      this.connected = false
      this.buffer = ""
      this.daemonPidValue = undefined
      this.deferredHibernates.clear()
      if (socket !== undefined) {
        try {
          socket.destroy()
        } catch {}
      }
      this.rejectPending(new Error("focus daemon was replaced"))
      try {
        this.workerSpeedResetHandler?.()
      } catch {}
      this.stalePing = undefined
    } finally {
      this.suppressCrash = false
    }
  }

  private spawnDaemon(): void {
    const entry = this.options.daemonEntry ?? focusDaemonEntryPath()
    if (!existsSync(entry)) throw new Error(`focus daemon entry not found: ${entry}`)
    const base = this.options.daemonConfig ?? {}
    const config: FocusDaemonConfig = {
      agentHome: this.agentHome,
      socketPath: this.socketPath,
      buildId: this.buildIdValue,
      ...(base.idleHibernateMs === undefined ? {} : { idleHibernateMs: base.idleHibernateMs }),
      ...(base.eventBufferSize === undefined ? {} : { eventBufferSize: base.eventBufferSize }),
      ...(base.backend === undefined ? {} : { backend: base.backend }),
    }
    const argv = focusDaemonEntryArgv(entry, JSON.stringify(config))
    let stderrFd: number | undefined
    try {
      mkdirSync(this.agentHome, { recursive: true })
      const logFile = focusDaemonLogPath(this.agentHome, this.options.env ?? process.env)
      mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 })
      stderrFd = openSync(logFile, "a")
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

  private probeDaemon(): Promise<DaemonProbe> {
    return probeFocusDaemon({
      socketPath: this.socketPath,
      pingTimeoutMs: this.pingTimeoutMs,
      buildId: this.buildIdValue,
      nextId: () => this.nextId("probe"),
    })
  }

  private adoptProbe(probe: DaemonProbe): void {
    const socket = probe.socket
    if (socket === undefined) return
    this.daemonPidValue = probe.ping?.pid
    this.adoptSocket(socket, probe.rest ?? "")
    socket.resume()
    for (const early of probe.earlyFrames ?? []) this.onFrame(early)
  }

  private rawDaemonRequest(op: FocusDaemonOp, fields: Record<string, unknown> = {}, timeoutMs = 2_000): Promise<unknown> {
    return rawFocusDaemonRequest({
      socketPath: this.socketPath,
      op,
      fields,
      timeoutMs,
      nextId: () => this.nextId("raw"),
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
    try {
      this.workerSpeedResetHandler?.()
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
      return
    }
    if (isFocusDaemonWorkerSpeedPush(frame)) {
      try {
        this.workerSpeedHandler?.(frame.focusId, frame.tps)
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
