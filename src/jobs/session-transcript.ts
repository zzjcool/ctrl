import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { resolveJobSession } from "./store.ts"

export const TRANSCRIPT_PAGE_ENTRIES = 80

export const TRANSCRIPT_PAGE_BYTES = 400_000

type TranscriptEntryKind = "user" | "thinking" | "assistant" | "tool"

interface JobTranscriptEntry {
  seq: number
  role: "user" | "assistant" | "tool"
  kind: TranscriptEntryKind
  ts?: string
  text?: string
  callId?: string
  name?: string
  args?: unknown
  output?: string
  resultTs?: string
  isError?: boolean
  durationMs?: number
}

interface JobTranscriptTurn {
  index: number
  ts?: string
  partial?: boolean
  entries: JobTranscriptEntry[]
}

interface JobTranscriptPage {
  turns: JobTranscriptTurn[]
  hasMore: boolean
  before: number | null
  totalEntries: number
  totalTurns: number
  latestSeq: number
  revision: string
}

interface JobTranscriptDeltaPage extends JobTranscriptPage {
  delta: true
  since: number
}

interface ParsedEntry extends JobTranscriptEntry {
  turn: number
}

type JsonRecord = Record<string, unknown>

function asRecord(value: unknown): JsonRecord | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined
}

function blocksOf(content: unknown): JsonRecord[] {
  if (typeof content === "string") return [{ type: "text", text: content }]
  if (!Array.isArray(content)) return []
  const blocks: JsonRecord[] = []
  for (const item of content) {
    const block = asRecord(item)
    if (block !== undefined) blocks.push(block)
  }
  return blocks
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content
  const parts: string[] = []
  for (const block of blocksOf(content)) {
    if (block.type === "text") parts.push(String(block.text ?? ""))
    else if (block.type === "image") parts.push("[image]")
  }
  return parts.join("\n")
}

function parseArgs(raw: unknown): unknown {
  if (typeof raw !== "string") return raw ?? {}
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

function timestampOf(event: JsonRecord): string | undefined {
  return typeof event.timestamp === "string" && event.timestamp !== "" ? event.timestamp : undefined
}

interface Scanner {
  entries: ParsedEntry[]
  calls: Map<string, ParsedEntry>
  pendingNames: Map<string, ParsedEntry[]>
  turn: number
}

function addEntry(scan: Scanner, entry: Omit<ParsedEntry, "seq" | "turn">, startTurn = false): ParsedEntry {
  if (startTurn) scan.turn += 1
  const built: ParsedEntry = { ...entry, seq: scan.entries.length, turn: scan.turn }
  scan.entries.push(built)
  return built
}

function rememberCall(scan: Scanner, entry: ParsedEntry): void {
  if (typeof entry.callId === "string" && entry.callId !== "") scan.calls.set(entry.callId, entry)
  const name = typeof entry.name === "string" && entry.name !== "" ? entry.name : "tool"
  const queue = scan.pendingNames.get(name)
  if (queue === undefined) scan.pendingNames.set(name, [entry])
  else queue.push(entry)
}

function pushAssistantBlocks(scan: Scanner, message: JsonRecord, ts: string | undefined): void {
  for (const block of blocksOf(message.content)) {
    const type = block.type
    if (type === "thinking") {
      const text = String(block.thinking ?? block.text ?? "")
      if (text.trim() !== "") addEntry(scan, { role: "assistant", kind: "thinking", ts, text })
      continue
    }
    if (type === "text") {
      const text = String(block.text ?? "")
      if (text.trim() !== "") addEntry(scan, { role: "assistant", kind: "assistant", ts, text })
      continue
    }
    if (type === "toolCall") {
      const callId = typeof block.id === "string" && block.id !== "" ? block.id : undefined
      const name = typeof block.name === "string" && block.name.trim() !== "" ? block.name.trim() : "tool"
      const entry = addEntry(scan, {
        role: "tool",
        kind: "tool",
        ts,
        ...(callId === undefined ? {} : { callId }),
        name,
        args: parseArgs(block.arguments),
      })
      rememberCall(scan, entry)
    }
  }
}

function takePendingCall(scan: Scanner, callId: string, name: string): ParsedEntry | undefined {
  if (callId !== "") {
    const found = scan.calls.get(callId)
    if (found !== undefined && found.output === undefined) {
      scan.calls.delete(callId)
      return found
    }
  }
  const queue = scan.pendingNames.get(name)
  if (queue === undefined) return undefined
  const index = queue.findIndex((entry) => entry.output === undefined)
  if (index < 0) return undefined
  return queue.splice(index, 1)[0]
}

function pushToolResult(scan: Scanner, message: JsonRecord, ts: string | undefined): void {
  const callId = typeof message.toolCallId === "string" ? message.toolCallId : ""
  const name = typeof message.toolName === "string" && message.toolName.trim() !== "" ? message.toolName.trim() : "tool"
  const output = contentText(message.content)
  const isError = message.isError === true
  const durationMs = typeof message.durationMs === "number" && Number.isFinite(message.durationMs)
    ? Math.max(0, Math.round(message.durationMs))
    : undefined
  const open = takePendingCall(scan, callId, name)
  if (open !== undefined) {
    open.output = output
    if (ts !== undefined) open.resultTs = ts
    if (isError) open.isError = true
    if (durationMs !== undefined) open.durationMs = durationMs
    return
  }
  addEntry(scan, {
    role: "tool",
    kind: "tool",
    ts,
    ...(callId === "" ? {} : { callId }),
    name,
    args: {},
    output,
    ...(ts === undefined ? {} : { resultTs: ts }),
    ...(isError ? { isError: true } : {}),
    ...(durationMs === undefined ? {} : { durationMs }),
  })
}

function applyMessage(scan: Scanner, message: JsonRecord, ts: string | undefined): void {
  const role = typeof message.role === "string" ? message.role : ""
  if (role === "user") {
    const text = contentText(message.content)
    if (text.trim() !== "") addEntry(scan, { role: "user", kind: "user", ts, text }, true)
    return
  }
  if (role === "assistant") {
    pushAssistantBlocks(scan, message, ts)
    return
  }
  if (role === "toolResult") pushToolResult(scan, message, ts)
}

function scanSession(raw: string): ParsedEntry[] {
  const scan: Scanner = { entries: [], calls: new Map(), pendingNames: new Map(), turn: 0 }
  for (const line of raw.split("\n")) {
    const text = line.trim()
    if (text === "" || !text.startsWith("{")) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      continue
    }
    const event = asRecord(parsed)
    if (event === undefined || event.type !== "message") continue
    const message = asRecord(event.message)
    if (message === undefined) continue
    applyMessage(scan, message, timestampOf(event))
  }
  return scan.entries
}

function stripEntry(entry: ParsedEntry): JobTranscriptEntry {
  const { turn, ...rest } = entry
  void turn
  return rest
}

function groupTurns(entries: ParsedEntry[]): JobTranscriptTurn[] {
  const turns: JobTranscriptTurn[] = []
  for (const entry of entries) {
    const last = turns[turns.length - 1]
    const next: JobTranscriptTurn = {
      index: entry.turn,
      ...(entry.ts === undefined ? {} : { ts: entry.ts }),
      entries: [stripEntry(entry)],
    }
    if (last !== undefined && last.index === entry.turn) {
      last.entries.push(stripEntry(entry))
      if (last.ts === undefined && entry.ts !== undefined) last.ts = entry.ts
      continue
    }
    if (last === undefined && entry.kind !== "user") next.partial = true
    turns.push(next)
  }
  return turns
}

function byteSize(entry: ParsedEntry): number {
  return Buffer.byteLength(JSON.stringify(stripEntry(entry)), "utf8")
}

function selectTail(entries: ParsedEntry[], end: number): ParsedEntry[] {
  const selected: ParsedEntry[] = []
  let bytes = 0
  for (let index = end - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    if (entry === undefined) continue
    const size = byteSize(entry)
    if (selected.length > 0 && (selected.length >= TRANSCRIPT_PAGE_ENTRIES || bytes + size > TRANSCRIPT_PAGE_BYTES)) break
    selected.unshift(entry)
    bytes += size
  }
  return selected
}

function totalTurns(entries: ParsedEntry[]): number {
  let count = 0
  let last = -1
  for (const entry of entries) {
    if (entry.turn !== last) {
      count += 1
      last = entry.turn
    }
  }
  return count
}

export function clampTranscriptBefore(raw: string | null): number | undefined {
  if (raw === null) return undefined
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const value = Number.parseInt(trimmed, 10)
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

export function clampTranscriptSince(raw: string | null): number | undefined {
  return clampTranscriptBefore(raw)
}

function revisionOf(entries: ParsedEntry[]): string {
  const hash = createHash("sha256")
  for (const entry of entries) {
    hash.update(`${entry.seq}\u0000${entry.kind}\u0000${entry.ts ?? ""}\u0000${entry.text?.length ?? 0}\u0000${entry.output?.length ?? 0}\u0000${entry.resultTs ?? ""}\n`)
  }
  return hash.digest("hex").slice(0, 16)
}

function loadTranscriptEntries(agentHome: string, id: string): ParsedEntry[] | undefined {
  const file = resolveJobSession(agentHome, id)
  if (file === undefined) return undefined
  let raw: string
  try {
    raw = readFileSync(file, "utf8")
  } catch {
    return undefined
  }
  const entries = scanSession(raw)
  return entries.length === 0 ? undefined : entries
}

function latestSeqOf(entries: ParsedEntry[]): number {
  const last = entries[entries.length - 1]
  return last === undefined ? -1 : last.seq
}

export function jobTranscriptPage(agentHome: string, id: string, before?: number): JobTranscriptPage | undefined {
  const entries = loadTranscriptEntries(agentHome, id)
  if (entries === undefined) return undefined
  const end = before === undefined ? entries.length : Math.min(entries.length, Math.max(0, before))
  const selected = selectTail(entries, end)
  const first = selected[0]
  const hasMore = first !== undefined && first.seq > 0
  return {
    turns: groupTurns(selected),
    hasMore,
    before: hasMore ? first.seq : null,
    totalEntries: entries.length,
    totalTurns: totalTurns(entries),
    latestSeq: latestSeqOf(entries),
    revision: revisionOf(entries),
  }
}

export function jobTranscriptDelta(agentHome: string, id: string, since: number): JobTranscriptDeltaPage | undefined {
  const entries = loadTranscriptEntries(agentHome, id)
  if (entries === undefined) return undefined
  const total = entries.length
  const from = Number.isFinite(since) ? Math.min(total, Math.max(0, Math.floor(since))) : 0
  const selected = entries.slice(from)
  return {
    turns: groupTurns(selected),
    hasMore: false,
    before: null,
    totalEntries: total,
    totalTurns: totalTurns(entries),
    latestSeq: latestSeqOf(entries),
    revision: revisionOf(entries),
    delta: true,
    since: from,
  }
}
