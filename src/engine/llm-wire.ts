import { createHash } from "node:crypto"
import { writeFileSync } from "node:fs"
import type {
  LlmCompleteRequest,
  LlmContentPart,
  LlmMessage,
  LlmResponse,
  LlmToolCall,
  LlmToolSpec,
  LlmUsage,
} from "./types.ts"
import { parseToolArguments } from "./tool-arguments.ts"
import { timed } from "../shared/slow-op.ts"
import { isRecord, reasoningTextOf } from "../shared/strings.ts"
import { clipBody } from "./llm-failures.ts"
import { hasThinkingText } from "../shared/thinking-replay.ts"
import { DEFAULT_MAX_TOKENS, REASONING_EFFORT_VALUES } from "../shared/llm-defaults.ts"

export interface ClientTrace {
  task: string
  head: string
}

export function normalizeEffort(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const effort = value.trim().toLowerCase()
  if (effort === "") return undefined
  if (!(REASONING_EFFORT_VALUES as readonly string[]).includes(effort)) {
    throw new Error(`Invalid reasoning effort "${value}": expected one of ${REASONING_EFFORT_VALUES.join(", ")}`)
  }
  return effort
}

export function normalizeAttempts(value: number): number {
  return Number.isFinite(value) ? Math.max(1, Math.floor(value)) : 3
}

export interface RequestPolicy {
  reasoningEffort: string | undefined
  attempts: number
}

export function requestPolicy(
  req: LlmCompleteRequest,
  reasoningEffort: string | undefined,
  attempts: number,
): RequestPolicy {
  return {
    reasoningEffort: normalizeEffort(req.reasoningEffort) ?? reasoningEffort,
    attempts: req.attempts === undefined ? attempts : normalizeAttempts(req.attempts),
  }
}

export interface ChatCompletionRequestBody {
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

export function toRequestBody(
  model: string,
  req: LlmCompleteRequest,
  reasoningEffort?: string,
  defaultMaxTokens: number = DEFAULT_MAX_TOKENS,
  promptCacheKey?: string,
  includeThinking: boolean = true,
): ChatCompletionRequestBody {
  const body: ChatCompletionRequestBody = {
    model,
    messages: req.messages.map((message) => toProviderMessage(message, includeThinking)),
    max_tokens: req.maxTokens ?? defaultMaxTokens,
  }
  if (req.temperature !== undefined) body.temperature = req.temperature
  if (req.tools !== undefined) body.tools = req.tools.map(toProviderTool)
  if (reasoningEffort !== undefined) body.reasoning_effort = reasoningEffort
  if (promptCacheKey !== undefined) body.prompt_cache_key = promptCacheKey
  return body
}

function toProviderMessage(message: LlmMessage, includeThinking: boolean): Record<string, unknown> {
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
  if (includeThinking && message.role === "assistant" && hasThinkingText(message.thinking)) {
    result.reasoning_content = message.thinking
  }
  return result
}

export function messagesHaveThinking(messages: readonly LlmMessage[]): boolean {
  return messages.some((message) => message.role === "assistant" && hasThinkingText(message.thinking))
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

export function parseResponse(payload: unknown, raw: string | undefined, trace: ClientTrace): LlmResponse {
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
  const thinking = reasoningTextOf(message)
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

export function parseUsage(value: unknown, task: string): LlmUsage {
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

export function serializeRequest(body: ChatCompletionRequestBody, trace: ClientTrace): string {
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
