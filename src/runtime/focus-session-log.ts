import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { emptyFocusActorUsage } from "../ports/focus-actor.ts"
import type { FocusActorUsage } from "../ports/focus-actor.ts"

type FocusActivityKind = "thinking" | "text" | "tool_call" | "tool_result" | "user"

interface FocusActivityEntry {
  kind: FocusActivityKind
  ts?: string
  toolName?: string
  args?: string
  text?: string
  isError?: boolean
  machineId?: string
  machineName?: string
  cwd?: string
}

interface FocusSessionLog {
  activity: FocusActivityEntry[]
  usage: FocusActorUsage
  model?: string
}

export const FOCUS_ACTIVITY_DEFAULT_LIMIT = 40

export const FOCUS_ACTIVITY_MAX_LIMIT = 100

const FOCUS_ACTIVITY_TEXT_MAX = 400

const FOCUS_ACTIVITY_ARGS_MAX = 160

const FOCUS_SESSION_MAX_BYTES = 4 * 1024 * 1024

interface SessionScan {
  entries: FocusActivityEntry[]
  callIndexes: Map<string, number>
  usage: FocusActorUsage
  model: string
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function count(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0
  return Math.trunc(value)
}

function clip(value: unknown, max: number): string {
  const flat = String(value ?? "")
    .replace(/\s+/gu, " ")
    .trim()
  if (flat.length <= max) return flat
  return `${flat.slice(0, max - 1)}…`
}

function limitOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return FOCUS_ACTIVITY_DEFAULT_LIMIT
  const limit = Math.trunc(value)
  if (limit < 1) return FOCUS_ACTIVITY_DEFAULT_LIMIT
  return Math.min(limit, FOCUS_ACTIVITY_MAX_LIMIT)
}

function latestSessionFile(sessionDir: string): string | undefined {
  let names: string[]
  try {
    names = readdirSync(sessionDir)
  } catch {
    return undefined
  }
  let best: { file: string; mtime: number } | undefined
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue
    const file = path.join(sessionDir, name)
    let mtime = 0
    try {
      const info = statSync(file)
      if (!info.isFile()) continue
      mtime = info.mtimeMs
    } catch {
      continue
    }
    if (best === undefined || mtime > best.mtime) best = { file, mtime }
  }
  return best?.file
}

function readSessionText(file: string): string {
  let buffer: Buffer
  try {
    buffer = readFileSync(file)
  } catch {
    return ""
  }
  if (buffer.byteLength <= FOCUS_SESSION_MAX_BYTES) return buffer.toString("utf8")
  const tail = buffer.subarray(buffer.byteLength - FOCUS_SESSION_MAX_BYTES).toString("utf8")
  const cut = tail.indexOf("\n")
  return cut < 0 ? "" : tail.slice(cut + 1)
}

function blocksOf(content: unknown): Record<string, unknown>[] {
  if (typeof content === "string") return [{ type: "text", text: content }]
  if (!Array.isArray(content)) return []
  const blocks: Record<string, unknown>[] = []
  for (const entry of content) {
    const block = asRecord(entry)
    if (block !== undefined) blocks.push(block)
  }
  return blocks
}

function contentText(content: unknown): string {
  const blocks = blocksOf(content)
  const parts: string[] = []
  for (const block of blocks) {
    if (block.type === "text") parts.push(String(block.text ?? ""))
    else if (block.type === "image") parts.push("[image]")
  }
  return parts.join(" ").trim()
}

function entryBase(kind: FocusActivityKind, ts: string | undefined): FocusActivityEntry {
  return ts === undefined ? { kind } : { kind, ts }
}

function cleanLocationField(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const text = value.trim()
  return text === "" ? undefined : text
}

function locationOfDetails(details: unknown): { machineId: string; machineName?: string; cwd?: string } | undefined {
  const root = asRecord(details)
  const loc = asRecord(root?.ctrlLocation)
  if (loc === undefined) return undefined
  const machineId = cleanLocationField(loc.machineId)
  if (machineId === undefined || machineId === "local") return undefined
  const machineName = cleanLocationField(loc.machineName)
  const cwd = cleanLocationField(loc.cwd)
  return {
    machineId,
    ...(machineName === undefined ? {} : { machineName }),
    ...(cwd === undefined ? {} : { cwd }),
  }
}

function locationFields(location: { machineId: string; machineName?: string; cwd?: string } | undefined): Partial<FocusActivityEntry> {
  if (location === undefined) return {}
  return {
    machineId: location.machineId,
    ...(location.machineName === undefined ? {} : { machineName: location.machineName }),
    ...(location.cwd === undefined ? {} : { cwd: location.cwd }),
  }
}

function pushAssistantBlocks(message: Record<string, unknown>, ts: string | undefined, scan: SessionScan): void {
  for (const block of blocksOf(message.content)) {
    const type = block.type
    if (type === "thinking") {
      const text = clip(block.thinking ?? block.text, FOCUS_ACTIVITY_TEXT_MAX)
      if (text !== "") scan.entries.push({ ...entryBase("thinking", ts), text })
    } else if (type === "text") {
      const text = clip(block.text, FOCUS_ACTIVITY_TEXT_MAX)
      if (text !== "") scan.entries.push({ ...entryBase("text", ts), text })
    } else if (type === "toolCall") {
      const toolName = typeof block.name === "string" ? block.name.trim() : ""
      const raw = typeof block.arguments === "string" ? block.arguments : JSON.stringify(block.arguments ?? {})
      const args = clip(raw, FOCUS_ACTIVITY_ARGS_MAX)
      const callId = cleanLocationField(block.id)
      if (callId !== undefined) scan.callIndexes.set(callId, scan.entries.length)
      scan.entries.push({
        ...entryBase("tool_call", ts),
        ...(toolName === "" ? {} : { toolName }),
        ...(args === "" ? {} : { args }),
      })
    }
  }
}

function accumulateUsage(message: Record<string, unknown>, blockCount: number, scan: SessionScan): void {
  const usage = asRecord(message.usage)
  const prompt = count(usage?.input)
  const completion = count(usage?.output)
  const cached = count(usage?.cacheRead)
  if (prompt === 0 && completion === 0 && cached === 0 && blockCount === 0) return
  const model = typeof message.responseModel === "string" && message.responseModel.trim() !== ""
    ? message.responseModel.trim()
    : typeof message.model === "string" && message.model.trim() !== ""
      ? message.model.trim()
      : ""
  if (model !== "") scan.model = model
  scan.usage.calls += 1
  scan.usage.steps += 1
  scan.usage.promptTokens += prompt
  scan.usage.completionTokens += completion
  scan.usage.cachedTokens += cached
}

function applyAssistant(message: Record<string, unknown>, ts: string | undefined, scan: SessionScan): void {
  const blocks = blocksOf(message.content)
  accumulateUsage(message, blocks.length, scan)
  pushAssistantBlocks(message, ts, scan)
}

function applyMessage(event: Record<string, unknown>, scan: SessionScan): void {
  const message = asRecord(event.message)
  if (message === undefined) return
  const role = typeof message.role === "string" ? message.role : ""
  const ts = typeof event.timestamp === "string" && event.timestamp !== "" ? event.timestamp : undefined
  if (role === "assistant") {
    applyAssistant(message, ts, scan)
    return
  }
  if (role === "user") {
    const text = clip(contentText(message.content), FOCUS_ACTIVITY_TEXT_MAX)
    if (text !== "") scan.entries.push({ ...entryBase("user", ts), text })
    return
  }
  if (role === "toolResult") {
    const toolName = typeof message.toolName === "string" ? message.toolName.trim() : ""
    const text = clip(contentText(message.content), FOCUS_ACTIVITY_TEXT_MAX)
    const location = locationOfDetails(message.details)
    const callId = cleanLocationField(message.toolCallId)
    if (callId !== undefined && location !== undefined) {
      const callIndex = scan.callIndexes.get(callId)
      if (callIndex !== undefined) {
        const previous = scan.entries[callIndex]
        if (previous !== undefined) scan.entries[callIndex] = { ...previous, ...locationFields(location) }
      }
    }
    scan.entries.push({
      ...entryBase("tool_result", ts),
      ...(toolName === "" ? {} : { toolName }),
      ...(text === "" ? {} : { text }),
      ...(message.isError === true ? { isError: true } : {}),
      ...locationFields(location),
    })
  }
}

function applyUsageEntry(event: Record<string, unknown>, scan: SessionScan): void {
  const model = typeof event.model === "string" ? event.model.trim() : ""
  if (model !== "") scan.model = model
  const usage = asRecord(event.usage)
  scan.usage.promptTokens += count(usage?.input)
  scan.usage.completionTokens += count(usage?.output)
  scan.usage.cachedTokens += count(usage?.cacheRead)
}

function applyModelChange(event: Record<string, unknown>, scan: SessionScan): void {
  const modelId = typeof event.modelId === "string" ? event.modelId.trim() : ""
  if (modelId !== "") scan.model = modelId
}

function applyLine(line: string, scan: SessionScan): void {
  const text = line.trim()
  if (text === "" || !text.startsWith("{")) return
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return
  }
  const event = asRecord(parsed)
  if (event === undefined) return
  if (event.type === "message") applyMessage(event, scan)
  else if (event.type === "model_change") applyModelChange(event, scan)
  else if (event.type === "usage") applyUsageEntry(event, scan)
}

export function readFocusSessionLog(sessionDir: unknown, limit?: unknown): FocusSessionLog {
  const empty: FocusSessionLog = { activity: [], usage: emptyFocusActorUsage() }
  if (typeof sessionDir !== "string" || sessionDir.trim() === "") return empty
  const file = latestSessionFile(sessionDir.trim())
  if (file === undefined) return empty
  const scan: SessionScan = { entries: [], callIndexes: new Map(), usage: emptyFocusActorUsage(), model: "" }
  for (const line of readSessionText(file).split("\n")) applyLine(line, scan)
  const activity = scan.entries.slice(-limitOf(limit))
  return {
    activity,
    usage: scan.usage,
    ...(scan.model === "" ? {} : { model: scan.model }),
  }
}

export function readFocusSessionActivity(sessionDir: unknown, limit?: unknown): FocusActivityEntry[] {
  return readFocusSessionLog(sessionDir, limit).activity
}
