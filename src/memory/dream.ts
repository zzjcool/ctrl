import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { readMeta, writeMeta } from "./db.ts"
import { charLength, clipChars, errorMessage, eventRole, eventText, isRecord, type LogEvent } from "./events.ts"
import { addMemoryEdge } from "./edges.ts"
import { dreamPromptMemories } from "./dream-dedupe.ts"
import { openDreamSink } from "./dream-sink.ts"
import { planDreamDrafts } from "./dream-drafts.ts"
import {
  createHttpEmbedder,
  embeddingConfig,
  indexMemoryEmbeddings,
  type Embedder,
} from "./embeddings.ts"
import {
  MAX_PROFILE_HISTORY,
  PROFILE_HISTORY_DIRNAME,
  PROFILE_HISTORY_SUFFIX,
  maybeRunGc,
  trimProfileHistory,
} from "./gc.ts"
import { cleanKindHint, isLiveMemory, supersedeMemory, type MemoryRow } from "./memories.ts"
import { parseRetroLessons, type RetroLesson } from "./retro.ts"
import { maybeRetire } from "./retire.ts"
import { extractJsonObject } from "./dream-json.ts"
import { consolidateAfterDream } from "./dream-consolidate.ts"
import type { DreamBatch, DreamEvent, DreamMemoryDraft } from "./dream-json.ts"

export { extractJsonObject } from "./dream-json.ts"
export type { DreamBatch, DreamEvent, DreamMemoryDraft } from "./dream-json.ts"
import { REASONING_EFFORT_VALUES, isQuotaBody } from "../engine/llm.ts"
import { registerTask } from "../server/task-registry.ts"
import { DREAM_TICK_MS, DEFAULT_DREAM_REASONING_EFFORT } from "../settings/defaults.ts"
import { dreamGate, dreamStaleNote, type DreamGateOptions } from "./dream-gate.ts"
import { getSetting, isOverridden } from "../settings/settings.ts"

export const META_LAST_DREAM_SEQ = "last_dream_seq"
export const META_LAST_DREAM_AT = "last_dream_at"

export const DREAM_MAX_EVENTS = 40
export const DREAM_MAX_CHARS = 12_000

export const DREAM_MAX_TOKENS = 3_000

export { DREAM_EXISTING_MEMORIES } from "./dream-dedupe.ts"

export { DREAM_MAX_DRAFTS_PER_RUN, DREAM_MIN_IMPORTANCE } from "./dream-drafts.ts"

export const DREAM_REASONING_EFFORTS = REASONING_EFFORT_VALUES

export type DreamReasoningEffort = (typeof DREAM_REASONING_EFFORTS)[number]

export { DEFAULT_DREAM_REASONING_EFFORT, DREAM_IDLE_MS, DREAM_TICK_MS } from "../settings/defaults.ts"

export const DREAM_REASONING_EFFORT_KEY = "dreamReasoningEffort"

export const DREAM_EFFORT_SETTING = "dreamEffort"

export const DREAM_ATTEMPTS = 2

export const META_DREAM_FAIL_COUNT = "dream_fail_count"
export const META_DREAM_FAIL_FROM_SEQ = "dream_fail_from_seq"
export const META_DREAM_RETRY_AFTER = "dream_retry_after"
export const META_DREAM_BATCH_SCALE = "dream_batch_scale"
export const META_DREAM_FAIL_KIND = "dream_fail_kind"

export const DREAM_FAILURE_META_KEYS = [
  META_DREAM_FAIL_COUNT,
  META_DREAM_FAIL_FROM_SEQ,
  META_DREAM_RETRY_AFTER,
  META_DREAM_BATCH_SCALE,
  META_DREAM_FAIL_KIND,
]

export const DREAM_BACKOFF_MS = [5 * 60_000, 30 * 60_000, 2 * 60 * 60_000]

export const DREAM_FAST_BACKOFF_MS = 60_000

export const DREAM_SCALE_AFTER_FAILS = 2

export const DREAM_POISON_FAIL_LIMIT = 5

export const DREAM_FAILURE_KINDS = ["unusable-json", "permanent", "transient"] as const

export type DreamFailureKind = (typeof DREAM_FAILURE_KINDS)[number]

export const DREAM_POISON_FAST_FAIL_LIMIT = 2

export const DREAM_CONTEXT_OVERFLOW =
  /maximum context length|context window|too many tokens|prompt is too long|reduce the length/i

export const DREAM_BATCH_SCALE_FLOOR = 1

export const DREAM_BATCH_SCALE_FULL = 100

export const DREAM_PAYLOAD_KEYS = ["memories", "lessons", "focus", "profileRewrite", "profilePatches", "edges"]

export const CONFIG_FILENAME = "config.json"

export const AGENTS_DIRNAME = "agents"

export const PROFILE_FILENAME = "profile.md"
export const PROFILE_HISTORY_DIR = PROFILE_HISTORY_DIRNAME

export { MAX_PROFILE_HISTORY } from "./gc.ts"

export const PROFILE_SECTIONS = ["用户偏好", "长期约定", "系统现状", "进行中主线"] as const

export type ProfileSectionName = (typeof PROFILE_SECTIONS)[number]

export const PROFILE_DEFAULT_SECTION: ProfileSectionName = "系统现状"

export const PROFILE_SECTION_HEADING = /^##\s+(.+?)\s*$/

export const PROFILE_PATCH_MODES = ["append", "replace"] as const

export type ProfilePatchMode = (typeof PROFILE_PATCH_MODES)[number]

export const PROFILE_PATCH_MAX_CHARS = 4_000

export const PROFILE_SHRINK_GUARD_CHARS = 200

export const PROFILE_SHRINK_GUARD_RATIO = 0.5

export interface DreamLlm {
  complete(request: {
    messages: Array<{ role: "system" | "user" | "assistant" | "tool"; content: string }>
    maxTokens?: number
    signal?: AbortSignal

    reasoningEffort?: string
    attempts?: number
  }): Promise<{ text: string }>
}

export interface DreamFocusDraft {
  text?: string
  state?: string
  id?: string
  accept?: string
}

export interface DreamEdgeDraft {
  from: string
  to: string
  kind?: string
}

export interface DreamPayload {
  memories: DreamMemoryDraft[]
  focus: DreamFocusDraft[]
  edges: DreamEdgeDraft[]
  lessons: RetroLesson[]
  profilePatches?: ProfilePatch[]
  profileRewrite?: string
}

export interface ProfileSection {
  title: string
  body: string
}

export interface ParsedProfile {
  preamble: string
  sections: ProfileSection[]
}

export interface ProfilePatch {
  section: string
  mode?: ProfilePatchMode
  text: string
}

export interface ProfilePatchResult {
  text: string
  applied: number
  rejected: string[]
}

export interface DreamContext {
  db: DatabaseSync

  agentHome: string

  events?: LogEvent[]

  incremental?: boolean
  llm: DreamLlm
  signal?: AbortSignal
  now?: () => Date
  maxTokens?: number
  maxEvents?: number
  maxChars?: number

  reasoningEffort?: string

  attempts?: number

  warn?: (message: string) => void

  force?: boolean
  embedder?: Embedder
}

export interface DreamResult {
  id: string
  startedAt: string
  endedAt: string

  fromSeq: number
  toSeq: number
  added: number
  merged: number
  superseded: number

  skippedDuplicate?: number; supersededDuplicate?: number; skippedBudget?: number; skippedSemantic?: number

  profileRewritten: boolean
  batchEvents: number
  lessons: number

  candidates?: number
  filtered?: number
  truncated?: number

  skipped?: boolean
  error?: string

  failures?: number
  retryAfter?: string
  poisonSkipped?: boolean
  batchScale?: number
}

export interface DreamFailureState {
  count: number
  fromSeq?: number
  retryAfter?: string
  scale: number
  kind?: DreamFailureKind
}

function integerMeta(db: DatabaseSync, key: string): number | undefined {
  const raw = readMeta(db, key)
  if (raw === undefined) return undefined
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) ? parsed : undefined
}

export function dreamFailureState(db: DatabaseSync): DreamFailureState {
  const count = Math.max(0, integerMeta(db, META_DREAM_FAIL_COUNT) ?? 0)
  const fromSeq = integerMeta(db, META_DREAM_FAIL_FROM_SEQ)
  const rawScale = integerMeta(db, META_DREAM_BATCH_SCALE) ?? DREAM_BATCH_SCALE_FULL
  const scale =
    count === 0
      ? DREAM_BATCH_SCALE_FULL
      : Math.min(DREAM_BATCH_SCALE_FULL, Math.max(DREAM_BATCH_SCALE_FLOOR, rawScale))
  const retryAfter = readMeta(db, META_DREAM_RETRY_AFTER)
  const kind = cleanDreamFailureKind(readMeta(db, META_DREAM_FAIL_KIND))
  return {
    count,
    ...(fromSeq !== undefined ? { fromSeq } : {}),
    ...(retryAfter !== undefined && retryAfter !== "" ? { retryAfter } : {}),
    scale,
    ...(kind !== undefined ? { kind } : {}),
  }
}

function cleanDreamFailureKind(raw: string | undefined): DreamFailureKind | undefined {
  if (raw === undefined) return undefined
  const text = raw.trim()
  return (DREAM_FAILURE_KINDS as readonly string[]).includes(text) ? (text as DreamFailureKind) : undefined
}

function isPermanentDreamFailure(kind: DreamFailureKind): boolean {
  return kind !== "transient"
}

interface DreamHttpFailure {
  retryable: boolean
  text: string
  body: string
  kind: string | undefined
}

export function dreamErrorKind(error: unknown): DreamFailureKind {
  const failure = httpFailureIn(error)
  if (failure === undefined) return "transient"
  if (isSpentQuota(failure)) return "transient"
  if (failure.retryable) return "transient"
  if (DREAM_CONTEXT_OVERFLOW.test(failure.text)) return "transient"
  return "permanent"
}

function isSpentQuota(failure: DreamHttpFailure): boolean {
  if (failure.kind === "quota") return true
  return isQuotaBody(failure.body)
}

function httpFailureIn(error: unknown): DreamHttpFailure | undefined {
  let current: unknown = error
  for (let depth = 0; depth < 4; depth += 1) {
    if (!isRecord(current)) return undefined
    if (typeof current.retryable === "boolean") {
      const message = typeof current.message === "string" ? current.message : ""
      const body = typeof current.body === "string" ? current.body : ""
      return {
        retryable: current.retryable,
        text: `${message} ${body}`,
        body,
        kind: typeof current.kind === "string" ? current.kind : undefined,
      }
    }
    current = current.cause
  }
  return undefined
}

export function clearDreamFailure(db: DatabaseSync): void {
  const remove = db.prepare("DELETE FROM meta WHERE key = ?")
  for (const key of DREAM_FAILURE_META_KEYS) remove.run(key)
}

export function dreamBackoffMs(count: number): number {
  const index = Math.min(Math.max(1, Math.floor(count)), DREAM_BACKOFF_MS.length) - 1
  return DREAM_BACKOFF_MS[index] as number
}

export function dreamRetryBlocked(db: DatabaseSync, at: Date): boolean {
  const state = dreamFailureState(db)
  if (state.count <= 0 || state.retryAfter === undefined) return false
  const until = Date.parse(state.retryAfter)
  if (!Number.isFinite(until)) return false
  return at.getTime() < until
}

const memoryFailureCounts = new WeakMap<DatabaseSync, number>()

function memoryFailureCount(db: DatabaseSync): number {
  return memoryFailureCounts.get(db) ?? 0
}

function noteUnpersistedFailure(ctx: DreamContext, message: string): void {
  const count = Math.min(memoryFailureCount(ctx.db) + 1, DREAM_POISON_FAIL_LIMIT)
  memoryFailureCounts.set(ctx.db, count)
  if (count >= DREAM_POISON_FAIL_LIMIT) {
    warn(
      ctx,
      `dream: the failure state cannot be persisted, so this batch is abandoned in this process ` +
        `after ${count} failures: ${message}`,
    )
  }
}

function nextDreamScale(previous: number, count: number): number {
  if (count < DREAM_SCALE_AFTER_FAILS) return DREAM_BATCH_SCALE_FULL
  return Math.max(DREAM_BATCH_SCALE_FLOOR, Math.floor(previous / 2))
}

export function lastDreamSeq(db: DatabaseSync): number {
  const raw = readMeta(db, META_LAST_DREAM_SEQ)
  if (raw === undefined) return -1
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) ? parsed : -1
}

export function lastDreamAt(db: DatabaseSync): string | undefined {
  return readMeta(db, META_LAST_DREAM_AT)
}

export function dreamBatch(
  events: LogEvent[],
  afterSeq: number,
  opts: { maxEvents?: number; maxChars?: number; scale?: number } = {},
): DreamBatch {
  const scale = Math.min(DREAM_BATCH_SCALE_FULL, Math.max(DREAM_BATCH_SCALE_FLOOR, Math.floor(opts.scale ?? DREAM_BATCH_SCALE_FULL)))
  const baseEvents = Math.max(1, Math.floor(opts.maxEvents ?? DREAM_MAX_EVENTS))
  const baseChars = Math.max(1, Math.floor(opts.maxChars ?? DREAM_MAX_CHARS))
  const maxEvents = Math.max(1, Math.floor((baseEvents * scale) / DREAM_BATCH_SCALE_FULL))
  const maxChars = Math.max(1, Math.floor((baseChars * scale) / DREAM_BATCH_SCALE_FULL))
  const batch: DreamEvent[] = []
  let chars = 0
  let toSeq = afterSeq
  for (const event of events) {
    if (event.seq <= afterSeq) continue
    const text = eventText(event)
    if (text === undefined) {
      toSeq = event.seq
      continue
    }
    if (batch.length >= maxEvents) break
    const cost = Array.from(text).length
    if (batch.length > 0 && chars + cost > maxChars) break
    chars += cost
    batch.push({ seq: event.seq, type: event.type, role: eventRole(event), text })
    toSeq = event.seq
  }
  const first = batch[0]
  return {
    events: batch,
    fromSeq: first?.seq ?? afterSeq,
    toSeq,
    chars,
  }
}

export const DREAM_PAGE_EVENTS = 200

export const DREAM_PAGE_LIMIT = 8

export function selectDreamEvents(db: DatabaseSync, afterSeq: number, limit: number): LogEvent[] {
  const size = Math.max(1, Math.floor(limit))
  let rows: unknown[]
  try {
    rows = db
      .prepare("SELECT seq, ts, type, data FROM events WHERE seq > ? ORDER BY seq LIMIT ?")
      .all(afterSeq, size) as unknown[]
  } catch {
    return []
  }
  const events: LogEvent[] = []
  for (const raw of rows) {
    if (!isRecord(raw)) continue
    const seq = typeof raw.seq === "number" ? raw.seq : Number(raw.seq)
    if (!Number.isFinite(seq)) continue
    let data: unknown = raw.data
    if (typeof data === "string") {
      try {
        data = JSON.parse(data)
      } catch {
        data = {}
      }
    }
    events.push({
      seq: Math.trunc(seq),
      ...(typeof raw.ts === "string" ? { ts: raw.ts } : {}),
      type: typeof raw.type === "string" ? raw.type : "",
      data,
    })
  }
  return events
}

export function readDreamBatch(
  db: DatabaseSync,
  afterSeq: number,
  opts: { maxEvents?: number; maxChars?: number; scale?: number; pageSize?: number } = {},
): DreamBatch {
  const pageSize = Math.max(1, Math.floor(opts.pageSize ?? DREAM_PAGE_EVENTS))
  const full = { ...opts, scale: DREAM_BATCH_SCALE_FULL }
  const collected: LogEvent[] = []
  let cursor = afterSeq
  let filled = false
  const maxPages = Math.ceil((DREAM_PAGE_EVENTS * DREAM_PAGE_LIMIT) / pageSize) + 2
  for (let page = 0; page < maxPages; page += 1) {
    const events = selectDreamEvents(db, cursor, pageSize)
    if (events.length === 0) break
    collected.push(...events)
    cursor = events[events.length - 1]?.seq ?? cursor
    const current = dreamBatch(collected, afterSeq, full)
    if (current.toSeq < cursor) break
    const capped =
      current.events.length >= Math.max(1, Math.floor(opts.maxEvents ?? DREAM_MAX_EVENTS)) ||
      current.chars >= Math.max(1, Math.floor(opts.maxChars ?? DREAM_MAX_CHARS))
    if (capped && filled) break
    if (capped) filled = true
    if (events.length < pageSize) break
  }
  return dreamBatch(collected, afterSeq, opts)
}

export const DREAM_INSTRUCTIONS =
  "You consolidate an agent's long-term memory. You get new events from its log, plus the memories it already holds. " +
  "Reply with ONE JSON object and nothing else — no prose, no code fence:\n" +
  '{"memories":[{"kind":"fact|preference|decision|event|skill","text":"...","tags":["..."],' +
  '"importance":0.0,"sourceSeqs":[1,2],"supersedes":["mem-id"]}],' +
  '"lessons":[{"text":"...","scope":"delegate|memory|search|code|other","confidence":0.0}],' +
  '"edges":[{"from":"mem-id","to":"mem-id","kind":"refines|contradicts|supports|derives|related"}],' +
  '"profilePatches":[{"section":"用户偏好|长期约定|系统现状|进行中主线","mode":"append|replace","text":"..."}],' +
  '"profileRewrite":"..."}\n' +
  "Rules:\n" +
  "- One memory is one durable statement, in the language the user writes in. No narration of what happened, " +
  "no speculation, no secrets that were not asked to be kept.\n" +
  "- Before writing a memory, check the existing memories listed: if one says the same thing, do not repeat it; " +
  "if one is now wrong, put its id in `supersedes`.\n" +
  "- `lessons` are things to do differently next time: at most 3, each at most 300 characters, written as an " +
  "instruction. Do not narrate the batch, do not restate a plain fact, drop what you are not sure about.\n" +
  "- Most batches carry no new insight: write at most 3 memories, each something the existing memories do not " +
  'already say, and return \"memories\":[] when nothing here is new. `importance` under 0.5 is dropped.\n' +
  "- `edges` record how memories relate: `refines` (a sharper restatement), `contradicts` (both cannot be true), " +
  "`supports` (one is evidence for the other), `derives` (one was inferred from the other), `related` (otherwise " +
  "connected). Both ends must be ids that already exist; omit ids you did not see above.\n" +
  "- `profilePatches` edit one section of `profile.md` at a time: `append` adds lines under that section, " +
  "`replace` rewrites it. Use them for a stable preference or habit that changed; when the new events contradict " +
  "a line, replace that line and write the date into the line you write in its place; never keep two mutually " +
  "exclusive conclusions; the four sections above are the only ones that exist.\n" +
  "- `profileRewrite` only when the whole `profile.md` must change shape; omit it otherwise. When you do send it, " +
  "rewrite the whole file starting from the current profile shown below: keep every long-term preference " +
  "it already states, but when the new events contradict a line, replace that line and write the date into the " +
  "line you write in its place; never keep two mutually exclusive conclusions, and only add or correct what the " +
  "new events justify.\n" +
  '- Reply `{}` when nothing is worth keeping.'

export function buildDreamPrompt(batch: DreamBatch, existing: MemoryRow[], profile?: string): string {
  const transcript = batch.events
    .filter((event) => event.text !== "")
    .map((event) => `[seq ${event.seq}] ${event.role}: ${event.text.replace(/\s+/g, " ").trim()}`)
    .join("\n")
  const memories =
    existing.length === 0
      ? "(none yet)"
      : existing
          .map(
            (memory) =>
              `- [${memory.id}] (${memory.kind}, importance ${memory.importance.toFixed(2)}) ${memory.text.replace(/\s+/g, " ").trim()}`,
          )
          .join("\n")

  const profileBlock =
    profile === undefined || profile.trim() === "" ? "(empty — nothing recorded yet)" : profile.trim()
  const emptyNote = batch.events.length === 0 ? "No new events. Do not invent memories.\n\n" : ""
  return (
    emptyNote +
    `Current profile (${PROFILE_FILENAME}):\n${profileBlock}\n\n` +
    `Existing memories:\n${memories}\n\n` +
    `New events (seq ${batch.fromSeq}..${batch.toSeq}):\n${transcript === "" ? "(no prose, only markers)" : transcript}`
  )
}

export function parseDreamPayload(text: string): DreamPayload | undefined {
  const json = extractJsonObject(text)
  if (json === undefined) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined

  const keys = Object.keys(parsed)
  if (keys.length > 0 && !keys.some((key) => DREAM_PAYLOAD_KEYS.includes(key))) return undefined
  if ("memories" in parsed && !Array.isArray(parsed.memories)) return undefined

  const memories: DreamMemoryDraft[] = []
  for (const draft of asArray(parsed.memories)) {
    if (!isRecord(draft)) continue
    const body = typeof draft.text === "string" ? draft.text.trim() : ""
    if (body === "") continue
    const kind = cleanKindHint(draft.kind)
    const importance = typeof draft.importance === "number" && Number.isFinite(draft.importance) ? draft.importance : undefined
    memories.push({
      text: clipChars(body, 2_000),
      ...(kind !== undefined ? { kind } : {}),
      ...(asArray(draft.tags).filter((tag): tag is string => typeof tag === "string").length > 0
        ? { tags: asArray(draft.tags).filter((tag): tag is string => typeof tag === "string") }
        : {}),
      ...(importance !== undefined ? { importance } : {}),
      ...(seqList(draft.sourceSeqs) !== undefined ? { sourceSeqs: seqList(draft.sourceSeqs) as number[] } : {}),
      ...(idList(draft.supersedes) !== undefined ? { supersedes: idList(draft.supersedes) as string[] } : {}),
    })
  }

  const focus: DreamFocusDraft[] = []
  for (const draft of asArray(parsed.focus)) {
    if (!isRecord(draft)) continue
    const id = typeof draft.id === "string" && draft.id.trim() !== "" ? draft.id.trim() : undefined
    const body = typeof draft.text === "string" && draft.text.trim() !== "" ? draft.text.trim() : undefined
    if (id === undefined && body === undefined) continue
    const accept = typeof draft.accept === "string" && draft.accept.trim() !== "" ? draft.accept.trim() : undefined
    const state =
      typeof draft.state === "string"
        ? draft.state.trim()
        : typeof draft.status === "string"
          ? draft.status.trim()
          : undefined
    focus.push({
      ...(body !== undefined ? { text: clipChars(body, 500) } : {}),
      ...(state !== undefined ? { state } : {}),
      ...(id !== undefined ? { id } : {}),
      ...(accept !== undefined ? { accept: clipChars(accept, 500) } : {}),
    })
  }

  const edges: DreamEdgeDraft[] = []
  for (const draft of asArray(parsed.edges)) {
    if (!isRecord(draft)) continue
    const from = typeof draft.from === "string" ? draft.from.trim() : ""
    const to = typeof draft.to === "string" ? draft.to.trim() : ""
    if (from === "" || to === "" || from === to) continue
    const kind = typeof draft.kind === "string" && draft.kind.trim() !== "" ? draft.kind.trim() : undefined
    edges.push({ from, to, ...(kind !== undefined ? { kind } : {}) })
  }

  const rewrite = typeof parsed.profileRewrite === "string" ? parsed.profileRewrite.trim() : ""
  const patches: ProfilePatch[] = []
  for (const draft of asArray(parsed.profilePatches)) {
    if (!isRecord(draft)) continue
    const section =
      typeof draft.section === "string" ? draft.section.trim() : typeof draft.title === "string" ? draft.title.trim() : ""
    const body = typeof draft.text === "string" ? draft.text.trim() : ""
    if (section === "" || body === "") continue
    const mode = typeof draft.mode === "string" ? draft.mode.trim().toLowerCase() : ""
    patches.push({
      section,
      text: clipChars(body, PROFILE_PATCH_MAX_CHARS),
      ...(mode !== "" ? { mode: mode as ProfilePatchMode } : {}),
    })
  }

  return {
    memories,
    focus,
    edges,
    lessons: parseRetroLessons(parsed.lessons),
    ...(patches.length > 0 ? { profilePatches: patches } : {}),
    ...(rewrite !== "" ? { profileRewrite: clipChars(rewrite, 8_000) } : {}),
  }
}

export function profilePath(agentHome: string): string {
  return join(agentHome, PROFILE_FILENAME)
}

export function readProfile(agentHome: string): string | undefined {
  try {
    return readFileSync(profilePath(agentHome), "utf8")
  } catch {
    return undefined
  }
}

export function isProfileSectionName(value: unknown): value is ProfileSectionName {
  return typeof value === "string" && (PROFILE_SECTIONS as readonly string[]).includes(value)
}

function trimProfileBlock(text: string): string {
  return text.replace(/^\s*\n/, "").replace(/\s+$/, "")
}

export function parseProfileSections(text: string): ParsedProfile {
  const preamble: string[] = []
  const raw: Array<{ title: string; lines: string[] }> = []
  let current: { title: string; lines: string[] } | undefined
  for (const line of text.split("\n")) {
    const heading = PROFILE_SECTION_HEADING.exec(line)
    if (heading !== null) {
      current = { title: (heading[1] ?? "").trim(), lines: [] }
      raw.push(current)
      continue
    }
    if (current === undefined) preamble.push(line)
    else current.lines.push(line)
  }
  return {
    preamble: trimProfileBlock(preamble.join("\n")),
    sections: raw.map((section) => ({ title: section.title, body: trimProfileBlock(section.lines.join("\n")) })),
  }
}

export function renderProfileSections(parsed: ParsedProfile): string {
  const blocks: string[] = []
  const preamble = trimProfileBlock(parsed.preamble)
  if (preamble !== "") blocks.push(preamble)
  for (const section of parsed.sections) {
    const body = trimProfileBlock(section.body)
    blocks.push(body === "" ? `## ${section.title}` : `## ${section.title}\n${body}`)
  }
  return blocks.join("\n\n")
}

export function migrateProfileSections(parsed: ParsedProfile): ParsedProfile {
  if (parsed.sections.length > 0) return parsed
  if (parsed.preamble.trim() === "") return parsed
  return { preamble: "", sections: [{ title: PROFILE_DEFAULT_SECTION, body: parsed.preamble }] }
}

function orderProfileSections(sections: ProfileSection[]): ProfileSection[] {
  const known: ProfileSection[] = []
  for (const title of PROFILE_SECTIONS) {
    const matching = sections.filter((section) => section.title === title)
    if (matching.length === 0) continue
    const body = matching
      .map((section) => trimProfileBlock(section.body))
      .filter((chunk) => chunk !== "")
      .join("\n")
    known.push({ title, body })
  }
  const rest = sections.filter((section) => !isProfileSectionName(section.title))
  return [...known, ...rest]
}

export function applyProfilePatches(current: string, patches: unknown): ProfilePatchResult {
  const drafts = Array.isArray(patches) ? patches : []
  const parsed = parseProfileSections(current)
  const migratedFromLegacy = parsed.sections.length === 0 && parsed.preamble.trim() !== ""
  const migrated = migrateProfileSections(parsed)
  const sections = orderProfileSections(migrated.sections.map((section) => ({ title: section.title, body: section.body })))
  const rejected: string[] = []
  let applied = 0
  for (const draft of drafts) {
    if (!isRecord(draft)) {
      rejected.push("patch is not an object")
      continue
    }
    const rawText = typeof draft.text === "string" ? draft.text.trim() : ""
    const rawSection =
      typeof draft.section === "string" ? draft.section.trim() : typeof draft.title === "string" ? draft.title.trim() : ""
    const mode = typeof draft.mode === "string" ? draft.mode.trim().toLowerCase() : "append"
    if (rawText === "") {
      rejected.push(`empty text for ${rawSection === "" ? "?" : rawSection}`)
      continue
    }
    if (!isProfileSectionName(rawSection)) {
      rejected.push(`unknown section ${rawSection === "" ? "?" : rawSection}`)
      continue
    }
    if (!(PROFILE_PATCH_MODES as readonly string[]).includes(mode)) {
      rejected.push(`unknown mode ${mode}`)
      continue
    }
    if (/^##\s+/mu.test(rawText)) {
      rejected.push(`embedded heading in ${rawSection}`)
      continue
    }
    const body = clipChars(rawText, PROFILE_PATCH_MAX_CHARS)
    let target = sections.find((section) => section.title === rawSection)
    if (target === undefined) {
      target = { title: rawSection, body: "" }
      sections.push(target)
    }
    if (
      mode === "replace" &&
      migratedFromLegacy &&
      rawSection === PROFILE_DEFAULT_SECTION &&
      charLength(target.body) >= PROFILE_SHRINK_GUARD_CHARS &&
      charLength(body) < charLength(target.body) * PROFILE_SHRINK_GUARD_RATIO
    ) {
      rejected.push(`refused: replacing migrated ${rawSection} would shrink ${charLength(target.body)} to ${charLength(body)}`)
      continue
    }
    target.body = mode === "replace" ? body : target.body === "" ? body : `${target.body}\n${body}`
    applied += 1
  }
  if (applied === 0) return { text: current, applied: 0, rejected }
  const next = renderProfileSections({ preamble: migrated.preamble, sections: orderProfileSections(sections) })
  if (next.trim() === "") {
    rejected.push("refused: every section would be emptied")
    return { text: current, applied: 0, rejected }
  }
  const before = charLength(current.trim())
  const after = charLength(next)
  if (before >= PROFILE_SHRINK_GUARD_CHARS && after < before * PROFILE_SHRINK_GUARD_RATIO) {
    rejected.push(`refused: ${before} characters would shrink to ${after}`)
    return { text: current, applied: 0, rejected }
  }
  return { text: next, applied, rejected }
}

export interface WriteProfileResult {
  path: string
  history?: string
  unchanged?: boolean
}

export function writeProfile(
  agentHome: string,
  text: string,
  now: Date = new Date(),
  opts: { allowShrink?: boolean } = {},
): WriteProfileResult {
  const body = text.trim()
  if (body === "") throw new Error("profile text must be a non-empty string")
  const file = profilePath(agentHome)
  const current = readProfile(agentHome)
  if (current !== undefined && current.trim() === body) return { path: file, unchanged: true }
  if (current !== undefined && opts.allowShrink !== true) {
    const before = Array.from(current.trim()).length
    const after = Array.from(body).length
    if (before >= PROFILE_SHRINK_GUARD_CHARS && after < before * PROFILE_SHRINK_GUARD_RATIO) {
      throw new Error(
        `profile rewrite refused: ${before} characters would shrink to ${after}, ` +
          `more than half of a profile worth keeping`,
      )
    }
  }
  let history: string | undefined
  const previous = current
  if (previous !== undefined) {
    const dir = join(agentHome, PROFILE_HISTORY_DIR)
    try {
      mkdirSync(dir, { recursive: true })
      history = nextProfileHistoryPath(dir, now)
      writeFileSync(history, previous)
    } catch {
      history = undefined
    }
  }
  mkdirSync(agentHome, { recursive: true })
  const staged = join(agentHome, `.${PROFILE_FILENAME}.${process.pid}.${Math.floor(Math.random() * 1_000_000)}.tmp`)
  try {
    writeFileSync(staged, `${body}\n`)
    renameSync(staged, file)
  } catch (error) {
    rmSync(staged, { force: true })
    if (history !== undefined) rmSync(history, { force: true })
    throw error
  }
  trimProfileHistory(agentHome, MAX_PROFILE_HISTORY)
  return history === undefined ? { path: file } : { path: file, history }
}

function nextProfileHistoryPath(dir: string, now: Date): string {
  const stamp = now.toISOString().replace(/[:.]/g, "")
  let candidate = join(dir, `${stamp}${PROFILE_HISTORY_SUFFIX}`)
  for (let attempt = 1; existsSync(candidate) && attempt <= 1_000; attempt += 1) {
    candidate = join(dir, `${stamp}_${String(attempt).padStart(4, "0")}${PROFILE_HISTORY_SUFFIX}`)
  }
  return candidate
}

export function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((done) => {
    setImmediate(done)
  })
}

export function dreamConfigPath(agentHome: string): string {
  const home = resolve(agentHome)
  const parent = dirname(home)
  const inAgentsDir = basename(parent) === AGENTS_DIRNAME
  return join(inAgentsDir ? dirname(parent) : parent, CONFIG_FILENAME)
}

function cleanDreamReasoningEffort(value: unknown): DreamReasoningEffort | undefined {
  if (typeof value !== "string") return undefined
  const effort = value.trim().toLowerCase()
  if (effort === "") return undefined
  return (DREAM_REASONING_EFFORTS as readonly string[]).includes(effort) ? (effort as DreamReasoningEffort) : undefined
}

export function readDreamReasoningEffort(
  agentHome: string,
  note?: (message: string) => void,
): DreamReasoningEffort {
  const file = dreamConfigPath(agentHome)
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return DEFAULT_DREAM_REASONING_EFFORT
  }
  if (!isRecord(parsed)) return DEFAULT_DREAM_REASONING_EFFORT
  const raw = parsed[DREAM_REASONING_EFFORT_KEY]
  const effort = cleanDreamReasoningEffort(raw)
  if (effort !== undefined) return effort
  if (raw === undefined || (typeof raw === "string" && raw.trim() === "")) return DEFAULT_DREAM_REASONING_EFFORT
  note?.(
    `dream: ${DREAM_REASONING_EFFORT_KEY} ${JSON.stringify(raw)} in ${file} is not one of ` +
      `${DREAM_REASONING_EFFORTS.join(", ")} — using ${DEFAULT_DREAM_REASONING_EFFORT}`,
  )
  return DEFAULT_DREAM_REASONING_EFFORT
}

export function dreamEffortOverride(): DreamReasoningEffort | undefined {
  if (!isOverridden(DREAM_EFFORT_SETTING)) return undefined
  return cleanDreamReasoningEffort(getSetting(DREAM_EFFORT_SETTING))
}

export function resolveDreamReasoningEffort(
  requested: string | undefined,
  agentHome: string,
  note?: (message: string) => void,
): DreamReasoningEffort {
  const override = dreamEffortOverride()
  if (override !== undefined) return override
  if (requested === undefined) return readDreamReasoningEffort(agentHome, note)
  const effort = cleanDreamReasoningEffort(requested)
  if (effort !== undefined) return effort
  note?.(
    `dream: ignoring reasoning effort ${JSON.stringify(requested)} — expected one of ` +
      `${DREAM_REASONING_EFFORTS.join(", ")}; using ${DEFAULT_DREAM_REASONING_EFFORT}`,
  )
  return DEFAULT_DREAM_REASONING_EFFORT
}

export async function runDream(ctx: DreamContext): Promise<DreamResult> {
  const now = ctx.now ?? (() => new Date())
  const startedAt = now().toISOString()

  const watermark = lastDreamSeq(ctx.db)
  const failure = dreamFailureState(ctx.db)
  const runId = `dream-${now().getTime().toString(36)}-${Math.floor(Math.random() * 36 ** 3)
    .toString(36)
    .padStart(3, "0")}`

  if (
    ctx.force !== true &&
    (dreamRetryBlocked(ctx.db, now()) || memoryFailureCount(ctx.db) >= DREAM_POISON_FAIL_LIMIT)
  ) {
    const endedAt = now().toISOString()
    return {
      id: runId,
      startedAt,
      endedAt,
      fromSeq: watermark,
      toSeq: watermark,
      added: 0,
      merged: 0,
      superseded: 0,
      profileRewritten: false,
      batchEvents: 0,
      lessons: 0,
      batchScale: failure.scale,
      skipped: true,
      failures: Math.max(failure.count, memoryFailureCount(ctx.db)),
      ...(failure.retryAfter !== undefined ? { retryAfter: failure.retryAfter } : {}),
    }
  }

  const batchOpts = {
    ...(ctx.maxEvents !== undefined ? { maxEvents: ctx.maxEvents } : {}),
    ...(ctx.maxChars !== undefined ? { maxChars: ctx.maxChars } : {}),
  }
  const events = ctx.events ?? []
  const full = ctx.incremental === true ? readDreamBatch(ctx.db, watermark, batchOpts) : dreamBatch(events, watermark, batchOpts)
  const batch =
    failure.scale === DREAM_BATCH_SCALE_FULL
      ? full
      : ctx.incremental === true
        ? readDreamBatch(ctx.db, watermark, { ...batchOpts, scale: failure.scale })
        : dreamBatch(events, watermark, { ...batchOpts, scale: failure.scale })
  const poisonTo = Math.max(batch.toSeq, full.toSeq)

  const result: DreamResult = {
    id: runId,
    startedAt,
    endedAt: startedAt,

    fromSeq: batch.events.length > 0 ? batch.fromSeq : watermark,
    toSeq: batch.toSeq,
    added: 0,
    merged: 0,
    superseded: 0,
    profileRewritten: false,
    batchEvents: batch.events.length,
    lessons: 0,
    batchScale: failure.scale,
  }

  if (batch.events.length === 0) {

    result.skipped = true
    result.batchEvents = 0
    result.endedAt = now().toISOString()
    if (batch.toSeq > watermark) {
      result.toSeq = batch.toSeq
      writeMeta(ctx.db, META_LAST_DREAM_SEQ, String(batch.toSeq))
    } else {
      result.toSeq = watermark
    }
    writeMeta(ctx.db, META_LAST_DREAM_AT, result.endedAt)
    recordRun(ctx.db, result, now())
    return result
  }

  await yieldToEventLoop()
  const existing = dreamPromptMemories(ctx.db, batch)
  const allowedSupersedes = new Set(existing.map((memory) => memory.id))
  const systemPrompt = DREAM_INSTRUCTIONS
  const userPrompt = buildDreamPrompt(batch, existing, readProfile(ctx.agentHome))
  const reasoningEffort = resolveDreamReasoningEffort(ctx.reasoningEffort, ctx.agentHome, (message) => warn(ctx, message))
  const attempts =
    Number.isFinite(ctx.attempts) && (ctx.attempts ?? 0) > 0 ? Math.floor(ctx.attempts as number) : DREAM_ATTEMPTS
  let payload: DreamPayload | undefined
  try {
    const response = await ctx.llm.complete({
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      maxTokens: ctx.maxTokens ?? DREAM_MAX_TOKENS,
      reasoningEffort,
      attempts,
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    })
    payload = parseDreamPayload(typeof response?.text === "string" ? response.text : "")
  } catch (error) {
    const scale = promptScale(systemPrompt, userPrompt, batch.events.length)
    return recordDreamFailure(
      ctx,
      result,
      `dream model call failed: ${errorMessage(error)} ${scale}`,
      now,
      poisonTo,
      dreamErrorKind(error),
      full.events.length,
    )
  }
  if (payload === undefined) {
    const scale = promptScale(systemPrompt, userPrompt, batch.events.length)
    return recordDreamFailure(
      ctx,
      result,
      `the model did not return a usable JSON object ${scale}`,
      now,
      poisonTo,
      "unusable-json",
      full.events.length,
    )
  }

  if (payload.focus.length > 0) warn(ctx, `dream: ignored ${payload.focus.length} focus entr(ies) — dream no longer writes focus`)

  const sourceSeqs = [batch.fromSeq, batch.toSeq]
  const plan = planDreamDrafts(payload.memories, (message) => warn(ctx, message))
  Object.assign(result, { candidates: plan.candidates, filtered: plan.filtered, truncated: plan.truncated })
  const profilePlan = planProfileWrite(ctx, payload)
  const sink = await openDreamSink(ctx.db, plan.selected, payload.lessons, { now: now(), embedder: ctx.embedder, warn: (m) => warn(ctx, m) })
  try {
    ctx.db.exec("BEGIN")
    try {
      for (const draft of plan.selected) {
        const written = sink.write(draft, { sourceSeqs, now: now() })
        if (written.skipped) continue
        if (written.created) result.added += 1
        else result.merged += 1
        result.superseded += written.contradicted
        for (const oldId of draft.supersedes ?? []) {
          if (!allowedSupersedes.has(oldId) && !isLiveMemory(ctx.db, oldId)) {
            warn(ctx, `dream: ignored supersedes ${oldId} — no live memory with that id`)
            continue
          }
          if (supersedeMemory(ctx.db, oldId, written.id, now())) {
            result.superseded += 1
            addMemoryEdge(ctx.db, written.id, oldId, "refines", now())
          }
        }
      }
      for (const edge of payload.edges) {
        if (!allowedSupersedes.has(edge.from) || !allowedSupersedes.has(edge.to)) {
          warn(
            ctx,
            `dream: ignored edge ${edge.from}->${edge.to} — both ends must be existing memories shown to the model`,
          )
          continue
        }
        addMemoryEdge(ctx.db, edge.from, edge.to, edge.kind ?? "related", now())
      }
      if (payload.lessons.length > 0) {
        const written = sink.lessons(payload.lessons, { sourceSeqs, now: now() })
        result.lessons = written.created + written.merged
      }
      result.endedAt = now().toISOString()
      Object.assign(result, sink.counts())
      writeMeta(ctx.db, META_LAST_DREAM_SEQ, String(batch.toSeq))
      writeMeta(ctx.db, META_LAST_DREAM_AT, now().toISOString())
      recordRun(ctx.db, result, now())
      clearDreamFailure(ctx.db)
      ctx.db.exec("COMMIT")
      memoryFailureCounts.delete(ctx.db)
    } catch (error) {
      rollback(ctx.db)
      result.added = 0
      result.merged = 0
      result.superseded = 0
      result.lessons = 0
      result.skippedDuplicate = result.supersededDuplicate = result.skippedBudget = result.skippedSemantic = 0
      throw error
    }
  } catch (error) {

    return recordDreamFailure(
      ctx,
      result,
      `dream write failed: ${errorMessage(error)}`,
      now,
      poisonTo,
      "transient",
      full.events.length,
    )
  }

  if (profilePlan !== undefined) {
    try {
      const written = writeProfile(ctx.agentHome, profilePlan.text, now())
      result.profileRewritten = written.unchanged !== true
    } catch (error) {
      warn(
        ctx,
        `dream: profile ${profilePlan.source === "patches" ? "patch" : "rewrite"} skipped: ${errorMessage(error)}`,
      )
    }
  }

  await refreshDreamEmbeddings(ctx, now)
  await collectDreamGarbage(ctx, now, reasoningEffort, attempts)
  return result
}

interface ProfilePlan {
  text: string
  source: "patches" | "rewrite"
}

function planProfileWrite(ctx: DreamContext, payload: DreamPayload): ProfilePlan | undefined {
  const current = readProfile(ctx.agentHome) ?? ""
  if (payload.profilePatches !== undefined) {
    const patched = applyProfilePatches(current, payload.profilePatches)
    for (const reason of patched.rejected) warn(ctx, `dream: profile patch rejected — ${reason}`)
    if (patched.applied > 0) return { text: patched.text, source: "patches" }
  }
  if (payload.profileRewrite !== undefined) return { text: payload.profileRewrite, source: "rewrite" }
  return undefined
}

async function collectDreamGarbage(
  ctx: DreamContext,
  now: () => Date,
  reasoningEffort: DreamReasoningEffort,
  attempts: number,
): Promise<void> {
  try {
    const gcLlm = {
      complete: (request: {
        messages: Array<{ role: "system" | "user" | "assistant" | "tool"; content: string }>
        maxTokens?: number
      }) =>
        ctx.llm.complete({
          ...request,
          reasoningEffort,
          attempts,
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        }),
    }
    const gc = await maybeRunGc(ctx.db, {
      agentHome: ctx.agentHome,
      now: now(),
      llm: gcLlm,
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      warn: (message) => warn(ctx, message),
    })
    if (gc.merged > 0) {
      warn(ctx, `memory gc: merged ${gc.merged} near-duplicate memories in ${gc.clusters} cluster(s)`)
    }
    if (gc.prunedRuns > 0) warn(ctx, `memory gc: pruned ${gc.prunedRuns} old dream_runs row(s)`)
    if (gc.prunedHistory > 0) {
      warn(ctx, `memory gc: pruned ${gc.prunedHistory} old ${PROFILE_HISTORY_DIR} entr(ies)`)
    }
    const retired = maybeRetire(ctx.db, { now: now(), warn: (message) => warn(ctx, message) })
    if (retired.total > 0) warn(ctx, `memory retire: ${retired.total} over-quota memories retired`)
    await consolidateAfterDream(ctx.db, gcLlm, {
      now: now(),
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      warn: (message) => warn(ctx, message),
    })
  } catch (error) {
    warn(ctx, `memory gc skipped: ${errorMessage(error)}`)
  }
}

async function refreshDreamEmbeddings(ctx: DreamContext, now: () => Date): Promise<void> {
  const config = embeddingConfig()
  if (config === undefined) return
  try {
    const rows = ctx.db
      .prepare(
        "SELECT m.id, m.text FROM memories m " +
          "LEFT JOIN memory_embeddings e ON e.memory_id = m.id AND e.model = ? " +
          "WHERE m.superseded_by IS NULL AND e.memory_id IS NULL " +
          "ORDER BY m.updated_at DESC LIMIT 500",
      )
      .all(config.model) as Array<Record<string, unknown>>
    const texts: Array<{ id: string; text: string }> = []
    for (const row of rows) {
      if (typeof row.id === "string" && typeof row.text === "string") texts.push({ id: row.id, text: row.text })
    }
    await indexMemoryEmbeddings(ctx.db, texts, { embedder: createHttpEmbedder(config), model: config.model, now: now() })
  } catch (error) {
    warn(ctx, `dream: the embeddings were not refreshed: ${errorMessage(error)}`)
  }
}

function promptScale(system: string, user: string, events: number): string {
  const [systemChars, userChars] = [Array.from(system).length, Array.from(user).length]
  return `[system=${systemChars} chars, user=${userChars} chars, events=${events}, total=${systemChars + userChars}]`
}

function warn(ctx: DreamContext, message: string): void {
  if (ctx.warn !== undefined) {
    ctx.warn(message)
    return
  }
  process.stderr.write(`${message}\n`)
}

function recordDreamFailure(
  ctx: DreamContext,
  result: DreamResult,
  message: string,
  now: () => Date,
  poisonTo: number,
  kind: DreamFailureKind,
  skipped: number,
): DreamResult {
  const at = now()
  result.error = message
  result.endedAt = at.toISOString()
  let count = 1
  let scale = DREAM_BATCH_SCALE_FULL
  let retryAfter: string | undefined
  let deadLettered = false
  const skipTo = Math.max(result.toSeq, poisonTo)
  const permanent = isPermanentDreamFailure(kind)
  const limit = permanent ? DREAM_POISON_FAST_FAIL_LIMIT : DREAM_POISON_FAIL_LIMIT
  try {
    const previous = dreamFailureState(ctx.db)
    count = previous.count + 1
    scale = nextDreamScale(previous.scale, count)
    const repeated = previous.kind === kind && count >= DREAM_POISON_FAST_FAIL_LIMIT
    if (count >= DREAM_POISON_FAIL_LIMIT || (permanent && repeated)) {
      deadLettered = true
      result.poisonSkipped = true
      result.error =
        `${message}; dead-letter: skipped poison range seq ${result.fromSeq}..${skipTo} ` +
        `after ${count} consecutive ${kind} failures (${skipped} event(s) dropped; no replay tool exists, ` +
        `this line is the only record of that range)`
      writeMeta(ctx.db, META_LAST_DREAM_SEQ, String(skipTo))
      writeMeta(ctx.db, META_LAST_DREAM_AT, at.toISOString())
      clearDreamFailure(ctx.db)
    } else {
      const waitMs = permanent ? DREAM_FAST_BACKOFF_MS : dreamBackoffMs(count)
      retryAfter = new Date(at.getTime() + waitMs).toISOString()
      writeMeta(ctx.db, META_DREAM_FAIL_COUNT, String(count))
      writeMeta(ctx.db, META_DREAM_FAIL_FROM_SEQ, String(result.fromSeq))
      writeMeta(ctx.db, META_DREAM_RETRY_AFTER, retryAfter)
      writeMeta(ctx.db, META_DREAM_BATCH_SCALE, String(scale))
      writeMeta(ctx.db, META_DREAM_FAIL_KIND, kind)
      result.failures = count
      result.retryAfter = retryAfter
      result.batchScale = scale
    }
  } catch {
    noteUnpersistedFailure(ctx, message)
  }
  try {
    recordRun(ctx.db, result, at)
  } catch (error) {
    warn(ctx, `dream: the run row was not recorded: ${errorMessage(error)}`)
  }
  if (deadLettered) {
    warn(
      ctx,
      `dream: dead-letter — skipping poison range seq ${result.fromSeq}..${skipTo} (${skipped} event(s)) after ${count} ` +
        `consecutive ${kind} failures, the watermark moved past it: ${message}`,
    )
  } else {
    warn(
      ctx,
      `dream: batch seq ${result.fromSeq}..${result.toSeq} failed ${count}/${limit} (${kind}, ` +
        `batch scale ${scale}%, next retry after ${String(retryAfter)}): ${message}`,
    )
  }
  return result
}

function recordRun(db: DatabaseSync, result: DreamResult, at: Date): void {
  db.prepare(
    "INSERT OR REPLACE INTO dream_runs(id, started_at, ended_at, from_seq, to_seq, added, merged, superseded, lessons, " +
      "summary_id, candidates, written, truncated, filtered, skipped_duplicate, superseded_duplicate, " +
      "skipped_budget, skipped_semantic, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    result.id,
    result.startedAt,
    result.endedAt || at.toISOString(),
    result.fromSeq,
    result.toSeq,
    result.added,
    result.merged,
    result.superseded,
    result.lessons,
    result.candidates ?? 0, result.added + result.merged, result.truncated ?? 0, result.filtered ?? 0,
    result.skippedDuplicate ?? 0, result.supersededDuplicate ?? 0, result.skippedBudget ?? 0, result.skippedSemantic ?? 0,
    result.error ?? null,
  )
}

function rollback(db: DatabaseSync): void {
  try {
    db.exec("ROLLBACK")
  } catch {
  }
}

export interface DreamRunRow {
  id: string
  startedAt: string
  endedAt?: string
  fromSeq?: number
  toSeq?: number
  added: number
  merged: number
  superseded: number
  lessons: number
  candidates: number
  written: number
  truncated: number
  filtered: number
  skippedDuplicate: number
  supersededDuplicate: number
  skippedBudget: number; skippedSemantic: number
  error?: string
}

export function listDreamRuns(db: DatabaseSync, opts: { limit?: number } = {}): DreamRunRow[] {
  const limit = Math.max(1, Math.min(Math.floor(opts.limit ?? 20), 200))
  const rows = db.prepare("SELECT * FROM dream_runs ORDER BY started_at DESC, id DESC LIMIT ?").all(limit) as unknown[]
  return rows.map((raw) => {
    const row = isRecord(raw) ? raw : {}
    const number = (value: unknown): number | undefined => {
      if (typeof value === "number" && Number.isFinite(value)) return value
      if (typeof value === "bigint") return Number(value)
      if (typeof value === "string" && /^-?\d+$/.test(value)) return Number.parseInt(value, 10)
      return undefined
    }
    const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined)
    return {
      id: text(row.id) ?? "",
      startedAt: text(row.started_at) ?? "",
      ...(text(row.ended_at) !== undefined ? { endedAt: text(row.ended_at) as string } : {}),
      ...(number(row.from_seq) !== undefined ? { fromSeq: number(row.from_seq) as number } : {}),
      ...(number(row.to_seq) !== undefined ? { toSeq: number(row.to_seq) as number } : {}),
      added: number(row.added) ?? 0,
      merged: number(row.merged) ?? 0,
      superseded: number(row.superseded) ?? 0,
      lessons: number(row.lessons) ?? 0,
      candidates: number(row.candidates) ?? 0, written: number(row.written) ?? 0,
      truncated: number(row.truncated) ?? 0, filtered: number(row.filtered) ?? 0,
      skippedDuplicate: number(row.skipped_duplicate) ?? 0, supersededDuplicate: number(row.superseded_duplicate) ?? 0,
      skippedBudget: number(row.skipped_budget) ?? 0, skippedSemantic: number(row.skipped_semantic) ?? 0,
      ...(text(row.error) !== undefined ? { error: text(row.error) as string } : {}),
    }
  })
}

export interface DreamTrigger {
  force: boolean
}

export interface DreamControllerOptions extends DreamGateOptions {

  run: (trigger: DreamTrigger) => Promise<DreamResult>

  hasWork?: () => boolean

  busy?: () => boolean

  intervalMs?: number
  warn?: (message: string) => void
  paused?: () => boolean
}

export class DreamController {
  private readonly opts: DreamControllerOptions
  private current: Promise<DreamResult> | undefined
  private timer: ReturnType<typeof setInterval> | undefined
  private readonly warned = new Set<string>()

  constructor(opts: DreamControllerOptions) {
    this.opts = opts
  }

  get running(): boolean {
    return this.current !== undefined
  }

  start(force = false): Promise<DreamResult> {
    if (this.current !== undefined) return this.current
    const promise = (async (): Promise<DreamResult> => {
      const task = registerTask("dream")
      try {
        return await this.opts.run({ force })
      } catch (error) {

        this.warnOnce(`run:${errorMessage(error)}`, `dream failed: ${errorMessage(error)}`)
        return {
          id: "dream-failed",
          startedAt: new Date().toISOString(),
          endedAt: new Date().toISOString(),
          fromSeq: -1,
          toSeq: -1,
          added: 0,
          merged: 0,
          superseded: 0,
          profileRewritten: false,
          batchEvents: 0,
          lessons: 0,
          error: errorMessage(error),
        }
      } finally {
        this.current = undefined
        task.unregister()
      }
    })()
    this.current = promise
    return promise
  }

  tick(): boolean {
    if (this.opts.paused?.() === true) return false
    if (this.running) return false
    if (this.opts.busy?.() === true) return false
    if (this.opts.hasWork !== undefined && !this.opts.hasWork()) return false
    const gate = dreamGate(this.opts)
    if (gate === undefined) return false
    if (gate === "stale") this.warnOnce("stale", dreamStaleNote(this.opts))
    void this.start()
    return true
  }

  startTimer(): void {
    if (this.timer !== undefined) return
    this.timer = setInterval(() => {
      this.tick()
    }, Math.max(1, Math.floor(this.opts.intervalMs ?? DREAM_TICK_MS)))

    this.timer.unref?.()
  }

  stopTimer(): void {
    if (this.timer === undefined) return
    clearInterval(this.timer)
    this.timer = undefined
  }

  async settle(): Promise<void> {
    const current = this.current
    if (current === undefined) return
    await current.catch(() => undefined)
  }

  private warnOnce(key: string, message: string): void {
    if (this.warned.has(key)) return
    this.warned.add(key)
    this.opts.warn?.(message)
  }
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function seqList(value: unknown): number[] | undefined {
  const raw = Array.isArray(value) ? value : typeof value === "number" ? [value] : []
  const seqs = raw.filter((item): item is number => typeof item === "number" && Number.isFinite(item)).map(Math.trunc)
  return seqs.length === 0 ? undefined : seqs
}

function idList(value: unknown): string[] | undefined {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? [value] : []
  const ids = raw
    .map((item) => {
      if (typeof item === "string") return item.trim()

      if (isRecord(item) && typeof item.id === "string") return item.id.trim()
      return ""
    })
    .filter((item) => item !== "")
  return ids.length === 0 ? undefined : ids
}
