import { registerTask } from "./task-registry.ts"
import type { LlmClient, LlmCompleteRequest, LlmDelta, LlmResponse } from "../engine/durable.ts"

export interface TurnState {
  running: boolean
  startedAt?: string
  partial?: string
  thinking?: string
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
  error?: string
  aborted: boolean
  abortReason: TurnAbortReason
  done: Promise<void>
}

export class TurnRegistry {
  private readonly entries = new Map<string, TurnEntry>()

  private settledHooks: Array<() => void> = []

  onSettled(hook: () => void): void {
    this.settledHooks.push(hook)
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
            return
          }
          if (info?.kind === "thinking") entry.thinking += text
          else entry.partial += text
        })
      } catch (error) {

        entry.error = errorMessage(error)
      } finally {
        entry.running = false
        entry.partial = ""
        entry.thinking = ""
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
        ...(entry.partial !== "" ? { partial: entry.partial } : {}),
        ...(entry.thinking !== "" ? { thinking: entry.thinking } : {}),
      }
    }
    return {
      running: false,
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
