import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import type { AssistantMessage, Message } from "@earendil-works/pi-ai"
import type { CompactionSettings, EntryId, EntryRecord, JsonObject, SubmissionId } from "@earendil-works/pi-durable"
import { contextWindowForModel } from "../../settings/models.ts"
import { getIntSetting } from "../../settings/settings.ts"
import { errorMessage } from "../../shared/strings.ts"
import { isViewImageMessage } from "../../shared/media-markers.ts"
import { promptTailNote } from "../../memory/prompt-tail.ts"
import { sdkUsage } from "../stream-usage.ts"
import type { AgentRunResult, CompactionRecord, DurableAgentRunOptions, LlmUsage, SessionSink } from "../agent-types.ts"
import { createTurnMeter } from "../turn-usage.ts"
import { openUserMessage } from "../../kernel/events/repair.ts"
import { makeUserMessage, readSessionEvents, resolvePaths } from "../log.ts"
import type { EventDraft, Session } from "../log.ts"
import type { EventOf, MemoryEntry, RememberInput, SessionEvent } from "../types.ts"
import { DURABLE_USER_KIND, adoptedSources, entryText, loggedSource, openDurableHost, outcomeOf } from "./host.ts"
import { phaseGateOf, turnHooks, withToolRuntime } from "./phase.ts"
import type { PhaseGate, TurnCounters } from "./phase.ts"
import type { DurableEntryDraft, DurableHost, DurableRunOutcome } from "./host.ts"
import { importEvents } from "./import.ts"
import type { ImportedEntry } from "./import.ts"
import { enginePaths } from "./paths.ts"
import type { EnginePaths } from "./paths.ts"
import { importedSource, isProjectedId, projectEntries, readProjectionState } from "./project.ts"
import { createCtrlRegistry } from "./registry.ts"
import type { CtrlSectionText } from "./registry.ts"
import type { CtrlModelHooks, CtrlTurnNotes } from "./model.ts"
import type { EagerToolRuntime } from "./eager-tools.ts"
const ENGINE_STATE_VERSION = 1
export const DURABLE_STORE_VERSION = 1
const DURABLE_RESUME_TIMEOUT_SETTING = "durableResumeTimeoutMs"
const DURABLE_MAX_TOKENS = 32_768
export const DURABLE_COMPACTION_THRESHOLD_RATIO = 0.35

export function compactionPolicyFor(contextWindow: number): CompactionSettings {
  const threshold = Math.max(24_000, Math.floor(contextWindow * DURABLE_COMPACTION_THRESHOLD_RATIO))
  return {
    enabled: true,
    reserveTokens: Math.max(0, contextWindow - threshold),
    keepRecentTokens: Math.min(40_000, Math.max(4_000, Math.floor(threshold / 8))),
    backgroundTokens: 0,
  }
}

const ASSISTANT_KIND = "pi.assistant"
const TOOL_RESULT_KIND = "pi.tool-result"

const COMPACTION_KIND = "pi.compaction"

const ERROR_KIND = "ctrl.error"

const SYSTEM_KIND = "pi.system"

export class DurableEngineError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "DurableEngineError"
  }
}

interface DurableEngineState {
  version: number
  importedThroughSeq: number
  importedEntryId: number
}

interface DurableEngineOptions extends DurableAgentRunOptions {
  sections?: CtrlSectionText
  instructions?: string
  compaction?: CompactionSettings
}

function readEngineState(file: string): DurableEngineState {
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"))
    const record = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
    return {
      version: ENGINE_STATE_VERSION,
      importedThroughSeq: finiteOr(record.importedThroughSeq, -1),
      importedEntryId: finiteOr(record.importedEntryId, 0),
    }
  } catch {
    return { version: ENGINE_STATE_VERSION, importedThroughSeq: -1, importedEntryId: 0 }
  }
}

function writeEngineState(file: string, state: DurableEngineState): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(state)}\n`)
}

export async function runDurableAgent(options: DurableEngineOptions): Promise<AgentRunResult> {
  const opts = options
  opts.onDetail?.("准备上下文")
  const home = opts.agentDir ?? opts.cwd ?? process.cwd()
  const sink = opts.session
  if (sink.append === undefined) throw new DurableEngineError("the session sink cannot append a draft with its own id")
  const paths = enginePaths(home)
  const usage: LlmUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0, cacheReadTokens: 0 }
  const pendingWrites: PendingMemoryWrite[] = []
  const meter = createTurnMeter()
  const counters: TurnCounters = { steps: 0, emitted: false }
  const gate = phaseGateOf(opts)
  let toolRuntime: EagerToolRuntime | undefined
  const registry = createCtrlRegistry({
    tools: opts.tools,
    ...(opts.sections === undefined ? {} : { sections: opts.sections }),
    toolContext: toolContextOf(opts, pendingWrites),
    onTool: (name) => gate.toolStarted(name),
    onToolExecution: (event) => {
      if (event.phase === "end") gate.toolEnded(event.name)
      opts.onToolExecution?.(event)
    },
    onRuntime: (runtime) => { toolRuntime = runtime },
  })
  const hooks = withToolRuntime(turnHooks(opts, counters, gate, usage, meter), () => toolRuntime)

  const turnFrom = lastEventSeq(sink.events())
  const asked = turnQuestion(opts, sink)
  if (asked.written) opts.onLogAppend?.()
  if (asked.turnUser !== undefined) opts.onTurnUserMessage?.(asked.turnUser)
  const host = await openHost(opts, home, registry, hooks, opts.instructions ?? opts.systemPrompt, attachmentNotes(sink, turnFrom))
  try {
    const imported = await importHistory(host, opts, paths.engineFile, asked.excluded, asked.turnUser?.seq, opts.skipUserMessageSeqs)
    if (imported !== undefined) writeEngineState(paths.engineFile, imported)
    const projector = projectorOf(host, home, sink, asked.adopt === undefined ? [] : [asked.adopt])
    const entryFrom = projector.watermark
    const turn = await runTurn(host, opts, projector, asked.adopt, gate)
    const loggedMemories = settleMemoryWrites(opts, turnFrom, pendingWrites)
    const fresh = turn.entries.filter((entry) => entry.id > entryFrom && importedSource(entry) === undefined)
    const reply = lastAssistantText(fresh)
    const toolCalls = fresh.filter((entry) => entry.kind === TOOL_RESULT_KIND).length
    if (turn.appended > 0 || loggedMemories > 0) opts.onLogAppend?.()
    if (turn.outcome.status !== "done") return failRun(opts, turn.outcome.reason ?? "unknown", turn.outcome.detail)
    return {
      sessionId: opts.sessionId || opts.session.sessionId,
      reply,
      steps: counters.steps,
      toolCalls,
      memoriesWritten: pendingWrites.map((write) => write.id),
      memoriesRecalled: [],
      compacted: turn.compactions.length > 0 || fresh.some((entry) => entry.kind === COMPACTION_KIND),
      usage: { ...usage },
    }
  } finally {
    toolRuntime?.dispose()
    await host.close()
  }
}

interface TurnQuestion {
  adopt?: string
  excluded: string[]
  turnUser?: SessionEvent
  written: boolean
}

function turnQuestion(opts: DurableEngineOptions, sink: SessionSink): TurnQuestion {
  const events = sink.events()
  const adopted = adoptableInboxMessages(events, opts.adoptUserMessageIds)
  if (adopted.length > 0) {
    const last = adopted[adopted.length - 1] as string
    const found = events.find((event) => event.id === last)
    return { adopt: last, excluded: adopted, ...(found === undefined ? {} : { turnUser: found }), written: false }
  }
  const open = openUserMessage(events, opts.input)
  if (open !== undefined) return { adopt: open.id, excluded: [], turnUser: open, written: false }
  const tail = events[events.length - 1]
  if (tail !== undefined && tail.type === "user_message") return { excluded: [], written: false }
  const draft = makeUserMessage(
    opts.input,
    promptTailNote(opts.promptTail ?? "", opts.promptTailFocusIds ?? []),
    opts.userMessageKind,
  )
  const written = sink.append!(draft)
  return { adopt: written.id, excluded: [written.id], turnUser: written, written: true }
}

function adoptableInboxMessages(events: readonly SessionEvent[], ids: readonly string[] | undefined): string[] {
  if (ids === undefined || ids.length === 0) return []
  const present = new Set(events.map((event) => event.id))
  return [...new Set(ids)].filter((id) => present.has(id))
}

function attachmentNotes(sink: SessionSink, turnFrom: number): CtrlTurnNotes {
  const queue = sink.attachments
  if (queue === undefined) return {}
  return {
    notes: () => {
      const logged = loggedAttachmentNotes(sink, turnFrom)
      for (const note of queue.list(sink.sessionId)) logged.push(note)
      return [...new Set(logged)]
    },
  }
}

function loggedAttachmentNotes(sink: SessionSink, turnFrom: number): string[] {
  const notes: string[] = []
  for (const event of sink.events()) {
    if (event.seq <= turnFrom || event.type !== "user_message" || !isViewImageMessage(event)) continue
    notes.push(event.data.text)
  }
  return notes
}

interface Projection {
  entries: EntryRecord[]
  appended: number
  compactions: CompactionRecord[]
}

interface Projector {
  readonly watermark: number
  project(): Promise<Projection>
  projectNow(entries: readonly EntryRecord[]): Projection
}

interface Turn {
  outcome: DurableRunOutcome
  entries: EntryRecord[]
  appended: number
  compactions: CompactionRecord[]
}

function projectorOf(host: DurableHost, home: string, sink: SessionSink, adopted: readonly string[]): Projector {
  let state = readProjectionState(enginePaths(home).projectionFile)
  const cursor = sinkCursor(sink, home)
  const target = {
    events: () => sink.events(),
    ...(cursor === undefined ? {} : { eventsFrom: cursor.eventsFrom, lastSeq: cursor.lastSeq }),
    append: (event: EventDraft) => sink.append!(event),
    appendError: (input: { message: string; fatal: boolean }) => sink.appendError(input),
  }
  const run = (entries: readonly EntryRecord[]): Projection => {
    const projection = projectEntries({ home, entries, state, target, adopted })
    state = projection.state
    return { entries: [...entries], appended: projection.appended, compactions: projection.compactions }
  }
  return {
    get watermark() {
      return state.durableSeq
    },
    async project() {
      const entries = await host.entries()
      return run(entries)
    },
    projectNow(entries) {
      return run(entries)
    },
  }
}

interface SinkCursor {
  eventsFrom(from: number): SessionEvent[]
  lastSeq(): number
}

function sinkCursor(sink: SessionSink, home: string): SinkCursor | undefined {
  const live = sink as Partial<Session>
  if (typeof live.eventsPage !== "function" || typeof live.lastSeq !== "function") return undefined
  const lastSeqOf = live.lastSeq.bind(live)
  const paths = resolvePaths(home)
  return {
    eventsFrom(from) {
      const read = readSessionEvents(paths, sink.sessionId, "n/a", from - 1)
      return read === undefined ? sink.events().filter((event) => event.seq >= from) : read.events
    },
    lastSeq: () => lastSeqOf(),
  }
}

async function runTurn(
  host: DurableHost,
  opts: DurableEngineOptions,
  projector: Projector,
  logged: string | undefined,
  gate: PhaseGate,
): Promise<Turn> {
  const unwatch = await host.watchLive((live) => gate.compacting((live.compactions ?? []).length > 0))
  try {
    return await runWatchedTurn(host, opts, projector, logged, gate)
  } finally {
    unwatch()
  }
}

async function runWatchedTurn(
  host: DurableHost,
  opts: DurableEngineOptions,
  projector: Projector,
  logged: string | undefined,
  gate: PhaseGate,
): Promise<Turn> {
  const interrupted = await interruptedTurn(host)
  host.resume()
  gate.emit("waiting")
  let recovered: DurableRunOutcome | undefined
  if (interrupted !== undefined) {
    gate.detail("接上上一轮")
    try {
      recovered = await awaitInterrupted(host, opts, interrupted)
    } finally {
      gate.detail("")
    }
  }
  const reuseInterrupted = interrupted !== undefined && recovered !== undefined && interrupted.text === opts.input
  const compactions: CompactionRecord[] = []
  let appended = 0
  const settled = await projector.project()
  appended += settled.appended
  if (settled.appended > 0) opts.onLogAppend?.()
  reportCompactions(opts, settled.compactions, compactions)
  const live = liveProjection(host, opts, projector, compactions, (count) => {
    appended += count
  })
  try {
    const outcome: DurableRunOutcome =
      reuseInterrupted && recovered !== undefined
        ? recovered
        : await host.run(opts.input, {
            ...(opts.promptTail === undefined ? {} : { promptTail: opts.promptTail }),
            promptTailNote: promptTailNote(opts.promptTail ?? "", opts.promptTailFocusIds ?? []),
            ...(opts.signal === undefined ? {} : { signal: opts.signal }),
            kind: opts.userMessageKind,
            logged,
            ...(opts.adoptUserMessageIds === undefined ? {} : { adopted: opts.adoptUserMessageIds }),
          })
    const projected = await projector.project()
    appended += projected.appended
    reportCompactions(opts, projected.compactions, compactions)
    return { outcome, entries: projected.entries, appended, compactions }
  } finally {
    live.stop()
  }
}

interface LiveProjection {
  stop(): void
}

function liveProjection(
  host: DurableHost,
  opts: DurableEngineOptions,
  projector: Projector,
  compactions: CompactionRecord[],
  appended: (count: number) => void,
): LiveProjection {
  const buffered: EntryRecord[] = []
  const flush = (): void => {
    if (buffered.length === 0) return
    const ready = buffered.splice(0, buffered.length)
    const live = projector.projectNow(ready)
    appended(live.appended)
    if (live.appended > 0) opts.onLogAppend?.()
    reportCompactions(opts, live.compactions, compactions)
  }
  const stop = host.watchEntries((entries) => {
    buffered.push(...entries)
    try {
      flush()
    } catch {
      buffered.length = 0
    }
  })
  return { stop }
}

function reportCompactions(
  opts: DurableAgentRunOptions,
  projected: readonly CompactionRecord[],
  into: CompactionRecord[],
): void {
  for (const record of projected) {
    into.push(record)
    opts.onCompaction?.(record)
  }
}

interface InterruptedTurn {
  text: string
  submissionId: SubmissionId
}

export function durableResumeMs(): number {
  const raw = Number.parseInt(process.env.CTRL_DURABLE_RESUME_MS ?? "", 10)
  if (Number.isFinite(raw) && raw > 0) return raw
  return getIntSetting(DURABLE_RESUME_TIMEOUT_SETTING)
}

async function interruptedTurn(host: DurableHost): Promise<InterruptedTurn | undefined> {
  const pending = lastUnansweredInput(await host.entries())
  if (pending === undefined) return undefined
  const placed = (await host.inspect()).submissions.filter(
    (record) => record.type === "input" && record.status === "placed" && record.entry === pending.id,
  )
  const record = placed[placed.length - 1]
  if (record === undefined) return undefined
  return { text: inputText(pending), submissionId: record.id }
}

function lastUnansweredInput(entries: readonly EntryRecord[]): EntryRecord | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    if (entry === undefined) continue
    if (entry.kind === ASSISTANT_KIND) return undefined
    if (entry.kind === DURABLE_USER_KIND || entry.kind === "pi.user") return entry
  }
  return undefined
}

function inputText(entry: EntryRecord): string {
  const data = entry.data
  if (data !== null && typeof data === "object" && !Array.isArray(data)) {
    const text = (data as Record<string, unknown>).text
    if (typeof text === "string") return text
  }
  return entryText(entry)
}

async function awaitInterrupted(
  host: DurableHost,
  opts: DurableEngineOptions,
  interrupted: InterruptedTurn,
): Promise<DurableRunOutcome | undefined> {
  const submission = await host.submission(interrupted.submissionId)
  if (submission === undefined) return undefined
  const budget = AbortSignal.timeout(durableResumeMs())
  const signal = opts.signal === undefined ? budget : AbortSignal.any([opts.signal, budget])
  try {
    return outcomeOf(await submission.wait(signal))
  } catch (error) {
    const detail = errorMessage(error)
    throw new DurableEngineError(
      opts.signal?.aborted === true
        ? `durable resume aborted while waiting for the interrupted run: ${detail}`
        : `durable resume gave up waiting for the interrupted run: ${detail}`,
    )
  }
}

function failRun(opts: DurableEngineOptions, reason: string, detail: string | undefined): never {
  const aborted = opts.signal?.aborted === true || reason === "aborted"
  const suffix = detail === undefined || detail === "" ? "" : `: ${detail}`
  const message = `LLM request failed: durable run ended without an answer (${reason}${suffix})`
  if (!aborted) {
    opts.session.appendError({ message, fatal: true })
    opts.onLogAppend?.()
  }
  throw new Error(message)
}

async function openHost(
  opts: DurableEngineOptions,
  home: string,
  registry: ReturnType<typeof createCtrlRegistry>,
  hooks: CtrlModelHooks,
  instructions: string | undefined,
  notes: CtrlTurnNotes,
): Promise<DurableHost> {
  const paths = enginePaths(home)
  const stamp = readCacheStamp(paths.stampFile)
  if (stamp !== undefined && stamp.version !== DURABLE_STORE_VERSION) {
    const detail = `store version ${String(stamp.version)} is not ${String(DURABLE_STORE_VERSION)}`
    return rebuildHost(opts, home, registry, hooks, instructions, notes, detail)
  }
  try {
    const host = await openHostOnce(opts, home, registry, hooks, instructions, notes)
    if (stamp === undefined) writeCacheStamp(paths.stampFile)
    return host
  } catch (error) {
    return rebuildHost(opts, home, registry, hooks, instructions, notes, errorMessage(error))
  }
}

function readCacheStamp(file: string): { version: number } | undefined {
  let raw: string
  try {
    raw = readFileSync(file, "utf8")
  } catch {
    return undefined
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    const record = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {}
    return { version: finiteOr(record.version, 0) }
  } catch {
    return { version: 0 }
  }
}

function writeCacheStamp(file: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify({ version: DURABLE_STORE_VERSION })}\n`)
}

async function openHostOnce(
  opts: DurableEngineOptions,
  home: string,
  registry: ReturnType<typeof createCtrlRegistry>,
  hooks: CtrlModelHooks,
  instructions: string | undefined,
  notes: CtrlTurnNotes,
): Promise<DurableHost> {
  mkdirSync(enginePaths(home).dir, { recursive: true })
  const contextWindow = contextWindowForModel(opts.llm.model)
  const compaction = opts.compaction ?? compactionPolicyFor(contextWindow)
  return openDurableHost({
    home,
    llm: opts.llm,
    model: opts.llm.model,
    contextWindow,
    maxTokens: DURABLE_MAX_TOKENS,
    ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
    registry,
    ...(instructions === undefined ? {} : { instructions }),
    hooks,
    notes,
    compaction,
  })
}

async function rebuildHost(
  opts: DurableEngineOptions,
  home: string,
  registry: ReturnType<typeof createCtrlRegistry>,
  hooks: CtrlModelHooks,
  instructions: string | undefined,
  notes: CtrlTurnNotes,
  detail: string,
): Promise<DurableHost> {
  const paths = enginePaths(home)
  dropCacheDir(paths)
  try {
    const host = await openHostOnce(opts, home, registry, hooks, instructions, notes)
    writeCacheStamp(paths.stampFile)
    noteCacheRebuilt(opts, paths, detail)
    return host
  } catch (error) {
    throw new DurableEngineError(`durable host unavailable: ${errorMessage(error)}`)
  }
}

function dropCacheDir(paths: EnginePaths): void {
  try {
    rmSync(paths.dir, { recursive: true, force: true })
  } catch (error) {
    throw new DurableEngineError(`durable cache at ${paths.dir} cannot be dropped: ${errorMessage(error)}`)
  }
}

function noteCacheRebuilt(opts: DurableEngineOptions, paths: EnginePaths, detail: string): void {
  try {
    opts.session.appendError({
      message: `durable cache at ${paths.dir} could not be reused (${detail}); rebuilt it from the log`,
      fatal: false,
    })
    opts.onLogAppend?.()
  } catch {
    return
  }
}

async function importHistory(
  host: DurableHost,
  opts: DurableEngineOptions,
  engineFile: string,
  excluded: readonly string[],
  throughSeq: number | undefined,
  skippedSeqs: readonly number[] | undefined,
): Promise<DurableEngineState | undefined> {
  const state = readEngineState(engineFile)
  const events = opts.session.events()
  const skipped = new Set(skippedSeqs ?? [])
  try {
    const existing = await host.entries()
    const adopted = new Set<string>(excluded)
    for (const record of existing) {
      const logged = loggedSource(record)
      if (logged !== undefined) adopted.add(logged)
      for (const source of adoptedSources(record)) adopted.add(source)
    }
    const withinTurn = (event: SessionEvent): boolean =>
      (throughSeq === undefined || event.seq <= throughSeq) && !(event.type === "user_message" && skipped.has(event.seq))
    const source =
      existing.length === 0
        ? events.filter((event) => withinTurn(event) && !adopted.has(event.id))
        : events.filter((event) => withinTurn(event) && !isProjectedId(event.id) && !adopted.has(event.id))
    const lastSeq = source.reduce((max, event) => Math.max(max, event.seq), -1)
    if (lastSeq <= state.importedThroughSeq) return undefined
    const imported = new Map<string, EntryId>()
    for (const record of existing) {
      const src = importedSource(record)
      if (src !== undefined) imported.set(src, record.id)
    }
    const { entries } = importEvents(source)
    const missing = entries.filter((entry) => !imported.has(entry.id))
    const plain = missing.filter((entry) => entry.type !== "compaction")
    const written = await host.append(plain.map(draftOf))
    for (let index = 0; index < plain.length; index += 1) {
      const record = written[index]
      const entry = plain[index]
      if (record === undefined || entry === undefined) continue
      imported.set(entry.id, record.id)
    }
    const bySeq = new Map(entries.map((entry) => [entry.seq, entry.id]))
    const compactions = missing.filter((entry) => entry.type === "compaction")
    if (compactions.length > 0) {
      const drafts = compactions.map((entry) => {
        const src = entry.type === "compaction" ? bySeq.get(entry.firstKeptSeq) : undefined
        const head = src === undefined ? undefined : imported.get(src)
        return compactionDraft(entry, head)
      })
      await host.append(drafts)
    }
    return {
      version: ENGINE_STATE_VERSION,
      importedThroughSeq: lastSeq,
      importedEntryId: imported.size === 0 ? state.importedEntryId : Math.max(...imported.values()),
    }
  } catch (error) {
    throw new DurableEngineError(`durable history import failed: ${errorMessage(error)}`)
  }
}

function draftOf(entry: ImportedEntry): DurableEntryDraft {
  switch (entry.type) {
    case "user":
      return {
        kind: DURABLE_USER_KIND,
        model: [userMessage(entry.text, entry.ts)],
        data: {
          srcId: entry.id,
          text: entry.text,
          ...(entry.kind === undefined ? {} : { kind: entry.kind }),
          ...(entry.promptTail === undefined ? {} : { promptTail: { ...entry.promptTail, ids: [...entry.promptTail.ids] } }),
        },
      }
    case "assistant":
      return { kind: ASSISTANT_KIND, model: [assistantMessage(entry)], data: { srcId: entry.id } }
    case "toolResult":
      return {
        kind: TOOL_RESULT_KIND,
        model: [
          {
            role: "toolResult",
            toolCallId: entry.callId,
            toolName: entry.name,
            content: [{ type: "text", text: entry.output }],
            isError: entry.isError,
            timestamp: stampOf(entry.ts),
          },
        ],
        data: { srcId: entry.id, diagnostics: [] },
      }
    case "system":
      return { kind: SYSTEM_KIND, model: [userMessage(entry.text, entry.ts)], data: { srcId: entry.id, text: entry.text } }
    case "ctrl.error":
      return { kind: ERROR_KIND, data: { srcId: entry.id, message: entry.message, fatal: entry.fatal } }
    default:
      return compactionDraft(entry, undefined)
  }
}

function compactionDraft(entry: Extract<ImportedEntry, { type: "compaction" }>, head: EntryId | undefined): DurableEntryDraft {
  return {
    kind: COMPACTION_KIND,
    model: [userMessage(entry.summary, entry.ts)],
    data: { srcId: entry.id, summary: entry.summary, firstKeptSeq: entry.firstKeptSeq },
    ...(head === undefined ? {} : { head }),
  }
}

function userMessage(text: string, ts: string): Message {
  return { role: "user", content: text, timestamp: stampOf(ts) }
}

function assistantMessage(entry: Extract<ImportedEntry, { type: "assistant" }>): Message {
  const content: AssistantMessage["content"] = []
  if (entry.text !== "") content.push({ type: "text", text: entry.text })
  if (entry.thinking !== undefined && entry.thinking !== "") content.push({ type: "thinking", thinking: entry.thinking })
  for (const call of entry.toolCalls) {
    content.push({ type: "toolCall", id: call.callId, name: call.name, arguments: argumentsOf(call.args) })
  }
  return {
    role: "assistant",
    content,
    api: "ctrl",
    provider: "ctrl",
    model: "ctrl",
    usage: sdkUsage({ promptTokens: 0, completionTokens: 0, totalTokens: 0 }),
    stopReason: entry.toolCalls.length === 0 ? "stop" : "toolUse",
    timestamp: stampOf(entry.ts),
  }
}

function argumentsOf(args: unknown): JsonObject {
  return args !== null && typeof args === "object" && !Array.isArray(args) ? (args as JsonObject) : {}
}

function stampOf(ts: string): number {
  const parsed = Date.parse(ts)
  return Number.isFinite(parsed) ? parsed : 0
}

function lastAssistantText(entries: readonly { kind: string; model?: readonly Message[] }[]): string {
  let text = ""
  for (const entry of entries) {
    if (entry.kind !== ASSISTANT_KIND) continue
    const message = entry.model?.[0]
    if (message === undefined || typeof message.content === "string") continue
    text = message.content.map((block) => (block.type === "text" ? block.text : "")).join("")
  }
  return text
}

interface PendingMemoryWrite {
  id: string
  kind: string
  text: string
}

function toolContextOf(
  opts: DurableEngineOptions,
  pending: PendingMemoryWrite[],
): {
  cwd: string
  remember?: (input: RememberInput) => MemoryEntry
  signal?: AbortSignal
  originSeqs?: readonly number[]
} {
  const memory = opts.memory
  const cwd = opts.cwd ?? process.cwd()
  const signal = opts.signal === undefined ? {} : { signal: opts.signal }
  const origins =
    opts.originSeqs === undefined || opts.originSeqs.length === 0 ? {} : { originSeqs: opts.originSeqs }
  if (memory === undefined) return { cwd, ...signal, ...origins }
  return {
    cwd,
    ...signal,
    ...origins,
    remember: (input: RememberInput) => {
      const entry = memory.remember(input)
      pending.push({ id: entry.id, kind: entry.kind, text: entry.text })
      return entry
    },
  }
}

function settleMemoryWrites(
  opts: DurableEngineOptions,
  turnFrom: number,
  pending: readonly PendingMemoryWrite[],
): number {
  const memory = opts.memory
  if (memory === undefined || pending.length === 0) return 0
  const turnSeq = turnUserSeq(opts.session.events(), turnFrom, opts.input)
  let appended = 0
  for (const write of pending) {
    try {
      const event = opts.session.appendMemoryWrite({ memoryId: write.id, kind: write.kind, text: write.text })
      appended += 1
      memory.setSources(write.id, turnSeq ?? event.seq, event.seq)
    } catch (error) {
      reportMemoryWriteError(opts.session, write.id, error)
    }
  }
  return appended
}

function reportMemoryWriteError(session: SessionSink, id: string, error: unknown): void {
  try {
    session.appendError({
      message: `durable memory write ${id} did not reach the log: ${errorMessage(error)}`,
      fatal: false,
    })
  } catch {
    return
  }
}

function turnUserSeq(events: readonly SessionEvent[], turnFrom: number, input: string): number | undefined {
  const fresh = events.filter(
    (event): event is EventOf<"user_message"> => event.type === "user_message" && event.seq > turnFrom,
  )
  const matched = fresh.find((event) => event.data.text === input)
  return (matched ?? fresh[0])?.seq
}

function lastEventSeq(events: readonly SessionEvent[]): number {
  return events.reduce((max, event) => Math.max(max, event.seq), -1)
}

function finiteOr(value: unknown, fallback: number): number {
  const parsed = typeof value === "number" ? value : Number.NaN
  return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback
}
