import { createAssistantMessageEventStream, createModels, createProvider } from "@earendil-works/pi-ai"
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript"
import type {
  AssistantMessage,
  AssistantMessageEventStream,
  Message,
  Models,
  Model,
  TranscriptContext,
} from "@earendil-works/pi-ai"
import type { ModelRef } from "@earendil-works/pi-durable"
import {
  closeStream,
  openStream,
  pushStreamText,
  pushStreamTextEnd,
  pushStreamThinking,
  resetStream,
  sdkModel,
  sdkUsage,
  toAssistantMessage,
} from "../stream-usage.ts"
import type { LiveAnswer } from "../stream-usage.ts"
import { MAX_EMPTY_ATTEMPTS, isEmptyAnswer, toWire } from "../agent-types.ts"
import { imageOmittedPlaceholder, withoutAttachmentMarkers } from "../../shared/image-retention.ts"
import { beginSlow } from "../../shared/slow-op.ts"
import {
  VIEW_IMAGE_TOOL,
  imageMarkerPaths,
  isViewImageNote,
  receiptImagePath,
  viewImageNote,
} from "../../shared/media-markers.ts"
import type {
  LlmClient,
  LlmCompleteRequest,
  LlmDelta,
  LlmMessage,
  LlmReadyToolCall,
  LlmResponse,
  LlmToolCallStart,
  LlmToolSpec,
} from "../types.ts"

export const CTRL_MODEL_REF: ModelRef = { provider: "ctrl", modelId: "ctrl" }

const ATTACHMENT_ONLY = /^(\[image:[^\[\]\r\n]+\]\s*)+$/u

const CLIENT_ATTEMPTS_PER_TRY = 3

const SUMMARY_PROMPT_PREFIX = "You are a context summarization assistant."

export interface CtrlTurnNotes {
  tail?: string
  notes?: () => readonly string[]
}

interface CtrlModelOptions {
  model: string
  contextWindow: number
  maxTokens: number
  hooks?: CtrlModelHooks
  notes?: CtrlTurnNotes
}

export interface CtrlModelHooks {
  onDelta?: LlmDelta
  onRequestStart?: () => void
  onResponse?: (response: LlmResponse) => void
  onEmptyAnswer?: () => void
  onToolCallStart?: (call: LlmToolCallStart) => void
  onToolCallReady?: (call: LlmReadyToolCall) => void
  onToolCallsDiscard?: (reason: "retry" | "error" | "cancelled") => void
}

export function createCtrlModels(llm: LlmClient, options: CtrlModelOptions): Models {
  const model: Model<string> = {
    ...sdkModel(options.model),
    contextWindow: options.contextWindow,
    maxTokens: options.maxTokens,
  }
  const models = createModels()
  models.setProvider(
    createProvider({
      id: model.provider,
      name: model.provider,
      auth: { apiKey: { name: model.provider, resolve: async () => ({ auth: {} }) } },
      models: [model],
      api: {
        stream: (requestModel, context, streamOptions) =>
          answer(llm, requestModel, context, streamOptions, options.hooks, options.notes),
        streamSimple: (requestModel, context, streamOptions) =>
          answer(llm, requestModel, context, streamOptions, options.hooks, options.notes),
      },
    }),
  )
  return models
}

function answer(
  llm: LlmClient,
  model: Model<string>,
  context: TranscriptContext,
  streamOptions: { signal?: AbortSignal; maxTokens?: number } | undefined,
  hooks: CtrlModelHooks | undefined,
  notes: CtrlTurnNotes | undefined,
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream()
  const liveHooks = isSummarizationContext(context) ? undefined : hooks
  void (async () => {
    liveHooks?.onRequestStart?.()
    const live = openStream(stream)
    const delta: LlmDelta = (text, info) => {
      if (info?.reset === true) resetStream(live)
      else if (info?.kind === "thinking") pushStreamThinking(stream, live, text)
      else if (info?.kind !== "tool") pushStreamText(stream, live, text)
      liveHooks?.onDelta?.(text, info)
    }
    let response: LlmResponse
    try {
      response = await complete(llm, context, streamOptions?.signal, delta, notes, liveHooks, maxTokensOf(streamOptions?.maxTokens))
    } catch (error) {
      const failed = failureMessage(model, error)
      stream.push({ type: "error", reason: "error", error: failed })
      stream.end(failed)
      return
    }
    liveHooks?.onResponse?.(response)
    finish(stream, live, assistantMessageOf(response))
  })()
  return stream
}

function isSummarizationContext(context: TranscriptContext): boolean {
  const first = context.messages[0]
  if (first === undefined || first.role !== "system") return false
  const content = first.content
  const text =
    typeof content === "string"
      ? content
      : content.map((block) => (block.type === "text" ? block.text : "")).join("")
  return text.trimStart().startsWith(SUMMARY_PROMPT_PREFIX)
}

function assistantMessageOf(response: LlmResponse): AssistantMessage {
  const built = toAssistantMessage(response)
  const thinking = response.thinking ?? ""
  if (thinking === "") return built.message
  return { ...built.message, content: [{ type: "thinking", thinking }, ...built.message.content] }
}

function maxTokensOf(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined
}

async function complete(
  llm: LlmClient,
  context: TranscriptContext,
  signal: AbortSignal | undefined,
  delta: LlmDelta,
  notes: CtrlTurnNotes | undefined,
  hooks: CtrlModelHooks | undefined,
  maxTokens: number | undefined,
): Promise<LlmResponse> {
  const assemble = beginSlow("turn.context")
  const summary = isSummarizationContext(context)
  const wire = wireOf(context.messages, notes, summary ? { replayThinking: false } : undefined)
  const messages = summary ? omitMarkersInSummary(wire) : wire
  const request: LlmCompleteRequest = {
    messages,
    attempts: CLIENT_ATTEMPTS_PER_TRY,
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(signal === undefined ? {} : { signal }),
    ...(hooks?.onToolCallStart === undefined ? {} : { onToolCallStart: hooks.onToolCallStart }),
    ...(hooks?.onToolCallReady === undefined ? {} : { onToolCallReady: hooks.onToolCallReady }),
    ...(hooks?.onToolCallsDiscard === undefined ? {} : { onToolCallsDiscard: hooks.onToolCallsDiscard }),
  }
  const tools = toolsOf(context.messages)
  if (tools.length > 0) request.tools = tools
  assemble.end({ events: request.messages.length, chars: wireChars(request.messages) })
  let response = await askOnce(llm, request, delta)
  for (let attempt = 1; attempt < MAX_EMPTY_ATTEMPTS && isEmptyAnswer(response); attempt += 1) {
    delta("", { reset: true, resetReason: "retry" })
    response = await askOnce(llm, request, delta)
  }
  if (isEmptyAnswer(response)) hooks?.onEmptyAnswer?.()
  return response
}

async function askOnce(llm: LlmClient, request: LlmCompleteRequest, delta: LlmDelta): Promise<LlmResponse> {
  const streamed = llm.completeStream
  if (streamed === undefined) {
    const response = await llm.complete(request)
    if (response.thinking !== undefined && response.thinking !== "") {
      delta(response.thinking, { kind: "thinking" })
    }
    delta(response.text)
    return response
  }
  return streamed.call(llm, request, delta)
}

function omitMarkersInSummary(messages: readonly LlmMessage[]): LlmMessage[] {
  return messages.map((message) => {
    if (typeof message.content === "string") {
      const next = withoutAttachmentMarkers(message.content)
      return next === message.content ? message : { ...message, content: next }
    }
    const parts = message.content.map((part) =>
      part.type === "text"
        ? { type: "text" as const, text: withoutAttachmentMarkers(part.text) }
        : { type: "text" as const, text: imageOmittedPlaceholder(part.mimeType, "view_image") },
    )
    return { ...message, content: parts }
  })
}

export function wireOf(
  messages: readonly Message[],
  notes: CtrlTurnNotes | undefined,
  options?: { replayThinking?: boolean },
): LlmMessage[] {
  const wire = toWire(messages, options)
  if (notes !== undefined) {
    withTail(wire, notes.tail)
    for (const note of notes.notes?.() ?? []) wire.push({ role: "user", content: note })
  }
  return withViewImageOrigins(wire)
}

function withViewImageOrigins(wire: LlmMessage[]): LlmMessage[] {
  const calls = new Map<string, string>()
  for (let index = 0; index < wire.length; index += 1) {
    const message = wire[index]
    if (message === undefined) continue
    if (message.role === "assistant") {
      for (const call of message.toolCalls ?? []) calls.set(call.callId, call.name)
      continue
    }
    if (message.role !== "user" || typeof message.content !== "string") continue
    if (!ATTACHMENT_ONLY.test(message.content)) continue
    const looked = lookedAtBefore(wire, index, calls)
    const paths = imageMarkerPaths(message.content)
    const only = paths[0]
    if (only === undefined || paths.length !== 1 || !looked.includes(only)) continue
    wire[index] = { ...message, content: viewImageNote(only) }
  }
  return wire
}

function lookedAtBefore(
  wire: readonly LlmMessage[],
  index: number,
  calls: ReadonlyMap<string, string>,
): string[] {
  const paths: string[] = []
  for (let back = index - 1; back >= 0; back -= 1) {
    const message = wire[back]
    if (message === undefined || message.role !== "tool") return paths
    if (calls.get(message.toolCallId ?? "") !== VIEW_IMAGE_TOOL) continue
    const file = receiptImagePath(message.content)
    if (file !== "") paths.push(file)
  }
  return paths
}

function wireChars(wire: readonly LlmMessage[]): number {
  let chars = 0
  for (const message of wire) {
    if (typeof message.thinking === "string") chars += message.thinking.length
    if (typeof message.content === "string") {
      chars += message.content.length
      continue
    }
    for (const part of message.content) chars += part.type === "text" ? part.text.length : 0
  }
  return chars
}

function toolsOf(messages: readonly Message[]): LlmToolSpec[] {
  return getCurrentTools(messages).map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters as LlmToolSpec["parameters"],
  }))
}

function withTail(wire: LlmMessage[], tail: string | undefined): void {
  if (tail === undefined || tail === "") return
  const index = tailTarget(wire)
  const message = wire[index]
  if (message === undefined || message.role !== "user") return
  const content =
    typeof message.content === "string"
      ? `${message.content}\n\n${tail}`
      : [...message.content, { type: "text", text: tail } as const]
  wire[index] = { ...message, content }
}

function tailTarget(wire: readonly LlmMessage[]): number {
  for (let index = wire.length - 1; index >= 0; index -= 1) {
    const message = wire[index]
    if (message?.role !== "user") continue
    if (typeof message.content === "string" && (ATTACHMENT_ONLY.test(message.content) || isViewImageNote(message.content))) continue
    return index
  }
  return -1
}

function finish(stream: AssistantMessageEventStream, live: LiveAnswer, message: AssistantMessage): void {
  pushStreamTextEnd(stream, live)
  closeStream(stream, live, message)
  stream.push({
    type: "done",
    reason: message.stopReason as "stop" | "toolUse" | "length",
    message,
  })
  stream.end(message)
}

function failureMessage(model: Model<string>, error: unknown): AssistantMessage {
  const message = error instanceof Error ? error.message : String(error)
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: sdkUsage({ promptTokens: 0, completionTokens: 0, totalTokens: 0 }),
    stopReason: "error",
    errorMessage: message,
    timestamp: Date.now(),
  }
}
