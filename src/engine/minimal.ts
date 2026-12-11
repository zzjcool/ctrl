import { promptTailNote } from "../memory/prompt-tail.ts"
import { errorMessage } from "../shared/strings.ts"
import { rememberWrite } from "./remember-write.ts"
import { createTurnMeter } from "./turn-usage.ts"
import type { TurnMeter, TurnUsage } from "./turn-usage.ts"
import type { AgentRunResult, DurableAgentRunOptions, SessionSink } from "./sdk-agent.ts"
import { executeTool, isDeclaredToModel, toolTextForModel, toLlmTools } from "./tools.ts"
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

export const EMPTY_RESPONSE_NOTE = "model returned an empty response after retries"

export const STOPPED_TOOL_OUTPUT = "stopped by the user before the tool finished"

export function isEmptyAnswer(response: { text: string; toolCalls?: readonly unknown[] }): boolean {
  return response.text.trim() === "" && (response.toolCalls ?? []).length === 0
}

export function zeroUsage(): LlmUsage {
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
  opts: DurableAgentRunOptions
  session: SessionSink
  toolContext: ToolContext
  modelTools: ReturnType<typeof toLlmTools>
  meter: TurnMeter
  usage: LlmUsage
  steps: number
  toolCalls: number
  lastText: string
}

export async function runMinimalAgent(opts: DurableAgentRunOptions): Promise<AgentRunResult> {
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
  for (;;) {
    run.steps += 1
    const response = await answer(run)
    const calls = logAnswer(run, response)
    if (calls.length === 0) return
    for (const call of calls) await runTool(run, call)
  }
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

async function runTool(run: RunState, call: ToolCall): Promise<void> {
  run.toolCalls += 1
  run.opts.onProgress?.(`tool ${call.name}`)
  run.opts.onPhase?.("tool", call.name)
  const tool = findTool(run.opts.tools, call.name)
  const result = tool === undefined ? missingTool(call.name) : await callTool(run, tool, call)
  run.session.appendToolResult({
    callId: call.callId,
    name: call.name,
    ok: result.ok,
    output: toolTextForModel(result),
  })
  run.opts.onLogAppend?.()
  run.opts.onPhase?.("waiting")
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
      messages.push({
        role: "assistant",
        content: event.data.text,
        ...(calls.length > 0 ? { toolCalls: calls.map(wireCall) } : {}),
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
