import { createHash } from "node:crypto"
import { writeFileSync } from "node:fs"
import type {
  LlmClient,
  LlmCompleteRequest,
  LlmContentPart,
  LlmDelta,
  LlmMessage,
  LlmResponse,
  LlmToolCall,
  LlmToolSpec,
  LlmUsage,
} from "./types.ts"
import { parseStreamedToolCall, parseToolArguments } from "./tool-arguments.ts"
export { parseToolArguments } from "./tool-arguments.ts"
import { toolStreamCancel, toolStreamFinish, toolStreamFragment, type ToolCallAccumulator } from "./tool-stream.ts"
import { beginSlow, timed, type SlowSpan } from "../shared/slow-op.ts"
import { errorMessage, isRecord, oneLine } from "../shared/strings.ts"
import {
  LlmHttpError,
  clipBody,
  clipSnippet,
  errorDetail,
  parseRetryAfterMs,
  streamOptionsRefused,
} from "./llm-failures.ts"
import { promptCacheRefused, resolvePromptCache, withCacheHeaders } from "./llm-cache.ts"
import { defaultLlmFetch } from "./llm-connection.ts"
import { guardStreamFetch } from "./llm-stream-guard.ts"
export { clampPromptCacheKey, promptCacheKeyFor } from "./llm-cache.ts"
export type { LlmFailureKind } from "./llm-failures.ts"

export {
  LLM_ERROR_BODY_CHARS,
  LlmHttpError,
  QUOTA_BODY_MARKERS,
  QUOTA_ERROR_CODES,
  clipSnippet,
  failureKind,
  isQuotaBody,
  isRetryableStatus,
  parseRetryAfterMs,
  streamOptionsRefused,
} from "./llm-failures.ts"

import {
  DEFAULT_LLM_BASE_URL,
  DEFAULT_LLM_MODEL,
  DEFAULT_MAX_TOKENS,
  MAX_RETRY_AFTER_MS,
  REASONING_EFFORT_VALUES,
  TURN_RETRY_POLICY,
  resolveApiKey,
} from "../shared/llm-defaults.ts"

export {
  DEFAULT_LLM_BASE_URL,
  DEFAULT_LLM_MODEL,
  DEFAULT_MAX_TOKENS,
  DEFAULT_REASONING_EFFORT,
  DEFAULT_TURN_MODEL,
  MAX_RETRY_AFTER_MS,
  MODEL_CHOICES,
  MODEL_INHERIT,
  REASONING_EFFORT_VALUES,
  TURN_RETRY_POLICY,
  resolveApiKey,
} from "../shared/llm-defaults.ts"

export type { ResolveApiKeyOptions } from "../shared/llm-defaults.ts"

export interface ChatCompletionsClientOptions {
  baseUrl?: string
  model?: string
  apiKey?: string
  fetch?: typeof fetch
  sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>
  attempts?: number
  baseDelayMs?: number
  maxDelayMs?: number
  random?: () => number
  env?: NodeJS.ProcessEnv
  authPath?: string
  reasoningEffort?: string | (() => string | undefined)
  maxTokens?: number
  streamUsage?: boolean
  firstTokenTimeoutMs?: number
  streamIdleTimeoutMs?: number
  identity?: { agent?: string; task?: string }
  sessionId?: string
  promptCacheKey?: string
}

export const CLIENT_NAME = "ctrl"

export function clientVersion(env: NodeJS.ProcessEnv): string {
  const raw = env.CTRL_VERSION
  return raw !== undefined && raw.trim() !== "" ? raw.trim() : "0.0.1"
}

export function identityHeaders(identity: { agent?: string; task?: string } | undefined, env: NodeJS.ProcessEnv): Record<string, string> {
  const agent = identity?.agent !== undefined && identity.agent !== "" ? identity.agent : "ctrl"
  const task = identity?.task !== undefined && identity.task !== "" ? identity.task : "turn"
  return {
    "user-agent": `${CLIENT_NAME}/${clientVersion(env)} agent=${agent} task=${task}`,
    "x-ctrl-client": CLIENT_NAME,
    "x-ctrl-agent": agent,
    "x-ctrl-task": task,
  }
}

const STREAM_DONE = "[DONE]"

interface ClientTrace {
  task: string
  head: string
}

function normalizeEffort(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const effort = value.trim().toLowerCase()
  if (effort === "") return undefined
  if (!(REASONING_EFFORT_VALUES as readonly string[]).includes(effort)) {
    throw new Error(`Invalid reasoning effort "${value}": expected one of ${REASONING_EFFORT_VALUES.join(", ")}`)
  }
  return effort
}

export function createChatCompletionsClient(
  opts: ChatCompletionsClientOptions = {},
): LlmClient {
  const env = opts.env ?? process.env
  const model = opts.model ?? env.PI_DURABLE_MODEL ?? DEFAULT_LLM_MODEL
  const baseUrl = (opts.baseUrl ?? env.PI_DURABLE_BASE_URL ?? DEFAULT_LLM_BASE_URL).replace(/\/+$/, "")
  const apiKey = opts.apiKey ?? resolveApiKey({ env, authPath: opts.authPath })
  if (!apiKey) {
    throw new Error("Missing API key: set PI_DURABLE_API_KEY or configure auth.json")
  }
  const fetchImpl = guardStreamFetch(opts.fetch ?? defaultLlmFetch(baseUrl), opts)
  const attempts = normalizeAttempts(opts.attempts ?? TURN_RETRY_POLICY.attempts)
  const baseDelayMs = Math.max(0, opts.baseDelayMs ?? TURN_RETRY_POLICY.baseDelayMs)
  const maxDelayMs = Math.max(0, opts.maxDelayMs ?? TURN_RETRY_POLICY.maxDelayMs)
  const sleep = opts.sleep ?? delay
  const random = opts.random ?? Math.random
  const effortSource = opts.reasoningEffort
  const staticEffort = normalizeEffort(
    typeof effortSource === "function"
      ? env.PI_DURABLE_REASONING_EFFORT
      : (effortSource ?? env.PI_DURABLE_REASONING_EFFORT),
  )
  const currentEffort = (): string | undefined =>
    typeof effortSource === "function" ? normalizeEffort(effortSource()) : staticEffort
  const defaultMaxTokens = opts.maxTokens ?? DEFAULT_MAX_TOKENS
  const streamUsage = opts.streamUsage !== false
  const trace: ClientTrace = { task: opts.identity?.task ?? "turn", head: "" }
  return {
    model,
    async complete(req: LlmCompleteRequest): Promise<LlmResponse> {
      const policy = requestPolicy(req, currentEffort(), attempts)
      const cache = resolvePromptCache(req, opts)
      let cacheKey: string | undefined = cache.cacheKey
      let payload = serializeRequest(toRequestBody(model, req, policy.reasoningEffort, defaultMaxTokens, cacheKey), trace)
      const endpoint = `${baseUrl}/chat/completions`
      let lastError: Error | undefined
      for (let attempt = 1; attempt <= policy.attempts; attempt++) {
        let response: Response | undefined
        try {
          response = await fetchImpl(endpoint, {
            method: "POST",
            headers: withCacheHeaders({ ...identityHeaders(opts.identity, env), authorization: `Bearer ${apiKey}`, "content-type": "application/json" }, cache.sessionId),
            body: payload,
            signal: req.signal,
          })
        } catch (error) {
          if (req.signal?.aborted) throw new Error("LLM request aborted")
          lastError = new Error(`LLM network request failed (${errorDetail(error)})`)
        }
        if (response !== undefined) {
          if (!response.ok) {
            const failure = await httpFailure(response, endpoint)
            if (cacheKey !== undefined && promptCacheRefused(failure) && attempt < policy.attempts) {
              cacheKey = undefined
              payload = serializeRequest(toRequestBody(model, req, policy.reasoningEffort, defaultMaxTokens), trace)
              continue
            }
            if (!failure.retryable) throw failure
            lastError = failure
          } else {
            const read = await readResponseText(response)
            if (!read.ok) {
              lastError = read.error
            } else {
              let payload: unknown
              try {
                payload = JSON.parse(read.text)
              } catch {
                lastError = new Error(`Invalid LLM response: malformed JSON: ${clipBody(read.text)}`)
              }
              if (payload !== undefined) return parseResponse(payload, read.text, trace)
            }
          }
        }

        if (attempt < policy.attempts) {
          await waitBeforeRetry(attempt, baseDelayMs, maxDelayMs, random, sleep, lastError, req.signal)
        }
      }
      throw new Error(`LLM request failed after ${policy.attempts} attempts: ${lastError?.message ?? "unknown error"}`, {
        cause: lastError,
      })
    },
    async completeStream(req: LlmCompleteRequest, onDelta: LlmDelta): Promise<LlmResponse> {
      const policy = requestPolicy(req, currentEffort(), attempts)
      const cache = resolvePromptCache(req, opts)
      let cacheKey: string | undefined = cache.cacheKey
      const withUsage = (includeUsage: boolean): ChatCompletionRequestBody => ({
        ...toRequestBody(model, req, policy.reasoningEffort, defaultMaxTokens, cacheKey),
        stream: true,
        ...(includeUsage ? { stream_options: { include_usage: true } } : {}),
      })
      let includeUsage = streamUsage
      let payload = serializeRequest(withUsage(includeUsage), trace)
      const endpoint = `${baseUrl}/chat/completions`
      let lastError: Error | undefined
      for (let attempt = 1; attempt <= policy.attempts; attempt++) {
        if (attempt > 1) onDelta("", { reset: true, resetReason: "retry" })
        let response: Response | undefined
        const started = hrNow()
        const ttfb = beginSlow("turn.ttfb")
        try {
          response = await fetchImpl(endpoint, {
            method: "POST",
            headers: withCacheHeaders({ ...identityHeaders(opts.identity, env), authorization: `Bearer ${apiKey}`, "content-type": "application/json", accept: "text/event-stream" }, cache.sessionId),
            body: payload,
            signal: req.signal,
          })
        } catch (error) {
          if (req.signal?.aborted) throw new Error("LLM request aborted")
          lastError = new Error(`LLM network request failed (${errorDetail(error)})`)
          if (process.env.CTRL_LLM_TRACE === "1") process.stderr.write(`ctrl: llm.trace fetch.fail attempt=${attempt} bytes=${Buffer.byteLength(payload)} ms=${Math.round(hrNow() - started)} error=${clipSnippet(oneLine(errorDetail(error)), 300)}\n`)
        }
        if (response !== undefined) {
          if (!response.ok) {
            ttfb.end()
            const failure = await httpFailure(response, endpoint)
            if (cacheKey !== undefined && promptCacheRefused(failure) && attempt < policy.attempts) {
              cacheKey = undefined
              payload = serializeRequest(withUsage(includeUsage), trace)
              continue
            }
            if (includeUsage && streamOptionsRefused(failure) && attempt < policy.attempts) {
              includeUsage = false
              payload = serializeRequest(withUsage(false), trace)
              continue
            }
            if (!failure.retryable) throw failure
            lastError = failure
          } else {
            if (process.env.CTRL_LLM_TRACE === "1") process.stderr.write(`ctrl: llm.trace headers attempt=${attempt} bytes=${Buffer.byteLength(payload)} ms=${Math.round(hrNow() - started)} status=${response.status}\n`)
            try {
              return await readStreamResponse(response, onDelta, trace, ttfb)
            } catch (error) {
              if (req.signal?.aborted) throw new Error("LLM request aborted")
              lastError = error instanceof Error ? error : new Error(String(error))
              if (process.env.CTRL_LLM_TRACE === "1") process.stderr.write(`ctrl: llm.trace stream.fail attempt=${attempt} ms=${Math.round(hrNow() - started)} error=${clipSnippet(oneLine(errorDetail(lastError)), 300)}\n`)
            }
          }
        }

        if (attempt < policy.attempts) {
          await waitBeforeRetry(attempt, baseDelayMs, maxDelayMs, random, sleep, lastError, req.signal)
        }
      }
      throw new Error(`LLM request failed after ${policy.attempts} attempts: ${lastError?.message ?? "unknown error"}`, {
        cause: lastError,
      })
    },
  }
}

interface RequestPolicy {
  reasoningEffort: string | undefined
  attempts: number
}

function requestPolicy(
  req: LlmCompleteRequest,
  reasoningEffort: string | undefined,
  attempts: number,
): RequestPolicy {
  return {
    reasoningEffort: normalizeEffort(req.reasoningEffort) ?? reasoningEffort,
    attempts: req.attempts === undefined ? attempts : normalizeAttempts(req.attempts),
  }
}

interface ChatCompletionRequestBody {
  model: string
  messages: Record<string, unknown>[]
  max_tokens: number
  temperature?: number
  tools?: Record<string, unknown>[]
  reasoning_effort?: string
  stream?: boolean
  stream_options?: { include_usage: boolean }
  prompt_cache_key?: string
}

function toRequestBody(
  model: string,
  req: LlmCompleteRequest,
  reasoningEffort?: string,
  defaultMaxTokens: number = DEFAULT_MAX_TOKENS,
  promptCacheKey?: string,
): ChatCompletionRequestBody {
  const body: ChatCompletionRequestBody = {
    model,
    messages: req.messages.map(toProviderMessage),
    max_tokens: req.maxTokens ?? defaultMaxTokens,
  }
  if (req.temperature !== undefined) body.temperature = req.temperature
  if (req.tools !== undefined) body.tools = req.tools.map(toProviderTool)
  if (reasoningEffort !== undefined) body.reasoning_effort = reasoningEffort
  if (promptCacheKey !== undefined) body.prompt_cache_key = promptCacheKey
  return body
}

function toProviderMessage(message: LlmMessage): Record<string, unknown> {
  const result: Record<string, unknown> = { role: message.role, content: toProviderContent(message.content) }
  if (message.toolCallId !== undefined) result.tool_call_id = message.toolCallId
  if (message.name !== undefined) result.name = message.name
  if (message.toolCalls !== undefined) {
    result.tool_calls = message.toolCalls.map((call) => ({
      id: call.callId,
      type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.args) },
    }))
  }
  return result
}

function toProviderContent(content: string | LlmContentPart[]): string | Record<string, unknown>[] {
  if (typeof content === "string") return content
  return content.map((part) =>
    part.type === "text"
      ? { type: "text", text: part.text }
      : { type: "image_url", image_url: { url: `data:${part.mimeType};base64,${part.dataBase64}` } },
  )
}

function toProviderTool(tool: LlmToolSpec): Record<string, unknown> {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }
}

function parseResponse(payload: unknown, raw: string | undefined, trace: ClientTrace): LlmResponse {
  const context = raw === undefined ? "" : `: ${clipBody(raw)}`
  if (typeof payload !== "object" || payload === null) {
    throw new Error(`Invalid LLM response: expected an object${context}`)
  }
  const response = payload as Record<string, unknown>
  const firstChoice = Array.isArray(response.choices) ? response.choices[0] : undefined
  if (typeof firstChoice !== "object" || firstChoice === null) {
    throw new Error(`Invalid LLM response: missing choice${context}`)
  }
  const choice = firstChoice as Record<string, unknown>
  const rawMessage = choice.message
  if (typeof rawMessage !== "object" || rawMessage === null) {
    throw new Error(`Invalid LLM response: missing message${context}`)
  }
  const message = rawMessage as Record<string, unknown>
  const usage = parseUsage(response.usage, trace.task)
  const finishReason = typeof choice.finish_reason === "string" ? choice.finish_reason : "unknown"
  const toolCalls = Array.isArray(message.tool_calls)
    ? message.tool_calls.map((call) => parseToolCall(call, finishReason))
    : []
  const thinking = typeof message.reasoning_content === "string" ? message.reasoning_content : ""
  return {
    text: completionText(message.content),
    ...(thinking !== "" ? { thinking } : {}),
    toolCalls,
    usage,
    finishReason,
  }
}

function completionText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .filter((part): part is { text: string } =>
      typeof part === "object" && part !== null && (part as { type?: unknown }).type === "text" &&
      typeof (part as { text?: unknown }).text === "string",
    )
    .map((part) => part.text)
    .join("")
}

function parseToolCall(value: unknown, finishReason?: string): LlmToolCall {
  const call = isRecord(value) ? value : {}
  const fn = isRecord(call.function) ? call.function : {}
  const parsed = parseToolArguments(fn.arguments, finishReason)
  return {
    callId: typeof call.id === "string" ? call.id : "",
    name: typeof fn.name === "string" ? fn.name : "",
    args: parsed.args,
    ...(parsed.error === undefined ? {} : { argError: parsed.error }),
  }
}

function parseUsage(value: unknown, task: string): LlmUsage {
  if (typeof value !== "object" || value === null) {
    return { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
  }
  const usage = value as Record<string, unknown>
  const promptTokens = finiteNumber(usage.prompt_tokens)
  const completionTokens = finiteNumber(usage.completion_tokens)
  const details = typeof usage.prompt_tokens_details === "object" && usage.prompt_tokens_details !== null ? (usage.prompt_tokens_details as Record<string, unknown>) : {}
  const cacheRead = finiteNumber(details.cached_tokens, finiteNumber(usage.prompt_cache_hit_tokens, finiteNumber(usage.cached_tokens)))
  if (process.env.CTRL_CACHE_LOG === "1" && promptTokens > 0) {
    const pct = ((cacheRead / promptTokens) * 100).toFixed(1)
    process.stderr.write(`ctrl: llm.cache task=${task} prompt=${promptTokens} cached=${cacheRead} pct=${pct}\n`)
  }
  return {
    promptTokens,
    completionTokens,
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    totalTokens: finiteNumber(usage.total_tokens, promptTokens + completionTokens),
  }
}

function finiteNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

let dumpSeq = 0

function dumpRequest(payload: string): void {
  const dir = process.env.CTRL_LLM_DUMP
  if (dir === undefined || dir === "") return
  dumpSeq += 1
  const name = `${dir}/${String(dumpSeq).padStart(4, "0")}.json`
  try {
    writeFileSync(name, payload)
  } catch {
    return
  }
}

function serializeRequest(body: ChatCompletionRequestBody, trace: ClientTrace): string {
  let payload = ""
  const out = timed("turn.request", () => {
    payload = JSON.stringify(body)
    return payload
  }, () => ({ bytes: Buffer.byteLength(payload) }))
  dumpRequest(payload)
  const head = createHash("sha1").update(payload.slice(0, 4096)).digest("hex").slice(0, 10)
  const headChanged = head !== trace.head
  trace.head = head
  process.env.CTRL_CACHE_LOG === "1" && process.stderr.write(`ctrl: llm.head task=${trace.task} ${head}${headChanged ? " (changed)" : ""}\n`)
  return out
}

function hrNow(): number {
  return Number(process.hrtime.bigint()) / 1e6
}

async function readErrorBody(response: Response): Promise<string> {
  try {
    return clipBody(await response.text())
  } catch (error) {
    return `<body unavailable: ${errorMessage(error)}>`
  }
}

async function httpFailure(response: Response, endpoint: string): Promise<LlmHttpError> {
  const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"))
  return new LlmHttpError(response.status, endpoint, await readErrorBody(response), retryAfterMs)
}

type ResponseText = { ok: true; text: string } | { ok: false; error: Error }

async function readResponseText(response: Response): Promise<ResponseText> {
  try {
    return { ok: true, text: await response.text() }
  } catch (error) {
    return { ok: false, error: new Error(`Invalid LLM response: body read failed (${errorMessage(error)})`) }
  }
}

function partialSummary(state: StreamState): string {
  const characters = Array.from(state.text)
  const thinkingChars = Array.from(state.thinking).length
  const tail = characters.length === 0 ? "" : `: ${clipSnippet(characters.slice(-160).join(""))}`
  return `partial stream: text=${characters.length} chars, thinking=${thinkingChars} chars${tail}`
}

interface StreamState {
  text: string
  thinking: string
  toolCalls: Map<number, ToolCallAccumulator>
  usage: LlmUsage | undefined
  finishReason: string | undefined
  done: boolean
}

async function readStreamResponse(
  response: Response,
  onDelta: LlmDelta,
  trace: ClientTrace,
  ttfb?: SlowSpan,
): Promise<LlmResponse> {
  const contentType = response.headers.get("content-type") ?? ""
  if (!contentType.includes("text/event-stream")) return await readWholeResponse(response, onDelta, trace, ttfb)
  const reader = response.body?.getReader()
  if (reader === undefined) {
    ttfb?.end()
    throw new Error(`Invalid LLM response: missing stream (content-type=${contentType === "" ? "<none>" : contentType})`)
  }
  const decoder = new TextDecoder()
  const sse = beginSlow("turn.sse")
  let chunks = 0
  let sumMs = 0
  let maxMs = 0
  let maxGapMs = 0
  let waitStart = 0
  const state: StreamState = {
    text: "",
    thinking: "",
    toolCalls: new Map(),
    usage: undefined,
    finishReason: undefined,
    done: false,
  }
  let buffer = ""
  try {
    while (!state.done) {
      const chunk = await reader.read()
      if (chunk.done) break
      const arrived = hrNow()
      if (chunks > 0) maxGapMs = Math.max(maxGapMs, arrived - waitStart)
      chunks += 1
      ttfb?.end()
      const parseStart = arrived
      buffer += decoder.decode(chunk.value, { stream: true })
      let cut = buffer.indexOf("\n")
      while (cut >= 0) {
        const line = buffer.slice(0, cut)
        buffer = buffer.slice(cut + 1)
        if (readStreamLine(line, state, onDelta, trace)) break
        cut = buffer.indexOf("\n")
      }
      const parseMs = hrNow() - parseStart
      sumMs += parseMs
      maxMs = Math.max(maxMs, parseMs)
      waitStart = hrNow()
    }
    if (!state.done && buffer !== "") readStreamLine(buffer, state, onDelta, trace)
  } catch (error) {
    toolStreamCancel(onDelta, state.toolCalls)
    sse.end({ chunks, sumMs, maxMs, maxGapMs })
    throw new Error(`${errorMessage(error)} [${partialSummary(state)}]`)
  }
  sse.end({ chunks, sumMs, maxMs, maxGapMs })
  if (state.done) await reader.cancel().catch(() => undefined)
  if (!state.done && state.finishReason === undefined) {
    toolStreamCancel(onDelta, state.toolCalls)
    throw new Error(`LLM stream ended before the completion finished [${partialSummary(state)}]`)
  }
  const finishReason = state.finishReason ?? "unknown"
  const toolCalls = finalizeStreamToolCalls(state, finishReason, onDelta)
  return {
    text: state.text,
    ...(state.thinking !== "" ? { thinking: state.thinking } : {}),
    toolCalls,
    usage: state.usage ?? parseUsage(undefined, trace.task),
    finishReason,
  }
}
function finalizeStreamToolCalls(state: StreamState, finishReason: string, onDelta: LlmDelta): LlmToolCall[] {
  try {
    const toolCalls = [...state.toolCalls.entries()]
      .sort((left, right) => left[0] - right[0])
      .map(([, call]) => parseStreamedToolCall(call, finishReason))
    toolStreamFinish(onDelta, state.toolCalls)
    return toolCalls
  } catch (error) {
    toolStreamCancel(onDelta, state.toolCalls)
    throw error
  }
}

async function readWholeResponse(
  response: Response,
  onDelta: LlmDelta,
  trace: ClientTrace,
  ttfb?: SlowSpan,
): Promise<LlmResponse> {
  const read = await readResponseText(response)
  ttfb?.end()
  if (!read.ok) throw read.error
  let payload: unknown
  try {
    payload = JSON.parse(read.text)
  } catch {
    throw new Error(`Invalid LLM response: malformed JSON: ${clipBody(read.text)}`)
  }
  const parsed = parseResponse(payload, read.text, trace)
  if (parsed.thinking !== undefined && parsed.thinking !== "") onDelta(parsed.thinking, { kind: "thinking" })
  if (parsed.text !== "") onDelta(parsed.text)
  return parsed
}

function readStreamLine(raw: string, state: StreamState, onDelta: LlmDelta, trace: ClientTrace): boolean {
  const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw
  if (line === "" || line.startsWith(":")) return false
  if (!line.startsWith("data:")) return false
  const data = line.slice(5).trim()
  if (data === "") return false
  if (data === STREAM_DONE) {
    state.done = true
    return true
  }
  let payload: unknown
  try {
    payload = JSON.parse(data)
  } catch {
    throw new Error(`Invalid LLM response: malformed JSON in stream chunk: ${clipBody(data)}`)
  }
  applyStreamChunk(payload, state, onDelta, data, trace)
  return false
}

function applyStreamChunk(
  payload: unknown,
  state: StreamState,
  onDelta: LlmDelta,
  raw: string,
  trace: ClientTrace,
): void {
  if (!isRecord(payload)) throw new Error(`Invalid LLM response: malformed chunk: ${clipBody(raw)}`)
  if (isRecord(payload.usage)) state.usage = parseUsage(payload.usage, trace.task)
  const choice = Array.isArray(payload.choices) ? payload.choices[0] : undefined
  if (!isRecord(choice)) return
  if (typeof choice.finish_reason === "string" && choice.finish_reason !== "") {
    state.finishReason = choice.finish_reason
  }
  if (!isRecord(choice.delta)) return
  const reasoning = choice.delta.reasoning_content
  if (typeof reasoning === "string" && reasoning !== "") {
    state.thinking += reasoning
    onDelta(reasoning, { kind: "thinking" })
  }
  const content = choice.delta.content
  if (typeof content === "string" && content !== "") {
    state.text += content
    onDelta(content)
  }
  if (!Array.isArray(choice.delta.tool_calls)) return
  for (const fragment of choice.delta.tool_calls) mergeToolCallFragment(fragment, state, onDelta)
}

function mergeToolCallFragment(fragment: unknown, state: StreamState, onDelta: LlmDelta): void {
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
}

function mergeFragment(current: string, incoming: string): string {
  if (incoming === "") return current
  if (current === "") return incoming
  if (current === incoming || current.endsWith(incoming)) return current
  return current + incoming
}

function retryAfterDelay(error: Error | undefined): number | undefined {
  if (!(error instanceof LlmHttpError)) return undefined
  const value = error.retryAfterMs
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined
  return value
}

export async function waitBeforeRetry(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  random: () => number,
  sleep: (milliseconds: number, signal?: AbortSignal) => Promise<void>,
  lastError?: Error,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted === true) throw new Error("LLM request aborted")
  const retryAfterMs = retryAfterDelay(lastError)
  const randomValue = Math.min(1, Math.max(0, random()))
  const backoff = Math.min(baseDelayMs * 2 ** (attempt - 1) * (0.5 + randomValue), maxDelayMs)
  const waitMs =
    retryAfterMs === undefined ? backoff : Math.min(Math.max(retryAfterMs, backoff), MAX_RETRY_AFTER_MS)
  const status = lastError instanceof LlmHttpError ? String(lastError.status) : "network"
  const retryAfter = retryAfterMs === undefined ? "no" : String(Math.round(retryAfterMs))
  const detail = lastError === undefined ? "" : ` error=${JSON.stringify(clipSnippet(oneLine(errorDetail(lastError)), 300))}`
  process.stderr.write(`ctrl: llm.retry attempt=${attempt} status=${status} waitMs=${Math.round(waitMs)} retryAfter=${retryAfter}${detail}\n`)
  await sleepWithin(sleep, waitMs, signal)
}

async function sleepWithin(
  sleep: (milliseconds: number, signal?: AbortSignal) => Promise<void>,
  milliseconds: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal === undefined) {
    await sleep(milliseconds)
    return
  }
  let listener: (() => void) | undefined
  const aborted = new Promise<never>((_, reject) => {
    listener = () => reject(new Error("LLM request aborted"))
    signal.addEventListener("abort", listener, { once: true })
  })
  try {
    await Promise.race([sleep(milliseconds, signal), aborted])
  } finally {
    if (listener !== undefined) signal.removeEventListener("abort", listener)
  }
}

function normalizeAttempts(value: number): number {
  return Number.isFinite(value) ? Math.max(1, Math.floor(value)) : 3
}

async function delay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) {
    await new Promise<void>((resolve) => setTimeout(resolve, milliseconds))
    return
  }
  if (signal.aborted) throw new Error("LLM request aborted")
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error("LLM request aborted"))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, milliseconds)
    signal.addEventListener("abort", onAbort, { once: true })
  })
}
