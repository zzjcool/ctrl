import { spawn } from "node:child_process"
import { connect } from "node:net"
import type { Socket } from "node:net"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type {
  ControlFrame,
  Frame,
  SettledFrame,
  WorkerCommandAck,
  WorkerHandle,
  WorkerSession,
  WorkerSpawnSpec,
  WorkerSteerInput,
} from "../ports/worker.ts"
import {
  HOST_CONFIG_FILENAME,
  HOST_SETTLED_FILENAME,
  encodeHostLine,
  isHostReply,
  isHostSettled,
  parseHostLine,
  readHostSettled,
  resolveHostSocketPath,
  splitHostLines,
  writeHostConfig,
} from "./host-protocol.ts"
import type { HostConfig, HostRequest, HostSettledRecord, HostUsage } from "./host-protocol.ts"

export const HOST_CONNECT_TIMEOUT_MS = 5_000
export const HOST_CONNECT_DELAYS_MS = [10, 20, 50, 100, 200, 300, 500, 800, 1_200, 2_000]
export const HOST_WATCH_MS = 1_000
export const HOST_DEAD_GRACE_MS = 3_000
export const HOST_DEFAULT_COMMAND_TIMEOUT_MS = 10_000
export const HOST_REATTACH_PING_MS = 1_500

export function hostEntryPath(moduleUrl: string = import.meta.url): string {
  const self = fileURLToPath(moduleUrl)
  const extension = path.extname(self) === ".js" ? ".js" : ".ts"
  return path.join(path.dirname(self), `host${extension}`)
}

export function hostEntryArgv(entry: string, configPath: string): string[] {
  return entry.endsWith(".ts") ? ["--experimental-strip-types", entry, configPath] : [entry, configPath]
}

export interface HostedWorkerOptions {
  jobId: string
  hostPid: number
  socketPath: string
  settledPath: string
  commandTimeoutMs?: number
  onSettled: (frame: SettledFrame, usage: HostUsage | undefined) => void
}

export interface HostedStartOptions extends Omit<HostedWorkerOptions, "hostPid" | "socketPath" | "settledPath"> {
  jobDir: string
  spec: WorkerSpawnSpec
  cwd: string
  logPath: string
  session?: WorkerSession
  initialPrompt?: string
  timeoutMs?: number
  idleTimeoutMs?: number
}

export interface HostedWorkerHandle extends WorkerHandle {
  readonly hostPid: number
  readonly socketPath: string
  readonly settledRecord?: HostSettledRecord
  cancel(reason?: string): void
  detach(): void
}

export type HostReattachStatus = "attached" | "settled" | "dead"

export interface HostReattachOptions {
  jobId: string
  hostPid: number
  socketPath: string
  settledPath: string
  commandTimeoutMs?: number
  onSettled: (frame: SettledFrame, usage: HostUsage | undefined) => void
}

export type HostReattachResult =
  | { status: "settled" }
  | { status: "dead" }
  | { status: "attached"; handle: HostedWorkerHandle }

interface HostRequestInit {
  op: "ping" | "steer" | "abort" | "cancel"
  input?: WorkerSteerInput
  clearQueue?: boolean
  reason?: string
}

interface PendingRequest {
  resolve: (ack: WorkerCommandAck) => void
  timer: NodeJS.Timeout
}

class HostedWorker implements HostedWorkerHandle {
  readonly jobId: string
  readonly pid: number
  readonly hostPid: number
  readonly socketPath: string
  readonly settledPath: string

  private readonly commandTimeoutMs: number
  private readonly onSettled: (frame: SettledFrame, usage: HostUsage | undefined) => void
  private readonly listeners = new Set<(frame: Frame) => void>()
  private readonly pending = new Map<string, PendingRequest>()
  private readonly waiters = new Set<(ready: boolean) => void>()
  private socket: Socket | undefined
  private buffer = ""
  private requestSeq = 0
  private attempt = 0
  private connectDeadline = 0
  private connectTimer: NodeJS.Timeout | undefined
  private watchTimer: NodeJS.Timeout | undefined
  private deadSince: number | undefined
  private record: HostSettledRecord | undefined
  private connected = false
  private detached = false

  constructor(options: HostedWorkerOptions) {
    this.jobId = options.jobId
    this.hostPid = options.hostPid
    this.pid = options.hostPid
    this.socketPath = options.socketPath
    this.settledPath = options.settledPath
    this.commandTimeoutMs = timeoutOr(options.commandTimeoutMs)
    this.onSettled = options.onSettled
    this.startWatching()
    this.scheduleConnect()
  }

  get steerable(): boolean {
    return !this.detached && this.record === undefined
  }

  get settledRecord(): HostSettledRecord | undefined {
    return this.record
  }

  submit(): void {
    return
  }

  control(frame: ControlFrame): void {
    if (frame.action === "cancel" || frame.action === "interrupt") {
      this.cancel(frame.reason)
      return
    }
    if (frame.action === "ping") {
      void this.request({ op: "ping" })
      return
    }
    if (frame.action === "abort") {
      void this.abort({ clearQueue: frame.clearQueue === true })
      return
    }
    void this.steer({
      text: frame.text ?? "",
      mode: frame.action === "follow_up" ? "follow_up" : "steer",
      ...(frame.images === undefined ? {} : { images: frame.images }),
    })
  }

  async steer(input: WorkerSteerInput): Promise<WorkerCommandAck> {
    return await this.request({ op: "steer", input })
  }

  async abort(input?: { clearQueue?: boolean }): Promise<WorkerCommandAck> {
    return await this.request({ op: "abort", ...(input?.clearQueue === true ? { clearQueue: true } : {}) })
  }

  cancel(reason?: string): void {
    if (this.detached || this.record !== undefined) return
    void this.request({ op: "cancel", ...(reason === undefined ? {} : { reason }) }).then((ack) => {
      if (ack.ok) return
      signalHost(this.hostPid, "SIGTERM")
    })
  }

  onFrame(listener: (frame: Frame) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async close(): Promise<void> {
    if (this.detached) return
    if (this.record === undefined) {
      const ack = await this.request({ op: "cancel", reason: "stop requested" })
      if (!ack.ok) signalHost(this.hostPid, "SIGTERM")
    }
    this.detach()
  }

  detach(): void {
    if (this.detached) return
    this.detached = true
    this.connected = false
    this.stopWatching()
    this.clearConnectTimer()
    const socket = this.socket
    this.socket = undefined
    if (socket !== undefined) socket.destroy()
    for (const id of [...this.pending.keys()]) this.resolvePending(id, { ok: false, reason: "exited" })
    this.flushWaiters(false)
    this.listeners.clear()
  }

  startWatching(): void {
    if (this.watchTimer !== undefined || this.detached || this.record !== undefined) return
    this.watchTimer = setInterval(() => this.checkSettled(), HOST_WATCH_MS)
    this.watchTimer.unref?.()
  }

  private checkSettled(): void {
    if (this.record !== undefined) {
      this.stopWatching()
      return
    }
    const settled = readHostSettled(this.settledPath)
    if (settled !== undefined) {
      this.finish(settled.frame, settled.usage)
      return
    }
    if (isProcessAlive(this.hostPid)) {
      this.deadSince = undefined
      return
    }
    if (this.deadSince === undefined) {
      this.deadSince = Date.now()
      return
    }
    if (Date.now() - this.deadSince < HOST_DEAD_GRACE_MS) return
    this.stopWatching()
  }

  private stopWatching(): void {
    if (this.watchTimer === undefined) return
    clearInterval(this.watchTimer)
    this.watchTimer = undefined
  }

  async request(init: HostRequestInit): Promise<WorkerCommandAck> {
    if (this.detached) return { ok: false, reason: "exited" }
    if (this.record !== undefined) return { ok: false, reason: "exited" }
    const ready = await this.waitForConnection()
    const socket = this.socket
    if (!ready || socket === undefined || this.detached) return { ok: false, reason: "timeout" }
    const id = this.nextRequestId()
    const line = encodeHostLine(this.hostRequest(id, init))
    return await new Promise<WorkerCommandAck>((resolve) => {
      const timer = setTimeout(() => this.resolvePending(id, { ok: false, reason: "timeout" }), this.commandTimeoutMs)
      this.pending.set(id, { resolve, timer })
      try {
        socket.write(line)
      } catch {
        this.resolvePending(id, { ok: false, reason: "exited" })
      }
    })
  }

  private hostRequest(id: string, init: HostRequestInit): HostRequest {
    if (init.op === "steer") return { id, op: "steer", input: init.input ?? { text: "" } }
    if (init.op === "abort") return { id, op: "abort", ...(init.clearQueue === true ? { clearQueue: true } : {}) }
    if (init.op === "cancel") return { id, op: "cancel", ...(init.reason === undefined ? {} : { reason: init.reason }) }
    return { id, op: "ping" }
  }

  private nextRequestId(): string {
    this.requestSeq += 1
    return `${this.jobId}-host-${this.requestSeq}`
  }

  private resolvePending(id: string, ack: WorkerCommandAck): void {
    const pending = this.pending.get(id)
    if (pending === undefined) return
    this.pending.delete(id)
    clearTimeout(pending.timer)
    pending.resolve(ack)
  }

  private waitForConnection(): Promise<boolean> {
    if (this.connected) return Promise.resolve(true)
    if (this.detached) return Promise.resolve(false)
    this.scheduleConnect()
    return new Promise<boolean>((resolve) => {
      let timer: NodeJS.Timeout | undefined
      const waiter = (ready: boolean): void => {
        if (timer !== undefined) clearTimeout(timer)
        resolve(ready)
      }
      timer = setTimeout(() => {
        this.waiters.delete(waiter)
        resolve(false)
      }, HOST_CONNECT_TIMEOUT_MS)
      this.waiters.add(waiter)
    })
  }

  private flushWaiters(ready: boolean): void {
    for (const waiter of [...this.waiters]) {
      this.waiters.delete(waiter)
      waiter(ready)
    }
  }

  private scheduleConnect(): void {
    if (this.detached || this.connected || this.socket !== undefined || this.connectTimer !== undefined) return
    if (this.connectDeadline === 0) this.connectDeadline = Date.now() + HOST_CONNECT_TIMEOUT_MS
    if (Date.now() > this.connectDeadline) return
    const delay = HOST_CONNECT_DELAYS_MS[Math.min(this.attempt, HOST_CONNECT_DELAYS_MS.length - 1)] ?? 2_000
    this.connectTimer = setTimeout(() => {
      this.connectTimer = undefined
      this.attempt += 1
      this.connectOnce()
    }, delay)
  }

  private clearConnectTimer(): void {
    if (this.connectTimer === undefined) return
    clearTimeout(this.connectTimer)
    this.connectTimer = undefined
  }

  private connectOnce(): void {
    if (this.detached || this.connected || this.socket !== undefined) return
    const socket = connect(this.socketPath)
    this.socket = socket
    this.buffer = ""
    let opened = false
    socket.on("connect", () => {
      opened = true
      this.connected = true
      this.attempt = 0
      this.connectDeadline = 0
      this.startWatching()
      this.checkSettled()
      this.flushWaiters(true)
    })
    socket.on("data", (chunk: Buffer) => this.onData(chunk))
    socket.on("error", () => undefined)
    socket.on("close", () => {
      this.connected = false
      if (this.socket === socket) this.socket = undefined
      if (opened || this.detached || this.record !== undefined) return
      this.scheduleConnect()
    })
  }

  private onData(chunk: Buffer): void {
    const split = splitHostLines(`${this.buffer}${chunk.toString("utf8")}`)
    this.buffer = split.rest
    for (const line of split.frames) this.onLine(line)
  }

  private onLine(line: string): void {
    const parsed = parseHostLine(line)
    if (parsed === undefined) return
    if (isHostReply(parsed)) {
      this.resolvePending(parsed.id, parsed.ack)
      return
    }
    if (isHostSettled(parsed)) this.finish(parsed.frame, parsed.usage)
  }

  private finish(frame: SettledFrame, usage: HostUsage | undefined): void {
    if (this.record !== undefined) return
    this.record = { frame, ...(usage === undefined ? {} : { usage }) }
    this.stopWatching()
    this.flushWaiters(false)
    for (const id of [...this.pending.keys()]) this.resolvePending(id, { ok: false, reason: "exited" })
    for (const listener of this.listeners) {
      try {
        listener(frame)
      } catch {

      }
    }
    this.onSettled(frame, usage)
  }
}

export function startHostedWorker(options: HostedStartOptions): HostedWorkerHandle {
  const socketPath = resolveHostSocketPath(options.jobDir)
  const settledPath = path.join(options.jobDir, HOST_SETTLED_FILENAME)
  const configPath = path.join(options.jobDir, HOST_CONFIG_FILENAME)
  const config: HostConfig = {
    jobId: options.jobId,
    spec: options.spec,
    cwd: options.cwd,
    logPath: options.logPath,
    ...(options.session === undefined ? {} : { session: options.session }),
    ...(options.initialPrompt === undefined ? {} : { initialPrompt: options.initialPrompt }),
    socketPath,
    settledPath,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
    ...(options.commandTimeoutMs === undefined ? {} : { commandTimeoutMs: options.commandTimeoutMs }),
  }
  writeHostConfig(configPath, config)
  const entry = hostEntryPath()
  const child = spawn(process.execPath, hostEntryArgv(entry, configPath), {
    detached: true,
    stdio: "ignore",
    cwd: options.cwd,
  })
  child.on("error", () => undefined)
  child.unref()
  const hostPid = child.pid
  if (hostPid === undefined) throw new Error(`could not spawn the worker host for job ${options.jobId}`)
  return new HostedWorker({
    jobId: options.jobId,
    hostPid,
    socketPath,
    settledPath,
    ...(options.commandTimeoutMs === undefined ? {} : { commandTimeoutMs: options.commandTimeoutMs }),
    onSettled: options.onSettled,
  })
}

export async function reattachHostedWorker(options: HostReattachOptions): Promise<HostReattachResult> {
  const settled = readHostSettled(options.settledPath)
  if (settled !== undefined) {
    options.onSettled(settled.frame, settled.usage)
    return { status: "settled" }
  }
  if (!isProcessAlive(options.hostPid)) return { status: "dead" }
  const worker = new HostedWorker({
    jobId: options.jobId,
    hostPid: options.hostPid,
    socketPath: options.socketPath,
    settledPath: options.settledPath,
    ...(options.commandTimeoutMs === undefined ? {} : { commandTimeoutMs: options.commandTimeoutMs }),
    onSettled: options.onSettled,
  })
  const ack = await pingWithin(worker, HOST_REATTACH_PING_MS)
  if (ack.ok) {
    worker.startWatching()
    return { status: "attached", handle: worker }
  }
  const late = readHostSettled(options.settledPath)
  if (late !== undefined) {
    worker.detach()
    options.onSettled(late.frame, late.usage)
    return { status: "settled" }
  }
  if (isProcessAlive(options.hostPid)) {
    worker.startWatching()
    return { status: "attached", handle: worker }
  }
  worker.detach()
  return { status: "dead" }
}

function pingWithin(worker: HostedWorker, timeoutMs: number): Promise<WorkerCommandAck> {
  return new Promise<WorkerCommandAck>((resolve) => {
    let done = false
    let timer: NodeJS.Timeout | undefined
    const finish = (ack: WorkerCommandAck): void => {
      if (done) return
      done = true
      if (timer !== undefined) clearTimeout(timer)
      resolve(ack)
    }
    timer = setTimeout(() => finish({ ok: false, reason: "timeout" }), timeoutMs)
    timer.unref?.()
    void worker.request({ op: "ping" }).then(finish, () => finish({ ok: false, reason: "rejected" }))
  })
}

function timeoutOr(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return HOST_DEFAULT_COMMAND_TIMEOUT_MS
  return Math.floor(value)
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

function signalHost(pid: number, signal: NodeJS.Signals): void {
  if (!isProcessAlive(pid)) return
  try {
    process.kill(-pid, signal)
    return
  } catch {

  }
  try {
    process.kill(pid, signal)
  } catch {

  }
}
