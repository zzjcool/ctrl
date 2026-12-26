import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation"
import { errorMessage, isRecord } from "../../shared/strings.ts"
import { STOPPED_TOOL_OUTPUT, executeTool, isDeclaredToModel } from "../tools.ts"
import type { LlmReadyToolCall, LlmToolCallStart, ToolContext, ToolResult, ToolSpec } from "../types.ts"

export interface EagerTiming {
  startedAt: string
  endedAt: string
  durationMs: number
}

export interface EagerToolExecutionEvent {
  phase: "start" | "end"
  callId: string
  name: string
  startedAt: string
  endedAt?: string
  durationMs?: number
}

export interface EagerToolSlots {
  run<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T | undefined>
}

export interface EagerToolRuntimeOptions {
  tools: readonly ToolSpec[]
  injected: Partial<ToolContext>
  slots: EagerToolSlots
  allowBash?: boolean
  onTool?: (name: string) => void
  onToolExecution?: (event: EagerToolExecutionEvent) => void
  onAction?: (name: string) => void
}

export interface EagerClaim {
  result: Promise<ToolResult>
  timing(): EagerTiming | undefined
}

export interface EagerToolRuntime {
  beginRequest(): void
  callStarted(call: LlmToolCallStart): void
  callReady(call: LlmReadyToolCall): void
  discard(reason: string): void
  reconcile(calls: readonly { callId: string; name: string; argError?: unknown }[], finishReason: string): void
  claim(callId: string, name: string, args: Record<string, unknown>, externalSignal?: AbortSignal): EagerClaim | undefined
  dispose(): void
}

interface EagerEntry {
  attempt: number
  index: number
  callId: string
  name: string
  spec: ToolSpec
  args: Record<string, unknown>
  status: "ready" | "running" | "done"
  controller: AbortController
  startedAt?: string
  startedMs?: number
  endedAt?: string
  durationMs?: number
  result?: ToolResult
  promise?: Promise<ToolResult>
  startEmitted?: boolean
  endEmitted?: boolean
  claimed?: boolean
  discarded?: boolean
  externalAbortCleanup?: () => void
}

interface SeenCall {
  index: number
  callId: string
  name: string
}

const TOOL_TIMEOUT_MS = 10_000
const TOOL_OUTPUT_CHARS = 8_000

function validArgs(spec: ToolSpec, call: LlmReadyToolCall): Record<string, unknown> | undefined {
  try {
    const validated: unknown = validateToolArguments(
      { name: spec.name, description: spec.description, parameters: spec.parameters } as unknown as Parameters<typeof validateToolArguments>[0],
      { id: call.callId, name: call.name, arguments: call.args } as unknown as Parameters<typeof validateToolArguments>[1],
    )
    return isRecord(validated) ? validated : call.args
  } catch {
    return undefined
  }
}

class EagerRuntime implements EagerToolRuntime {
  private readonly options: EagerToolRuntimeOptions
  private readonly tools: Map<string, ToolSpec>
  private readonly entries = new Map<string, EagerEntry>()
  private readonly seen = new Map<number, SeenCall>()
  private attempt = 0
  private attemptController = new AbortController()

  constructor(options: EagerToolRuntimeOptions) {
    this.options = options
    this.tools = new Map(options.tools.filter(isDeclaredToModel).map((spec) => [spec.name, spec]))
  }

  private abortEntry(entry: EagerEntry, reason: unknown): void {
    if (entry.controller.signal.aborted) return
    entry.controller.abort(reason)
  }

  private cleanupEntry(entry: EagerEntry): void {
    entry.externalAbortCleanup?.()
    entry.externalAbortCleanup = undefined
  }

  private finishEntry(entry: EagerEntry, result: ToolResult): void {
    entry.result = result
    entry.status = "done"
    const endedMs = Date.now()
    entry.endedAt = new Date(endedMs).toISOString()
    entry.durationMs = Math.max(0, endedMs - (entry.startedMs ?? endedMs))
    if (entry.startEmitted === true && entry.endEmitted !== true) {
      entry.endEmitted = true
      this.options.onToolExecution?.({
        phase: "end",
        callId: entry.callId,
        name: entry.name,
        startedAt: entry.startedAt ?? entry.endedAt,
        endedAt: entry.endedAt,
        durationMs: entry.durationMs,
      })
    }
    this.cleanupEntry(entry)
    if (entry.discarded !== true && entry.attempt === this.attempt) this.trySchedule()
  }

  private startEntry(entry: EagerEntry): void {
    if (entry.status !== "ready" || entry.discarded === true) return
    entry.status = "running"
    entry.startedMs = Date.now()
    entry.startedAt = new Date(entry.startedMs).toISOString()
    this.options.onAction?.(entry.name)
    this.options.onTool?.(entry.name)
    if (entry.startEmitted !== true) {
      entry.startEmitted = true
      this.options.onToolExecution?.({
        phase: "start",
        callId: entry.callId,
        name: entry.name,
        startedAt: entry.startedAt,
      })
    }
    const injected = this.options.injected
    const signals = [injected.signal, this.attemptController.signal, entry.controller.signal]
      .filter((signal): signal is AbortSignal => signal !== undefined)
    const signal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals)
    const ctx: ToolContext = {
      ...injected,
      cwd: injected.cwd ?? process.cwd(),
      allowBash: this.options.allowBash === true,
      timeoutMs: injected.timeoutMs ?? TOOL_TIMEOUT_MS,
      maxOutputChars: injected.maxOutputChars ?? TOOL_OUTPUT_CHARS,
      ...(signal === undefined ? {} : { signal }),
    }
    const execute = (): Promise<ToolResult> => executeTool(entry.spec, entry.args, ctx)
    const work = entry.spec.parallel === true
      ? this.options.slots.run(execute, ctx.signal).then((value) => value ?? { ok: false, output: STOPPED_TOOL_OUTPUT })
      : execute()
    entry.promise = work
      .catch((error: unknown): ToolResult => ({ ok: false, output: errorMessage(error) }))
      .then((result) => {
        this.finishEntry(entry, result)
        return result
      })
  }

  private serializedNow(): boolean {
    return [...this.entries.values()].some((entry) => entry.attempt === this.attempt && entry.spec.parallel !== true)
  }

  private earlierBlocks(entry: EagerEntry, seenIndexes: readonly SeenCall[], serialized: boolean): boolean {
    for (const seenCall of seenIndexes) {
      if (seenCall.index >= entry.index) continue
      const other = this.entries.get(seenCall.callId)
      if (other === undefined) {
        const otherSpec = this.tools.get(seenCall.name)
        if (otherSpec?.parallel === true && entry.spec.parallel === true && !serialized) continue
        return true
      }
      if (other.attempt !== this.attempt) continue
      if (other.status === "ready") {
        if (other.spec.parallel === true && entry.spec.parallel === true && !serialized) continue
        return true
      }
      if (other.status === "running") {
        if (!serialized && other.spec.parallel === true && entry.spec.parallel === true) continue
        return true
      }
    }
    return false
  }

  private trySchedule(): void {
    const serialized = this.serializedNow()
    const seenIndexes = [...this.seen.values()].sort((left, right) => left.index - right.index)
    const ready = [...this.entries.values()]
      .filter((entry) => entry.attempt === this.attempt && entry.status === "ready" && entry.discarded !== true && entry.claimed !== true)
      .sort((left, right) => left.index - right.index)
    for (const entry of ready) {
      if (entry.status !== "ready" || entry.discarded === true) continue
      if (entry.controller.signal.aborted || this.attemptController.signal.aborted) continue
      if (this.earlierBlocks(entry, seenIndexes, serialized)) continue
      if (serialized) {
        const running = [...this.entries.values()].some((candidate) => candidate.attempt === this.attempt && candidate.status === "running")
        if (running) continue
      }
      this.startEntry(entry)
    }
  }

  private discardEntry(entry: EagerEntry, abort: boolean): void {
    entry.discarded = true
    if (this.entries.get(entry.callId) === entry) this.entries.delete(entry.callId)
    this.cleanupEntry(entry)
    if (abort) this.abortEntry(entry, new Error("tool call discarded"))
  }

  private resetAttempt(reason: string, abort: boolean): void {
    const previous = this.attempt
    if (abort) this.attemptController.abort(new Error(reason))
    for (const entry of [...this.entries.values()]) {
      if (entry.attempt === previous) this.discardEntry(entry, abort)
    }
    this.seen.clear()
    this.attempt += 1
    this.attemptController = new AbortController()
  }

  beginRequest(): void {
    this.resetAttempt("new request", true)
  }

  callStarted(call: LlmToolCallStart): void {
    if (!Number.isFinite(call.index)) return
    this.seen.set(call.index, { index: Math.floor(call.index), callId: call.callId, name: call.name })
  }

  callReady(call: LlmReadyToolCall): void {
    if (call.callId === "" || call.name === "" || !Number.isFinite(call.index)) return
    if (this.entries.has(call.callId)) return
    const spec = this.tools.get(call.name)
    if (spec === undefined) return
    const args = validArgs(spec, call)
    if (args === undefined) return
    const entry: EagerEntry = {
      attempt: this.attempt,
      index: Math.floor(call.index),
      callId: call.callId,
      name: call.name,
      spec,
      args,
      status: "ready",
      controller: new AbortController(),
    }
    this.entries.set(call.callId, entry)
    if (!this.seen.has(entry.index)) this.seen.set(entry.index, { index: entry.index, callId: call.callId, name: call.name })
    this.trySchedule()
  }

  discard(reason: string): void {
    this.resetAttempt(reason, true)
  }

  reconcile(calls: readonly { callId: string; name: string; argError?: unknown }[], finishReason: string): void {
    if (finishReason === "length") {
      this.resetAttempt("truncated", true)
      return
    }
    const kept = new Set(calls.filter((call) => call.argError === undefined).map((call) => call.callId))
    for (const entry of [...this.entries.values()]) {
      if (entry.attempt === this.attempt && entry.claimed !== true && !kept.has(entry.callId)) this.discardEntry(entry, true)
    }
  }

  claim(callId: string, name: string, args: Record<string, unknown>, externalSignal?: AbortSignal): EagerClaim | undefined {
    void args
    if (callId === "") return undefined
    const entry = this.entries.get(callId)
    if (entry === undefined || entry.name !== name || entry.discarded === true) return undefined
    entry.claimed = true
    if (entry.status === "ready") this.startEntry(entry)
    if (externalSignal !== undefined && entry.status !== "done") {
      const abort = (): void => this.abortEntry(entry, new Error("tool task aborted"))
      if (externalSignal.aborted) abort()
      else {
        externalSignal.addEventListener("abort", abort, { once: true })
        entry.externalAbortCleanup = () => externalSignal.removeEventListener("abort", abort)
      }
    }
    const result = entry.promise ?? Promise.resolve({ ok: false, output: STOPPED_TOOL_OUTPUT })
    return {
      result,
      timing: () =>
        entry.startedAt !== undefined && entry.endedAt !== undefined && entry.durationMs !== undefined
          ? { startedAt: entry.startedAt, endedAt: entry.endedAt, durationMs: entry.durationMs }
          : undefined,
    }
  }

  dispose(): void {
    this.resetAttempt("disposed", true)
  }
}

export function createEagerToolRuntime(options: EagerToolRuntimeOptions): EagerToolRuntime {
  return new EagerRuntime(options)
}
