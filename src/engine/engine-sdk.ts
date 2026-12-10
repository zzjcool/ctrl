import { runAgent } from "./sdk-agent.ts"
import type { AgentRunResult, DurableAgentRunOptions } from "./sdk-agent.ts"
import type {
  EngineContextInfo,
  EngineDelta,
  EnginePort,
  EngineTurnHandle,
  EngineTurnRequest,
  EngineUsage,
} from "./port.ts"

export const ENGINE_DELTA_BUFFER = 4096

export interface SdkEngineDeps {
  runAgent?: (options: DurableAgentRunOptions) => Promise<AgentRunResult>
}

interface TurnState {
  request: EngineTurnRequest
  controller: AbortController
  queue: DeltaQueue
  result: AgentRunResult | undefined
}

interface DeltaQueue {
  stream: AsyncIterable<EngineDelta>
  push(delta: EngineDelta): void
  close(): void
  fail(error: unknown): void
}

export function createSdkEngine(deps: SdkEngineDeps = {}): EnginePort {
  const run = deps.runAgent ?? runAgent
  const turns = new WeakMap<EngineTurnHandle, TurnState>()

  const stateOf = (handle: EngineTurnHandle): TurnState => {
    const state = turns.get(handle)
    if (state === undefined) throw new Error("engine: the handle was not opened by this port")
    return state
  }

  const open = (request: EngineTurnRequest): EngineTurnHandle => {
    const controller = new AbortController()
    const queue = createDeltaQueue(ENGINE_DELTA_BUFFER)
    follow(request.signal, controller)
    const forwarded: EngineTurnRequest = {
      ...request,
      signal: controller.signal,
      onDelta: (text, info) => {
        queue.push(deltaOf(text, info))
        request.onDelta?.(text, info)
      },
    }
    const handle: EngineTurnHandle = {
      sessionId: request.sessionId ?? request.sink.sessionId,
      sink: request.sink,
      request: forwarded,
      signal: controller.signal,
      stream: queue.stream,
    }
    turns.set(handle, { request: forwarded, controller, queue, result: undefined })
    return handle
  }

  const submit = async (handle: EngineTurnHandle): Promise<AgentRunResult> => {
    const state = stateOf(handle)
    if (state.result !== undefined) return state.result
    try {
      const result = await run(runOptionsOf(state.request, handle.sessionId))
      state.result = result
      state.queue.close()
      return result
    } catch (error) {
      state.queue.fail(error)
      throw error
    }
  }

  const abort = (handle: EngineTurnHandle, reason?: string): void => {
    stateOf(handle).controller.abort(reason)
  }

  const usage = (handle: EngineTurnHandle): EngineUsage => usageOf(stateOf(handle).result)

  const context = (handle: EngineTurnHandle): EngineContextInfo => contextOf(handle, stateOf(handle))

  return {
    open,
    submit,
    stream: (handle) => handle.stream,
    abort,
    usage,
    context,
  }
}

function follow(signal: AbortSignal | undefined, controller: AbortController): void {
  if (signal === undefined) return
  if (signal.aborted) {
    controller.abort()
    return
  }
  signal.addEventListener("abort", () => controller.abort(), { once: true })
}

function deltaOf(text: string, info: { reset?: boolean; kind?: "text" | "thinking" } | undefined): EngineDelta {
  return {
    text,
    kind: info?.kind === "thinking" ? "thinking" : "text",
    reset: info?.reset === true,
  }
}

function runOptionsOf(request: EngineTurnRequest, sessionId: string): DurableAgentRunOptions {
  return {
    sessionId,
    input: request.input,
    llm: request.llm,
    tools: request.tools,
    session: request.sink,
    cwd: request.cwd,
    allowBash: request.allowBash,
    memory: request.memory,
    systemPrompt: request.systemPrompt,
    promptTail: request.promptTail,
    promptTailFocusIds: request.promptTailFocusIds,
    agentDir: request.agentDir,
    signal: request.signal,
    onDelta: request.onDelta,
    onProgress: request.onProgress,
    onPhase: request.onPhase,
    onTurnUsage: request.onTurnUsage,
    onLogAppend: request.onLogAppend,
    onCompaction: request.onCompaction,
  }
}

function usageOf(result: AgentRunResult | undefined): EngineUsage {
  const usage = result?.usage
  if (usage === undefined) return { promptTokens: 0, completionTokens: 0, totalTokens: 0, cacheReadTokens: 0 }
  return {
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    totalTokens: usage.totalTokens,
    cacheReadTokens: usage.cacheReadTokens ?? 0,
  }
}

function contextOf(handle: EngineTurnHandle, state: TurnState): EngineContextInfo {
  const events = handle.sink.events()
  const last = events.length === 0 ? undefined : events[events.length - 1]
  return {
    sessionId: handle.sessionId,
    eventCount: events.length,
    lastSeq: last === undefined ? -1 : last.seq,
    compacted: state.result?.compacted === true,
  }
}

function createDeltaQueue(limit: number): DeltaQueue {
  const items: EngineDelta[] = []
  let closed = false
  let failure: unknown
  let wake: (() => void) | undefined

  const notify = (): void => {
    const resume = wake
    wake = undefined
    resume?.()
  }

  return {
    push: (delta) => {
      if (closed) return
      if (items.length >= limit) items.shift()
      items.push(delta)
      notify()
    },
    close: () => {
      closed = true
      notify()
    },
    fail: (error) => {
      failure = error
      closed = true
      notify()
    },
    stream: {
      [Symbol.asyncIterator]: () => ({
        next: async (): Promise<IteratorResult<EngineDelta>> => {
          while (items.length === 0) {
            if (failure !== undefined) throw failure
            if (closed) return { done: true, value: undefined }
            await new Promise<void>((resolve) => {
              wake = resolve
            })
          }
          return { done: false, value: items.shift() as EngineDelta }
        },
      }),
    },
  }
}
