import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent"
import type { AgentSession, ToolDefinition } from "@earendil-works/pi-coding-agent"
import {
  createAssistantMessageEventStream,
  createProvider,
  getSystemMessageText,
} from "@earendil-works/pi-ai"
import type {
  AssistantMessage,
  AssistantMessageEventStream,
  Message,
  JsonObject,
  Model,
  TranscriptContext,
  Usage,
} from "@earendil-works/pi-ai"
import type { Session } from "./log.ts"
import type { MemoryStore } from "./memory.ts"
import {
  emitPromptTailLog,
  promptTailMetrics,
  promptTailNote,
  stripPromptTailTally,
  type PromptTailTally,
} from "../memory/prompt-tail.ts"
import { clipChars } from "../memory/events.ts"
import { turnReinforce } from "../memory/decay.ts"
import { recallLine } from "../memory/provenance.ts"
import { latestCompactionBoundary, windowStart as sharedWindowStart } from "../memory/window.ts"
import { beginSlow, timed } from "../server/slow-op.ts"
import type { TurnPhase } from "../server/turn-phase.ts"
import { compactionBudgetFor, contextWindowForModel } from "../settings/models.ts"
import { getIntSetting } from "../settings/settings.ts"
import { executeTool, toLlmTools } from "./tools.ts"
import { createTurnMeter } from "./turn-usage.ts"
import type { TurnMeter, TurnUsage } from "./turn-usage.ts"
import type {
  LlmClient,
  LlmCompleteRequest,
  LlmContentPart,
  LlmDelta,
  LlmMessage,
  LlmResponse,
  LlmToolCall,
  MemoryEntry,
  MemoryHit,
  MemoryKind,
  MemoryQuery,
  SessionEvent,
  ToolCall,
  ToolContext,
  ToolResult,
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
  | "appendMemoryRecall"
  | "appendCompaction"
  | "appendError"
> & { contextEvents?: () => { events: SessionEvent[] } }

export interface AgentMemory {
  remember(input: { kind: MemoryKind; text: string; tags?: string[] }): MemoryEntry
  recall(query: MemoryQuery): MemoryHit[]
  reinforce?(ids: readonly string[]): void
}

export interface AgentRunOptions {
  sessionId: string
  input: string
  llm: LlmClient
  tools: ToolSpec[]
  cwd?: string
  maxSteps?: number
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
  agentDir?: string
  maxRecall?: number
  onDelta?: LlmDelta
  onPhase?: (phase: TurnPhase, tool?: string) => void
  onTurnUsage?: (usage: TurnUsage) => void
  onLogAppend?: () => void
  onCompaction?: (record: CompactionRecord) => void
  signal?: AbortSignal
}

const DEFAULT_MAX_STEPS = 12
export {
  COMPACTION_RESERVE_TOKENS,
  DEFAULT_MAX_RECALL,
  RECALL_BLOCK_MAX_CHARS,
  REPLAY_TOOL_CHARS,
  SDK_MAX_TOKENS,
} from "../settings/defaults.ts"

export const RECALL_HEADER = "Recalled memory:"
export const RECALL_TRUNCATION_MARK = "…(entry truncated)"
export const COMPACTION_SUMMARY_MAX_CHARS = 16_000
export const COMPACTION_SUMMARY_TRUNCATION_MARK = "\n…(summary truncated)"
export const COMPACTION_SUMMARY_HEADER = "Earlier context was compacted into this summary:"
export const COMPACTION_SUMMARY_SECTIONS = ["已完成", "决策与约束", "活跃分支与文件", "待办"] as const
export const LIVE_KEEP_RECENT_TOKENS = 60_000
export const POINTER_MIN_CHARS = 400
export const POINTER_KEEP_TURNS = 3
export const RECALL_KEEP_TURNS = 3
export const RECALL_POINTER_PREFIX = "[recalled:"
const RECALL_TAIL_MIN_CHARS = 120
const recallTail = (dropped: number): string => `\n…(${dropped} more withheld; use search_context for the rest)`
const TOOL_TIMEOUT_MS = 10_000
const TOOL_OUTPUT_CHARS = 8_000
const SDK_PROVIDER = "ctrl"
const SDK_MODEL_ID = "ctrl"
export const SDK_CONTEXT_WINDOW = 1_000_000

const STEP_LIMIT_NOTE = "[Maximum steps reached; stopping the tool loop.]"

export const MAX_EMPTY_ATTEMPTS = 3

export const EMPTY_RESPONSE_NOTE = "model returned an empty response after retries"

export function isEmptyAnswer(response: { text: string; toolCalls?: readonly unknown[] }): boolean {
  return response.text.trim() === "" && (response.toolCalls ?? []).length === 0
}

export async function runAgent(opts: DurableAgentRunOptions): Promise<AgentRunResult> {
  const { session } = opts
  const cwd = opts.cwd ?? process.cwd()
  const maxSteps = positiveInteger(opts.maxSteps ?? environmentMaxSteps() ?? DEFAULT_MAX_STEPS, DEFAULT_MAX_STEPS)
  const memoriesWritten: string[] = []
  const memoriesRecalled: string[] = []
  const seqByEntry = new Map<string, number>()
  const pendingWrites: PendingLogWrite[] = []
  let usage: LlmUsage = zeroUsage()
  const meter = createTurnMeter()
  let steps = 0
  let toolCalls = 0
  let compacted = false
  let lastText = ""
  let emptyResponses = 0
  let failure: Error | undefined
  let inCompaction = false

  failDanglingCalls(session, readContextEvents(session))
  const contextSource = readContextEvents(session)
  const prepared = timed(
    "turn.context",
    () => {
      const built = buildHistoryWithStats(contextSource)
      return { history: built.history, windowStart: windowOf(contextSource), tail: built.tail }
    },
    () => ({ events: contextSource.length, chars: contextChars(contextSource) }),
  )
  const history = prepared.history
  const windowStart = prepared.windowStart
  const reinforce = turnReinforce(opts.memory)
  const userEvent = session.appendUserMessage(
    opts.input,
    promptTailNote(opts.promptTail ?? "", opts.promptTailFocusIds ?? []),
  )
  pendingWrites.push({ seq: userEvent.seq, role: "user" })
  const recallBlock = recallInto(opts, session, memoriesRecalled, userEvent.seq, reinforce)
  const toolContext = buildToolContext(opts, session, memoriesWritten, memoriesRecalled, reinforce)
  const budget = compactionBudgetFor(opts.llm.model, getIntSetting("compactionReserveTokens"))
  const settingsManager = SettingsManager.inMemory({
    compaction: {
      enabled: true,
      reserveTokens: budget.reserveTokens,
      keepRecentTokens: Math.min(budget.keepRecentTokens, LIVE_KEEP_RECENT_TOKENS),
    },
    retry: { enabled: false },
    enableInstallTelemetry: false,
    enableAnalytics: false,
    quietStartup: true,
  })
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: opts.agentDir ?? cwd,
    settingsManager,
    noExtensions: true,
    noPromptTemplates: true,
    noThemes: true,
    ...(opts.systemPrompt !== undefined ? { systemPrompt: opts.systemPrompt } : {}),
  })
  await loader.reload()

  const model = sdkModel(opts.llm.model)
  const modelTools = toLlmTools(opts.tools)
  const completeTurn = async (
    context: TranscriptContext,
    signal: AbortSignal | undefined,
    stream: AssistantMessageEventStream,
  ): Promise<TurnAnswer> => {
    const compacting = inCompaction
    if (!compacting) {
      steps += 1
      session.appendAssistantPending({ model: opts.llm.model, step: steps - 1 })
      opts.onPhase?.("waiting")
    }
    const request: LlmCompleteRequest = {
      messages: toWire(context.messages),
      ...(compacting ? {} : { tools: modelTools }),
      ...(signal !== undefined ? { signal } : {}),
    }
    const streamed = !compacting ? opts.llm.completeStream : undefined
    const live = streamed === undefined ? undefined : openStream(stream)
    const runOnce = async (): Promise<LlmResponse> =>
      streamed !== undefined && live !== undefined
        ? streamed.call(opts.llm, request, (text, info) => {
            if (info?.reset === true) resetStream(live)
            else if (info?.kind === "thinking") pushStreamThinking(stream, live, text)
            else pushStreamText(stream, live, text)
            if (text !== "") {
              const reading = meter.delta(text.length)
              if (reading !== undefined) opts.onTurnUsage?.(reading)
            }
            opts.onPhase?.(info?.reset === true ? "retrying" : info?.kind === "thinking" ? "thinking" : "writing")
            opts.onDelta?.(text, info)
          })
        : opts.llm.complete(request)
    let response = await runOnce()
    usage = addUsage(usage, response.usage)
    noteCompletedStep(meter, response.usage, opts.onTurnUsage)
    if (!compacting) {
      let attempts = 0
      while (attempts < MAX_EMPTY_ATTEMPTS - 1 && isEmptyAnswer(response)) {
        attempts += 1
        emptyResponses += 1
        if (live !== undefined) resetStream(live)
        opts.onPhase?.("retrying")
        opts.onDelta?.("", { reset: true })
        response = await runOnce()
        usage = addUsage(usage, response.usage)
        noteCompletedStep(meter, response.usage, opts.onTurnUsage)
      }
      if (live !== undefined) pushStreamTextEnd(stream, live)
      if (isEmptyAnswer(response)) session.appendError({ message: EMPTY_RESPONSE_NOTE, fatal: false })
    } else if (live !== undefined) {
      pushStreamTextEnd(stream, live)
    }
    const answered = toAssistantMessage(response, steps >= maxSteps)
    if (!compacting) {
      lastText = answered.text
      if (live === undefined) {
        if (response.thinking !== undefined && response.thinking !== "") {
          opts.onDelta?.(response.thinking, { kind: "thinking" })
        }
        if (answered.text !== "") opts.onDelta?.(answered.text)
      }
      const logged = session.appendAssistantMessage({
        text: answered.text,
        ...(answered.calls.length > 0 ? { toolCalls: answered.calls } : {}),
        ...(response.thinking !== undefined && response.thinking !== "" ? { thinking: response.thinking } : {}),
      })
      pendingWrites.push({ seq: logged.seq, role: "assistant" })
      opts.onDelta?.("", { reset: true })
    }
    return { message: answered.message, live }
  }

  const answer = (context: TranscriptContext, signal: AbortSignal | undefined): AssistantMessageEventStream => {
    const stream = createAssistantMessageEventStream()
    void (async () => {
      let result: TurnAnswer
      try {
        result = await completeTurn(context, signal, stream)
      } catch (error) {
        const failed = recordFailure(
          error,
          session,
          inCompaction,
          (value) => {
            failure = value
          },
          opts.signal?.aborted === true || signal?.aborted === true,
        )
        stream.push({ type: "error", reason: "error", error: failed })
        stream.end(failed)
        return
      }
      if (result.live === undefined) replayAnswer(stream, result.message)
      else closeStream(stream, result.live, result.message)
      stream.push({
        type: "done",
        reason: result.message.stopReason as "stop" | "toolUse" | "length",
        message: result.message,
      })
      stream.end(result.message)
    })()
    return stream
  }

  const provider = createProvider({
    id: SDK_PROVIDER,
    name: SDK_PROVIDER,
    auth: { apiKey: { name: SDK_PROVIDER, resolve: async () => ({ auth: {} }) } },
    models: [model],
    api: { stream: (_requestModel, context, options) => answer(context, options?.signal), streamSimple: (_requestModel, context, options) => answer(context, options?.signal) },
  })

  const modelRuntime = await ModelRuntime.create({ modelsPath: null, allowModelNetwork: false })
  modelRuntime.registerNativeProvider(provider)

  const sessionManager = SessionManager.inMemory(cwd)
  for (const item of history) {
    const entryId = sessionManager.appendMessage(item.message)
    if (item.seq !== undefined) seqByEntry.set(entryId, item.seq)
  }

  const steering: { session?: AgentSession } = {}
  const customTools = buildSdkTools(opts, toolContext, session, {
    onCall: () => {
      toolCalls += 1
    },
    note: (write) => {
      pendingWrites.push(write)
    },
    steer: (text) => {
      void steering.session?.steer(text)
    },
  })

  const created = await createAgentSession({
    cwd,
    agentDir: opts.agentDir ?? cwd,
    model,
    thinkingLevel: "off",
    modelRuntime,
    resourceLoader: loader,
    sessionManager,
    settingsManager,
    customTools,
    noTools: "all",
    tools: customTools.map((tool) => tool.name),
  })
  const agent = created.session
  steering.session = agent

  const unsubscribe = agent.subscribe((event) => {
    switch (event.type) {
      case "message_end":
        syncSeqByEntry(seqByEntry, sessionManager.getBranch(), pendingWrites)
        break
      case "compaction_start":
        inCompaction = true
        opts.onPhase?.("compacting")
        opts.onLogAppend?.()
        break
      case "compaction_end": {
        inCompaction = false
        opts.onPhase?.("waiting")
        opts.onLogAppend?.()
        if (event.result === undefined) break
        const branch = sessionManager.getBranch()
        syncSeqByEntry(seqByEntry, branch, pendingWrites)
        const stored = recordCompaction(opts, session, event.result, {
          seqByEntry,
          branch,
          windowStart,
          turnSeq: userEvent.seq,
        })
        if (stored) compacted = true
        break
      }
      default:
        break
    }
  })

  try {
    const prompt = recallBlock === "" ? opts.input : `${opts.input}\n\n${recallBlock}`
    const tail = opts.promptTail ?? ""
    emitPromptTailLog(promptTailMetrics(tail, prepared.tail))
    await agent.prompt(tail === "" ? prompt : `${prompt}\n\n${tail}`)
  } finally {
    unsubscribe()
    agent.dispose()
  }

  if (failure !== undefined) throw failure

  return {
    sessionId: opts.sessionId || session.sessionId,
    reply: lastText,
    steps,
    toolCalls,
    memoriesWritten,
    memoriesRecalled,
    compacted,
    usage,
  }
}

interface PendingLogWrite {
  seq: number
  role: "user" | "assistant" | "toolResult"
  callId?: string
}

interface BranchEntry {
  id: string
  parentId: string | null
  type: string
  message?: unknown
}

export interface CompactionCut {
  firstKeptSeq: number
  via: "entry" | "ancestor" | "turn"
}

function syncSeqByEntry(
  seqByEntry: Map<string, number>,
  branch: readonly BranchEntry[],
  pending: PendingLogWrite[],
): void {
  if (pending.length === 0) return
  for (const entry of branch) {
    if (entry.type !== "message") continue
    if (seqByEntry.has(entry.id)) continue
    const index = pending.findIndex((write) => matchesWrite(write, entry.message))
    if (index < 0) continue
    const write = pending[index]
    if (write === undefined) continue
    seqByEntry.set(entry.id, write.seq)
    pending.splice(index, 1)
  }
}

function matchesWrite(write: PendingLogWrite, message: unknown): boolean {
  if (!isRecord(message)) return false
  if (message.role !== write.role) return false
  return write.callId === undefined || message.toolCallId === write.callId
}

export function resolveCompactionBoundary(input: {
  firstKeptEntryId: string | undefined
  seqByEntry: Map<string, number>
  branch: readonly BranchEntry[]
  windowStart: number
  turnSeq?: number
}): CompactionCut | undefined {
  const direct = input.firstKeptEntryId === undefined ? undefined : input.seqByEntry.get(input.firstKeptEntryId)
  const nearest = direct ?? nearestAncestorSeq(input.branch, input.seqByEntry, input.firstKeptEntryId)
  const fallback = input.turnSeq !== undefined && input.turnSeq > input.windowStart ? input.turnSeq : undefined
  const candidate = nearest ?? fallback
  if (candidate === undefined || !Number.isFinite(candidate) || candidate <= input.windowStart) return undefined
  return {
    firstKeptSeq: Math.trunc(candidate),
    via: direct !== undefined ? "entry" : nearest !== undefined ? "ancestor" : "turn",
  }
}

function nearestAncestorSeq(
  branch: readonly BranchEntry[],
  seqByEntry: Map<string, number>,
  fromId: string | undefined,
): number | undefined {
  if (fromId === undefined) return undefined
  const byId = new Map(branch.map((entry) => [entry.id, entry]))
  const seen = new Set<string>()
  let current = byId.get(fromId)
  while (current !== undefined && !seen.has(current.id)) {
    seen.add(current.id)
    if (current.type === "message") {
      const seq = seqByEntry.get(current.id)
      if (seq !== undefined && Number.isFinite(seq)) return seq
    }
    current = current.parentId === null ? undefined : byId.get(current.parentId)
  }
  return undefined
}

function recordCompaction(
  opts: DurableAgentRunOptions,
  session: SessionSink,
  result: { summary: string; firstKeptEntryId?: string; tokensBefore?: number; estimatedTokensAfter?: number },
  context: {
    seqByEntry: Map<string, number>
    branch: readonly BranchEntry[]
    windowStart: number
    turnSeq?: number
  },
): boolean {
  const boundary = resolveCompactionBoundary({
    firstKeptEntryId: result.firstKeptEntryId,
    seqByEntry: context.seqByEntry,
    branch: context.branch,
    windowStart: context.windowStart,
    ...(context.turnSeq !== undefined ? { turnSeq: context.turnSeq } : {}),
  })
  if (process.env.CTRL_CACHE_LOG === "1" || boundary === undefined || boundary.via !== "entry") {
    process.stderr.write(
      `ctrl: compaction before=${result.tokensBefore ?? "?"} after=${result.estimatedTokensAfter ?? "?"} cut=${result.firstKeptEntryId ?? "?"} keptFromSeq=${boundary?.firstKeptSeq ?? "?"} via=${boundary?.via ?? "none"} windowStart=${context.windowStart}\n`,
    )
  }
  if (boundary === undefined) return false
  const record: CompactionRecord = {
    summary: structureCompactionSummary(result.summary),
    firstKeptSeq: boundary.firstKeptSeq,
    fromSeq: context.windowStart,
    toSeq: boundary.firstKeptSeq - 1,
    ...(result.tokensBefore !== undefined ? { tokensBefore: result.tokensBefore } : {}),
    ...(result.estimatedTokensAfter !== undefined ? { tokensAfter: result.estimatedTokensAfter } : {}),
  }
  session.appendCompaction({ summary: record.summary, firstKeptSeq: record.firstKeptSeq })
  opts.onCompaction?.(record)
  return true
}

function recordFailure(
  error: unknown,
  session: SessionSink,
  inCompaction: boolean,
  save: (error: Error) => void,
  aborted: boolean,
): AssistantMessage {
  const detail = error instanceof Error ? error.message : String(error)
  const message = detail.startsWith("LLM request failed") ? detail : `LLM request failed: ${detail}`
  if (inCompaction) {
    process.stderr.write(`ctrl: compaction request failed: ${message}\n`)
    if (!aborted) session.appendError({ message: `compaction failed: ${message}`, fatal: false })
  } else {
    if (!aborted) session.appendError({ message, fatal: true })
    save(new Error(message))
  }
  return {
    role: "assistant",
    content: [],
    api: SDK_PROVIDER,
    provider: SDK_PROVIDER,
    model: SDK_MODEL_ID,
    usage: zeroSdkUsage(),
    stopReason: "error",
    errorMessage: message,
    timestamp: Date.now(),
  }
}

interface TurnAnswer {
  message: AssistantMessage
  live: LiveAnswer | undefined
}

export interface LiveAnswer {
  partial: AssistantMessage
  textIndex: number
  text: string
  textOpen: boolean
  thinkingIndex: number
  thinking: string
  thinkingOpen: boolean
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

function replayAnswer(stream: AssistantMessageEventStream, message: AssistantMessage): void {
  const partial: AssistantMessage = { ...message, content: [], stopReason: "pending" }
  stream.push({ type: "start", partial })
  for (let index = 0; index < message.content.length; index += 1) {
    const block = message.content[index]
    if (block === undefined) continue
    if (block.type === "text") {
      partial.content = [...partial.content, { type: "text", text: "" }]
      stream.push({ type: "text_start", contentIndex: index, partial })
      partial.content[index] = { type: "text", text: block.text }
      stream.push({ type: "text_delta", contentIndex: index, delta: block.text, partial })
      stream.push({ type: "text_end", contentIndex: index, content: block.text, partial })
      continue
    }
    if (block.type === "toolCall") {
      partial.content = [
        ...partial.content,
        { type: "toolCall", id: block.id, name: block.name, arguments: block.arguments },
      ]
      stream.push({ type: "toolcall_start", contentIndex: index, partial })
      stream.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial })
    }
  }
}

function toAssistantMessage(response: LlmResponse, limited: boolean): { text: string; calls: ToolCall[]; message: AssistantMessage } {
  const calls: ToolCall[] = response.toolCalls.map((call) => ({ callId: call.callId, name: call.name, args: call.args }))
  const keepCalls = calls.length > 0 && !limited
  const text = limited && calls.length > 0 ? `${response.text}${response.text ? "\n\n" : ""}${STEP_LIMIT_NOTE}` : response.text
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

export const STOPPED_TOOL_OUTPUT = "stopped by the user before the tool finished"

function untilAborted(work: Promise<ToolResult>, signal: AbortSignal | undefined): Promise<ToolResult> {
  const stopped = (): ToolResult => ({ ok: false, output: STOPPED_TOOL_OUTPUT })
  if (signal === undefined) return work
  if (signal.aborted) return Promise.resolve(stopped())
  return new Promise<ToolResult>((resolve) => {
    const onAbort = (): void => {
      resolve(stopped())
    }
    signal.addEventListener("abort", onAbort, { once: true })
    void work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      () => {
        signal.removeEventListener("abort", onAbort)
        resolve(stopped())
      },
    )
  })
}

function buildSdkTools(
  opts: DurableAgentRunOptions,
  toolContext: ToolContext,
  session: SessionSink,
  hooks: { onCall: () => void; note: (write: PendingLogWrite) => void; steer: (text: string) => void },
): ToolDefinition[] {
  return opts.tools
    .filter((tool) => !tool.hidden)
    .map((tool) => ({
      name: tool.name,
      label: tool.name,
      description: tool.description,
      parameters: relaxSchema(tool.parameters) as never,
      executionMode: (tool.parallel === true ? "parallel" : "sequential") as "sequential",
      execute: async (toolCallId: string, params: never) => {
        const args = (params ?? {}) as Record<string, unknown>
        const call: ToolCall = { callId: toolCallId, name: tool.name, args }
        hooks.onCall()
        opts.onProgress?.(`tool ${tool.name}`)
        session.appendToolCall(call)
        opts.onPhase?.("tool", tool.name)
        opts.onLogAppend?.()
        const after = session.events().length
        let result: ToolResult
        const span = beginSlow("turn.tool")
        try {
          result = await untilAborted(executeTool(tool, args, toolContext), opts.signal)
        } catch (error) {
          result = { ok: false, output: error instanceof Error ? error.message : String(error) }
        } finally {
          span.end({ tool: tool.name })
        }
        const loggedResult = session.appendToolResult({ callId: toolCallId, name: tool.name, ok: result.ok, output: result.output })
        opts.onPhase?.("waiting")
        opts.onLogAppend?.()
        hooks.note({ seq: loggedResult.seq, role: "toolResult", callId: toolCallId })
        for (const event of session.events().slice(after)) {
          if (event.type === "user_message") {
            hooks.note({ seq: event.seq, role: "user" })
            hooks.steer(event.data.text)
          }
        }
        return {
          content: [{ type: "text" as const, text: result.output }],
          details: {},
          ...(result.ok ? {} : { isError: true }),
        }
      },
    }))
}

function relaxSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const relaxed: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(schema)) {
    if (key === "additionalProperties") continue
    if (Array.isArray(value)) {
      relaxed[key] = value.map((item) => (isRecord(item) ? relaxSchema(item) : item))
      continue
    }
    relaxed[key] = isRecord(value) ? relaxSchema(value) : value
  }
  return relaxed
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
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

function toWire(messages: readonly Message[]): LlmMessage[] {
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

function recallInto(
  opts: DurableAgentRunOptions,
  session: SessionSink,
  recalled: string[],
  currentSeq: number | undefined, reinforce: (ids: readonly string[]) => void,
): string {
  const memory = opts.memory
  if (memory === undefined) return ""
  const maxRecall = opts.maxRecall ?? getIntSetting("maxRecall")
  if (maxRecall <= 0) return ""
  try {
    const hits = withoutCurrentTurn(memory.recall({ text: opts.input, limit: maxRecall }), currentSeq)
    const selected = capMemories(hits, maxRecall)
    const rendered = renderRecall(selected)
    const block = rendered.text
    const ids = rendered.hits.map((hit) => hit.entry.id)
    reinforce(ids)
    recalled.push(...ids)
    session.appendMemoryRecall({ memoryIds: ids, query: opts.input, ...(block !== "" ? { text: block } : {}) })
    return block
  } catch (error) {
    session.appendError({ message: `memory recall failed: ${errorMessage(error)}`, fatal: false })
    session.appendMemoryRecall({ memoryIds: [], query: opts.input })
    return ""
  }
}

function buildToolContext(
  opts: DurableAgentRunOptions,
  session: SessionSink,
  written: string[],
  recalled: string[],
  reinforce: (ids: readonly string[]) => void,
): ToolContext {
  const context: ToolContext = {
    cwd: opts.cwd ?? process.cwd(),
    allowBash: opts.allowBash === true,
    timeoutMs: TOOL_TIMEOUT_MS,
    maxOutputChars: TOOL_OUTPUT_CHARS,
  }
  const memory = opts.memory
  if (memory === undefined) return context
  context.remember = (input) => {
    const entry = memory.remember(input)
    written.push(entry.id)
    session.appendMemoryWrite({ memoryId: entry.id, kind: entry.kind, text: entry.text })
    return entry
  }
  context.recall = (query) => {
    const hits = memory.recall(query)
    const ids = hits.map((hit) => hit.entry.id)
    reinforce(ids)
    recalled.push(...ids)
    session.appendMemoryRecall({ memoryIds: ids, query: query.text })
    return hits
  }
  return context
}

function readContextEvents(session: SessionSink): SessionEvent[] {
  return session.contextEvents === undefined ? session.events() : session.contextEvents().events
}

function failDanglingCalls(session: SessionSink, events: SessionEvent[]): void {
  const answered = new Set(events.filter((event) => event.type === "tool_result").map((event) => event.data.callId))
  const seen = new Set<string>()
  const fail = (callId: string, name: string): void => {
    if (answered.has(callId) || seen.has(callId)) return
    seen.add(callId)
    session.appendToolResult({
      callId,
      name,
      ok: false,
      output: "Interrupted before tool completion; not re-executed to avoid repeating side effects.",
    })
  }
  for (const event of events) {
    if (event.type === "tool_call") {
      fail(event.data.callId, event.data.name)
      continue
    }
    if (event.type !== "assistant_message") continue
    for (const call of event.data.toolCalls ?? []) fail(call.callId, call.name)
  }
}

function sdkModel(name: string): Model<string> {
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

function zeroSdkUsage(): Usage {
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

export function sourceSeqOf(hit: MemoryHit): number | undefined {
  if (typeof hit.sourceSeq === "number" && Number.isFinite(hit.sourceSeq)) return Math.trunc(hit.sourceSeq)
  if (hit.source === "event" && typeof hit.entry.seq === "number" && Number.isFinite(hit.entry.seq)) return Math.trunc(hit.entry.seq)
  return undefined
}

export function withoutCurrentTurn(hits: MemoryHit[], currentSeq?: number): MemoryHit[] {
  if (currentSeq === undefined || !Number.isFinite(currentSeq)) return hits
  const cutoff = Math.trunc(currentSeq)
  return hits.filter((hit) => {
    const seq = sourceSeqOf(hit)
    return seq === undefined || seq < cutoff
  })
}

function contextChars(events: readonly SessionEvent[]): number {
  let chars = 0
  for (const event of events) {
    chars += event.type.length + 1
    const data = event.data as { text?: unknown; output?: unknown; summary?: unknown } | null
    if (data === null || typeof data !== "object") continue
    for (const field of ["text", "output", "summary"] as const) {
      const value = data[field]
      if (typeof value === "string") chars += value.length
    }
  }
  return chars
}

export function capMemories(hits: MemoryHit[], maxRecall: number, _maxChars?: number): MemoryHit[] {
  return hits.slice(0, positiveInteger(maxRecall, getIntSetting("maxRecall")))
}

export interface RecallRender {
  text: string
  hits: MemoryHit[]
}

export function renderRecall(hits: MemoryHit[]): RecallRender {
  if (!hits.length) return { text: "", hits: [] }
  const reservation = recallTail(hits.length).length
  const budget = getIntSetting("recallBlockMaxChars") - RECALL_HEADER.length - 1 - reservation
  const lines: string[] = []
  const kept: MemoryHit[] = []
  let used = 0
  for (const hit of hits) {
    const line = recallLine(hit)
    const cost = line.length + 1
    if (used + cost <= budget) {
      lines.push(line)
      kept.push(hit)
      used += cost
      continue
    }
    const room = budget - used - 1
    if (room >= RECALL_TAIL_MIN_CHARS + RECALL_TRUNCATION_MARK.length) {
      lines.push(`${line.slice(0, room - RECALL_TRUNCATION_MARK.length)}${RECALL_TRUNCATION_MARK}`)
      kept.push(hit)
      used += room
    }
  }
  const dropped = hits.length - lines.length
  const tail = dropped > 0 ? recallTail(dropped) : ""
  return { text: `${RECALL_HEADER}\n${lines.join("\n")}${tail}`, hits: kept }
}

export const renderMemories = (hits: MemoryHit[]): string => renderRecall(hits).text

export function addUsage(left: LlmUsage, right: LlmUsage): LlmUsage {
  return {
    promptTokens: left.promptTokens + right.promptTokens,
    completionTokens: left.completionTokens + right.completionTokens,
    totalTokens: left.totalTokens + right.totalTokens,
    cacheReadTokens: (left.cacheReadTokens ?? 0) + (right.cacheReadTokens ?? 0),
  }
}

function noteCompletedStep(meter: TurnMeter, usage: LlmUsage, sink: ((usage: TurnUsage) => void) | undefined): void {
  const rate = meter.finish(usage)
  if (rate !== undefined) sink?.(rate)
}

function zeroUsage(): LlmUsage {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0, cacheReadTokens: 0 }
}

function positiveInteger(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

function environmentMaxSteps(): number | undefined {
  const raw = process.env.PI_DURABLE_MAX_STEPS
  if (!raw) return undefined
  const value = Number.parseInt(raw, 10)
  return Number.isInteger(value) && value > 0 ? value : undefined
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function asAgentMemory(store: MemoryStore): AgentMemory {
  return {
    remember: (input) => store.add(input),
    recall: (query) => store.search(query),
  }
}
