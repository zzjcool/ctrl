import type { MemoryState } from "../memory/state.ts"
import type { FocusNoticeData } from "../kernel/events/notice.ts"

type LlmRole = "system" | "user" | "assistant" | "tool"

export type LlmContentPart =
  | { type: "text"; text: string }
  | { type: "image"; mimeType: string; dataBase64: string }

export function contentText(content: string | LlmContentPart[]): string {
  if (typeof content === "string") return content
  return content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("\n")
}

export interface LlmMessage {
  role: LlmRole

  content: string | LlmContentPart[]

  toolCallId?: string

  toolCalls?: LlmToolCall[]

  name?: string

  thinking?: string
}

export interface AttachmentQueue {
  list(sessionId: string): string[]
}

export type JsonSchema = Record<string, unknown>

export interface LlmToolSpec {
  name: string
  description: string
  parameters: JsonSchema
}

export type ToolArgumentErrorKind = "truncated" | "invalid_json" | "non_object" | "empty"

export interface ToolArgumentError {
  kind: ToolArgumentErrorKind
  message: string
  rawLength: number
  rawPreview: string
  finishReason?: string
}

export interface ToolArgumentsParseResult {
  ok: boolean
  args: Record<string, unknown>
  error?: ToolArgumentError
}

export interface LlmToolCall {
  callId: string
  name: string
  args: Record<string, unknown>
  argError?: ToolArgumentError
}

export interface LlmUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  cacheReadTokens?: number
}

export interface LlmResponse {
  text: string
  thinking?: string
  toolCalls: LlmToolCall[]
  usage: LlmUsage
  finishReason: string
}

export interface LlmCompleteRequest {
  messages: LlmMessage[]
  tools?: LlmToolSpec[]
  maxTokens?: number
  temperature?: number
  signal?: AbortSignal
  reasoningEffort?: string
  attempts?: number
  sessionId?: string
  promptCacheKey?: string
  onToolCallStart?: (call: LlmToolCallStart) => void
  onToolCallReady?: (call: LlmReadyToolCall) => void
  onToolCallsDiscard?: (reason: "retry" | "error" | "cancelled") => void
}

export interface LlmToolStream {
  index: number
  callId: string
  name: string
  args: string
  chars: number
  startedAt?: string
  serverNow?: string
  done?: boolean
  cancelled?: boolean
}

export interface LlmToolCallStart {
  index: number
  callId: string
  name: string
}

export interface LlmReadyToolCall extends LlmToolCallStart {
  args: Record<string, unknown>
}

export interface LlmDeltaInfo {
  reset?: boolean
  kind?: "text" | "thinking" | "tool"
  tool?: LlmToolStream
  resetReason?: "retry" | "step"
}

export type LlmDelta = (text: string, info?: LlmDeltaInfo) => void

export interface LlmClient {
  readonly model: string
  complete(req: LlmCompleteRequest): Promise<LlmResponse>
  completeStream?(req: LlmCompleteRequest, onDelta: LlmDelta): Promise<LlmResponse>
}

export interface ToolCall {
  callId: string
  name: string
  args: Record<string, unknown>
}

export interface PromptTailNote {
  bytes: number

  lines: number

  focus: number

  ids: string[]
}

export function zeroPromptTailNote(): PromptTailNote {
  return { bytes: 0, lines: 0, focus: 0, ids: [] }
}

export type SessionEventType =
  | "session_created"
  | "user_message"
  | "queued_message"
  | "assistant_message"

  | "assistant_pending"
  | "tool_call"
  | "tool_result"
  | "memory_write"
  | "memory_recall"
  | "compaction"
  | "focus_notice"
  | "error"

export interface EventEnvelope {
  id: string

  seq: number

  ts: string

  v: number
}

export type SessionEvent = EventEnvelope &
  (
    | { type: "session_created"; data: { cwd: string; model: string } }
    | { type: "user_message"; data: { text: string; promptTail?: PromptTailNote; kind?: string; inboxConsumed?: boolean; inboxQueuedSeq?: number; clientMessageId?: string } }
    | { type: "queued_message"; data: { text: string; clientMessageId?: string } }
    | { type: "assistant_message"; data: { text: string; toolCalls?: ToolCall[]; thinking?: string } }

    | { type: "assistant_pending"; data: { model: string; step: number } }
    | { type: "tool_call"; data: { callId: string; name: string; args: unknown } }
    | { type: "tool_result"; data: { callId: string; name: string; ok: boolean; output: string; durationMs?: number; startedAt?: string; endedAt?: string } }
    | { type: "memory_write"; data: { memoryId: string; kind: string; text: string } }
    | { type: "memory_recall"; data: { memoryIds: string[]; query: string; text?: string } }
    | { type: "compaction"; data: { summary: string; firstKeptSeq: number } }
    | { type: "focus_notice"; data: FocusNoticeData }
    | { type: "error"; data: { message: string; fatal: boolean } }
  )

export type EventOf<T extends SessionEventType> = Extract<SessionEvent, { type: T }>

export interface SessionMeta {
  sessionId: string
  createdAt: string
  updatedAt: string
  cwd: string
  model: string
  eventCount: number
  lastSeq: number
}

export type MemoryKind = "fact" | "preference" | "decision" | "event" | "skill" | "lesson"

export interface RememberInput {
  kind: MemoryKind

  text: string

  tags?: string[]

  salience?: number

  sourceSeqs?: number[]

  refs?: number[]

  pinned?: boolean

  pointer?: boolean

  note?: string
}

export interface AgentMemory {
  remember(input: RememberInput): MemoryEntry

  setSources(id: string, sourceFrom: number, sourceTo: number): MemoryEntry | undefined
}

export interface MemoryWriteEventSink {
  appendMemoryWrite(input: { memoryId: string; kind: string; text: string }): SessionEvent
}

export interface MemoryEntry {
  id: string
  seq: number
  ts: string
  kind: MemoryKind
  text: string
  tags: string[]

  salience: number

  state?: MemoryState | "pointer"

  origin?: string

  refs?: number[]

  pinned?: boolean

  pointer?: boolean

  note?: string
}

export interface NestedCallRecord {
  name: string
  ok: boolean
  message?: string
}

export interface ToolResult {
  ok: boolean
  output: string
  warnings?: string[]
  nested?: NestedCallRecord[]
}

export interface ToolContext {
  cwd: string

  allowBash: boolean

  timeoutMs: number

  maxOutputChars: number

  remember?: (input: RememberInput) => MemoryEntry

  setCleanup?: (fn: () => void) => void

  signal?: AbortSignal

  originSeqs?: readonly number[]
}

export type TruncateMode = "head" | "tail" | "head-tail"

type ToolExposure = "direct" | "codemode" | "deferred"

export interface ToolSpec {
  name: string
  description: string

  summary?: string

  parameters: JsonSchema

  hidden?: boolean
  timeoutMs?: number

  exposure?: ToolExposure

  scriptCallable?: boolean

  maxOutputChars?: number

  parallel?: boolean

  truncateMode?: TruncateMode

  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>
}
