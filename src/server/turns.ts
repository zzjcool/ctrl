import { registerTask } from "./task-registry.ts"
import { isTurnPhase, TURN_PHASES } from "../shared/turn-phase.ts"
import type { TurnPhase } from "../shared/turn-phase.ts"
import type { LlmClient, LlmCompleteRequest, LlmDelta, LlmResponse } from "../engine/durable.ts"
import type { TurnUsage } from "../engine/turn-usage.ts"

export { isTurnPhase, TURN_PHASES }
export type { TurnPhase }

export interface TurnState {
  running: boolean
  startedAt?: string
  partial?: string
  thinking?: string
  phase?: TurnPhase
  tool?: string
  usage?: TurnUsage
  error?: string
  aborted?: boolean
}

export type TurnRun = (signal: AbortSignal, onDelta: LlmDelta) => Promise<void>

export type TurnAbortReason = "user" | "shutdown" | "timeout"

const DEFAULT_ABORT_REASON: TurnAbortReason = "user"

interface TurnEntry {
  controller: AbortController
  startedAt: string
  running: boolean
  partial: string
  thinking: string
  phase: TurnPhase
  tool: string
  usage?: TurnUsage
  error?: string
  aborted: boolean
  abortReason: TurnAbortReason
  done: Promise<void>
}

export type DeltaSink = (sessionId: string, text: string, info?: { reset?: boolean; kind?: string }) => void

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
    const entry: TurnEntry = {
      controller,
      startedAt: new Date().toISOString(),
      running: true,
      partial: "",
      thinking: "",
      phase: "waiting",
      tool: "",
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
            this.emitDelta(sessionId, text, info)
            return
          }
          if (info?.kind === "thinking") entry.thinking += text
          else entry.partial += text
          this.emitDelta(sessionId, text, info)
        })
      } catch (error) {

        entry.error = errorMessage(error)
      } finally {
        entry.phase = "done"
        entry.tool = ""
        entry.running = false
        entry.partial = ""
        entry.thinking = ""
        entry.usage = undefined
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

  private emitDelta(sessionId: string, text: string, info?: { reset?: boolean; kind?: string }): void {
    const sink = this.deltaSink
    if (sink === undefined) return
    try {
      sink(sessionId, text, info)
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
    return true
  }

  setUsage(sessionId: string, usage: TurnUsage): boolean {
    const entry = this.entries.get(sessionId)
    if (entry === undefined || !entry.running) return false
    if (!Number.isFinite(usage.outputTokens) || !Number.isFinite(usage.generatingMs) || usage.generatingMs <= 0) {
      return false
    }
    const live = usage.live === true
    entry.usage = {
      outputTokens: Math.max(0, Math.round(usage.outputTokens)),
      generatingMs: Math.round(usage.generatingMs),
      steps: Math.max(live ? 0 : 1, Math.round(usage.steps)),
      ...(live ? { live: true } : {}),
    }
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
    const entry = this.entries.get(sessionId)
    if (!entry) return { running: false }
    if (entry.running) {
      return {
        running: true,
        startedAt: entry.startedAt,
        phase: entry.phase,
        ...(entry.tool !== "" ? { tool: entry.tool } : {}),
        ...(entry.partial !== "" ? { partial: entry.partial } : {}),
        ...(entry.thinking !== "" ? { thinking: entry.thinking } : {}),
        ...(entry.usage !== undefined ? { usage: entry.usage } : {}),
      }
    }
    return {
      running: false,
      phase: entry.phase,
      ...(entry.error !== undefined ? { error: entry.error } : {}),
      ...(entry.aborted ? { aborted: true } : {}),
    }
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
