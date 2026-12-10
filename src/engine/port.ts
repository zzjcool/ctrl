import type { TurnPhase } from "../shared/turn-phase.ts"
import type { AgentRunResult, CompactionRecord } from "./sdk-agent.ts"
import type { TurnUsage } from "./turn-usage.ts"
import type {
  AgentMemory,
  LlmClient,
  LlmDelta,
  PromptTailNote,
  SessionEvent,
  ToolCall,
  ToolSpec,
} from "./types.ts"

export interface EngineUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  cacheReadTokens?: number
}

export interface EngineDelta {
  text: string
  kind: "text" | "thinking"
  reset: boolean
}

export interface EngineContextInfo {
  sessionId: string
  eventCount: number
  lastSeq: number
  compacted: boolean
}

export interface EngineSink {
  sessionId: string
  events(): SessionEvent[]
  contextEvents?: () => { events: SessionEvent[] }
  appendUserMessage(text: string, promptTail?: PromptTailNote): SessionEvent
  appendAssistantMessage(input: { text: string; toolCalls?: ToolCall[]; thinking?: string }): SessionEvent
  appendAssistantPending(input: { model: string; step: number }): SessionEvent
  appendToolCall(input: { callId: string; name: string; args: unknown }): SessionEvent
  appendToolResult(input: { callId: string; name: string; ok: boolean; output: string }): SessionEvent
  appendMemoryWrite(input: { memoryId: string; kind: string; text: string }): SessionEvent
  appendCompaction(input: { summary: string; firstKeptSeq: number }): SessionEvent
  appendError(input: { message: string; fatal: boolean }): SessionEvent
}

export interface EngineTurnRequest {
  sink: EngineSink
  input: string
  llm: LlmClient
  tools: ToolSpec[]
  sessionId?: string
  cwd?: string
  allowBash?: boolean
  memory?: AgentMemory
  systemPrompt?: string
  promptTail?: string
  promptTailFocusIds?: readonly string[]
  agentDir?: string
  signal?: AbortSignal
  onDelta?: LlmDelta
  onProgress?: (line: string) => void
  onPhase?: (phase: TurnPhase, tool?: string) => void
  onTurnUsage?: (usage: TurnUsage) => void
  onLogAppend?: () => void
  onCompaction?: (record: CompactionRecord) => void
}

export interface EngineTurnHandle {
  readonly sessionId: string
  readonly sink: EngineSink
  readonly request: EngineTurnRequest
  readonly signal: AbortSignal
  readonly stream: AsyncIterable<EngineDelta>
}

export interface EnginePort {
  open(request: EngineTurnRequest): EngineTurnHandle
  submit(handle: EngineTurnHandle): Promise<AgentRunResult>
  stream(handle: EngineTurnHandle): AsyncIterable<EngineDelta>
  abort(handle: EngineTurnHandle, reason?: string): void
  usage(handle: EngineTurnHandle): EngineUsage
  context(handle: EngineTurnHandle): EngineContextInfo
}
