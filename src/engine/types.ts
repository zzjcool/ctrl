export type LlmRole = "system" | "user" | "assistant" | "tool"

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
}

export type JsonSchema = Record<string, unknown>

export interface LlmToolSpec {
  name: string
  description: string
  parameters: JsonSchema
}

export interface LlmToolCall {
  callId: string
  name: string
  args: Record<string, unknown>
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
}

export interface LlmDeltaInfo {
  reset?: boolean
  kind?: "text" | "thinking"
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

export const RECALL_QUERY_PREVIEW_CHARS = 200

export const RECALL_QUERY_TRUNCATION_MARK = "…(query truncated)"

export function recallQueryPreview(query: string): string {
  const points = Array.from(query)
  if (points.length <= RECALL_QUERY_PREVIEW_CHARS) return query
  const room = RECALL_QUERY_PREVIEW_CHARS - Array.from(RECALL_QUERY_TRUNCATION_MARK).length
  return `${points.slice(0, Math.max(0, room)).join("")}${RECALL_QUERY_TRUNCATION_MARK}`
}

export type SessionEventType =
  | "session_created"
  | "user_message"
  | "assistant_message"

  | "assistant_pending"
  | "tool_call"
  | "tool_result"
  | "memory_write"
  | "memory_recall"
  | "compaction"
  | "error"

export interface EventEnvelope {
  id: string

  seq: number

  ts: string
}

export type SessionEvent = EventEnvelope &
  (
    | { type: "session_created"; data: { cwd: string; model: string } }
    | { type: "user_message"; data: { text: string; promptTail?: PromptTailNote } }
    | { type: "assistant_message"; data: { text: string; toolCalls?: ToolCall[]; thinking?: string } }

    | { type: "assistant_pending"; data: { model: string; step: number } }
    | { type: "tool_call"; data: { callId: string; name: string; args: unknown } }
    | { type: "tool_result"; data: { callId: string; name: string; ok: boolean; output: string } }
    | { type: "memory_write"; data: { memoryId: string; kind: string; text: string } }
    | { type: "memory_recall"; data: { memoryIds: string[]; query: string; text?: string } }
    | { type: "compaction"; data: { summary: string; firstKeptSeq: number } }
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

export interface MemoryEntry {
  id: string
  seq: number
  ts: string
  kind: MemoryKind
  text: string
  tags: string[]

  salience: number

  supersededBy?: string

  supersededIds?: string[]
}

export interface MemoryQuery {
  text: string
  limit?: number
  kinds?: MemoryKind[]

  includeSuperseded?: boolean
}

export interface MemoryHit {
  entry: MemoryEntry
  score: number

  source?: "memory" | "event"

  sourceSeq?: number

  origin?: MemoryOrigin
}

export interface MemoryOrigin {
  createdAt?: string
  updatedAt?: string
  confidence?: number
  sourceFrom?: number
  sourceTo?: number
}

export interface ToolResult {
  ok: boolean
  output: string
  warnings?: string[]
}

export interface ToolContext {
  cwd: string

  allowBash: boolean

  timeoutMs: number

  maxOutputChars: number

  remember?: (input: { kind: MemoryKind; text: string; tags?: string[]; salience?: number }) => MemoryEntry

  recall?: (query: MemoryQuery) => MemoryHit[]

  setCleanup?: (fn: () => void) => void
}

export type TruncateMode = "head" | "tail" | "head-tail"

export interface ToolSpec {
  name: string
  description: string

  summary?: string

  parameters: JsonSchema

  hidden?: boolean
  timeoutMs?: number

  maxOutputChars?: number

  parallel?: boolean

  truncateMode?: TruncateMode

  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>
}
