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
  LlmReadyToolCall,
  LlmResponse,
  LlmToolCall,
  LlmToolCallStart,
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

interface MinimalToolTiming {
  startedAt: string
  endedAt: string
  durationMs: number
}

interface MinimalEagerClaim {
  result: Promise<ToolResult>
  timing(): MinimalToolTiming | undefined
}

interface MinimalEagerEntry {
  attempt: number
  index: number
  callId: string
  name: string
  spec: ToolSpec
  args: Record<string, unknown>
  status: "ready" | "running" | "done"
  controller: AbortController
  startedAt?: string
  startedMs?: number
  endedAt?: string
  durationMs?: number
  timing?: MinimalToolTiming
  result?: ToolResult
  promise?: Promise<ToolResult>
  claimed?: boolean
  discarded?: boolean
  externalCleanup?: () => void
}

interface MinimalSeenCall {
  index: number
  callId: string
  name: string
}

class MinimalEagerRuntime {
  private readonly tools: Map<string, ToolSpec>
  private readonly toolContext: ToolContext
  private readonly onTool: (name: string) => void
  private readonly onExecution: DurableAgentRunOptions["onToolExecution"]
  private readonly slots = createToolSlots()
  private readonly entries = new Map<string, MinimalEagerEntry>()
  private readonly seen = new Map<number, MinimalSeenCall>()
  private attempt = 0
  private attemptController = new AbortController()

  constructor(
    tools: readonly ToolSpec[],
    toolContext: ToolContext,
    onTool: (name: string) => void,
    onExecution?: DurableAgentRunOptions["onToolExecution"],
  ) {
    this.tools = new Map(tools.filter(isDeclaredToModel).map((spec) => [spec.name, spec]))
    this.toolContext = toolContext
    this.onTool = onTool
    this.onExecution = onExecution
  }

  private abortEntry(entry: MinimalEagerEntry, reason: unknown): void {
    if (!entry.controller.signal.aborted) entry.controller.abort(reason)
  }

  private cleanupEntry(entry: MinimalEagerEntry): void {
    entry.externalCleanup?.()
    entry.externalCleanup = undefined
  }

  private finishEntry(entry: MinimalEagerEntry, result: ToolResult): void {
    entry.status = "done"
    const endedMs = Date.now()
    entry.endedAt = new Date(endedMs).toISOString()
    entry.durationMs = Math.max(0, endedMs - (entry.startedMs ?? endedMs))
    const startedAt = entry.startedAt ?? entry.endedAt
    entry.timing = { startedAt, endedAt: entry.endedAt, durationMs: entry.durationMs }
    this.onExecution?.({
      phase: "end",
      callId: entry.callId,
      name: entry.name,
      startedAt,
      endedAt: entry.endedAt,
      durationMs: entry.durationMs,
    })
    this.cleanupEntry(entry)
    if (entry.discarded !== true && entry.result === undefined) {
      entry.result = result
      if (entry.attempt === this.attempt) this.trySchedule()
    }
  }

  private startEntry(entry: MinimalEagerEntry): void {
    if (entry.status !== "ready" || entry.discarded === true) return
    entry.status = "running"
    entry.startedMs = Date.now()
    entry.startedAt = new Date(entry.startedMs).toISOString()
    this.onTool(entry.name)
    this.onExecution?.({ phase: "start", callId: entry.callId, name: entry.name, startedAt: entry.startedAt })
    const signals = [this.toolContext.signal, this.attemptController.signal, entry.controller.signal]
      .filter((signal): signal is AbortSignal => signal !== undefined)
    const signal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals)
    const ctx: ToolContext = { ...this.toolContext, ...(signal === undefined ? {} : { signal }) }
    const run = (): Promise<ToolResult> => executeTool(entry.spec, entry.args, ctx)
    const work = entry.spec.parallel === true
      ? this.slots.run(run, ctx.signal).then((value) => value ?? { ok: false, output: STOPPED_TOOL_OUTPUT })
      : run()
    entry.promise = work
      .catch((error: unknown): ToolResult => ({ ok: false, output: errorMessage(error) }))
      .then((result) => {
        this.finishEntry(entry, result)
        return result
      })
  }

  private earlierBlocks(entry: MinimalEagerEntry, seen: readonly MinimalSeenCall[], serialized: boolean): boolean {
    for (const seenCall of seen) {
      if (seenCall.index >= entry.index) continue
      const other = this.entries.get(seenCall.callId)
      if (other === undefined) {
        const spec = this.tools.get(seenCall.name)
        if (spec?.parallel === true && entry.spec.parallel === true && !serialized) continue
        return true
      }
      if (other.attempt !== this.attempt) continue
      if (other.spec.parallel === true && entry.spec.parallel === true && !serialized) continue
      if (other.status === "done") continue
      return true
    }
    return false
  }

  private trySchedule(): void {
    const serialized = [...this.entries.values()].some((entry) => entry.attempt === this.attempt && entry.spec.parallel !== true)
    const seen = [...this.seen.values()].sort((left, right) => left.index - right.index)
    const ready = [...this.entries.values()]
      .filter((entry) => entry.attempt === this.attempt && entry.status === "ready" && entry.discarded !== true && entry.claimed !== true)
      .sort((left, right) => left.index - right.index)
    for (const entry of ready) {
      if (entry.status !== "ready" || entry.discarded === true) continue
      if (entry.controller.signal.aborted || this.attemptController.signal.aborted) continue
      if (this.earlierBlocks(entry, seen, serialized)) continue
      if (serialized && [...this.entries.values()].some((other) => other.attempt === this.attempt && other.status === "running")) continue
      this.startEntry(entry)
    }
  }

  private discardEntry(entry: MinimalEagerEntry, abort: boolean): void {
    entry.discarded = true
    if (this.entries.get(entry.callId) === entry) this.entries.delete(entry.callId)
    this.cleanupEntry(entry)
    if (abort) this.abortEntry(entry, new Error("tool call discarded"))
  }

  private resetAttempt(reason: string, abort: boolean): void {
    const previous = this.attempt
    if (abort) this.attemptController.abort(new Error(reason))
    for (const entry of [...this.entries.values()]) {
      if (entry.attempt === previous) this.discardEntry(entry, abort)
    }
    this.seen.clear()
    this.attempt += 1
    this.attemptController = new AbortController()
  }

  beginRequest(): void {
    this.resetAttempt("new request", true)
  }

  callStarted(call: LlmToolCallStart): void {
    if (!Number.isFinite(call.index)) return
    this.seen.set(call.index, { index: Math.floor(call.index), callId: call.callId, name: call.name })
  }

  callReady(call: LlmReadyToolCall): void {
    if (call.callId === "" || call.name === "" || !Number.isFinite(call.index) || this.entries.has(call.callId)) return
    const spec = this.tools.get(call.name)
    if (spec === undefined) return
    const entry: MinimalEagerEntry = {
      attempt: this.attempt,
      index: Math.floor(call.index),
      callId: call.callId,
      name: call.name,
      spec,
      args: call.args,
      status: "ready",
      controller: new AbortController(),
    }
    this.entries.set(call.callId, entry)
    if (!this.seen.has(entry.index)) this.seen.set(entry.index, { index: entry.index, callId: call.callId, name: call.name })
    this.trySchedule()
  }

  discard(reason: string): void {
    this.resetAttempt(reason, true)
  }

  reconcile(calls: readonly LlmToolCall[], finishReason: string): void {
    void finishReason
    const kept = new Set(calls.map((call) => call.callId))
    for (const entry of [...this.entries.values()]) {
      if (entry.attempt === this.attempt && entry.claimed !== true && !kept.has(entry.callId)) this.discardEntry(entry, true)
    }
  }

  claim(callId: string, name: string, args: Record<string, unknown>, externalSignal?: AbortSignal): MinimalEagerClaim | undefined {
    void args
    if (callId === "") return undefined
    const entry = this.entries.get(callId)
    if (entry === undefined || entry.name !== name || entry.discarded === true) return undefined
    entry.claimed = true
    if (entry.status === "ready") this.startEntry(entry)
    if (externalSignal !== undefined && entry.status !== "done") {
      const abort = (): void => this.abortEntry(entry, new Error("tool task aborted"))
      if (externalSignal.aborted) abort()
      else {
        externalSignal.addEventListener("abort", abort, { once: true })
        entry.externalCleanup = () => externalSignal.removeEventListener("abort", abort)
      }
    }
    const result = entry.promise ?? Promise.resolve(entry.result ?? { ok: false, output: STOPPED_TOOL_OUTPUT })
    return {
      result,
      timing: () => (entry.timing === undefined ? undefined : { ...entry.timing }),
    }
  }

  dispose(): void {
    this.resetAttempt("disposed", true)
  }
}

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
  runtime?: MinimalEagerRuntime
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
  const runtime = new MinimalEagerRuntime(
    opts.tools,
    run.toolContext,
    (name) => opts.onPhase?.("tool", name),
    opts.onToolExecution,
  )
  run.runtime = runtime
  try {
    await drive(run)
  } catch (error) {
    throw failTurn(run, error)
  } finally {
    runtime.dispose()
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
  run.runtime?.beginRequest()
  const request = buildRequest(run)
  run.opts.onPhase?.("waiting")
  let response: LlmResponse
  try {
    response = streamed ? await callStream(run, request) : await run.opts.llm.complete(request)
  } catch (error) {
    run.runtime?.discard("error")
    throw error
  }
  run.runtime?.reconcile(response.toolCalls, response.finishReason)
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
  const claims = calls.map((call) => claimOf(run, call))
  const slots = createToolSlots()
  const pending = calls.map((call, index) =>
    claims[index] === undefined
      ? slots.run(() => callOf(run, call, tools[index]), run.opts.signal)
      : claims[index]!.result,
  )
  const settled = await Promise.allSettled(pending)
  for (let index = 0; index < calls.length; index += 1) {
    appendToolResult(run, calls[index]!, outcomeOf(settled[index]), claims[index]?.timing())
  }
  run.opts.onPhase?.("waiting")
}

async function runTool(run: RunState, call: ToolCall): Promise<void> {
  announce(run, call)
  const claim = claimOf(run, call)
  const result = claim !== undefined ? await claim.result : await callOf(run, call, findTool(run.opts.tools, call.name))
  appendToolResult(run, call, result, claim?.timing())
  run.opts.onPhase?.("waiting")
}

function claimOf(run: RunState, call: ToolCall): MinimalEagerClaim | undefined {
  return run.runtime?.claim(call.callId, call.name, call.args, run.opts.signal)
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

function appendToolResult(run: RunState, call: ToolCall, result: ToolResult, timing?: MinimalToolTiming): void {
  if (result.ok && run.opts.isWriteTool?.(call.name) === true) run.hasWrite = true
  run.session.appendToolResult({
    callId: call.callId,
    name: call.name,
    ok: result.ok,
    output: toolTextForModel(result),
    ...(timing === undefined ? {} : { durationMs: timing.durationMs, startedAt: timing.startedAt, endedAt: timing.endedAt }),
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
  const runtime = run.runtime
  return {
    messages,
    tools: run.modelTools,
    ...(run.opts.signal === undefined ? {} : { signal: run.opts.signal }),
    ...(runtime === undefined
      ? {}
      : {
          onToolCallStart: (call) => runtime.callStarted(call),
          onToolCallReady: (call) => runtime.callReady(call),
          onToolCallsDiscard: (reason) => runtime.discard(reason),
        }),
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
