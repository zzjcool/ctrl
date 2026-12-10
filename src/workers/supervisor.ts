import { spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { StringDecoder } from "node:string_decoder"
import { WORKER_PROTOCOL_VERSION, encodeFrame, parseFrame, splitFrames } from "../ports/worker.ts"
import type {
  ControlFrame,
  EventKind,
  Frame,
  SettledFrame,
  SubmitFrame,
  WorkerEventData,
  WorkerHandle,
  WorkerSession,
  WorkerSpawnSpec,
} from "../ports/worker.ts"
import { piDrop, piParse } from "./pi-adapter.ts"

export const DEFAULT_HEARTBEAT_MS = 15_000
export const DEFAULT_KILL_GRACE_MS = 5_000

export interface WorkerSupervisorOptions {
  jobId: string
  heartbeatMs?: number
  killGraceMs?: number
  env?: Record<string, string>
  cwd?: string
  session?: WorkerSession
  stdinFrames?: boolean
  parse?: (line: string) => Frame[]
  drop?: (line: string) => boolean
}

export function startWorker(spec: WorkerSpawnSpec, options: WorkerSupervisorOptions): WorkerHandle {
  return new WorkerSupervisor(spec, options)
}

function settledOutcome(
  code: number | null,
  signal: NodeJS.Signals | null,
  stopRequested: boolean,
): SettledFrame["outcome"] {
  if (signal !== null) return stopRequested ? "cancelled" : "killed"
  return code === 0 ? "exited" : "failed"
}

class WorkerSupervisor implements WorkerHandle {
  readonly jobId: string
  readonly pid: number | undefined

  private readonly child: ChildProcess | undefined
  private readonly listeners = new Set<(frame: Frame) => void>()
  private readonly heartbeatMs: number
  private readonly killGraceMs: number
  private readonly session: WorkerSession | undefined
  private readonly stdinFrames: boolean
  private readonly parseLine: (line: string) => Frame[]
  private readonly dropLine: (line: string) => boolean
  private readonly stdoutDecoder = new StringDecoder("utf8")
  private readonly stderrDecoder = new StringDecoder("utf8")
  private readonly exitPromise: Promise<void>

  private resolveExit: () => void = () => undefined
  private stdoutBuffer = ""
  private stderrBuffer = ""
  private seq = 0
  private lastAt = Date.now()
  private settledSent = false
  private stopRequested = false
  private exited = false
  private heartbeatTimer: NodeJS.Timeout | undefined
  private killTimer: NodeJS.Timeout | undefined

  constructor(spec: WorkerSpawnSpec, options: WorkerSupervisorOptions) {
    this.jobId = options.jobId
    this.heartbeatMs = positive(options.heartbeatMs, DEFAULT_HEARTBEAT_MS)
    this.killGraceMs = positive(options.killGraceMs, DEFAULT_KILL_GRACE_MS)
    this.session = options.session
    this.stdinFrames = options.stdinFrames === true
    this.parseLine = options.parse ?? ((line: string) => piParse(line, this.jobId))
    this.dropLine = options.drop ?? piDrop
    this.exitPromise = new Promise<void>((resolve) => {
      this.resolveExit = resolve
    })

    let child: ChildProcess | undefined
    try {
      child = spawn(spec.file, spec.args, {
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(options.env === undefined ? {} : { env: { ...process.env, ...options.env } }),
      })
    } catch {
      child = undefined
    }
    this.child = child
    this.pid = child?.pid
    if (child === undefined) {
      this.finishSpawnFailure("spawn failed")
      return
    }

    child.stdout?.on("data", (chunk: Buffer) => this.onStdout(chunk))
    child.stderr?.on("data", (chunk: Buffer) => this.onStderr(chunk))
    child.stdin?.on("error", () => undefined)
    child.on("error", (error: unknown) => {
      this.finishSpawnFailure(error instanceof Error ? error.message : String(error))
    })
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      this.onClose(code, signal)
    })
    if (!this.stdinFrames) child.stdin?.end()
    this.heartbeatTimer = setInterval(() => this.tick(), this.heartbeatMs)
    this.heartbeatTimer.unref?.()
  }

  submit(frame: SubmitFrame): void {
    if (!this.stdinFrames || this.exited) return
    const stdin = this.child?.stdin
    if (stdin === undefined || stdin === null || stdin.destroyed) return
    try {
      stdin.write(encodeFrame(frame))
    } catch {

    }
  }

  control(frame: ControlFrame): void {
    if (this.exited || this.settledSent) return
    if (frame.action === "ping") {
      this.emitEvent("heartbeat", {})
      return
    }
    this.stopRequested = true
    if (frame.action === "interrupt") {
      this.signal("SIGINT")
      return
    }
    this.signal("SIGTERM")
    this.scheduleKill()
  }

  onFrame(listener: (frame: Frame) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async close(): Promise<void> {
    if (!this.exited) {
      this.stopRequested = true
      this.signal("SIGTERM")
      this.scheduleKill()
    }
    await this.exitPromise
  }

  private onStdout(chunk: Buffer): void {
    const split = splitFrames(this.stdoutBuffer + this.stdoutDecoder.write(chunk))
    this.stdoutBuffer = split.rest
    for (const line of split.frames) this.onLine(line)
  }

  private onStderr(chunk: Buffer): void {
    const split = splitFrames(this.stderrBuffer + this.stderrDecoder.write(chunk))
    this.stderrBuffer = split.rest
    for (const line of split.frames) this.emitEvent("log", { text: line })
  }

  private onLine(line: string): void {
    const protocol = parseFrame(line)
    if (protocol !== undefined) {
      this.accept(protocol)
      return
    }
    if (this.dropLine(line)) return
    for (const frame of this.parseLine(line)) this.accept(frame)
  }

  private accept(frame: Frame): void {
    if (frame.type === "event") {
      this.dispatch({ ...frame, jobId: this.jobId, seq: this.nextSeq() })
      return
    }
    if (frame.type === "settled") {
      this.settledSent = true
      this.dispatch({ ...frame, jobId: this.jobId })
    }
  }

  private tick(): void {
    if (this.exited || this.settledSent) return
    if (Date.now() - this.lastAt < this.heartbeatMs) return
    this.emitEvent("heartbeat", {})
  }

  private emitEvent(kind: EventKind, data: WorkerEventData): void {
    this.dispatch({
      v: WORKER_PROTOCOL_VERSION,
      type: "event",
      jobId: this.jobId,
      seq: this.nextSeq(),
      kind,
      at: new Date().toISOString(),
      data,
    })
  }

  private nextSeq(): number {
    this.seq += 1
    return this.seq
  }

  private dispatch(frame: Frame): void {
    this.lastAt = Date.now()
    for (const listener of this.listeners) {
      try {
        listener(frame)
      } catch {

      }
    }
  }

  private onClose(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return
    this.exited = true
    this.stopTimers()
    this.drainStdout()
    this.drainStderr()
    if (!this.settledSent) {
      this.settledSent = true
      const settled: SettledFrame = {
        v: WORKER_PROTOCOL_VERSION,
        type: "settled",
        jobId: this.jobId,
        outcome: settledOutcome(code, signal, this.stopRequested),
        code: code ?? null,
        ...(signal === null ? {} : { reason: signal }),
        ...(this.session === undefined ? {} : { session: this.session }),
        at: new Date().toISOString(),
      }
      this.dispatch(settled)
    }
    const stdin = this.child?.stdin
    if (stdin !== undefined && stdin !== null && !stdin.destroyed) stdin.destroy()
    this.resolveExit()
  }

  private drainStdout(): void {
    const rest = `${this.stdoutBuffer}${this.stdoutDecoder.end()}`
    this.stdoutBuffer = ""
    if (rest.trim() === "") return
    for (const line of splitFrames(`${rest}\n`).frames) this.onLine(line)
  }

  private drainStderr(): void {
    const rest = `${this.stderrBuffer}${this.stderrDecoder.end()}`
    this.stderrBuffer = ""
    if (rest.trim() === "") return
    this.emitEvent("log", { text: rest })
  }

  private finishSpawnFailure(reason: string): void {
    if (this.exited) return
    this.exited = true
    this.stopTimers()
    if (!this.settledSent) {
      this.settledSent = true
      this.dispatch({
        v: WORKER_PROTOCOL_VERSION,
        type: "settled",
        jobId: this.jobId,
        outcome: "failed",
        code: null,
        reason,
        ...(this.session === undefined ? {} : { session: this.session }),
        at: new Date().toISOString(),
      })
    }
    this.resolveExit()
  }

  private signal(name: NodeJS.Signals): void {
    if (this.exited) return
    const pid = this.pid
    if (pid === undefined || pid <= 0) return
    try {
      process.kill(-pid, name)
      return
    } catch {

    }
    try {
      process.kill(pid, name)
    } catch {

    }
  }

  private scheduleKill(): void {
    if (this.killTimer !== undefined) return
    this.killTimer = setTimeout(() => {
      this.killTimer = undefined
      this.signal("SIGKILL")
    }, this.killGraceMs)
    this.killTimer.unref?.()
  }

  private stopTimers(): void {
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = undefined
    }
    if (this.killTimer !== undefined) {
      clearTimeout(this.killTimer)
      this.killTimer = undefined
    }
  }
}

function positive(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback
  return Math.floor(value)
}
