import { createHash } from "node:crypto"
import { writeFileSync } from "node:fs"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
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
import { beginSlow, timed, type SlowSpan } from "../server/slow-op.ts"

export const DEFAULT_TURN_MODEL = "workbuddy/deepseek-v4.1-flash"
export const DEFAULT_LLM_MODEL = "workbuddy/hy4-preview-ioa"
export const DEFAULT_LLM_BASE_URL = "http://localhost:3425/v1"
export const DEFAULT_MAX_TOKENS = 8192

export const MODEL_INHERIT = "inherit"

export const MODEL_CHOICES = [MODEL_INHERIT, DEFAULT_TURN_MODEL, DEFAULT_LLM_MODEL] as const

export const REASONING_EFFORT_VALUES = ["off", "low", "medium", "high", "max"] as const

export const DEFAULT_REASONING_EFFORT = "max"

export const TURN_RETRY_POLICY = {
  attempts: 5,
  baseDelayMs: 500,
  maxDelayMs: 20_000,
} as const

export const MAX_RETRY_AFTER_MS = 300_000

export type LlmFailureKind = "quota" | "rate-limit"

export const QUOTA_ERROR_CODES = ["14018"] as const

export const QUOTA_BODY_MARKERS = ["insufficient_quota", "额度已用尽", "额度已耗尽", "配额已用尽", "配额已耗尽"] as const

export interface ResolveApiKeyOptions {
  env?: NodeJS.ProcessEnv
  authPath?: string
}

export function resolveApiKey(options: ResolveApiKeyOptions = {}): string | undefined {
  const env = options.env ?? process.env
  const environmentKey = env.PI_DURABLE_API_KEY
  if (environmentKey) return environmentKey

  const authPath = options.authPath ?? join(homedir(), ".pi", "agent", "auth.json")
  try {
    const auth = JSON.parse(readFileSync(authPath, "utf8")) as {
      [key: string]: unknown
    }
    const endpoint = auth["any-endpoint"]
    if (typeof endpoint !== "object" || endpoint === null) return undefined
    const access = (endpoint as Record<string, unknown>).access
    return typeof access === "string" && access.length > 0 ? access : undefined
  } catch {
    return undefined
  }
}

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

  identity?: { agent?: string; task?: string }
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

  const fetchImpl = opts.fetch ?? fetch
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
      const body = toRequestBody(model, req, policy.reasoningEffort, defaultMaxTokens)
      const payload = serializeRequest(body, trace)
      const endpoint = `${baseUrl}/chat/completions`
      let lastError: Error | undefined

      for (let attempt = 1; attempt <= policy.attempts; attempt++) {
        let response: Response | undefined
        try {
          response = await fetchImpl(endpoint, {
            method: "POST",
            headers: {
              ...identityHeaders(opts.identity, env),
              authorization: `Bearer ${apiKey}`,
              "content-type": "application/json",
            },
            body: payload,
            signal: req.signal,
          })
        } catch (error) {
          if (req.signal?.aborted) throw new Error("LLM request aborted")

          lastError = new Error(`LLM network request failed (${describeError(error)})`)
        }

        if (response !== undefined) {
          if (!response.ok) {
            const failure = await httpFailure(response, endpoint)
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
      const withUsage = (includeUsage: boolean): ChatCompletionRequestBody => ({
        ...toRequestBody(model, req, policy.reasoningEffort, defaultMaxTokens),
        stream: true,
        ...(includeUsage ? { stream_options: { include_usage: true } } : {}),
      })
      let includeUsage = streamUsage
      let payload = serializeRequest(withUsage(includeUsage), trace)
      const endpoint = `${baseUrl}/chat/completions`
      let lastError: Error | undefined

      for (let attempt = 1; attempt <= policy.attempts; attempt++) {
        if (attempt > 1) onDelta("", { reset: true })
        let response: Response | undefined
        const ttfb = beginSlow("turn.ttfb")
        try {
          response = await fetchImpl(endpoint, {
            method: "POST",
            headers: {
              ...identityHeaders(opts.identity, env),
              authorization: `Bearer ${apiKey}`,
              "content-type": "application/json",
              accept: "text/event-stream",
            },
            body: payload,
            signal: req.signal,
          })
        } catch (error) {
          if (req.signal?.aborted) throw new Error("LLM request aborted")

          lastError = new Error(`LLM network request failed (${describeError(error)})`)
        }

        if (response !== undefined) {
          if (!response.ok) {
            ttfb.end()
            const failure = await httpFailure(response, endpoint)
            if (includeUsage && streamOptionsRefused(failure) && attempt < policy.attempts) {
              includeUsage = false
              payload = serializeRequest(withUsage(false), trace)
              continue
            }
            if (!failure.retryable) throw failure
            lastError = failure
          } else {
            try {
              return await readStreamResponse(response, onDelta, trace, ttfb)
            } catch (error) {
              if (req.signal?.aborted) throw new Error("LLM request aborted")
              lastError = error instanceof Error ? error : new Error(String(error))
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
}

function toRequestBody(
  model: string,
  req: LlmCompleteRequest,
  reasoningEffort?: string,
  defaultMaxTokens: number = DEFAULT_MAX_TOKENS,
): ChatCompletionRequestBody {
  const body: ChatCompletionRequestBody = {
    model,
    messages: req.messages.map(toProviderMessage),
    max_tokens: req.maxTokens ?? defaultMaxTokens,
  }
  if (req.temperature !== undefined) body.temperature = req.temperature
  if (req.tools !== undefined) body.tools = req.tools.map(toProviderTool)
  if (reasoningEffort !== undefined) body.reasoning_effort = reasoningEffort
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
  const toolCalls = Array.isArray(message.tool_calls)
    ? message.tool_calls.map(parseToolCall)
    : []
  const thinking = typeof message.reasoning_content === "string" ? message.reasoning_content : ""
  return {
    text: completionText(message.content),
    ...(thinking !== "" ? { thinking } : {}),
    toolCalls,
    usage,
    finishReason: typeof choice.finish_reason === "string" ? choice.finish_reason : "unknown",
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

function parseToolCall(value: unknown): LlmToolCall {
  if (typeof value !== "object" || value === null) {
    return { callId: "", name: "", args: {} }
  }
  const call = value as Record<string, unknown>
  const fn = typeof call.function === "object" && call.function !== null
    ? call.function as Record<string, unknown>
    : {}
  return {
    callId: typeof call.id === "string" ? call.id : "",
    name: typeof fn.name === "string" ? fn.name : "",
    args: parseToolArguments(fn.arguments),
  }
}

function parseToolArguments(value: unknown): Record<string, unknown> {
  if (typeof value !== "string") return {}
  try {
    const parsed: unknown = JSON.parse(value)
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
  } catch {
    return {}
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

export function isRetryableStatus(status: number, kind?: LlmFailureKind): boolean {
  if (kind === "quota") return false
  return status === 408 || status === 429 || (status >= 500 && status < 600)
}

export function streamOptionsRefused(error: LlmHttpError): boolean {
  return error.status === 400 && /stream_options|include_usage/i.test(error.body)
}

function scalarField(payload: Record<string, unknown>, field: string): string | undefined {
  const value = payload[field]
  if (typeof value === "string") return value.trim() === "" ? undefined : value.trim()
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  return undefined
}

function errorPayload(body: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(body)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function errorField(payload: Record<string, unknown> | undefined, field: string): string | undefined {
  if (payload === undefined) return undefined
  const nested = isRecord(payload.error) ? payload.error : undefined
  const own = scalarField(payload, field)
  if (own !== undefined) return own
  return nested === undefined ? undefined : scalarField(nested, field)
}

export function isQuotaBody(body: string): boolean {
  if (body === "") return false
  const payload = errorPayload(body)
  if (payload === undefined) return QUOTA_BODY_MARKERS.some((marker) => body.includes(marker))
  if (errorField(payload, "type") === "insufficient_quota") return true
  const code = errorField(payload, "code")
  if (code !== undefined && (QUOTA_ERROR_CODES as readonly string[]).includes(code)) return true
  return false
}

export function failureKind(status: number, body: string): LlmFailureKind | undefined {
  if (isQuotaBody(body)) return "quota"
  return status === 429 ? "rate-limit" : undefined
}

export function parseRetryAfterMs(value: string | null | undefined): number | undefined {
  if (typeof value !== "string") return undefined
  const text = value.trim()
  if (text === "") return undefined
  const seconds = Number(text)
  if (Number.isFinite(seconds)) {
    if (seconds < 0) return undefined
    return Math.round(seconds * 1000)
  }
  const timestamp = Date.parse(text)
  if (!Number.isFinite(timestamp)) return undefined
  const waitMs = timestamp - Date.now()
  return waitMs > 0 ? waitMs : undefined
}

export const LLM_ERROR_BODY_CHARS = 300

export class LlmHttpError extends Error {
  readonly status: number
  readonly endpoint: string
  readonly body: string
  readonly retryAfterMs?: number
  readonly kind: LlmFailureKind | undefined
  readonly retryable: boolean

  constructor(
    status: number,
    endpoint: string,
    body: string,
    retryAfterMs?: number,
    kind?: LlmFailureKind,
  ) {
    super(`HTTP ${status} from ${endpoint}: ${body}`)
    this.name = "LlmHttpError"
    this.status = status
    this.endpoint = endpoint
    this.body = body
    this.retryAfterMs = retryAfterMs
    this.kind = kind ?? failureKind(status, body)
    this.retryable = isRetryableStatus(status, this.kind)
  }
}

export function clipSnippet(text: string, limit: number = LLM_ERROR_BODY_CHARS): string {
  const characters = Array.from(text)
  if (characters.length <= limit) return text
  const rest = characters.length - limit
  return `${characters.slice(0, limit).join("")}...<truncated ${rest} of ${characters.length} chars>`
}

function clipBody(text: string): string {
  const compact = text.replace(/\s+/g, " ").trim()
  if (compact === "") return "<empty body>"
  return clipSnippet(compact)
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

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function readErrorBody(response: Response): Promise<string> {
  try {
    return clipBody(await response.text())
  } catch (error) {
    return `<body unavailable: ${describeError(error)}>`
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
    return { ok: false, error: new Error(`Invalid LLM response: body read failed (${describeError(error)})`) }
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
  toolCalls: Map<number, { id: string; name: string; arguments: string }>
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
    sse.end({ chunks, sumMs, maxMs, maxGapMs })
    throw new Error(`${describeError(error)} [${partialSummary(state)}]`)
  }
  sse.end({ chunks, sumMs, maxMs, maxGapMs })
  if (state.done) {
    try {
      await reader.cancel()
    } catch {

    }
  }
  if (!state.done && state.finishReason === undefined) {
    throw new Error(`LLM stream ended before the completion finished [${partialSummary(state)}]`)
  }
  const toolCalls = [...state.toolCalls.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([, call]) => ({ callId: call.id, name: call.name, args: parseToolArguments(call.arguments) }))
  return {
    text: state.text,
    ...(state.thinking !== "" ? { thinking: state.thinking } : {}),
    toolCalls,
    usage: state.usage ?? parseUsage(undefined, trace.task),
    finishReason: state.finishReason ?? "unknown",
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
  for (const fragment of choice.delta.tool_calls) mergeToolCallFragment(fragment, state)
}

function mergeToolCallFragment(fragment: unknown, state: StreamState): void {
  if (!isRecord(fragment)) return
  const index = typeof fragment.index === "number" && Number.isFinite(fragment.index)
    ? Math.floor(fragment.index)
    : state.toolCalls.size
  const call = state.toolCalls.get(index) ?? { id: "", name: "", arguments: "" }
  const fn = isRecord(fragment.function) ? fragment.function : {}
  call.id = mergeFragment(call.id, typeof fragment.id === "string" ? fragment.id : "")
  call.name = mergeFragment(call.name, typeof fn.name === "string" ? fn.name : "")
  if (typeof fn.arguments === "string") call.arguments += fn.arguments
  state.toolCalls.set(index, call)
}

function mergeFragment(current: string, incoming: string): string {
  if (incoming === "") return current
  if (current === "") return incoming
  if (current === incoming || current.endsWith(incoming)) return current
  return current + incoming
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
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
  process.stderr.write(`ctrl: llm.retry attempt=${attempt} status=${status} waitMs=${Math.round(waitMs)} retryAfter=${retryAfter}\n`)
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
