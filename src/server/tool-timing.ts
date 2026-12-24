export interface ToolExecutionTiming {
  phase: "start" | "end"
  callId: string
  name: string
  startedAt: string
  endedAt?: string
  durationMs?: number
  serverNow?: string
}

export interface ActiveToolExecution {
  callId: string
  name: string
  startedAt: string
  serverNow: string
}

export interface ActiveToolStream {
  index: number
  callId: string
  name: string
  args: string
  chars: number
  startedAt?: string
  done?: boolean
  serverNow?: string
}

interface ToolTimingState {
  executions: Map<string, ActiveToolExecution>
  streams: Map<string, ActiveToolStream>
}

const STATES = new WeakMap<object, ToolTimingState>()

function stateOf(ctx: object): ToolTimingState {
  const found = STATES.get(ctx)
  if (found !== undefined) return found
  const created: ToolTimingState = { executions: new Map(), streams: new Map() }
  STATES.set(ctx, created)
  return created
}

export function noteToolExecution(ctx: object, event: ToolExecutionTiming): void {
  const state = stateOf(ctx)
  const callId = String(event.callId ?? "")
  if (callId === "") return
  if (event.phase === "start") {
    state.executions.set(callId, {
      callId,
      name: String(event.name ?? ""),
      startedAt: String(event.startedAt ?? ""),
      serverNow: String(event.serverNow ?? new Date().toISOString()),
    })
    state.streams.delete(callId)
    return
  }
  state.executions.delete(callId)
}

export function noteToolStream(ctx: object, tool: Record<string, unknown>): void {
  const state = stateOf(ctx)
  const callId = typeof tool.callId === "string" ? tool.callId : ""
  const index = Number.isFinite(Number(tool.index)) ? Math.trunc(Number(tool.index)) : 0
  const key = callId !== "" ? callId : `#${index}`
  if (tool.cancelled === true) {
    state.streams.delete(key)
    return
  }
  const entry: ActiveToolStream = {
    index,
    callId,
    name: typeof tool.name === "string" ? tool.name : "",
    args: typeof tool.args === "string" ? tool.args : "",
    chars: Number.isFinite(Number(tool.chars)) ? Math.trunc(Number(tool.chars)) : 0,
    ...(typeof tool.startedAt === "string" && tool.startedAt !== "" ? { startedAt: tool.startedAt } : {}),
    ...(tool.done === true ? { done: true } : {}),
  }
  state.streams.set(key, entry)
}

export function clearToolStreams(ctx: object): void {
  stateOf(ctx).streams.clear()
}

export function toolTimingSnapshot(ctx: object): {
  now: string
  toolExecutions: ActiveToolExecution[]
  toolStreams: ActiveToolStream[]
} {
  const state = stateOf(ctx)
  const now = new Date().toISOString()
  return {
    now,
    toolExecutions: [...state.executions.values()].map((entry) => ({ ...entry, serverNow: now })),
    toolStreams: [...state.streams.values()].map((entry) => ({ ...entry, serverNow: now })),
  }
}
