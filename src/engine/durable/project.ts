import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import type { EntryRecord } from "@earendil-works/pi-durable"
import {
  makeAssistantMessage,
  makeCompaction,
  makeError,
  makeToolCall,
  makeToolResult,
  makeUserMessage,
  newId,
} from "../log.ts"
import type { EventDraft } from "../log.ts"
import { errorMessage } from "../../shared/strings.ts"
import type { CompactionRecord } from "../agent-types.ts"
import type { PromptTailNote, SessionEvent, ToolCall } from "../types.ts"
import { engineProjectionFile } from "./paths.ts"

const PROJECTION_ID_PREFIX = "durable-"

const IMPORTED_SOURCE_KEY = "srcId"

export const PROJECTION_VERSION = 2

interface ProjectionState {
  version: number
  token: string
  durableSeq: number
  entrySeq: number
  goodSeq: number
}

interface ProjectionTarget {
  events(): SessionEvent[]
  eventsFrom?: (from: number) => SessionEvent[]
  lastSeq?: () => number
  append(event: EventDraft): SessionEvent
  appendError?: (input: { message: string; fatal: boolean }) => SessionEvent
}

interface ProjectionResult {
  state: ProjectionState
  appended: number
  skipped: number
  compactions: CompactionRecord[]
  errors: string[]
}

interface Drafted {
  id: string
  event: EventDraft
  compaction?: CompactionRecord
}

function emptyProjectionState(): ProjectionState {
  return { version: PROJECTION_VERSION, token: "", durableSeq: 0, entrySeq: -1, goodSeq: -1 }
}

function projectedId(entryId: number, token: string): string {
  return token === "" ? `${PROJECTION_ID_PREFIX}${entryId}` : `${PROJECTION_ID_PREFIX}${token}-${entryId}`
}

export function isProjectedId(id: string): boolean {
  return id.startsWith(PROJECTION_ID_PREFIX)
}

function projectedEntryId(id: string): number {
  const rest = id.slice(PROJECTION_ID_PREFIX.length)
  const dash = rest.indexOf("-")
  const parsed = Number.parseInt(dash < 0 ? rest : rest.slice(dash + 1), 10)
  return Number.isFinite(parsed) ? parsed : Number.NaN
}

export function readProjectionState(file: string): ProjectionState {
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"))
    if (raw === null || typeof raw !== "object") return emptyProjectionState()
    const record = raw as Record<string, unknown>
    const version = numberOr(record.version, 0)
    if (version !== PROJECTION_VERSION) {
      return { ...emptyProjectionState(), durableSeq: numberOr(record.durableSeq, 0) }
    }
    return {
      version,
      token: stringOr(record.token, ""),
      durableSeq: numberOr(record.durableSeq, 0),
      entrySeq: numberOr(record.entrySeq, -1),
      goodSeq: numberOr(record.goodSeq, -1),
    }
  } catch {
    return emptyProjectionState()
  }
}

export function writeProjectionState(file: string, state: ProjectionState): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(state)}\n`)
}

export function projectEntries(options: {
  home: string
  entries: readonly EntryRecord[]
  target: ProjectionTarget
  state?: ProjectionState
  adopted?: readonly string[]
}): ProjectionResult {
  const file = engineProjectionFile(options.home)
  const state: ProjectionState = { ...(options.state ?? readProjectionState(file)) }
  if (state.token === "") {
    state.token = newId(6)
    writeProjectionState(file, state)
  }
  const logTail = options.target.lastSeq?.()
  const stale = logTail !== undefined && state.goodSeq > logTail
  if (stale) state.goodSeq = -1
  const pending = [...options.entries]
    .sort((left, right) => left.id - right.id)
    .filter((entry) => entry.id > state.durableSeq)
  const needsCompactionHead = pending.some((entry) => entry.kind === "pi.compaction")
  const incremental = state.goodSeq >= 0 && options.target.eventsFrom !== undefined && !needsCompactionHead
  const events = incremental ? (options.target.eventsFrom?.(state.goodSeq + 1) ?? []) : options.target.events()
  const seqById = new Map(events.map((event) => [event.id, event.seq]))
  const known = new Set(seqById.keys())
  for (const id of options.adopted ?? []) known.add(id)
  const seqOfEntry = projectedSeqs(events, options.entries, seqById)
  let appended = 0
  let skipped = 0
  let lastGood = state.durableSeq
  let blocked = false
  const compactions: CompactionRecord[] = []
  const errors: string[] = []
  let lastGoodSeq = incremental ? state.goodSeq : (logTail ?? state.goodSeq)
  for (const entry of pending) {
    const beforeSeq = state.entrySeq
    try {
      const drafts = draftsOf(entry, seqOfEntry, state.token)
      for (const item of drafts) {
        if (known.has(item.id)) {
          const existing = seqById.get(item.id)
          if (existing !== undefined) seqOfEntry.set(entry.id, existing)
          skipped += 1
          continue
        }
        const event = options.target.append({ ...item.event, id: item.id })
        known.add(item.id)
        seqOfEntry.set(entry.id, event.seq)
        appended += 1
        if (item.compaction !== undefined) compactions.push(item.compaction)
        state.entrySeq = event.seq
      }
      if (!blocked) {
        lastGood = entry.id
        lastGoodSeq = state.entrySeq > lastGoodSeq ? state.entrySeq : lastGoodSeq
      }
    } catch (error) {
      lastGoodSeq = lastGoodSeq < beforeSeq ? lastGoodSeq : beforeSeq
      blocked = true
      const detail = errorMessage(error)
      errors.push(`${entry.id}: ${detail}`)
      options.target.appendError?.({ message: `durable projection failed for entry ${entry.id}: ${detail}`, fatal: false })
    }
  }
  state.durableSeq = lastGood
  state.goodSeq = lastGoodSeq
  writeProjectionState(file, state)
  return { state, appended, skipped, compactions, errors }
}

function projectedSeqs(
  events: readonly SessionEvent[],
  entries: readonly EntryRecord[],
  seqById: ReadonlyMap<string, number>,
): Map<number, number> {
  const map = new Map<number, number>()
  for (const event of events) {
    if (!isProjectedId(event.id)) continue
    const id = projectedEntryId(event.id)
    if (!Number.isFinite(id)) continue
    map.set(id, event.seq)
  }
  for (const entry of entries) {
    if (map.has(entry.id)) continue
    const logged = recordOf(entry.data).logged
    const source = typeof logged === "string" && logged !== "" ? logged : importedSource(entry)
    if (source === undefined) continue
    const seq = seqById.get(source)
    if (seq !== undefined) map.set(entry.id, seq)
  }
  return map
}

function draftsOf(entry: EntryRecord, seqOfEntry: Map<number, number>, token: string): Drafted[] {
  if (importedSource(entry) !== undefined) return []
  const id = projectedId(entry.id, token)
  switch (entry.kind) {
    case "ctrl.user":
      return [{ id: userRowId(entry, id), event: userDraft(entry) }]
    case "pi.user":
      return [{ id: userRowId(entry, id), event: userDraft(entry) }]
    case "pi.assistant":
      return assistantDrafts(entry, id)
    case "pi.tool-result":
      return toolResultDrafts(entry, id)
    case "pi.compaction":
      return compactionDrafts(entry, id, seqOfEntry)
    case "ctrl.error":
      return [{ id, event: makeError(errorData(entry)) }]
    default:
      return []
  }
}

const UNANSWERED_STOP_REASONS: ReadonlySet<string> = new Set(["error", "aborted", "deferred"])

function assistantDrafts(entry: EntryRecord, id: string): Drafted[] {
  const message = entry.model?.[0]
  if (message === undefined || message.role !== "assistant") return []
  if (UNANSWERED_STOP_REASONS.has(message.stopReason)) return []
  const text = blocksText(message.content ?? [])
  const thinking = thinkingText(message.content ?? [])
  const calls = toolCallsOf(message.content ?? [])
  const drafts: Drafted[] = [
    {
      id,
      event: makeAssistantMessage({
        text,
        ...(calls.length === 0 ? {} : { toolCalls: calls }),
        ...(thinking === "" ? {} : { thinking }),
      }),
    },
  ]
  for (const call of calls) {
    drafts.push({ id: `${id}-call-${call.callId}`, event: makeToolCall(call) })
  }
  return drafts
}

function toolResultDrafts(entry: EntryRecord, id: string): Drafted[] {
  const message = entry.model?.[0]
  if (message === undefined || message.role !== "toolResult") return []
  const ctrlTiming = recordOf(recordOf((message as { details?: unknown }).details).ctrlTiming)
  const timingDuration = optionalNumber(ctrlTiming.durationMs)
  const timingStartedAt = stringOr(ctrlTiming.startedAt, "")
  const timingEndedAt = stringOr(ctrlTiming.endedAt, "")
  const durationMs =
    timingDuration ?? (typeof message.durationMs === "number" && Number.isFinite(message.durationMs) && message.durationMs >= 0
      ? Math.round(message.durationMs)
      : undefined)
  const endedAt =
    timingEndedAt !== ""
      ? timingEndedAt
      : typeof message.timestamp === "number" && Number.isFinite(message.timestamp)
        ? new Date(message.timestamp).toISOString()
        : undefined
  const startedAt =
    timingStartedAt !== ""
      ? timingStartedAt
      : durationMs !== undefined && endedAt !== undefined && typeof message.timestamp === "number"
        ? new Date(message.timestamp - durationMs).toISOString()
        : undefined
  return [
    {
      id,
      event: makeToolResult({
        callId: message.toolCallId,
        name: message.toolName,
        ok: message.isError !== true,
        output: blocksText(message.content ?? []),
        ...(durationMs === undefined ? {} : { durationMs }),
        ...(startedAt === undefined ? {} : { startedAt }),
        ...(endedAt === undefined ? {} : { endedAt }),
      }),
    },
  ]
}

function compactionDrafts(entry: EntryRecord, id: string, seqOfEntry: Map<number, number>): Drafted[] {
  const data = recordOf(entry.data)
  const firstKept = entry.head === undefined ? undefined : seqOfEntry.get(Number(entry.head))
  const kept = firstKept ?? numberOr(data.firstKeptSeq, -1)
  if (kept < 0) throw new Error("compaction head does not map onto a projected entry")
  const summary = entryTextOf(entry) || stringOr(data.summary, "")
  const toSeq = numberOr(data.toSeq, kept - 1)
  const tokensBefore = optionalNumber(data.tokensBefore)
  const tokensAfter = optionalNumber(data.tokensAfter)
  const compaction: CompactionRecord = {
    summary,
    firstKeptSeq: kept,
    fromSeq: Math.min(numberOr(data.fromSeq, 0), Math.max(toSeq, 0)),
    toSeq,
    ...(tokensBefore === undefined ? {} : { tokensBefore }),
    ...(tokensAfter === undefined ? {} : { tokensAfter }),
  }
  return [{ id, event: makeCompaction({ summary, firstKeptSeq: kept }), compaction }]
}

function userRowId(entry: EntryRecord, projected: string): string {
  const logged = recordOf(entry.data).logged
  return typeof logged === "string" && logged !== "" ? logged : projected
}

function userDraft(entry: EntryRecord): ReturnType<typeof makeUserMessage> {
  const kind = stringOr(recordOf(entry.data).kind, "")
  return makeUserMessage(userText(entry), userNote(entry), kind === "" ? undefined : kind)
}

function userText(entry: EntryRecord): string {
  const data = recordOf(entry.data)
  const stored = stringOr(data.text, "")
  if (stored !== "") return stored
  return entryTextOf(entry)
}

function userNote(entry: EntryRecord): PromptTailNote {
  const data = recordOf(entry.data)
  const note = recordOf(data.promptTail)
  return {
    bytes: numberOr(note.bytes, 0),
    lines: numberOr(note.lines, 0),
    focus: numberOr(note.focus, 0),
    ids: Array.isArray(note.ids) ? note.ids.filter((id): id is string => typeof id === "string") : [],
  }
}

function errorData(entry: EntryRecord): { message: string; fatal: boolean } {
  const data = recordOf(entry.data)
  return { message: stringOr(data.message, entryTextOf(entry)), fatal: data.fatal === true }
}

export function importedSource(entry: EntryRecord): string | undefined {
  const data = recordOf(entry.data)
  return typeof data[IMPORTED_SOURCE_KEY] === "string" ? (data[IMPORTED_SOURCE_KEY] as string) : undefined
}

function entryTextOf(entry: EntryRecord): string {
  const message = entry.model?.[0]
  if (message === undefined) return ""
  if (typeof message.content === "string") return message.content
  return blocksText(message.content ?? [])
}

function blocksText(content: readonly { type: string }[]): string {
  return content
    .map((block) => (block.type === "text" ? ((block as { text?: string }).text ?? "") : ""))
    .filter((text) => text !== "")
    .join("")
}

function thinkingText(content: readonly { type: string }[]): string {
  return content
    .map((block) => (block.type === "thinking" ? ((block as { thinking?: string }).thinking ?? "") : ""))
    .filter((text) => text !== "")
    .join("")
}

function toolCallsOf(content: readonly { type: string }[]): ToolCall[] {
  const calls: ToolCall[] = []
  for (const block of content) {
    if (block.type !== "toolCall") continue
    const call = block as { id?: string; name?: string; arguments?: unknown }
    if (typeof call.id !== "string" || typeof call.name !== "string") continue
    const args = recordOf(call.arguments)
    calls.push({ callId: call.id, name: call.name, args })
  }
  return calls
}

function recordOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function numberOr(value: unknown, fallback: number): number {
  const parsed = typeof value === "number" ? value : Number.NaN
  return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback
}

function optionalNumber(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : Number.NaN
  return Number.isFinite(parsed) ? Math.trunc(parsed) : undefined
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback
}
