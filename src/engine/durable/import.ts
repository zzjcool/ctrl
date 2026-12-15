import type { PromptTailNote, SessionEvent } from "../types.ts"
import { focusNoticeLine } from "../../kernel/events/notice.ts"
import { withViewImageNotes } from "../../shared/media-markers.ts"

export const DANGLING_TOOL_OUTPUT =
  "Interrupted before tool completion; not re-executed to avoid repeating side effects."

export interface ImportedEntryBase {
  id: string
  seq: number
  ts: string
}

export interface ImportedUserEntry extends ImportedEntryBase {
  type: "user"
  text: string
  promptTail?: PromptTailNote
  kind?: string
}

export interface ImportedToolCall {
  callId: string
  name: string
  args: unknown
}

export interface ImportedAssistantEntry extends ImportedEntryBase {
  type: "assistant"
  text: string
  toolCalls: ImportedToolCall[]
  thinking?: string
}

export interface ImportedToolResultEntry extends ImportedEntryBase {
  type: "toolResult"
  callId: string
  name: string
  isError: boolean
  output: string
}

export interface ImportedCompactionEntry extends ImportedEntryBase {
  type: "compaction"
  summary: string
  firstKeptSeq: number
  head: string | undefined
}

export interface ImportedSystemEntry extends ImportedEntryBase {
  type: "system"
  text: string
}

export interface ImportedErrorEntry extends ImportedEntryBase {
  type: "ctrl.error"
  message: string
  fatal: boolean
}

export type ImportedEntry =
  | ImportedUserEntry
  | ImportedAssistantEntry
  | ImportedToolResultEntry
  | ImportedCompactionEntry
  | ImportedSystemEntry
  | ImportedErrorEntry

export interface ImportStats {
  events: number
  entries: number
  user: number
  assistant: number
  toolResult: number
  compaction: number
  system: number
  focusNotice: number
  error: number
  orphanToolResults: number
  duplicateCalls: number
  duplicateToolResults: number
  danglingToolCalls: number
  skippedPending: number
  skippedMemoryWrites: number
  skippedMemoryRecalls: number
  skippedSessionCreated: number
  skippedUnknown: number
}

export interface ImportResult {
  entries: ImportedEntry[]
  stats: ImportStats
}

interface CallRecord {
  callId: string
  name: string
  args: unknown
  seq: number
}

interface ResultRecord {
  callId: string
  name: string
  ok: boolean
  output: string
  seq: number
}

interface CallIndex {
  calls: Map<string, CallRecord>
  assistantCalls: Map<string, CallRecord>
  results: Map<string, ResultRecord>
}

export function importEvents(events: readonly SessionEvent[]): ImportResult {
  const ordered = withViewImageNotes([...events].sort((left, right) => left.seq - right.seq))
  const stats = zeroStats(ordered.length)
  const index = indexCalls(ordered, stats)
  const entries: ImportedEntry[] = []
  const emitted = new Set<string>()
  const seqAlias = new Map<number, string>()
  const callEntries = new Map<string, string>()
  for (const event of ordered) pushEvent(entries, emitted, seqAlias, callEntries, index, stats, event)
  for (const event of ordered) {
    if (event.type !== "tool_result") continue
    const id = callEntries.get(event.data.callId)
    if (id !== undefined) seqAlias.set(event.seq, id)
  }
  linkCompactionHeads(entries, seqAlias)
  stats.entries = entries.length
  return { entries, stats }
}

export function zeroStats(events: number): ImportStats {
  return {
    events,
    entries: 0,
    user: 0,
    assistant: 0,
    toolResult: 0,
    compaction: 0,
    system: 0,
    focusNotice: 0,
    error: 0,
    orphanToolResults: 0,
    duplicateCalls: 0,
    duplicateToolResults: 0,
    danglingToolCalls: 0,
    skippedPending: 0,
    skippedMemoryWrites: 0,
    skippedMemoryRecalls: 0,
    skippedSessionCreated: 0,
    skippedUnknown: 0,
  }
}

function indexCalls(events: readonly SessionEvent[], stats: ImportStats): CallIndex {
  const index: CallIndex = { calls: new Map(), assistantCalls: new Map(), results: new Map() }
  for (const event of events) {
    if (event.type === "tool_call") {
      if (index.calls.has(event.data.callId)) {
        stats.duplicateCalls += 1
        continue
      }
      index.calls.set(event.data.callId, {
        callId: event.data.callId,
        name: event.data.name,
        args: event.data.args,
        seq: event.seq,
      })
      continue
    }
    if (event.type === "assistant_message") {
      for (const call of event.data.toolCalls ?? []) {
        if (index.assistantCalls.has(call.callId)) {
          stats.duplicateCalls += 1
          continue
        }
        index.assistantCalls.set(call.callId, {
          callId: call.callId,
          name: call.name,
          args: call.args,
          seq: event.seq,
        })
      }
      continue
    }
    if (event.type !== "tool_result") continue
    if (index.results.has(event.data.callId)) {
      stats.duplicateToolResults += 1
      continue
    }
    index.results.set(event.data.callId, {
      callId: event.data.callId,
      name: event.data.name,
      ok: event.data.ok,
      output: event.data.output,
      seq: event.seq,
    })
  }
  return dropOrphanResults(index, stats)
}

function dropOrphanResults(index: CallIndex, stats: ImportStats): CallIndex {
  for (const callId of [...index.results.keys()]) {
    if (index.calls.has(callId) || index.assistantCalls.has(callId)) continue
    index.results.delete(callId)
    stats.orphanToolResults += 1
  }
  return index
}

function pushEvent(
  entries: ImportedEntry[],
  emitted: Set<string>,
  seqAlias: Map<number, string>,
  callEntries: Map<string, string>,
  index: CallIndex,
  stats: ImportStats,
  event: SessionEvent,
): void {
  switch (event.type) {
    case "user_message":
      entries.push(userEntry(event))
      stats.user += 1
      return
    case "assistant_message":
      entries.push(assistantEntry(event))
      stats.assistant += 1
      pushAssistantCalls(entries, emitted, seqAlias, callEntries, index, stats, event)
      return
    case "tool_call":
      pushToolResult(entries, emitted, seqAlias, callEntries, index, stats, event.data.callId, event.seq, event.ts)
      return
    case "tool_result":
      return
    case "compaction":
      entries.push(compactionEntry(event))
      stats.compaction += 1
      return
    case "focus_notice":
      entries.push(focusNoticeEntry(event))
      stats.focusNotice += 1
      return
    case "error":
      entries.push(errorEntry(event))
      stats.error += 1
      return
    case "assistant_pending":
      stats.skippedPending += 1
      return
    case "memory_write":
      stats.skippedMemoryWrites += 1
      return
    case "memory_recall":
      stats.skippedMemoryRecalls += 1
      return
    case "session_created":
      stats.skippedSessionCreated += 1
      return
    default:
      stats.skippedUnknown += 1
  }
}

function userEntry(event: Extract<SessionEvent, { type: "user_message" }>): ImportedUserEntry {
  const kind = (event.data as { kind?: unknown }).kind
  return {
    type: "user",
    id: entryId("user", event.seq),
    seq: event.seq,
    ts: event.ts,
    text: event.data.text,
    ...(event.data.promptTail === undefined ? {} : { promptTail: event.data.promptTail }),
    ...(typeof kind === "string" ? { kind } : {}),
  }
}

function assistantEntry(event: Extract<SessionEvent, { type: "assistant_message" }>): ImportedAssistantEntry {
  return {
    type: "assistant",
    id: entryId("assistant", event.seq),
    seq: event.seq,
    ts: event.ts,
    text: event.data.text,
    toolCalls: (event.data.toolCalls ?? []).map((call) => ({ callId: call.callId, name: call.name, args: call.args })),
    ...(event.data.thinking === undefined ? {} : { thinking: event.data.thinking }),
  }
}

function compactionEntry(event: Extract<SessionEvent, { type: "compaction" }>): ImportedCompactionEntry {
  return {
    type: "compaction",
    id: entryId("compaction", event.seq),
    seq: event.seq,
    ts: event.ts,
    summary: event.data.summary,
    firstKeptSeq: event.data.firstKeptSeq,
    head: undefined,
  }
}

function focusNoticeEntry(event: Extract<SessionEvent, { type: "focus_notice" }>): ImportedSystemEntry {
  return {
    type: "system",
    id: entryId("focus-notice", event.seq),
    seq: event.seq,
    ts: event.ts,
    text: focusNoticeLine(event.data),
  }
}

function errorEntry(event: Extract<SessionEvent, { type: "error" }>): ImportedErrorEntry {
  return {
    type: "ctrl.error",
    id: entryId("ctrl.error", event.seq),
    seq: event.seq,
    ts: event.ts,
    message: event.data.message,
    fatal: event.data.fatal,
  }
}

function pushAssistantCalls(
  entries: ImportedEntry[],
  emitted: Set<string>,
  seqAlias: Map<number, string>,
  callEntries: Map<string, string>,
  index: CallIndex,
  stats: ImportStats,
  event: Extract<SessionEvent, { type: "assistant_message" }>,
): void {
  for (const call of event.data.toolCalls ?? []) {
    if (index.calls.has(call.callId)) continue
    pushToolResult(entries, emitted, seqAlias, callEntries, index, stats, call.callId, event.seq, event.ts)
  }
}

function pushToolResult(
  entries: ImportedEntry[],
  emitted: Set<string>,
  seqAlias: Map<number, string>,
  callEntries: Map<string, string>,
  index: CallIndex,
  stats: ImportStats,
  callId: string,
  seq: number,
  ts: string,
): void {
  if (emitted.has(callId)) return
  const record = index.calls.get(callId) ?? index.assistantCalls.get(callId)
  if (record === undefined) return
  emitted.add(callId)
  const result = index.results.get(callId)
  if (result === undefined) stats.danglingToolCalls += 1
  const id = entryId("toolResult", seq, callId)
  callEntries.set(callId, id)
  seqAlias.set(seq, id)
  entries.push({
    type: "toolResult",
    id,
    seq,
    ts,
    callId,
    name: result === undefined ? record.name : result.name,
    isError: result === undefined ? true : !result.ok,
    output: result === undefined ? DANGLING_TOOL_OUTPUT : result.output,
  })
  stats.toolResult += 1
}

function linkCompactionHeads(entries: ImportedEntry[], seqAlias: Map<number, string>): void {
  for (const entry of entries) {
    if (seqAlias.has(entry.seq)) continue
    seqAlias.set(entry.seq, entry.id)
  }
  for (const entry of entries) {
    if (entry.type !== "compaction") continue
    entry.head = seqAlias.get(entry.firstKeptSeq)
  }
}

function entryId(kind: string, seq: number, suffix?: string): string {
  return suffix === undefined ? `${kind}-${seq}` : `${kind}-${seq}-${suffix}`
}
