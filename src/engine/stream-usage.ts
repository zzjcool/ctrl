import type {
  AssistantMessage,
  AssistantMessageEventStream,
  JsonObject,
  Model,
  Usage,
} from "@earendil-works/pi-ai"
import { contextWindowForModel } from "../settings/models.ts"
import { getIntSetting } from "../settings/settings.ts"
import type { LlmResponse, LlmUsage, ToolCall } from "./types.ts"

export const SDK_PROVIDER = "ctrl"

export const SDK_MODEL_ID = "ctrl"

export const SDK_CONTEXT_WINDOW = 1_000_000

export interface LiveAnswer {
  partial: AssistantMessage
  textIndex: number
  text: string
  textOpen: boolean
  thinkingIndex: number
  thinking: string
  thinkingOpen: boolean
}

export function sdkModel(name: string): Model<string> {
  return {
    id: SDK_MODEL_ID,
    name: SDK_PROVIDER,
    api: SDK_PROVIDER,
    provider: SDK_PROVIDER,
    baseUrl: "http://127.0.0.1",
    reasoning: false,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: contextWindowForModel(name),
    maxTokens: getIntSetting("sdkMaxTokens"),
  }
}

export function zeroSdkUsage(): Usage {
  return {
    input: 0,
    output: 0,
    totalTokens: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

export function sdkUsage(usage: LlmUsage): Usage {
  return {
    input: usage.promptTokens,
    output: usage.completionTokens,
    totalTokens: usage.totalTokens,
    cacheRead: usage.cacheReadTokens ?? 0,
    cacheWrite: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

export function toAssistantMessage(response: LlmResponse): { text: string; calls: ToolCall[]; message: AssistantMessage } {
  const calls: ToolCall[] = response.toolCalls.map((call) => ({ callId: call.callId, name: call.name, args: call.args }))
  const keepCalls = calls.length > 0
  const text = response.text
  const content: AssistantMessage["content"] = []
  if (text !== "") content.push({ type: "text", text })
  if (keepCalls) {
    for (const call of calls) {
      content.push({ type: "toolCall", id: call.callId, name: call.name, arguments: call.args as JsonObject })
    }
  }
  const message: AssistantMessage = {
    role: "assistant",
    content,
    api: SDK_PROVIDER,
    provider: SDK_PROVIDER,
    model: SDK_MODEL_ID,
    usage: sdkUsage(response.usage),
    stopReason: keepCalls ? "toolUse" : response.finishReason === "length" ? "length" : "stop",
    timestamp: Date.now(),
  }
  return { text, calls: keepCalls ? calls : [], message }
}

export function openStream(stream: AssistantMessageEventStream): LiveAnswer {
  const partial: AssistantMessage = {
    role: "assistant",
    content: [],
    api: SDK_PROVIDER,
    provider: SDK_PROVIDER,
    model: SDK_MODEL_ID,
    usage: zeroSdkUsage(),
    stopReason: "pending",
    timestamp: Date.now(),
  }
  stream.push({ type: "start", partial })
  return {
    partial,
    textIndex: -1,
    text: "",
    textOpen: false,
    thinkingIndex: -1,
    thinking: "",
    thinkingOpen: false,
  }
}

export function pushStreamThinking(stream: AssistantMessageEventStream, live: LiveAnswer, delta: string): void {
  if (delta === "") return
  closeText(stream, live)
  if (!live.thinkingOpen) {
    live.partial.content.push({ type: "thinking", thinking: "" })
    live.thinkingIndex = live.partial.content.length - 1
    live.thinking = ""
    live.thinkingOpen = true
    stream.push({ type: "thinking_start", contentIndex: live.thinkingIndex, partial: live.partial })
  }
  live.thinking += delta
  const block = live.partial.content[live.thinkingIndex]
  if (block !== undefined && block.type === "thinking") block.thinking = live.thinking
  stream.push({ type: "thinking_delta", contentIndex: live.thinkingIndex, delta, partial: live.partial })
}

export function pushStreamText(stream: AssistantMessageEventStream, live: LiveAnswer, delta: string): void {
  if (delta === "") return
  closeThinking(stream, live)
  if (!live.textOpen) {
    live.partial.content.push({ type: "text", text: "" })
    live.textIndex = live.partial.content.length - 1
    live.text = ""
    live.textOpen = true
    stream.push({ type: "text_start", contentIndex: live.textIndex, partial: live.partial })
  }
  live.text += delta
  const block = live.partial.content[live.textIndex]
  if (block !== undefined && block.type === "text") block.text = live.text
  stream.push({ type: "text_delta", contentIndex: live.textIndex, delta, partial: live.partial })
}

export function resetStream(live: LiveAnswer): void {
  live.text = ""
  const block = live.partial.content[live.textIndex]
  if (block !== undefined && block.type === "text") block.text = ""
  live.thinking = ""
  const thinkingBlock = live.partial.content[live.thinkingIndex]
  if (thinkingBlock !== undefined && thinkingBlock.type === "thinking") thinkingBlock.thinking = ""
}

export function pushStreamTextEnd(stream: AssistantMessageEventStream, live: LiveAnswer): void {
  closeThinking(stream, live)
  closeText(stream, live)
}

export function closeStream(stream: AssistantMessageEventStream, live: LiveAnswer, message: AssistantMessage): void {
  for (const block of message.content) {
    if (block.type !== "toolCall") continue
    live.partial.content.push(block)
    const contentIndex = live.partial.content.length - 1
    stream.push({ type: "toolcall_start", contentIndex, partial: live.partial })
    stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: live.partial })
  }
}

function closeThinking(stream: AssistantMessageEventStream, live: LiveAnswer): void {
  if (!live.thinkingOpen) return
  live.thinkingOpen = false
  if (live.thinking === "") {
    if (live.thinkingIndex === live.partial.content.length - 1) {
      live.partial.content.pop()
      live.thinkingIndex = -1
    }
    return
  }
  stream.push({ type: "thinking_end", contentIndex: live.thinkingIndex, content: live.thinking, partial: live.partial })
}

function closeText(stream: AssistantMessageEventStream, live: LiveAnswer): void {
  if (!live.textOpen) return
  live.textOpen = false
  stream.push({ type: "text_end", contentIndex: live.textIndex, content: live.text, partial: live.partial })
}
