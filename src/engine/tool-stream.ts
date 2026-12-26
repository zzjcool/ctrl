import { isRecord } from "../shared/strings.ts"
import type { LlmDelta, LlmReadyToolCall, LlmToolCallStart, LlmToolStream } from "./types.ts"

export interface ToolCallAccumulator {
  id: string
  name: string
  arguments: string
  startedAt?: string
  emitted?: boolean
  emittedAt?: number
  emittedChars?: number
  startedNotified?: boolean
  ready?: boolean
}

export interface ToolCallListeners {
  onToolCallStart?: (call: LlmToolCallStart) => void
  onToolCallReady?: (call: LlmReadyToolCall) => void
}

export interface ToolCallMapState {
  toolCalls: Map<number, ToolCallAccumulator>
}

const TOOL_ARGS_TAIL_CHARS = 480
const TOOL_STREAM_INTERVAL_MS = 100
const TOOL_STREAM_GROWTH_CHARS = 64

function tailToolArgs(args: string): string {
  if (args.length <= TOOL_ARGS_TAIL_CHARS) return args
  return `...${args.slice(-TOOL_ARGS_TAIL_CHARS)}`
}

function toolPayload(
  index: number,
  call: ToolCallAccumulator,
  state?: "done" | "cancelled",
): LlmToolStream {
  return {
    index,
    callId: call.id,
    name: call.name,
    args: tailToolArgs(call.arguments),
    chars: call.arguments.length,
    ...(call.startedAt === undefined ? {} : { startedAt: call.startedAt }),
    ...(state === "done" ? { done: true } : {}),
    ...(state === "cancelled" ? { cancelled: true } : {}),
  }
}

export function toolStreamFragment(
  onDelta: LlmDelta,
  index: number,
  call: ToolCallAccumulator,
  argsDelta: string,
  nameChanged: boolean,
): void {
  const now = Date.now()
  if (call.startedAt === undefined) call.startedAt = new Date(now).toISOString()
  const chars = call.arguments.length
  const first = call.emitted !== true
  const pending = chars - (call.emittedChars ?? 0)
  const grew = argsDelta.length > 0 && pending > 0
  const enoughChars = pending >= TOOL_STREAM_GROWTH_CHARS
  const enoughTime = now - (call.emittedAt ?? 0) >= TOOL_STREAM_INTERVAL_MS
  if (!first && !nameChanged && !(grew && (enoughChars || enoughTime))) return
  call.emitted = true
  call.emittedAt = now
  call.emittedChars = chars
  onDelta("", { kind: "tool", tool: toolPayload(index, call) })
}

export function toolStreamFinish(onDelta: LlmDelta, calls: Map<number, ToolCallAccumulator>): void {
  for (const [index, call] of calls) {
    if (call.emitted !== true) continue
    onDelta("", { kind: "tool", tool: toolPayload(index, call, "done") })
  }
}

export function toolStreamCancel(onDelta: LlmDelta, calls: Map<number, ToolCallAccumulator>): void {
  for (const [index, call] of calls) {
    if (call.emitted !== true) continue
    onDelta("", { kind: "tool", tool: toolPayload(index, call, "cancelled") })
  }
}

export function mergeToolCallFragment(
  fragment: unknown,
  state: ToolCallMapState,
  onDelta: LlmDelta,
  listeners?: ToolCallListeners,
): void {
  if (!isRecord(fragment)) return
  const index = typeof fragment.index === "number" && Number.isFinite(fragment.index)
    ? Math.floor(fragment.index)
    : state.toolCalls.size
  const call = state.toolCalls.get(index) ?? { id: "", name: "", arguments: "" }
  const oldId = call.id
  const oldName = call.name
  const fn = isRecord(fragment.function) ? fragment.function : {}
  call.id = mergeFragment(call.id, typeof fragment.id === "string" ? fragment.id : "")
  call.name = mergeFragment(call.name, typeof fn.name === "string" ? fn.name : "")
  const argsDelta = typeof fn.arguments === "string" ? fn.arguments : ""
  call.arguments += argsDelta
  state.toolCalls.set(index, call)
  const changed = call.id !== oldId || call.name !== oldName
  toolStreamFragment(onDelta, index, call, argsDelta, changed)
  if (call.startedNotified !== true || changed) {
    call.startedNotified = true
    listeners?.onToolCallStart?.({ index, callId: call.id, name: call.name })
  }
  if (call.ready !== true && call.id !== "" && call.name !== "" && call.arguments.trim() !== "") {
    const complete = completeToolArguments(call.arguments)
    if (complete !== undefined) {
      call.ready = true
      listeners?.onToolCallReady?.({ index, callId: call.id, name: call.name, args: complete })
    }
  }
}

function completeToolArguments(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim()
  if (!trimmed.startsWith("{")) return undefined
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function mergeFragment(current: string, incoming: string): string {
  if (incoming === "") return current
  if (current === "") return incoming
  if (current === incoming || current.endsWith(incoming)) return current
  return current + incoming
}
