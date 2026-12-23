import { join } from "node:path"
import type {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  Model,
  SimpleStreamOptions,
  TranscriptContext,
} from "@earendil-works/pi-ai"
import { streamSimple as openaiResponsesStreamSimple } from "@earendil-works/pi-ai/api/openai-responses"
import { logLlmHttpEvent } from "../memory/llm-http.ts"
import { readJsonRecordFile } from "../shared/ctrl-pi.ts"
import { thinkingReplayEnabled } from "../shared/thinking-replay.ts"

const RESPONSES_CHAIN_ENV = "CTRL_RESPONSES_CHAIN"

const RESPONSES_CHAIN_ENTRY_LIMIT = 128

interface ResponsesChainIdentity {
  agent?: string
  task?: string
}

interface ResponsesChainDeps {
  agentDir?: string
  identity?: ResponsesChainIdentity
  env?: NodeJS.ProcessEnv
  memoryDbPath?: string
  chainEnabled?: () => boolean
  now?: () => number
}

interface ChainEntry {
  responseId: string
  sentInput: unknown[]
  outputItems: unknown[]
  shapeKey: string
  updatedAt: number
}

interface ChainState {
  chains: Map<string, ChainEntry>
  busy: Set<string>
  agentDir?: string
  identity?: ResponsesChainIdentity
  env: NodeJS.ProcessEnv
  memoryDbPath?: string
  chainEnabled?: () => boolean
  now: () => number
}

interface CallState {
  state: ChainState
  model: Model<Api>
  options?: SimpleStreamOptions
  chainActive: boolean
  chainKey?: string
  busyAcquired: boolean
  attempt: number
  paramsRef?: Record<string, unknown>
  fullInput?: unknown[]
  shapeKey: string
  usedIncremental: boolean
  responseId?: string
  outputItems?: unknown[]
  capturedItems: Map<number, unknown>
  finalized: boolean
}

const OFF_VALUES = new Set(["0", "off", "false", "no", "disabled", "disable"])

function thinkingReplaySettingOf(agentDir: string | undefined): unknown {
  if (agentDir === undefined || agentDir === "") return undefined
  const settings = readJsonRecordFile(join(agentDir, "settings.json"))
  return settings?.thinkingReplay
}

export function responsesChainEnabled(agentDir: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[RESPONSES_CHAIN_ENV]?.trim().toLowerCase()
  if (raw !== undefined && raw !== "") return !OFF_VALUES.has(raw)
  if (agentDir !== undefined && agentDir !== "") {
    const settings = readJsonRecordFile(join(agentDir, "settings.json"))
    const value = settings?.responsesChain
    if (value === false) return false
    if (typeof value === "string" && OFF_VALUES.has(value.trim().toLowerCase())) return false
  }
  return true
}

export function createResponsesStreamSimple(
  deps: ResponsesChainDeps = {},
): (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => AssistantMessageEventStream {
  const state: ChainState = {
    chains: new Map(),
    busy: new Set(),
    env: deps.env ?? process.env,
    now: deps.now ?? (() => Date.now()),
  }
  if (deps.agentDir !== undefined) state.agentDir = deps.agentDir
  if (deps.identity !== undefined) state.identity = deps.identity
  if (deps.memoryDbPath !== undefined) state.memoryDbPath = deps.memoryDbPath
  if (deps.chainEnabled !== undefined) state.chainEnabled = deps.chainEnabled
  return (model, context, options) => startResponsesCall(state, model, context, options)
}

function startResponsesCall(
  state: ChainState,
  model: Model<Api>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
): AssistantMessageEventStream {
  if (model.api !== "openai-responses") {
    throw new Error(`responses chain wrapper cannot stream api: ${model.api}`)
  }
  const enabled = state.chainEnabled?.() ?? responsesChainEnabled(state.agentDir, state.env)
  const replayThinking = thinkingReplayEnabled(thinkingReplaySettingOf(state.agentDir), state.env)
  const sessionId = typeof options?.sessionId === "string" ? options.sessionId.trim() : ""
  const keyBase = sessionId !== "" ? `${model.provider}\u0000${model.baseUrl}\u0000${sessionId}` : undefined
  let chainActive =
    enabled &&
    replayThinking &&
    keyBase !== undefined &&
    options?.disableContinuation !== true &&
    options?.cacheRetention !== "none"
  const chainKey = chainActive ? keyBase : undefined
  let busyAcquired = false
  if (chainActive && chainKey !== undefined) {
    if (state.busy.has(chainKey)) {
      chainActive = false
    } else {
      state.busy.add(chainKey)
      busyAcquired = true
    }
  }
  const call: CallState = {
    state,
    model,
    options,
    chainActive,
    ...(chainKey === undefined ? {} : { chainKey }),
    busyAcquired,
    attempt: 0,
    shapeKey: "",
    usedIncremental: false,
    capturedItems: new Map(),
    finalized: false,
  }
  const wrappedOptions: SimpleStreamOptions = {
    ...options,
    fetch: makeWrappedFetch(call),
    onPayload: makeOnPayload(call),
    onResponse: makeOnResponse(call),
    onProviderStreamEvent: makeOnStreamEvent(call),
  }
  const stream = openaiResponsesStreamSimple(model as Model<"openai-responses">, context, wrappedOptions)
  void stream.result().then(
    (message) => finalizeCall(call, message),
    () => finalizeCall(call, undefined),
  )
  return stream
}

function recordHttp(
  call: CallState,
  record: { status: number; attempt: number; retries: number; durationMs: number; errorCode?: string },
): void {
  const dbPath = memoryDbPathOf(call.state)
  if (dbPath === undefined) return
  logLlmHttpEvent(dbPath, {
    kind: call.state.identity?.task ?? call.state.identity?.agent,
    provider: call.model.provider,
    model: call.model.id,
    status: record.status,
    attempt: record.attempt,
    retries: record.retries,
    durationMs: record.durationMs,
    ...(record.errorCode === undefined ? {} : { errorCode: record.errorCode }),
  })
}


function memoryDbPathOf(state: ChainState): string | undefined {
  const explicit = state.memoryDbPath?.trim()
  if (explicit !== undefined && explicit !== "") return explicit
  const fromEnv = state.env.CTRL_MEMORY_DB?.trim()
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv
  const sessionFile = state.env.PI_SESSION_FILE?.trim()
  if (sessionFile === undefined || sessionFile === "") return undefined
  const match = /^(.*[\\/]agents[\\/][^\\/]+)[\\/]/u.exec(sessionFile)
  return match === null ? undefined : join(match[1] ?? "", "memory.db")
}

function makeWrappedFetch(call: CallState): typeof fetch {
  const originalFetch = call.options?.fetch
  return async (input, init) => {
    call.attempt += 1
    const currentAttempt = call.attempt
    const startedAt = call.state.now()
    const fetchImpl: typeof fetch =
      originalFetch ?? ((request, requestInit) => globalThis.fetch(request, requestInit))
    let response: Response
    try {
      response = await fetchImpl(input, init)
    } catch (error) {
      const aborted = error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")
      recordHttp(call, {
        status: 0,
        attempt: currentAttempt,
        retries: currentAttempt - 1,
        durationMs: Math.max(0, call.state.now() - startedAt),
        errorCode: aborted ? "aborted" : "network",
      })
      throw error
    }
    let errorCode: string | undefined
    let headerRetry = 0
    if (!response.ok) {
      try {
        errorCode = extractErrorCode(await response.clone().text())
      } catch {

      }
      errorCode = errorCode ?? headerErrorCode(response.headers)
      headerRetry = headerRetryCount(response.headers) ?? 0
    }
    recordHttp(call, {
      status: response.status,
      attempt: currentAttempt,
      retries: Math.max(currentAttempt - 1, headerRetry),
      durationMs: Math.max(0, call.state.now() - startedAt),
      ...(errorCode === undefined ? {} : { errorCode }),
    })
    return response
  }
}

function makeOnPayload(call: CallState): NonNullable<SimpleStreamOptions["onPayload"]> {
  const original = call.options?.onPayload
  return async (payload, payloadModel) => {
    let current = payload
    if (original !== undefined) {
      const next = await original(payload, payloadModel)
      if (next !== undefined) current = next
    }
    if (!isRecord(current)) return current
    const params = current
    const input = Array.isArray(params.input) ? params.input : []
    call.paramsRef = params
    call.fullInput = input
    call.shapeKey = shapeKeyOf(params)
    if (!call.chainActive || call.chainKey === undefined) return current
    const existing = call.state.chains.get(call.chainKey)
    if (existing !== undefined && existing.shapeKey === call.shapeKey) {
      const delta = incrementalInputOf(existing, input)
      if (delta !== undefined) {
        params.store = true
        params.previous_response_id = existing.responseId
        params.input = delta
        call.usedIncremental = true
        return current
      }
    }
    delete params.previous_response_id
    params.store = true
    call.usedIncremental = false
    return current
  }
}

function makeOnResponse(call: CallState): NonNullable<SimpleStreamOptions["onResponse"]> {
  const original = call.options?.onResponse
  return async (response, responseModel) => {
    if (response.status < 200 || response.status >= 300) {
      if (call.chainActive && call.chainKey !== undefined) call.state.chains.delete(call.chainKey)
      if (call.usedIncremental && call.paramsRef !== undefined && call.fullInput !== undefined) {
        delete call.paramsRef.previous_response_id
        call.paramsRef.input = call.fullInput
        call.paramsRef.store = true
        call.usedIncremental = false
      }
    }
    if (original !== undefined) await original(response, responseModel)
  }
}

function makeOnStreamEvent(call: CallState): NonNullable<SimpleStreamOptions["onProviderStreamEvent"]> {
  const original = call.options?.onProviderStreamEvent
  return async (data, eventModel) => {
    if (isRecord(data)) {
      if (data.type === "response.created" && isRecord(data.response) && typeof data.response.id === "string") {
        call.responseId = data.response.id
      }
      if (data.type === "response.output_item.done" && isRecord(data.item) && typeof data.output_index === "number") {
        call.capturedItems.set(data.output_index, data.item)
      }
      if (data.type === "response.completed" || data.type === "response.incomplete") {
        const response = data.response
        if (isRecord(response)) {
          if (typeof response.id === "string" && response.id !== "") call.responseId = response.id
          if (Array.isArray(response.output)) call.outputItems = response.output
        }
      }
    }
    if (original !== undefined) await original(data, eventModel)
  }
}

function finalizeCall(call: CallState, message: AssistantMessage | undefined): void {
  if (call.finalized) return
  call.finalized = true
  if (call.busyAcquired && call.chainKey !== undefined) call.state.busy.delete(call.chainKey)
  if (!call.chainActive || call.chainKey === undefined) return
  if (
    message === undefined ||
    (message.stopReason !== "stop" && message.stopReason !== "toolUse") ||
    call.responseId === undefined ||
    call.responseId === "" ||
    call.fullInput === undefined ||
    call.fullInput.length === 0
  ) {
    call.state.chains.delete(call.chainKey)
    return
  }
  const items =
    call.outputItems ??
    (call.capturedItems.size > 0
      ? [...call.capturedItems.entries()].sort((a, b) => a[0] - b[0]).map((entry) => entry[1])
      : outputItemsFromMessage(message))
  setChain(call.state, call.chainKey, {
    responseId: call.responseId,
    sentInput: call.fullInput,
    outputItems: items,
    shapeKey: call.shapeKey,
    updatedAt: call.state.now(),
  })
}

function setChain(state: ChainState, key: string, entry: ChainEntry): void {
  state.chains.delete(key)
  state.chains.set(key, entry)
  if (state.chains.size <= RESPONSES_CHAIN_ENTRY_LIMIT) return
  const oldest = state.chains.keys().next().value
  if (oldest !== undefined) state.chains.delete(oldest)
}

function incrementalInputOf(entry: ChainEntry, fullInput: unknown[]): unknown[] | undefined {
  if (fullInput.length < entry.sentInput.length) return undefined
  for (let index = 0; index < entry.sentInput.length; index += 1) {
    if (JSON.stringify(entry.sentInput[index]) !== JSON.stringify(fullInput[index])) return undefined
  }
  const remainder = fullInput.slice(entry.sentInput.length)
  let outputIndex = 0
  let remainderIndex = 0
  while (remainderIndex < remainder.length && outputIndex < entry.outputItems.length) {
    const remainderId = itemIdentity(remainder[remainderIndex])
    const outputId = itemIdentity(entry.outputItems[outputIndex])
    if (remainderId !== undefined && remainderId === outputId) {
      remainderIndex += 1
      outputIndex += 1
    } else {
      outputIndex += 1
    }
  }
  if (remainderIndex < remainder.length && isAssistantOutputItem(remainder[remainderIndex])) return undefined
  const delta = remainder.slice(remainderIndex)
  return delta.length > 0 ? delta : undefined
}

function shapeKeyOf(params: Record<string, unknown>): string {
  const ignored = new Set([
    "input",
    "store",
    "previous_response_id",
    "stream",
    "max_output_tokens",
    "prompt_cache_key",
    "prompt_cache_retention",
    "prompt_cache_options",
  ])
  const picked: Record<string, unknown> = {}
  for (const key of Object.keys(params)) {
    if (ignored.has(key)) continue
    picked[key] = params[key]
  }
  return canonical(picked)
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(",")}]`
  const record = value as Record<string, unknown>
  const parts: string[] = []
  for (const key of Object.keys(record).sort()) {
    if (record[key] === undefined) continue
    parts.push(`${JSON.stringify(key)}:${canonical(record[key])}`)
  }
  return `{${parts.join(",")}}`
}

function itemIdentity(item: unknown): string | undefined {
  if (!isRecord(item)) return undefined
  const type = typeof item.type === "string" ? item.type : undefined
  const id = typeof item.id === "string" && item.id !== "" ? item.id : undefined
  if (type !== undefined && id !== undefined) return `${type}:${id}`
  const callId = typeof item.call_id === "string" && item.call_id !== "" ? item.call_id : undefined
  if (type !== undefined && callId !== undefined) return `${type}:call:${callId}`
  return undefined
}

function isAssistantOutputItem(item: unknown): boolean {
  if (!isRecord(item) || typeof item.type !== "string") return false
  return item.type === "reasoning" || item.type === "message" || item.type === "function_call" || item.type === "custom_tool_call"
}

function outputItemsFromMessage(message: AssistantMessage): unknown[] {
  const items: unknown[] = []
  let textIndex = 0
  for (const block of message.content) {
    if (block.type === "thinking" && typeof block.thinkingSignature === "string" && block.thinkingSignature !== "") {
      try {
        const parsed: unknown = JSON.parse(block.thinkingSignature)
        if (isRecord(parsed)) items.push(parsed)
      } catch {

      }
      continue
    }
    if (block.type === "text") {
      const signature = parseTextSignature(block.textSignature)
      const id = signature?.id ?? `msg_pi_${textIndex}`
      items.push({
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: block.text, annotations: [] }],
        status: "completed",
        id,
        ...(signature?.phase === undefined ? {} : { phase: signature.phase }),
      })
      textIndex += 1
      continue
    }
    if (block.type === "toolCall") {
      const parts = block.id.split("|")
      const callId = parts[0] ?? block.id
      const itemId = parts[1]
      const custom = itemId?.startsWith("ctc_") === true
      items.push(
        custom
          ? {
              type: "custom_tool_call",
              id: itemId,
              call_id: callId,
              name: block.name,
              input: JSON.stringify(block.arguments),
              status: "completed",
            }
          : {
              type: "function_call",
              id: itemId,
              call_id: callId,
              name: block.name,
              arguments: JSON.stringify(block.arguments),
              status: "completed",
            },
      )
    }
  }
  return items
}

function parseTextSignature(signature: string | undefined): { id?: string; phase?: "commentary" | "final_answer" } | undefined {
  if (signature === undefined || signature === "") return undefined
  if (signature.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(signature)
      if (isRecord(parsed) && typeof parsed.id === "string") {
        const phase =
          parsed.phase === "commentary" || parsed.phase === "final_answer" ? parsed.phase : undefined
        return { id: parsed.id, ...(phase === undefined ? {} : { phase }) }
      }
    } catch {

    }
  }
  return { id: signature }
}

function extractErrorCode(body: string): string | undefined {
  const text = body.trim()
  if (text === "") return undefined
  try {
    const parsed: unknown = JSON.parse(text)
    if (isRecord(parsed)) {
      const error = isRecord(parsed.error) ? parsed.error : undefined
      const candidates = [error?.code, error?.type, parsed.code, parsed.error_code]
      for (const candidate of candidates) {
        if (typeof candidate === "string" && candidate.trim() !== "") return candidate.trim().slice(0, 64)
        if (typeof candidate === "number" && Number.isFinite(candidate)) return String(candidate)
      }
    }
  } catch {

  }
  const match = /"code"\s*:\s*"?([A-Za-z0-9_.:-]{1,64})"?/u.exec(text)
  return match?.[1]?.slice(0, 64)
}

function headerErrorCode(headers: Headers): string | undefined {
  for (const name of ["x-error-code", "x-upstream-error-code", "x-magpie-error-code"]) {
    const value = headers.get(name)
    if (value !== null && value.trim() !== "") return value.trim().slice(0, 64)
  }
  return undefined
}

function headerRetryCount(headers: Headers): number | undefined {
  for (const name of ["x-retry-count", "retry-count", "x-attempts", "x-attempt", "x-upstream-attempts"]) {
    const value = headers.get(name)
    if (value === null) continue
    const parsed = Number.parseInt(value, 10)
    if (!Number.isFinite(parsed) || parsed < 0) continue
    return name.includes("attempt") ? Math.max(0, parsed - 1) : parsed
  }
  return undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
