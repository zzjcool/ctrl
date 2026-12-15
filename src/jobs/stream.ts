import { DEFAULT_TAIL_LINES } from "./store.ts"
import { argsSummary, asRecord, collapse, contentText, logBlock, resultSummary } from "../workers/format.ts"

export { MAX_FIELD_CHARS, argsSummary, collapse, resultSummary } from "../workers/format.ts"

export interface RenderStreamOptions {
  maxLines?: number
}

type JsonRecord = Record<string, unknown>

function parseEvent(line: string): JsonRecord | undefined {
  const text = line.trim()
  if (!text.startsWith("{")) return undefined
  try {
    const parsed: unknown = JSON.parse(text)
    const record = asRecord(parsed)
    if (record === undefined) return undefined
    return typeof record.type === "string" ? record : undefined
  } catch {
    return undefined
  }
}

function assistantText(message: unknown): string {
  const record = asRecord(message)
  if (record === undefined) return ""
  if (record.role !== "assistant") return ""
  return contentText(record.content)
}

function thinkingText(message: unknown): string {
  const record = asRecord(message)
  if (record === undefined) return ""
  const content = record.content
  if (!Array.isArray(content)) {
    if (typeof record.thinking === "string") return record.thinking
    return typeof record.reasoning_content === "string" ? record.reasoning_content : ""
  }
  const parts: string[] = []
  for (const part of content) {
    const block = asRecord(part)
    if (block === undefined) continue
    if (block.type !== "thinking") continue
    if (typeof block.thinking === "string") parts.push(block.thinking)
    else if (typeof block.text === "string") parts.push(block.text)
  }
  return parts.join("\n")
}

function tail(lines: string[], max: number): string {
  if (!Number.isFinite(max) || max <= 0) return lines.join("\n")
  return lines.slice(Math.max(0, lines.length - Math.floor(max))).join("\n")
}

interface StreamState {
  lines: string[]
  seen: Set<string>
  pending: string
  pendingKind: string
  sawText: boolean
  sawThinking: boolean
}

function flushPending(state: StreamState): void {
  const kind = state.pendingKind === "thinking" ? "thinking" : "assistant"
  const raw = state.pending
  state.pending = ""
  state.pendingKind = ""
  const body = kind === "assistant" ? logBlock(raw) : collapse(raw)
  if (body !== "") state.lines.push(`${kind}: ${body}`)
}

function appendDelta(state: StreamState, kind: "text" | "thinking", delta: string): void {
  if (state.pendingKind !== "" && state.pendingKind !== kind) flushPending(state)
  state.pendingKind = kind
  state.pending += delta
}

function messageEndLines(state: StreamState, event: JsonRecord): void {
  const message = asRecord(event.message)
  const assistant = message !== undefined && message.role === "assistant"
  const hadText = state.pendingKind === "text" && state.pending.trim() !== ""
  const hadThinking = state.pendingKind === "thinking" && state.pending.trim() !== ""
  if (state.pending.trim() !== "") flushPending(state)
  if (!assistant) return
  if (!state.sawThinking && !hadThinking) {
    const thought = thinkingText(message)
    if (thought.trim() !== "") state.lines.push(`thinking: ${collapse(thought)}`)
  }
  if (!state.sawText && !hadText) {
    const body = assistantText(message)
    if (body.trim() !== "") state.lines.push(`assistant: ${logBlock(body)}`)
  }
}

function toolCallLines(state: StreamState, event: JsonRecord): void {
  flushPending(state)
  const callId = typeof event.toolCallId === "string" ? event.toolCallId : typeof event.id === "string" ? event.id : ""
  if (callId !== "" && state.seen.has(callId)) return
  if (callId !== "") state.seen.add(callId)
  const name = typeof event.toolName === "string" ? event.toolName : typeof event.name === "string" ? event.name : "tool"
  const summary = argsSummary(event.args)
  state.lines.push(summary === "" ? `→ ${name}` : `→ ${name}: ${summary}`)
}

function applyEvent(state: StreamState, event: JsonRecord): void {
  const type = typeof event.type === "string" ? event.type : ""
  if (type === "message_update") {
    const update = asRecord(event.assistantMessageEvent)
    if (update === undefined) return
    if (update.type === "text_delta" && typeof update.delta === "string") {
      state.sawText = true
      appendDelta(state, "text", update.delta)
    } else if (update.type === "thinking_delta" && typeof update.delta === "string") {
      state.sawThinking = true
      appendDelta(state, "thinking", update.delta)
    }
    return
  }
  if (type === "message_start") {
    state.sawText = false
    state.sawThinking = false
    return
  }
  if (type === "message_end") {
    messageEndLines(state, event)
    return
  }
  if (type === "tool_execution_start" || type === "tool_call") {
    toolCallLines(state, event)
    return
  }
  if (type === "tool_execution_end") {
    flushPending(state)
    const summary = resultSummary(event.result)
    state.lines.push(summary === "" ? "← (no output)" : `← ${summary}`)
    return
  }
  if (type === "turn_end" || type === "agent_end" || type === "agent_settled") flushPending(state)
}

export function renderStream(raw: string, opts: RenderStreamOptions = {}): string {
  const state: StreamState = {
    lines: [],
    seen: new Set<string>(),
    pending: "",
    pendingKind: "",
    sawText: false,
    sawThinking: false,
  }
  for (const line of raw.split("\n")) {
    if (line.trim() === "") continue
    const event = parseEvent(line)
    if (event === undefined) {
      flushPending(state)
      state.lines.push(line)
      continue
    }
    applyEvent(state, event)
  }
  flushPending(state)
  return tail(state.lines, opts.maxLines ?? DEFAULT_TAIL_LINES)
}
