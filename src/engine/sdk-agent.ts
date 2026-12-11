import { getSystemMessageText } from "@earendil-works/pi-ai"
import type { AssistantMessage, JsonObject, Message } from "@earendil-works/pi-ai"
import type { EventDraft, Session } from "./log.ts"
import { stripPromptTailTally, type PromptTailTally } from "../memory/prompt-tail.ts"
import { clipChars } from "../memory/events.ts"
import { latestCompactionBoundary, windowStart as sharedWindowStart } from "../memory/window.ts"
import type { TurnPhase } from "../shared/turn-phase.ts"
import { getIntSetting } from "../settings/settings.ts"
import { SDK_MODEL_ID, SDK_PROVIDER, zeroSdkUsage } from "./stream-usage.ts"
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
  ToolCall,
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
  attachments?: AttachmentQueue
}

export type { AgentMemory } from "./types.ts"

export interface AgentRunOptions {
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
  agentDir?: string
  onDelta?: LlmDelta
  onPhase?: (phase: TurnPhase, tool?: string) => void
  onTurnUsage?: (usage: TurnUsage) => void
  onLogAppend?: () => void
  onCompaction?: (record: CompactionRecord) => void
  signal?: AbortSignal
}

export {
  COMPACTION_RESERVE_TOKENS,
  REPLAY_TOOL_CHARS,
  SDK_MAX_TOKENS,
} from "../settings/defaults.ts"

export const COMPACTION_SUMMARY_MAX_CHARS = 16_000
export const COMPACTION_SUMMARY_TRUNCATION_MARK = "\n…(summary truncated)"
export const COMPACTION_SUMMARY_HEADER = "Earlier context was compacted into this summary:"
export const COMPACTION_SUMMARY_SECTIONS = ["已完成", "决策与约束", "活跃分支与文件", "待办"] as const
export const POINTER_MIN_CHARS = 400
export const POINTER_KEEP_TURNS = 3
export const RECALL_KEEP_TURNS = 3
export const RECALL_POINTER_PREFIX = "[recalled:"

export const MAX_EMPTY_ATTEMPTS = 3

export const EMPTY_RESPONSE_NOTE = "model returned an empty response after retries"

export function isEmptyAnswer(response: { text: string; toolCalls?: readonly unknown[] }): boolean {
  return response.text.trim() === "" && (response.toolCalls ?? []).length === 0
}

export function latestCompactionSummary(events: SessionEvent[]): string | undefined {
  return latestCompaction(events)?.summary
}

function latestCompaction(events: SessionEvent[]): { summary: string; ts: string | undefined } | undefined {
  const boundary = latestCompactionBoundary(events)
  if (boundary === undefined) return undefined
  return { summary: capCompactionSummary(boundary.summary), ts: boundary.ts }
}

export function compactionSummaryTemplate(): string {
  return COMPACTION_SUMMARY_SECTIONS.map((section) => `## ${section}`).join("\n")
}

export function structureCompactionSummary(summary: string): string {
  const text = summary.trim()
  if (text === "" || /^#{1,3}\s+\S/mu.test(text)) return text
  const rest = COMPACTION_SUMMARY_SECTIONS.slice(1).map((section) => `## ${section}`).join("\n")
  return `## ${COMPACTION_SUMMARY_SECTIONS[0]}\n${text}\n\n${rest}`
}

export function capCompactionSummary(summary: string): string {
  if (summary.length <= COMPACTION_SUMMARY_MAX_CHARS) return summary
  const room = COMPACTION_SUMMARY_MAX_CHARS - COMPACTION_SUMMARY_TRUNCATION_MARK.length
  return `${clipChars(summary, room)}${COMPACTION_SUMMARY_TRUNCATION_MARK}`
}

function renderCompactionSummary(summary: string): string {
  return `${COMPACTION_SUMMARY_HEADER}\n\n<summary>\n${summary}\n</summary>`
}

function eventTimestamp(ts: string | undefined): number {
  const parsed = ts === undefined ? Number.NaN : Date.parse(ts)
  return Number.isFinite(parsed) ? parsed : 0
}

export function buildHistoryWithStats(events: SessionEvent[]): {
  history: { message: Message; seq?: number }[]
  tail: PromptTailTally
  droppedToolResults: number
} {
  const start = windowOf(events)
  const cutCalls = cutAwayCallIds(events, start)
  const turns = turnDistances(events, start)
  const history: { message: Message; seq?: number }[] = []
  const tail: PromptTailTally = { stripped: 0, bytesRemoved: 0 }
  const compacted = latestCompaction(events)
  if (compacted !== undefined) {
    history.push({ message: userMessage(renderCompactionSummary(compacted.summary), eventTimestamp(compacted.ts)) })
  }
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index] as SessionEvent
    if (event.seq < start) continue
    const age = ageOf(turns, index)
    if (event.type === "user_message") {
      const recall = events[index + 1]
      const trimmed = stripPromptTailTally(event.data.text)
      tail.stripped += trimmed.stripped
      tail.bytesRemoved += trimmed.bytesRemoved
      const spoken = trimmed.text
      const attached =
        recall !== undefined && recall.type === "memory_recall" && typeof recall.data.text === "string" && recall.data.text !== ""
          ? recallAttachment(spoken, recall.data.memoryIds, recall.data.text, age)
          : spoken
      history.push({ message: userMessage(attached), seq: event.seq })
      continue
    }
    if (event.type === "assistant_message") {
      history.push({ message: assistantFromLog(event.data.text, event.data.toolCalls ?? []), seq: event.seq })
      continue
    }
    if (event.type === "tool_result") {
      history.push({
        message: toolResultMessage(
          event.data.callId,
          event.data.name,
          replayToolResult(event.data.output, event.seq, age, event.data.name, event.data.ok),
          event.data.ok,
        ),
        seq: event.seq,
      })
    }
  }
  const paired = dropOrphanToolResults(history, cutCalls)
  return { history: paired.history, tail, droppedToolResults: paired.dropped }
}

function turnDistances(events: readonly SessionEvent[], start: number): number[] {
  const distances: number[] = new Array(events.length).fill(0)
  let seen = 0
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    distances[index] = seen
    if (event !== undefined && event.seq >= start && event.type === "user_message") seen += 1
  }
  return distances
}

function ageOf(distances: readonly number[], index: number): number {
  const value = distances[index]
  return value === undefined ? 0 : value
}

function recallAttachment(spoken: string, memoryIds: unknown, text: string, age: number): string {
  if (age < RECALL_KEEP_TURNS) return `${spoken}\n\n${text}`
  return `${spoken}\n\n${compactRecallReference(memoryIds)}`
}

export function compactRecallReference(memoryIds: unknown): string {
  const ids = Array.isArray(memoryIds)
    ? memoryIds.filter((id): id is string => typeof id === "string" && id.trim() !== "").map((id) => id.trim())
    : []
  if (ids.length === 0) return `${RECALL_POINTER_PREFIX}]`
  return `${RECALL_POINTER_PREFIX} ${ids.join(", ")}]`
}

export function replayToolResult(output: string, seq: number, age: number, name: string, ok: boolean): string {
  const cap = getIntSetting("replayToolChars")
  if (!Number.isFinite(seq) || Math.trunc(seq) < 0) return replayToolOutput(output, cap)
  if (age < POINTER_KEEP_TURNS) return replayToolOutput(output, cap)
  if (output.length <= POINTER_MIN_CHARS && output.length <= cap) return replayToolOutput(output, cap)
  return toolResultPointer({ seq, name, ok, bytes: Buffer.byteLength(output, "utf8") })
}

export function toolResultPointer(hit: { seq: number; name: string; ok: boolean; bytes: number }): string {
  const seq = Math.trunc(hit.seq)
  const rawName = typeof hit.name === "string" ? hit.name.trim() : ""
  const name = rawName === "" ? "tool" : rawName
  return `[tool_result seq=${seq} ${name} ok=${hit.ok} ${hit.bytes} bytes — use search_context(query="", seq=${seq}) to retrieve the full output]`
}

export function buildHistory(events: SessionEvent[]): { message: Message; seq?: number }[] {
  return buildHistoryWithStats(events).history
}

function windowOf(events: SessionEvent[]): number {
  return sharedWindowStart(events)
}

function cutAwayCallIds(events: SessionEvent[], start: number): Set<string> {
  const issued = new Set<string>()
  for (const event of events) {
    if (event.type !== "assistant_message") continue
    if (event.seq < start) continue
    for (const call of event.data.toolCalls ?? []) {
      const id = callIdOf(call)
      if (id === undefined) continue
      issued.add(id)
    }
  }
  return issued
}

function callIdOf(call: { callId?: unknown; id?: unknown }): string | undefined {
  if (typeof call.callId === "string" && call.callId !== "") return call.callId
  if (typeof call.id === "string" && call.id !== "") return call.id
  return undefined
}

function dropOrphanToolResults(
  history: { message: Message; seq?: number }[],
  cutCalls: ReadonlySet<string>,
): { history: { message: Message; seq?: number }[]; dropped: number } {
  const kept: { message: Message; seq?: number }[] = []
  let dropped = 0
  for (const item of history) {
    const message = item.message
    if (message.role === "toolResult" && !cutCalls.has(message.toolCallId)) {
      dropped += 1
      continue
    }
    kept.push(item)
  }
  return { history: kept, dropped }
}

function userMessage(text: string, timestamp: number = Date.now()): Message {
  return { role: "user", content: [{ type: "text", text }], timestamp }
}

export const REPLAY_TOOL_HEAD_CHARS = 600

export function replayToolOutput(output: string, limit?: number): string {
  const cap = limit === undefined ? getIntSetting("replayToolChars") : Math.floor(limit)
  if (output.length <= cap) return output
  const headBudget = Math.min(REPLAY_TOOL_HEAD_CHARS, cap)
  const head = lineCutBack(output.slice(0, headBudget))
  const tail = lineCutForward(output.slice(output.length - (cap - head.length)))
  const totalLines = output.split("\n").length
  const keptLines = head.split("\n").length + tail.split("\n").length
  const dropped = output.length - head.length - tail.length
  const note = `…[truncated ${dropped.toLocaleString("en-US")} chars, kept ${keptLines} of ${totalLines.toLocaleString("en-US")} lines; the full output stays in the log — call the tool again if you need it]…`
  return `${head}\n${note}\n${tail}`
}

function lineCutBack(text: string): string {
  const index = text.lastIndexOf("\n")
  return index <= 0 ? text : text.slice(0, index)
}

function lineCutForward(text: string): string {
  const index = text.indexOf("\n")
  return index < 0 ? text : text.slice(index + 1)
}

function toolResultMessage(callId: string, name: string, output: string, ok: boolean): Message {
  return {
    role: "toolResult",
    toolCallId: callId,
    toolName: name,
    content: [{ type: "text", text: output }],
    isError: !ok,
    timestamp: Date.now(),
  }
}

function assistantFromLog(text: string, calls: ToolCall[]): AssistantMessage {
  const content: AssistantMessage["content"] = []
  if (text !== "") content.push({ type: "text", text })
  for (const call of calls) {
    content.push({ type: "toolCall", id: call.callId, name: call.name, arguments: call.args as JsonObject })
  }
  return {
    role: "assistant",
    content,
    api: SDK_PROVIDER,
    provider: SDK_PROVIDER,
    model: SDK_MODEL_ID,
    usage: zeroSdkUsage(),
    stopReason: calls.length > 0 ? "toolUse" : "stop",
    timestamp: Date.now(),
  }
}

export function toWire(messages: readonly Message[]): LlmMessage[] {
  const systems: string[] = []
  const wire: LlmMessage[] = []
  for (const message of messages) {
    if (message.role === "system") {
      const text = getSystemMessageText(message)
      if (text !== "") systems.push(text)
      continue
    }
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
      for (const block of message.content) {
        if (block.type === "text") text += block.text
        if (block.type === "toolCall") {
          calls.push({ callId: block.id, name: block.name, args: block.arguments as Record<string, unknown> })
        }
      }
      wire.push({ role: "assistant", content: text, ...(calls.length > 0 ? { toolCalls: calls } : {}) })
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

export function addUsage(left: LlmUsage, right: LlmUsage): LlmUsage {
  return {
    promptTokens: left.promptTokens + right.promptTokens,
    completionTokens: left.completionTokens + right.completionTokens,
    totalTokens: left.totalTokens + right.totalTokens,
    cacheReadTokens: (left.cacheReadTokens ?? 0) + (right.cacheReadTokens ?? 0),
  }
}
