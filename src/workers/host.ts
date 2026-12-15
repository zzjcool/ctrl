import { fileURLToPath } from "node:url"
import path from "node:path"
import net from "node:net"
import type { Socket } from "node:net"
import { WORKER_PROTOCOL_VERSION } from "../ports/worker.ts"
import type { ControlFrame, Frame, SettledFrame, WorkerCommandAck, WorkerHandle } from "../ports/worker.ts"
import { errorMessage } from "../shared/strings.ts"
import { appendNote } from "../util/file-note.ts"
import { openWorkerLog } from "./log.ts"
import type { WorkerLog } from "./log.ts"
import {
  addHostUsage,
  clearHostSocket,
  encodeHostLine,
  isHostRequest,
  normalizeHostUsage,
  parseHostLine,
  readHostConfig,
  splitHostLines,
  writeHostSettled,
} from "./host-protocol.ts"
import type {
  HostConfig,
  HostLine,
  HostRequest,
  HostSettledLine,
  HostSettledRecord,
  HostStatus,
  HostUsage,
} from "./host-protocol.ts"
import { startWorker } from "./supervisor.ts"

export const HOST_EXIT_FLUSH_MS = 40
export const HOST_STOP_GRACE_MS = 12_000
export const HOST_MAX_IDLE_TICK_MS = 30_000

export function hostControlFrame(jobId: string, action: ControlFrame["action"], reason?: string): ControlFrame {
  return {
    v: WORKER_PROTOCOL_VERSION,
    type: "control",
    jobId,
    seq: 1,
    action,
    ...(reason === undefined ? {} : { reason }),
  }
}

export function hostStatusOf(jobId: string, handle: WorkerHandle): HostStatus {
  const workerPid = handle.pid
  return {
    jobId,
    hostPid: process.pid,
    ...(workerPid === undefined ? {} : { workerPid }),
    steerable: handle.steerable,
  }
}

export function spawnWorkerInsideHost(config: HostConfig): WorkerHandle {
  return startWorker(config.spec, {
    jobId: config.jobId,
    cwd: config.cwd,
    ...(config.session === undefined ? {} : { session: config.session }),
    stdinFrames: false,
    rpc: true,
    ...(config.initialPrompt === undefined ? {} : { initialPrompt: config.initialPrompt }),
    ...(config.commandTimeoutMs === undefined ? {} : { commandTimeoutMs: config.commandTimeoutMs }),
    ...(config.spec.env === undefined ? {} : { env: config.spec.env }),
  })
}

export interface WorkerHostOptions {
  jobId: string
  logPath: string
  socketPath: string
  settledPath: string
  spawn: () => WorkerHandle
  timeoutMs?: number
  idleTimeoutMs?: number
  exit?: (code: number) => void
  warn?: (message: string) => void
}

export class WorkerHost {
  private readonly options: WorkerHostOptions
  private readonly clients = new Set<Socket>()
  private readonly buffers = new Map<Socket, string>()
  private log: WorkerLog | undefined
  private handle: WorkerHandle | undefined
  private server: net.Server | undefined
  private usage: HostUsage | undefined
  private settled: HostSettledRecord | undefined
  private lastActiveMs = Date.now()
  private timeoutTimer: NodeJS.Timeout | undefined
  private idleTimer: NodeJS.Timeout | undefined
  private stopTimer: NodeJS.Timeout | undefined
  private exitTimer: NodeJS.Timeout | undefined
  private expired = false
  private stopped = false

  constructor(options: WorkerHostOptions) {
    this.options = options
  }

  start(): void {
    try {
      this.log = openWorkerLog(this.options.logPath)
    } catch (error) {
      this.warn(`could not open ${this.options.logPath}: ${errorMessage(error)}`)
      this.shutdown(2)
      return
    }
    const handle = this.options.spawn()
    this.handle = handle
    handle.onFrame((frame) => this.consume(frame))
    this.listen()
    this.armTimeouts()
    process.on("SIGTERM", () => this.stop("SIGTERM"))
    process.on("SIGINT", () => this.stop("SIGINT"))
  }

  status(): HostStatus {
    const handle = this.handle
    const jobId = this.options.jobId
    if (handle === undefined) return { jobId, hostPid: process.pid, steerable: false }
    return hostStatusOf(jobId, handle)
  }

  private consume(frame: Frame): void {
    this.lastActiveMs = Date.now()
    const log = this.log
    if (log === undefined) return
    if (frame.type === "event") {
      if (frame.kind === "heartbeat") {
        log.touch()
        return
      }
      if (frame.kind === "usage") this.usage = addHostUsage(this.usage, normalizeHostUsage(frame.data.usage))
      log.frame(frame)
      return
    }
    if (frame.type === "settled") this.finish(frame)
  }

  private finish(frame: SettledFrame): void {
    if (this.settled !== undefined) return
    this.log?.close()
    const usage = normalizeHostUsage(frame.usage) ?? this.usage
    const record: HostSettledRecord = { frame, ...(usage === undefined ? {} : { usage }) }
    this.settled = record
    try {
      writeHostSettled(this.options.settledPath, record)
    } catch (error) {
      this.warn(`could not write ${this.options.settledPath}: ${errorMessage(error)}`)
    }
    this.broadcast(settledLine(record))
    this.shutdown(0)
  }

  private listen(): void {
    const socketPath = this.options.socketPath
    clearHostSocket(socketPath)
    const server = net.createServer((socket: Socket) => this.onClient(socket))
    this.server = server
    server.on("error", (error: Error) => this.warn(`worker host socket error: ${errorMessage(error)}`))
    try {
      server.listen(socketPath)
    } catch (error) {
      this.warn(`could not listen on ${socketPath}: ${errorMessage(error)}`)
    }
  }

  private onClient(socket: Socket): void {
    this.clients.add(socket)
    this.buffers.set(socket, "")
    socket.on("data", (chunk: Buffer) => this.onData(socket, chunk))
    socket.on("error", () => this.dropClient(socket))
    socket.on("close", () => this.dropClient(socket))
    this.send(socket, encodeHostLine({ type: "ready", ...this.status() }))
    if (this.settled !== undefined) this.send(socket, encodeHostLine(settledLine(this.settled)))
  }

  private dropClient(socket: Socket): void {
    this.clients.delete(socket)
    this.buffers.delete(socket)
  }

  private onData(socket: Socket, chunk: Buffer): void {
    const split = splitHostLines(`${this.buffers.get(socket) ?? ""}${chunk.toString("utf8")}`)
    this.buffers.set(socket, split.rest)
    for (const line of split.frames) {
      const parsed = parseHostLine(line)
      if (parsed === undefined) continue
      if (!isHostRequest(parsed)) continue
      void this.answer(socket, parsed)
    }
  }

  private async answer(socket: Socket, request: HostRequest): Promise<void> {
    const ack = await this.reply(request)
    this.send(socket, encodeHostLine({ id: request.id, type: "reply", ack, state: this.status() }))
  }

  private async reply(request: HostRequest): Promise<WorkerCommandAck> {
    const handle = this.handle
    if (handle === undefined) return { ok: false, reason: "exited" }
    if (request.op === "ping") return { ok: true, disposition: "handled" }
    if (request.op === "steer") return await handle.steer(request.input)
    if (request.op === "abort") return await handle.abort({ clearQueue: request.clearQueue === true })
    handle.control(hostControlFrame(this.options.jobId, "cancel", request.reason))
    return { ok: true, disposition: "handled" }
  }

  private broadcast(line: HostLine): void {
    const text = encodeHostLine(line)
    for (const socket of this.clients) this.send(socket, text)
  }

  private send(socket: Socket, text: string): void {
    if (socket.destroyed) return
    try {
      socket.write(text)
    } catch {

    }
  }

  private armTimeouts(): void {
    const timeoutMs = positive(this.options.timeoutMs)
    if (timeoutMs !== undefined) {
      this.timeoutTimer = setTimeout(() => this.expire(`job exceeded ${Math.round(timeoutMs / 1000)}s`), timeoutMs)
    }
    const idleTimeoutMs = positive(this.options.idleTimeoutMs)
    if (idleTimeoutMs === undefined) return
    const period = Math.max(1_000, Math.min(Math.floor(idleTimeoutMs / 2), HOST_MAX_IDLE_TICK_MS))
    this.idleTimer = setInterval(() => {
      if (Date.now() - this.lastActiveMs < idleTimeoutMs) return
      this.expire(`no worker output for ${Math.round(idleTimeoutMs / 1000)}s`)
    }, period)
  }

  private expire(reason: string): void {
    if (this.stopped || this.expired) return
    this.expired = true
    appendNote(this.options.logPath, `ctrl: ${reason} — stopped`)
    this.handle?.control(hostControlFrame(this.options.jobId, "cancel", reason))
  }

  private stop(signal: string): void {
    if (this.stopped) return
    appendNote(this.options.logPath, `ctrl: the worker host received ${signal} — stopping the worker`)
    this.handle?.control(hostControlFrame(this.options.jobId, "cancel", signal))
    if (this.stopTimer !== undefined) return
    this.stopTimer = setTimeout(() => this.shutdown(1), HOST_STOP_GRACE_MS)
  }

  private shutdown(code: number): void {
    if (this.stopped) return
    this.stopped = true
    this.clearTimers()
    this.log?.close()
    for (const socket of this.clients) {
      try {
        socket.end()
      } catch {

      }
    }
    this.clients.clear()
    this.buffers.clear()
    const server = this.server
    this.server = undefined
    if (server !== undefined) {
      try {
        server.close()
      } catch {

      }
    }
    clearHostSocket(this.options.socketPath)
    this.exitTimer = setTimeout(() => this.exit(code), HOST_EXIT_FLUSH_MS)
  }

  private exit(code: number): void {
    const sink = this.options.exit
    if (sink === undefined) {
      process.exit(code)
      return
    }
    try {
      sink(code)
    } catch {
      process.exit(code)
    }
  }

  private clearTimers(): void {
    for (const timer of [this.timeoutTimer, this.stopTimer, this.exitTimer]) {
      if (timer !== undefined) clearTimeout(timer)
    }
    if (this.idleTimer !== undefined) clearInterval(this.idleTimer)
    this.timeoutTimer = undefined
    this.idleTimer = undefined
    this.stopTimer = undefined
    this.exitTimer = undefined
  }

  private warn(message: string): void {
    const sink = this.options.warn
    if (sink === undefined) {
      process.stderr.write(`ctrl-worker-host: ${message}\n`)
      return
    }
    sink(message)
  }
}

function settledLine(record: HostSettledRecord): HostSettledLine {
  return { type: "settled", frame: record.frame, ...(record.usage === undefined ? {} : { usage: record.usage }) }
}

function positive(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined
  return Math.floor(value)
}

export function startWorkerHost(config: HostConfig): WorkerHost {
  const host = new WorkerHost({
    jobId: config.jobId,
    logPath: config.logPath,
    socketPath: config.socketPath,
    settledPath: config.settledPath,
    spawn: () => spawnWorkerInsideHost(config),
    ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
    ...(config.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: config.idleTimeoutMs }),
  })
  host.start()
  return host
}

export function hostIsMainModule(argv1: string | undefined, moduleUrl: string = import.meta.url): boolean {
  if (argv1 === undefined || argv1 === "") return false
  return fileURLToPath(moduleUrl) === path.resolve(argv1)
}

function main(argv: string[]): void {
  process.on("SIGHUP", () => undefined)
  process.on("SIGPIPE", () => undefined)
  const configPath = argv[0]
  const config = configPath === undefined || configPath === "" ? undefined : readHostConfig(configPath)
  if (config === undefined) {
    process.stderr.write(`ctrl-worker-host: cannot read the host config ${String(configPath)}\n`)
    process.exit(2)
    return
  }
  startWorkerHost(config)
}

if (hostIsMainModule(process.argv[1])) main(process.argv.slice(2))
