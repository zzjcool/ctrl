import { promptTailNote } from "../memory/prompt-tail.ts"
import { errorMessage } from "../shared/strings.ts"
import { rememberWrite } from "./remember-write.ts"
import { createTurnMeter } from "./turn-usage.ts"
import type { TurnMeter, TurnUsage } from "./turn-usage.ts"
import type { AgentRunResult, DurableAgentRunOptions, SessionSink } from "./agent-types.ts"
import { STOPPED_TOOL_OUTPUT, executeTool, isDeclaredToModel, toolTextForModel, toLlmTools } from "./tools.ts"
import { createToolSlots } from "./tool-slots.ts"
import type {
  LlmCompleteRequest,
  LlmDeltaInfo,
  LlmMessage,
  LlmResponse,
  LlmToolCall,
  LlmUsage,
  SessionEvent,
  ToolCall,
  ToolContext,
  ToolResult,
  ToolSpec,
} from "./types.ts"
import { zeroPromptTailNote } from "./types.ts"

const TOOL_TIMEOUT_MS = 10_000
const TOOL_OUTPUT_CHARS = 8_000

export const MAX_EMPTY_ATTEMPTS = 3

export const DEFAULT_REPEAT_CALL_LIMIT = 3

export const EMPTY_RESPONSE_NOTE = "model returned an empty response after retries"

export { STOPPED_TOOL_OUTPUT }

type MinimalAgentRunOptions = DurableAgentRunOptions & {
  maxSteps?: number
  shouldStop?: (usage: LlmUsage) => boolean
  repeatCallLimit?: number
  isWriteTool?: (name: string) => boolean
  replayThinking?: boolean
}

export interface RepeatCallTracker {
  signature?: string
  count: number
}

function callSignature(call: Pick<ToolCall, "name" | "args">): string {
  return `${call.name}:${canonicalJson(call.args)}`
}

export function noteRepeatCall(tracker: RepeatCallTracker, call: Pick<ToolCall, "name" | "args">): number {
  const signature = callSignature(call)
  if (tracker.signature === signature) {
    tracker.count += 1
  } else {
    tracker.signature = signature
    tracker.count = 1
  }
  return tracker.count
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}

export function isEmptyAnswer(response: { text: string; toolCalls?: readonly unknown[] }): boolean {
  return response.text.trim() === "" && (response.toolCalls ?? []).length === 0
}

function zeroUsage(): LlmUsage {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0, cacheReadTokens: 0 }
}

export function addUsage(left: LlmUsage, right: LlmUsage): LlmUsage {
  return {
    promptTokens: left.promptTokens + right.promptTokens,
    completionTokens: left.completionTokens + right.completionTokens,
    totalTokens: left.totalTokens + right.totalTokens,
    cacheReadTokens: (left.cacheReadTokens ?? 0) + (right.cacheReadTokens ?? 0),
  }
}

interface RunState {
  opts: MinimalAgentRunOptions
  session: SessionSink
  toolContext: ToolContext
  modelTools: ReturnType<typeof toLlmTools>
  meter: TurnMeter
  usage: LlmUsage
  steps: number
  toolCalls: number
  lastText: string
  hasWrite: boolean
  repeat: RepeatCallTracker
}

export async function runMinimalAgent(opts: MinimalAgentRunOptions): Promise<AgentRunResult> {
  const session = opts.session
  const written: string[] = []
  const userEvent = ensureUserMessage(session, opts.input, opts.promptTail, opts.promptTailFocusIds)
  const run: RunState = {
    opts,
    session,
    toolContext: buildToolContext(opts, session, written, userEvent.seq),
    modelTools: toLlmTools(opts.tools),
    meter: createTurnMeter(),
    usage: zeroUsage(),
    steps: 0,
    toolCalls: 0,
    lastText: "",
    hasWrite: false,
    repeat: { count: 0 },
  }
  try {
    await drive(run)
  } catch (error) {
    throw failTurn(run, error)
  }
  return {
    sessionId: opts.sessionId || session.sessionId,
    reply: run.lastText,
    steps: run.steps,
    toolCalls: run.toolCalls,
    memoriesWritten: written,
    memoriesRecalled: [],
    compacted: false,
    usage: run.usage,
  }
}

async function drive(run: RunState): Promise<void> {
  const maxSteps = positiveStepLimit(run.opts.maxSteps)
  const repeatLimit = repeatCallLimitOf(run.opts.repeatCallLimit)
  for (;;) {
    if (maxSteps !== undefined && run.steps >= maxSteps) return
    if (run.opts.shouldStop?.(run.usage) === true) return
    if (!run.hasWrite && run.repeat.count >= repeatLimit) return
    run.steps += 1
    const response = await answer(run)
    const calls = logAnswer(run, response)
    if (calls.length === 0) return
    await runCalls(run, calls)
  }
}

function positiveStepLimit(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined
}

function repeatCallLimitOf(value: number | undefined): number {
  if (value === undefined) return DEFAULT_REPEAT_CALL_LIMIT
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : Number.POSITIVE_INFINITY
}

async function answer(run: RunState): Promise<LlmResponse> {
  const streamed = run.opts.llm.completeStream !== undefined
  let response = await ask(run, streamed)
  let attempts = 0
  while (attempts < MAX_EMPTY_ATTEMPTS - 1 && isEmptyAnswer(response)) {
    attempts += 1
    run.opts.onPhase?.("retrying")
    run.opts.onDelta?.("", { reset: true })
    response = await ask(run, streamed)
  }
  if (!streamed) {
    if (response.thinking !== undefined && response.thinking !== "") {
      run.opts.onDelta?.(response.thinking, { kind: "thinking" })
    }
    if (response.text !== "") run.opts.onDelta?.(response.text)
  }
  return response
}

async function ask(run: RunState, streamed: boolean): Promise<LlmResponse> {
  const request = buildRequest(run)
  run.opts.onPhase?.("waiting")
  const response = streamed ? await callStream(run, request) : await run.opts.llm.complete(request)
  run.usage = addUsage(run.usage, response.usage)
  noteStep(run.meter, response.usage, run.opts.onTurnUsage)
  return response
}

function callStream(run: RunState, request: LlmCompleteRequest): Promise<LlmResponse> {
  const stream = run.opts.llm.completeStream
  if (stream === undefined) return run.opts.llm.complete(request)
  return stream.call(run.opts.llm, request, (text, info) => forwardDelta(run, text, info))
}

function forwardDelta(run: RunState, text: string, info?: LlmDeltaInfo): void {
  if (info?.kind === "tool") {
    const name = info.tool?.name
    run.opts.onPhase?.("tool", name !== undefined && name !== "" ? name : undefined)
    run.opts.onDelta?.(text, info)
    return
  }
  if (text !== "") {
    const reading = run.meter.delta(text.length)
    if (reading !== undefined) run.opts.onTurnUsage?.(reading)
  }
  run.opts.onPhase?.(info?.reset === true ? "retrying" : info?.kind === "thinking" ? "thinking" : "writing")
  run.opts.onDelta?.(text, info)
}

function logAnswer(run: RunState, response: LlmResponse): ToolCall[] {
  const calls: ToolCall[] = response.toolCalls.map((call) => ({
    callId: call.callId,
    name: call.name,
    args: call.args,
  }))
  if (isEmptyAnswer(response)) run.session.appendError({ message: EMPTY_RESPONSE_NOTE, fatal: false })
  const thinking = response.thinking !== undefined && response.thinking !== "" ? { thinking: response.thinking } : {}
  run.session.appendAssistantMessage({
    text: response.text,
    ...(calls.length > 0 ? { toolCalls: calls } : {}),
    ...thinking,
  })
  run.opts.onLogAppend?.()
  run.lastText = response.text
  run.opts.onPhase?.("waiting")
  run.opts.onDelta?.("", { reset: true })
  return calls
}

async function runCalls(run: RunState, calls: readonly ToolCall[]): Promise<void> {
  const tools = calls.map((call) => findTool(run.opts.tools, call.name))
  if (calls.length < 2 || !tools.every((tool) => tool?.parallel === true)) {
    for (const call of calls) await runTool(run, call)
    return
  }
  for (const call of calls) announce(run, call)
  const slots = createToolSlots()
  const pending = calls.map((call, index) => slots.run(() => callOf(run, call, tools[index]), run.opts.signal))
  const settled = await Promise.allSettled(pending)
  for (let index = 0; index < calls.length; index += 1) {
    appendToolResult(run, calls[index]!, outcomeOf(settled[index]))
  }
  run.opts.onPhase?.("waiting")
}

async function runTool(run: RunState, call: ToolCall): Promise<void> {
  announce(run, call)
  const result = await callOf(run, call, findTool(run.opts.tools, call.name))
  appendToolResult(run, call, result)
  run.opts.onPhase?.("waiting")
}

function outcomeOf(settled: PromiseSettledResult<ToolResult | undefined>): ToolResult {
  if (settled.status === "rejected") return { ok: false, output: errorMessage(settled.reason) }
  return settled.value ?? stopped()
}

function announce(run: RunState, call: ToolCall): void {
  run.toolCalls += 1
  noteRepeatCall(run.repeat, call)
  run.opts.onProgress?.(`tool ${call.name}`)
  run.opts.onPhase?.("tool", call.name)
}

function callOf(run: RunState, call: ToolCall, tool: ToolSpec | undefined): Promise<ToolResult> {
  return tool === undefined ? Promise.resolve(missingTool(call.name)) : callTool(run, tool, call)
}

function appendToolResult(run: RunState, call: ToolCall, result: ToolResult): void {
  if (result.ok && run.opts.isWriteTool?.(call.name) === true) run.hasWrite = true
  run.session.appendToolResult({
    callId: call.callId,
    name: call.name,
    ok: result.ok,
    output: toolTextForModel(result),
  })
  run.opts.onLogAppend?.()
}

function callTool(run: RunState, tool: ToolSpec, call: ToolCall): Promise<ToolResult> {
  return untilAborted(executeTool(tool, call.args, run.toolContext), run.opts.signal)
}

function untilAborted(work: Promise<ToolResult>, signal: AbortSignal | undefined): Promise<ToolResult> {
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
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort)
        resolve({ ok: false, output: errorMessage(error) })
      },
    )
  })
}

function stopped(): ToolResult {
  return { ok: false, output: STOPPED_TOOL_OUTPUT }
}

function findTool(tools: readonly ToolSpec[], name: string): ToolSpec | undefined {
  return tools.find((spec) => spec.name === name && isDeclaredToModel(spec))
}

function missingTool(name: string): ToolResult {
  return { ok: false, output: `no tool named ${name} is available in this turn` }
}

function buildRequest(run: RunState): LlmCompleteRequest {
  const messages = historyMessages(run, readEvents(run.session))
  return {
    messages,
    tools: run.modelTools,
    ...(run.opts.signal === undefined ? {} : { signal: run.opts.signal }),
  }
}

function historyMessages(run: RunState, events: readonly SessionEvent[]): LlmMessage[] {
  const system = run.opts.systemPrompt
  const messages: LlmMessage[] = system === undefined || system === "" ? [] : [{ role: "system", content: system }]
  const issued = new Set<string>()
  for (const event of events) {
    if (event.type === "user_message") {
      messages.push({ role: "user", content: event.data.text })
      continue
    }
    if (event.type === "assistant_message") {
      const calls = event.data.toolCalls ?? []
      for (const call of calls) issued.add(call.callId)
      const thinking = event.data.thinking
      messages.push({
        role: "assistant",
        content: event.data.text,
        ...(calls.length > 0 ? { toolCalls: calls.map(wireCall) } : {}),
        ...(run.opts.replayThinking !== false && typeof thinking === "string" && thinking.trim() !== "" ? { thinking } : {}),
      })
      continue
    }
    if (event.type !== "tool_result") continue
    if (!issued.has(event.data.callId)) continue
    messages.push({ role: "tool", content: event.data.output, toolCallId: event.data.callId })
  }
  applyTail(messages, run, events)
  return messages
}

function applyTail(messages: LlmMessage[], run: RunState, events: readonly SessionEvent[]): void {
  const tail = run.opts.promptTail ?? ""
  const lastEvent = events.at(-1)
  const last = messages.at(-1)
  if (tail === "" || last === undefined) return
  if (lastEvent?.type !== "user_message" || lastEvent.data.text !== run.opts.input) return
  if (last.role !== "user") return
  messages[messages.length - 1] = { role: "user", content: `${lastEvent.data.text}\n\n${tail}` }
}

function wireCall(call: ToolCall): LlmToolCall {
  return { callId: call.callId, name: call.name, args: call.args }
}

function ensureUserMessage(
  session: SessionSink,
  text: string,
  tail: string | undefined,
  focusIds: readonly string[] | undefined,
): SessionEvent {
  const last = readEvents(session).at(-1)
  if (last !== undefined && last.type === "user_message" && last.data.text === text) return last
  const note = tail === undefined ? zeroPromptTailNote() : promptTailNote(tail, focusIds ?? [])
  return session.appendUserMessage(text, note)
}

function readEvents(session: SessionSink): SessionEvent[] {
  return session.contextEvents === undefined ? session.events() : session.contextEvents().events
}

function buildToolContext(
  opts: DurableAgentRunOptions,
  session: SessionSink,
  written: string[],
  turnSeq: number,
): ToolContext {
  const context: ToolContext = {
    cwd: opts.cwd ?? process.cwd(),
    allowBash: opts.allowBash === true,
    timeoutMs: TOOL_TIMEOUT_MS,
    maxOutputChars: TOOL_OUTPUT_CHARS,
    ...(opts.signal === undefined ? {} : { signal: opts.signal }),
  }
  if (opts.memory === undefined) return context
  context.remember = rememberWrite({ memory: opts.memory, session, turnSeq, written })
  return context
}

function failTurn(run: RunState, error: unknown): Error {
  const detail = errorMessage(error)
  const message = detail.startsWith("LLM request failed") ? detail : `LLM request failed: ${detail}`
  if (run.opts.signal?.aborted !== true) run.session.appendError({ message, fatal: true })
  return new Error(message)
}

function noteStep(meter: TurnMeter, usage: LlmUsage, sink: ((usage: TurnUsage) => void) | undefined): void {
  const rate = meter.finish(usage)
  if (rate !== undefined) sink?.(rate)
}
