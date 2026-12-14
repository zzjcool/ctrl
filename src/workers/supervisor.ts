import { spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { StringDecoder } from "node:string_decoder"
import { WORKER_PROTOCOL_VERSION, encodeFrame, frameVersionError, parseFrame, splitFrames } from "../ports/worker.ts"
import type {
  ControlFrame,
  EventKind,
  Frame,
  SettledFrame,
  SubmitFrame,
  WorkerCommandAck,
  WorkerCommandDisposition,
  WorkerCommandRejectReason,
  WorkerEventData,
  WorkerHandle,
  WorkerSession,
  WorkerSpawnSpec,
  WorkerSteerInput,
} from "../ports/worker.ts"
import { WORKER_COMMAND_DISPOSITIONS } from "../ports/worker.ts"
import {
  encodePiAbort,
  encodePiClearQueue,
  encodePiFollowUp,
  encodePiPrompt,
  encodePiSteer,
  parsePiRpcResponse,
  piDrop,
  piParse,
  piRecordType,
} from "./pi-adapter.ts"
import type { PiRpcResponse } from "./pi-adapter.ts"

export const DEFAULT_HEARTBEAT_MS = 15_000
export const DEFAULT_KILL_GRACE_MS = 5_000
export const DEFAULT_COMMAND_TIMEOUT_MS = 10_000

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
  rpc?: boolean
  initialPrompt?: string
  commandTimeoutMs?: number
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

function asDisposition(value: unknown): WorkerCommandDisposition | undefined {
  return typeof value === "string" && (WORKER_COMMAND_DISPOSITIONS as readonly string[]).includes(value)
    ? (value as WorkerCommandDisposition)
    : undefined
}

interface PendingCommand {
  resolve: (ack: WorkerCommandAck) => void
  timer: NodeJS.Timeout
  steer: boolean
}

type Phase = "running" | "settling" | "exited"

class WorkerSupervisor implements WorkerHandle {
  readonly jobId: string
  readonly pid: number | undefined

  private readonly child: ChildProcess | undefined
  private readonly listeners = new Set<(frame: Frame) => void>()
  private readonly heartbeatMs: number
  private readonly killGraceMs: number
  private readonly commandTimeoutMs: number
  private readonly session: WorkerSession | undefined
  private readonly stdinFrames: boolean
  private readonly rpc: boolean
  private readonly parseLine: (line: string) => Frame[]
  private readonly dropLine: (line: string) => boolean
  private readonly stdoutDecoder = new StringDecoder("utf8")
  private readonly stderrDecoder = new StringDecoder("utf8")
  private readonly exitPromise: Promise<void>
  private readonly pending = new Map<string, PendingCommand>()

  private resolveExit: () => void = () => undefined
  private stdoutBuffer = ""
  private stderrBuffer = ""
  private seq = 0
  private requestSeq = 0
  private pendingSteers = 0
  private pendingInitialPrompt: string | undefined
  private lastAt = Date.now()
  private settledSent = false
  private settledSeen = false
  private stopRequested = false
  private phase: Phase = "running"
  private heartbeatTimer: NodeJS.Timeout | undefined
  private killTimer: NodeJS.Timeout | undefined
  private orderlyTimer: NodeJS.Timeout | undefined

  constructor(spec: WorkerSpawnSpec, options: WorkerSupervisorOptions) {
    this.jobId = options.jobId
    this.heartbeatMs = positive(options.heartbeatMs, DEFAULT_HEARTBEAT_MS)
    this.killGraceMs = positive(options.killGraceMs, DEFAULT_KILL_GRACE_MS)
    this.commandTimeoutMs = positive(options.commandTimeoutMs, DEFAULT_COMMAND_TIMEOUT_MS)
    this.session = options.session
    this.stdinFrames = options.stdinFrames === true
    this.rpc = options.rpc === true
    this.parseLine = options.parse ?? ((line: string) => piParse(line, this.jobId))
    this.dropLine = options.drop ?? piDrop
    this.exitPromise = new Promise<void>((resolve) => {
      this.resolveExit = resolve
    })

    let child: ChildProcess | undefined
    try {
      child = spawn(spec.file, spec.args, {
        detached: process.platform !== "win32",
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
    if (!this.stdinFrames && !this.rpc) child.stdin?.end()
    this.heartbeatTimer = setInterval(() => this.tick(), this.heartbeatMs)
    this.heartbeatTimer.unref?.()
    if (this.rpc && options.initialPrompt !== undefined) {
      this.pendingInitialPrompt = options.initialPrompt
      const timer = setImmediate(() => this.flushInitialPrompt())
      timer.unref?.()
    }
  }

  get steerable(): boolean {
    return this.rpc && this.phase === "running" && !this.settledSent && !this.exited()
  }

  submit(frame: SubmitFrame): void {
    if (!this.stdinFrames || this.phase === "exited") return
    const stdin = this.child?.stdin
    if (stdin === undefined || stdin === null || stdin.destroyed) return
    try {
      stdin.write(encodeFrame(frame))
    } catch {

    }
  }

  control(frame: ControlFrame): void {
    if (this.phase === "exited" || this.settledSent) return
    if (frame.action === "ping") {
      this.emitEvent("heartbeat", {})
      return
    }
    if (frame.action === "steer" || frame.action === "follow_up") {
      void this.steer({
        ...(frame.text === undefined ? { text: "" } : { text: frame.text }),
        mode: frame.action === "follow_up" ? "follow_up" : "steer",
        ...(frame.images === undefined ? {} : { images: frame.images }),
      })
      return
    }
    if (frame.action === "abort") {
      void this.abort({ clearQueue: frame.clearQueue === true })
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

  async steer(input: WorkerSteerInput): Promise<WorkerCommandAck> {
    const text = input.text.trim()
    if (text === "") return { ok: false, reason: "rejected", error: "steer requires a non-empty text" }
    const mode = input.mode ?? "steer"
    if (!this.rpc) return { ok: false, reason: "not-steerable" }
    if (this.phase !== "running") return { ok: false, reason: this.rejectReason() }
    if (this.settledSent) return { ok: false, reason: "settling" }
    const ack = await this.command(mode === "follow_up" ? "follow_up" : "steer", text, input.images, true)
    if (ack.ok) {
      this.emitEvent("steer", {
        text,
        mode,
        disposition: ack.disposition,
        ...(input.id === undefined ? {} : { steerId: input.id }),
      })
    }
    return ack
  }

  async abort(input?: { clearQueue?: boolean }): Promise<WorkerCommandAck> {
    if (this.phase !== "running") return { ok: false, reason: this.rejectReason() }
    if (this.settledSent) return { ok: false, reason: "settling" }
    if (!this.rpc) {
      this.stopRequested = true
      this.signal("SIGTERM")
      this.scheduleKill()
      return { ok: true, disposition: "handled" }
    }
    if (input?.clearQueue === true) return await this.abortAfterClear()
    return await this.command("abort", undefined, undefined, false)
  }

  onFrame(listener: (frame: Frame) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async close(): Promise<void> {
    if (this.phase !== "exited") {
      this.stopRequested = true
      if (this.rpc && this.phase === "running") {
        this.beginSettling()
      } else {
        this.signal("SIGTERM")
        this.scheduleKill()
      }
    }
    await this.exitPromise
  }

  private async abortAfterClear(): Promise<WorkerCommandAck> {
    const cleared = await this.command("clear_queue", undefined, undefined, false)
    if (!cleared.ok && cleared.reason !== "timeout") return cleared
    const aborted = await this.command("abort", undefined, undefined, false)
    if (aborted.ok) return aborted
    return cleared.ok ? aborted : cleared
  }

  private sendInitialPrompt(prompt: string): void {
    const id = this.nextRequestId()
    void this.writeCommand(id, encodePiPrompt(id, prompt), false).then((ack) => {
      if (this.phase !== "running") return
      if (ack.ok) {
        this.emitEvent("log", { text: `pi prompt: ${ack.disposition}` })
        return
      }
      if (ack.reason === "exited" || ack.reason === "not-steerable") return
      this.emitEvent("log", { text: `pi prompt failed: ${ack.reason}${ack.error === undefined ? "" : ` (${ack.error})`}` })
    })
  }

  private flushInitialPrompt(): void {
    const prompt = this.pendingInitialPrompt
    if (prompt === undefined) return
    this.pendingInitialPrompt = undefined
    this.sendInitialPrompt(prompt)
  }

  private command(
    type: "steer" | "follow_up" | "abort" | "clear_queue",
    text: string | undefined,
    images: WorkerSteerInput["images"],
    steer: boolean,
  ): Promise<WorkerCommandAck> {
    if (!this.rpc) return Promise.resolve({ ok: false, reason: "not-steerable" })
    if (this.phase !== "running") return Promise.resolve({ ok: false, reason: this.rejectReason() })
    this.flushInitialPrompt()
    const id = this.nextRequestId()
    const payload =
      type === "steer"
        ? encodePiSteer(id, text ?? "", images)
        : type === "follow_up"
          ? encodePiFollowUp(id, text ?? "", images)
          : type === "abort"
            ? encodePiAbort(id)
            : encodePiClearQueue(id)
    return this.writeCommand(id, payload, steer)
  }

  private writeCommand(id: string, payload: string, steer: boolean): Promise<WorkerCommandAck> {
    if (this.phase !== "running") return Promise.resolve({ ok: false, reason: this.rejectReason() })
    const stdin = this.child?.stdin
    if (stdin === undefined || stdin === null || stdin.destroyed || !stdin.writable) {
      return Promise.resolve({ ok: false, reason: "exited" })
    }
    return new Promise<WorkerCommandAck>((resolve) => {
      const timer = setTimeout(() => {
        this.settle(id, { ok: false, reason: "timeout" })
      }, this.commandTimeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, timer, steer })
      if (steer) this.pendingSteers += 1
      try {
        stdin.write(payload)
      } catch {
        this.settle(id, { ok: false, reason: "rejected", error: "could not write to the worker stdin" })
      }
    })
  }

  private settle(id: string, ack: WorkerCommandAck): void {
    const pending = this.pending.get(id)
    if (pending === undefined) return
    this.pending.delete(id)
    clearTimeout(pending.timer)
    if (pending.steer) this.pendingSteers = Math.max(0, this.pendingSteers - 1)
    pending.resolve(ack)
    this.maybeSettle()
  }

  private settleAllPending(reason: WorkerCommandRejectReason): void {
    for (const id of [...this.pending.keys()]) this.settle(id, { ok: false, reason })
  }

  private maybeSettle(): void {
    if (!this.rpc || this.phase !== "running" || !this.settledSeen) return
    if (this.pendingSteers > 0) return
    this.beginSettling()
  }

  private beginSettling(): void {
    if (this.phase !== "running") return
    this.phase = "settling"
    const stdin = this.child?.stdin
    if (stdin !== undefined && stdin !== null && !stdin.destroyed) {
      try {
        stdin.end()
      } catch {

      }
    }
    if (this.orderlyTimer !== undefined) return
    this.orderlyTimer = setTimeout(() => {
      this.orderlyTimer = undefined
      this.signal("SIGTERM")
    }, this.killGraceMs)
    this.orderlyTimer.unref?.()
    this.scheduleKill(this.killGraceMs * 2)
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
    const response = parsePiRpcResponse(line)
    if (response !== undefined) {
      this.onResponse(response)
      return
    }
    const versionError = frameVersionError(line)
    if (versionError !== undefined) {
      this.emitEvent("error", { text: versionError })
      return
    }
    const protocol = parseFrame(line)
    if (protocol !== undefined) {
      this.accept(protocol)
      return
    }
    if (this.dropLine(line)) return
    for (const frame of this.parseLine(line)) this.accept(frame)
    const recordType = this.rpc ? piRecordType(line) : undefined
    if (recordType === "turn_start") this.settledSeen = false
    if (recordType === "agent_settled") {
      this.settledSeen = true
      this.maybeSettle()
    }
  }

  private onResponse(response: PiRpcResponse): void {
    const id = response.id
    const pending = id === undefined ? undefined : this.pending.get(id)
    if (id !== undefined && pending !== undefined) {
      const ack = this.ackOf(response)
      if (pending.steer) {
        if (ack.ok && ack.disposition === "started") {
          this.settledSeen = false
        } else if (ack.ok && ack.disposition === "queued" && this.settledSeen) {
          this.settle(id, {
            ok: false,
            reason: "settling",
            error: "the worker settled before the message was accepted",
          })
          return
        }
      }
      this.settle(id, ack)
      return
    }
    if (!response.success) {
      this.emitEvent("error", { text: `pi ${response.command}: ${response.error ?? "command failed"}` })
    }
  }

  private ackOf(response: PiRpcResponse): WorkerCommandAck {
    if (!response.success) {
      return { ok: false, reason: "rejected", error: response.error ?? "pi rejected the command" }
    }
    const disposition = asDisposition(response.data?.disposition) ?? "handled"
    return { ok: true, disposition }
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
    if (this.phase !== "running" || this.settledSent) return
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

  private nextRequestId(): string {
    this.requestSeq += 1
    return `${this.jobId}-${this.requestSeq}`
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

  private exited(): boolean {
    return this.phase === "exited"
  }

  private rejectReason(): WorkerCommandRejectReason {
    return this.phase === "settling" ? "settling" : "exited"
  }

  private onClose(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.phase === "exited") return
    this.phase = "exited"
    this.stopTimers()
    this.killGroup("SIGKILL")
    this.settleAllPending("exited")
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
    if (this.phase === "exited") return
    this.phase = "exited"
    this.stopTimers()
    this.settleAllPending("exited")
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
    if (this.phase === "exited") return
    this.killGroup(name)
  }

  private killGroup(name: NodeJS.Signals): void {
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

  private scheduleKill(delayMs: number = this.killGraceMs): void {
    if (this.killTimer !== undefined) return
    this.killTimer = setTimeout(() => {
      this.killTimer = undefined
      this.signal("SIGKILL")
    }, delayMs)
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
    if (this.orderlyTimer !== undefined) {
      clearTimeout(this.orderlyTimer)
      this.orderlyTimer = undefined
    }
  }
}

function positive(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback
  return Math.floor(value)
}
