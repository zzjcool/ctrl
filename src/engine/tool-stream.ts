import type { LlmDelta, LlmToolStream } from "./types.ts"

export interface ToolCallAccumulator {
  id: string
  name: string
  arguments: string
  startedAt?: string
  emitted?: boolean
  emittedAt?: number
  emittedChars?: number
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
