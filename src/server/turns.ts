import { registerTask } from "./task-registry.ts"
import { isTurnPhase, TURN_PHASES } from "../shared/turn-phase.ts"
import type { TurnPhase } from "../shared/turn-phase.ts"
import { turnStateView, turnUsageView } from "../kernel/queue/turns.ts"
import type { TurnStateView } from "../kernel/queue/turns.ts"
import type { LlmClient, LlmCompleteRequest, LlmDelta, LlmDeltaInfo, LlmResponse } from "../engine/durable.ts"
import type { TurnUsage } from "../engine/turn-usage.ts"
import { errorMessage } from "../shared/strings.ts"

export { isTurnPhase, TURN_PHASES }
export type { TurnPhase }

export type TurnState = TurnStateView<TurnPhase>

type TurnRun = (signal: AbortSignal, onDelta: LlmDelta) => Promise<void>

export type TurnAbortReason = "user" | "shutdown" | "timeout"

const DEFAULT_ABORT_REASON: TurnAbortReason = "user"

interface TurnEntry {
  rev: number
  controller: AbortController
  startedAt: string
  requestStartedAt: string
  running: boolean
  partial: string
  thinking: string
  phase: TurnPhase
  tool: string
  step: number
  detail: string
  contextTokens?: number
  usage?: TurnUsage
  error?: string
  aborted: boolean
  abortReason: TurnAbortReason
  endedAt?: string
  durationMs?: number
  done: Promise<void>
}

type DeltaSink = (sessionId: string, text: string, info?: LlmDeltaInfo, rev?: number) => void

export class TurnRegistry {
  private readonly entries = new Map<string, TurnEntry>()

  private readonly settledHooks = new Set<() => void>()

  private deltaSink: DeltaSink | undefined

  onSettled(hook: () => void): () => void {
    this.settledHooks.add(hook)
    return () => {
      this.settledHooks.delete(hook)
    }
  }

  setDeltaSink(sink: DeltaSink | undefined): void {
    this.deltaSink = sink
  }

  start(sessionId: string, run: TurnRun): boolean {
    const existing = this.entries.get(sessionId)
    if (existing?.running) return false

    const controller = new AbortController()
    const startedAt = new Date().toISOString()
    const entry: TurnEntry = {
      rev: 1,
      controller,
      startedAt,
      requestStartedAt: startedAt,
      running: true,
      partial: "",
      thinking: "",
      phase: "waiting",
      tool: "",
      step: 0,
      detail: "",
      aborted: false,
      abortReason: DEFAULT_ABORT_REASON,
      done: Promise.resolve(),
    }
    this.entries.set(sessionId, entry)
    entry.done = (async () => {
      const task = registerTask("turn")
      try {
        await run(controller.signal, (text, info) => {
          if (info?.reset === true) {
            entry.partial = ""
            entry.thinking = ""
            entry.rev += 1
            this.emitDelta(sessionId, text, info, entry.rev)
            return
          }
          if (info?.kind === "thinking") entry.thinking += text
          else if (info?.kind !== "tool") entry.partial += text
          entry.rev += 1
          this.emitDelta(sessionId, text, info, entry.rev)
        })
      } catch (error) {

        entry.error = errorMessage(error)
      } finally {
        const endedMs = Date.now()
        entry.endedAt = new Date(endedMs).toISOString()
        const startedMs = Date.parse(entry.startedAt)
        if (Number.isFinite(startedMs) && endedMs >= startedMs) entry.durationMs = endedMs - startedMs
        entry.phase = "done"
        entry.tool = ""
        entry.step = 0
        entry.detail = ""
        entry.contextTokens = undefined
        entry.running = false
        entry.partial = ""
        entry.thinking = ""
        entry.usage = undefined
        entry.rev += 1
        task.unregister()
        for (const hook of this.settledHooks) {
          try {
            hook()
          } catch {
            continue
          }
        }
      }
    })()
    return true
  }

  private emitDelta(sessionId: string, text: string, info?: LlmDeltaInfo, rev?: number): void {
    const sink = this.deltaSink
    if (sink === undefined) return
    try {
      sink(sessionId, text, info, rev)
    } catch {
      return
    }
  }

  setPhase(sessionId: string, phase: TurnPhase, tool?: string): boolean {
    const entry = this.entries.get(sessionId)
    if (entry === undefined || !entry.running) return false
    if (!isTurnPhase(phase)) return false
    entry.phase = phase
    entry.tool = phase === "tool" && typeof tool === "string" ? tool : ""
    if (phase !== "thinking" && phase !== "writing") entry.thinking = ""
    entry.rev += 1
    return true
  }

  markRequestStart(sessionId: string, startedAt: string): boolean {
    const entry = this.entries.get(sessionId)
    if (entry === undefined || !entry.running) return false
    entry.requestStartedAt = typeof startedAt === "string" && Number.isFinite(Date.parse(startedAt))
      ? startedAt
      : new Date().toISOString()
    entry.step += 1
    entry.detail = ""
    entry.thinking = ""
    entry.rev += 1
    return true
  }

  setDetail(sessionId: string, detail: string): boolean {
    const entry = this.entries.get(sessionId)
    if (entry === undefined || !entry.running) return false
    if (typeof detail !== "string" || entry.detail === detail) return false
    entry.detail = detail
    entry.rev += 1
    return true
  }

  setContextTokens(sessionId: string, tokens: number): boolean {
    const entry = this.entries.get(sessionId)
    if (entry === undefined || !entry.running) return false
    if (!Number.isFinite(tokens) || !Number.isInteger(tokens) || tokens <= 0) return false
    if (entry.contextTokens === tokens) return false
    entry.contextTokens = tokens
    entry.rev += 1
    return true
  }

  setUsage(sessionId: string, usage: TurnUsage): boolean {
    const entry = this.entries.get(sessionId)
    if (entry === undefined || !entry.running) return false
    const view = turnUsageView(usage)
    if (view === undefined) return false
    entry.usage = view
    entry.rev += 1
    return true
  }

  abort(sessionId: string, reason: TurnAbortReason = DEFAULT_ABORT_REASON): boolean {
    const entry = this.entries.get(sessionId)
    if (!entry?.running) return false
    entry.aborted = true
    entry.abortReason = reason
    entry.controller.abort()
    return true
  }

  abortReason(sessionId: string): TurnAbortReason {
    return this.entries.get(sessionId)?.abortReason ?? DEFAULT_ABORT_REASON
  }

  isRunning(sessionId: string): boolean {
    return this.entries.get(sessionId)?.running === true
  }

  state(sessionId: string): TurnState {
    return turnStateView(this.entries.get(sessionId))
  }

  async settled(sessionId: string): Promise<void> {
    const entry = this.entries.get(sessionId)
    if (entry) await entry.done
  }

  async shutdown(): Promise<void> {
    const running = [...this.entries.values()].filter((entry) => entry.running)
    for (const entry of running) {
      entry.aborted = true
      entry.abortReason = "shutdown"
      entry.controller.abort()
    }
    await Promise.allSettled(running.map((entry) => entry.done))
  }
}

export function createAbortableLlm(base: LlmClient, signal: AbortSignal): LlmClient {
  const stream = base.completeStream
  return {
    model: base.model,
    complete(req: LlmCompleteRequest): Promise<LlmResponse> {
      return base.complete({ ...req, signal })
    },
    ...(stream === undefined
      ? {}
      : {
          completeStream(req: LlmCompleteRequest, onDelta: LlmDelta): Promise<LlmResponse> {
            return stream.call(base, { ...req, signal }, onDelta)
          },
        }),
  }
}
