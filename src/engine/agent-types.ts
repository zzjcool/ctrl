import { getSystemMessageText, renderSystemMessageUpdate } from "@earendil-works/pi-ai"
import type { Message } from "@earendil-works/pi-ai"
import type { EventDraft, Session } from "./log.ts"
import type { FocusNoticeData } from "../kernel/events/notice.ts"
import type { TurnPhase } from "../shared/turn-phase.ts"
import type { TurnUsage } from "./turn-usage.ts"
import type {
  AgentMemory,
  AttachmentQueue,
  LlmClient,
  LlmContentPart,
  LlmDelta,
  LlmMessage,
  LlmToolCall,
  SessionEvent,
  ToolSpec,
} from "./types.ts"

export type SessionSink = Pick<
  Session,
  | "sessionId"
  | "events"
  | "appendUserMessage"
  | "appendAssistantMessage"
  | "appendAssistantPending"
  | "appendToolCall"
  | "appendToolResult"
  | "appendMemoryWrite"
  | "appendCompaction"
  | "appendError"
> & {
  contextEvents?: () => { events: SessionEvent[] }
  append?: (event: EventDraft) => SessionEvent
  appendFocusNotice?: (input: FocusNoticeData) => SessionEvent
  attachments?: AttachmentQueue
}

export type { AgentMemory } from "./types.ts"

interface AgentRunOptions {
  sessionId: string
  input: string
  llm: LlmClient
  tools: ToolSpec[]
  cwd?: string
  allowBash?: boolean
  onProgress?: (line: string) => void
}

export interface AgentRunResult {
  sessionId: string
  reply: string
  steps: number
  toolCalls: number
  memoriesWritten: string[]
  memoriesRecalled: string[]
  compacted: boolean
  usage: LlmUsage
}

export interface LlmUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  cacheReadTokens?: number
}

export interface CompactionRecord {
  summary: string
  firstKeptSeq: number
  fromSeq: number
  toSeq: number
  tokensBefore?: number
  tokensAfter?: number
}

export type DurableAgentRunOptions = AgentRunOptions & {
  session: SessionSink
  memory?: AgentMemory
  systemPrompt?: string
  promptTail?: string
  promptTailFocusIds?: readonly string[]
  userMessageKind?: string
  adoptUserMessageIds?: readonly string[]
  skipUserMessageSeqs?: readonly number[]
  originSeqs?: readonly number[]
  onTurnUserMessage?: (event: SessionEvent) => void
  agentDir?: string
  onDelta?: LlmDelta
  onPhase?: (phase: TurnPhase, tool?: string) => void
  onRequestStart?: (startedAt: string) => void
  onDetail?: (detail: string) => void
  onContext?: (promptTokens: number) => void
  onTurnUsage?: (usage: TurnUsage) => void
  onLogAppend?: () => void
  onCompaction?: (record: CompactionRecord) => void
  onToolExecution?: (event: {
    phase: "start" | "end"
    callId: string
    name: string
    startedAt: string
    endedAt?: string
    durationMs?: number
  }) => void
  signal?: AbortSignal
}

export const MAX_EMPTY_ATTEMPTS = 3

export const EMPTY_RESPONSE_NOTE = "model returned an empty response after retries"

export function isEmptyAnswer(response: { text: string; toolCalls?: readonly unknown[] }): boolean {
  return response.text.trim() === "" && (response.toolCalls ?? []).length === 0
}

export function toWire(messages: readonly Message[], options?: { replayThinking?: boolean }): LlmMessage[] {
  const replayThinking = options?.replayThinking !== false
  const systems: string[] = []
  const wire: LlmMessage[] = []
  let leading = true
  for (const message of messages) {
    if (message.role === "system") {
      if (leading) {
        const text = getSystemMessageText(message)
        if (text !== "") systems.push(text)
        continue
      }
      const update = renderSystemMessageUpdate(message)
      if (update !== "") wire.push({ role: "user", content: update })
      continue
    }
    leading = false
    if (message.role === "user") {
      wire.push({
        role: "user",
        content: typeof message.content === "string" ? message.content : toParts(message.content),
      })
      continue
    }
    if (message.role === "assistant") {
      let text = ""
      const calls: LlmToolCall[] = []
      const thinking: string[] = []
      for (const block of message.content) {
        if (block.type === "text") text += block.text
        if (block.type === "thinking" && replayThinking && block.thinking.trim() !== "") thinking.push(block.thinking)
        if (block.type === "toolCall") {
          calls.push({ callId: block.id, name: block.name, args: block.arguments as Record<string, unknown> })
        }
      }
      wire.push({
        role: "assistant",
        content: text,
        ...(calls.length > 0 ? { toolCalls: calls } : {}),
        ...(thinking.length > 0 ? { thinking: thinking.join("\n") } : {}),
      })
      continue
    }
    const content = toParts(message.content)
    wire.push({
      role: "tool",
      content: typeof content === "string" ? content : contentTextOf(content),
      toolCallId: message.toolCallId,
    })
  }
  if (systems.length > 0) wire.unshift({ role: "system", content: systems.join("\n\n") })
  return wire
}

function contentTextOf(parts: LlmContentPart[]): string {
  return parts
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("\n")
}

function toParts(content: readonly { type: string; text?: string; data?: string; mimeType?: string }[]): string | LlmContentPart[] {
  const parts: LlmContentPart[] = []
  for (const block of content) {
    if (block.type === "text" && typeof block.text === "string") {
      parts.push({ type: "text", text: block.text })
      continue
    }
    if (block.type === "image" && typeof block.data === "string") {
      parts.push({ type: "image", mimeType: block.mimeType ?? "image/png", dataBase64: block.data })
    }
  }
  const only = parts[0]
  if (parts.length === 1 && only !== undefined && only.type === "text") return only.text
  return parts
}
