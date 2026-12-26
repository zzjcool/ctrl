import type { TurnPhase } from "../../shared/turn-phase.ts"
import type { DurableAgentRunOptions } from "../agent-types.ts"
import { EMPTY_RESPONSE_NOTE } from "../agent-types.ts"
import type { createTurnMeter } from "../turn-usage.ts"
import type { CtrlModelHooks } from "./model.ts"
import type { EagerToolRuntime } from "./eager-tools.ts"
import type { LlmUsage } from "../agent-types.ts"

interface PhaseTarget {
  onPhase?: (phase: TurnPhase, tool?: string) => void
  onDetail?: (detail: string) => void
}

export interface PhaseGate {
  emit(phase: TurnPhase, tool?: string): void
  toolStarted(name: string): void
  toolEnded(name: string): void
  compacting(active: boolean): void
  detail(text: string): void
}

export interface TurnCounters {
  steps: number
  emitted: boolean
}

export function phaseGateOf(target: PhaseTarget): PhaseGate {
  let last: { phase: TurnPhase; tool?: string } | undefined
  let compacting = false
  let streamingTool: string | undefined
  const activeTools: string[] = []
  const publish = (phase: TurnPhase, tool?: string): void => {
    if (compacting) return
    const normalized = phase === "tool" && typeof tool === "string" && tool !== "" ? tool : undefined
    if (last !== undefined && last.phase === phase && last.tool === normalized) return
    last = normalized === undefined ? { phase } : { phase, tool: normalized }
    target.onPhase?.(phase, normalized)
  }
  const publishTool = (): void => {
    const name = activeTools.length > 0 ? activeTools[activeTools.length - 1] : streamingTool
    publish("tool", name)
  }
  return {
    emit(phase, tool) {
      if (compacting) return
      if (phase === "tool") {
        streamingTool = typeof tool === "string" && tool !== "" ? tool : undefined
        if (activeTools.length === 0) publish("tool", streamingTool)
        return
      }
      streamingTool = undefined
      publish(phase, tool)
    },
    toolStarted(name) {
      if (name !== "") activeTools.push(name)
      publishTool()
    },
    toolEnded(name) {
      const index = activeTools.lastIndexOf(name)
      if (index >= 0) activeTools.splice(index, 1)
      if (activeTools.length > 0 || streamingTool !== undefined) publishTool()
    },
    compacting(active) {
      if (active === compacting) return
      compacting = active
      if (active) {
        target.onPhase?.("compacting")
        return
      }
      const resume = last ?? { phase: "waiting" as const }
      target.onPhase?.(resume.phase, resume.tool)
    },
    detail(text) {
      target.onDetail?.(text)
    },
  }
}

type HookOptions = Pick<DurableAgentRunOptions, "onDelta" | "onRequestStart" | "onContext" | "onTurnUsage" | "onLogAppend" | "session">

export function turnHooks(
  opts: HookOptions,
  counters: TurnCounters,
  gate: PhaseGate,
  usage: LlmUsage,
  meter: ReturnType<typeof createTurnMeter>,
): CtrlModelHooks {
  return {
    onRequestStart: () => {
      opts.onRequestStart?.(new Date().toISOString())
      gate.emit("waiting")
      if (!counters.emitted) return
      counters.emitted = false
      opts.onDelta?.("", { reset: true, resetReason: "step" })
    },
    onDelta: (text, info) => {
      if (info?.reset === true) {
        counters.emitted = false
        gate.emit("retrying")
        opts.onDelta?.(text, info)
        return
      }
      if (info?.kind === "tool") {
        const name = info.tool?.name
        gate.emit("tool", name !== undefined && name !== "" ? name : undefined)
        opts.onDelta?.(text, info)
        return
      }
      if (text === "") return
      counters.emitted = true
      gate.emit(info?.kind === "thinking" ? "thinking" : "writing")
      opts.onDelta?.(text, info)
      const reading = meter.delta(text.length)
      if (reading !== undefined) opts.onTurnUsage?.(reading)
    },
    onResponse: (response) => {
      counters.steps += 1
      addUsage(usage, response.usage)
      const promptTokens = response.usage.promptTokens
      if (Number.isFinite(promptTokens) && promptTokens > 0) opts.onContext?.(promptTokens)
      const reading = meter.finish(response.usage)
      if (reading !== undefined) opts.onTurnUsage?.(reading)
    },
    onEmptyAnswer: () => {
      opts.session.appendError({ message: EMPTY_RESPONSE_NOTE, fatal: false })
      opts.onLogAppend?.()
    },
  }
}

function addUsage(target: LlmUsage, usage: LlmUsage): void {
  target.promptTokens += usage.promptTokens
  target.completionTokens += usage.completionTokens
  target.totalTokens += usage.totalTokens
  target.cacheReadTokens = (target.cacheReadTokens ?? 0) + (usage.cacheReadTokens ?? 0)
}

export function withToolRuntime(
  hooks: CtrlModelHooks,
  runtime: () => EagerToolRuntime | undefined,
): CtrlModelHooks {
  return {
    ...hooks,
    onRequestStart: () => {
      runtime()?.beginRequest()
      hooks.onRequestStart?.()
    },
    onResponse: (response) => {
      runtime()?.reconcile(response.toolCalls, response.finishReason)
      hooks.onResponse?.(response)
    },
    onToolCallStart: (call) => runtime()?.callStarted(call),
    onToolCallReady: (call) => runtime()?.callReady(call),
    onToolCallsDiscard: (reason) => runtime()?.discard(reason),
  }
}
