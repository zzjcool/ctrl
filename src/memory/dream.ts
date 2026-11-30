import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { readMeta, writeMeta } from "./db.ts"
import { clipChars, errorMessage, eventRole, eventText, isRecord, type LogEvent } from "./events.ts"
import { addMemoryEdge } from "./edges.ts"
import {
  createHttpEmbedder,
  embeddingConfig,
  indexMemoryEmbeddings,
} from "./embeddings.ts"
import {
  addMemory,
  cleanKindHint,
  keywords,
  listMemories,
  supersedeMemory,
  type MemoryRow,
} from "./memories.ts"
import { RETRO_MAX_TOKENS, applyLessons, buildRetroPrompt, parseRetroPayload } from "./retro.ts"
import { extractJsonObject } from "./dream-json.ts"
import type { DreamBatch, DreamEvent } from "./dream-json.ts"

export { extractJsonObject } from "./dream-json.ts"
export type { DreamBatch, DreamEvent } from "./dream-json.ts"
import { REASONING_EFFORT_VALUES } from "../engine/llm.ts"
import { registerTask } from "../server/task-registry.ts"
import { DREAM_IDLE_MS, DREAM_TICK_MS, DEFAULT_DREAM_REASONING_EFFORT } from "../settings/defaults.ts"
import { getSetting, isOverridden } from "../settings/settings.ts"

export const META_LAST_DREAM_SEQ = "last_dream_seq"
export const META_LAST_DREAM_AT = "last_dream_at"

export const DREAM_MAX_EVENTS = 40
export const DREAM_MAX_CHARS = 12_000

export const DREAM_MAX_TOKENS = 3_000

export const DREAM_EXISTING_MEMORIES = 8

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

export const DREAM_FAILURE_META_KEYS = [
  META_DREAM_FAIL_COUNT,
  META_DREAM_FAIL_FROM_SEQ,
  META_DREAM_RETRY_AFTER,
  META_DREAM_BATCH_SCALE,
]

export const DREAM_BACKOFF_MS = [5 * 60_000, 30 * 60_000, 2 * 60 * 60_000]

export const DREAM_SCALE_AFTER_FAILS = 2

export const DREAM_POISON_FAIL_LIMIT = 5

export const DREAM_BATCH_SCALE_FLOOR = 1

export const DREAM_BATCH_SCALE_FULL = 100

export const DREAM_PAYLOAD_KEYS = ["memories", "focus", "profileRewrite", "edges"]

export const CONFIG_FILENAME = "config.json"

export const AGENTS_DIRNAME = "agents"

export const PROFILE_FILENAME = "profile.md"
export const PROFILE_HISTORY_DIR = "profile.history"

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

export interface DreamMemoryDraft {
  text: string
  kind?: string
  tags?: string[]
  importance?: number
  sourceSeqs?: number[]
  supersedes?: string[]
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
  profileRewrite?: string
}

export interface DreamContext {
  db: DatabaseSync

  agentHome: string

  events: LogEvent[]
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

  profileRewritten: boolean
  batchEvents: number
  lessons: number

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
  return {
    count,
    ...(fromSeq !== undefined ? { fromSeq } : {}),
    ...(retryAfter !== undefined && retryAfter !== "" ? { retryAfter } : {}),
    scale,
  }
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

export const DREAM_INSTRUCTIONS =
  "You consolidate an agent's long-term memory. You get new events from its log, plus the memories it already holds. " +
  "Reply with ONE JSON object and nothing else — no prose, no code fence:\n" +
  '{"memories":[{"kind":"fact|preference|decision|event|skill","text":"...","tags":["..."],' +
  '"importance":0.0,"sourceSeqs":[1,2],"supersedes":["mem-id"]}],' +
  '"edges":[{"from":"mem-id","to":"mem-id","kind":"refines|contradicts|supports|derives|related"}],' +
  '"profileRewrite":"..."}\n' +
  "Rules:\n" +
  "- One memory is one durable statement, in the language the user writes in. No narration of what happened, " +
  "no speculation, no secrets that were not asked to be kept.\n" +
  "- Before writing a memory, check the existing memories listed: if one says the same thing, do not repeat it; " +
  "if one is now wrong, put its id in `supersedes`.\n" +
  "- `edges` record how memories relate: `refines` (a sharper restatement), `contradicts` (both cannot be true), " +
  "`supports` (one is evidence for the other), `derives` (one was inferred from the other), `related` (otherwise " +
  "connected). Both ends must be ids that already exist; omit ids you did not see above.\n" +
  "- `profileRewrite` only when a stable preference or habit changed; omit it otherwise. When you do send it, " +
  "rewrite the whole `profile.md` starting from the current profile shown below: keep every long-term preference " +
  "it already states, drop nothing that is still true, and only add or correct what the new events justify.\n" +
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
  const emptyNote =
    batch.events.length === 0
      ? "No new events. Do not invent memories.\n\n"
      : ""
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
  return {
    memories,
    focus,
    edges,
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
  if (current !== undefined) {
    const dir = join(agentHome, PROFILE_HISTORY_DIR)
    mkdirSync(dir, { recursive: true })
    history = join(dir, `${now.toISOString().replace(/[:.]/g, "")}.md`)
    writeFileSync(history, current)
  }
  mkdirSync(agentHome, { recursive: true })
  const staged = join(agentHome, `.${PROFILE_FILENAME}.${process.pid}.${Math.floor(Math.random() * 1_000_000)}.tmp`)
  writeFileSync(staged, `${body}\n`)
  renameSync(staged, file)
  return history === undefined ? { path: file } : { path: file, history }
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
  const batchOpts = {
    ...(ctx.maxEvents !== undefined ? { maxEvents: ctx.maxEvents } : {}),
    ...(ctx.maxChars !== undefined ? { maxChars: ctx.maxChars } : {}),
  }
  const batch = dreamBatch(ctx.events, watermark, { ...batchOpts, scale: failure.scale })
  const poisonTo = Math.max(batch.toSeq, dreamBatch(ctx.events, watermark, batchOpts).toSeq)
  const runId = `dream-${now().getTime().toString(36)}-${Math.floor(Math.random() * 36 ** 3)
    .toString(36)
    .padStart(3, "0")}`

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

  if (
    ctx.force !== true &&
    (dreamRetryBlocked(ctx.db, now()) || memoryFailureCount(ctx.db) >= DREAM_POISON_FAIL_LIMIT)
  ) {
    result.skipped = true
    result.fromSeq = watermark
    result.toSeq = watermark
    result.batchEvents = 0
    result.endedAt = now().toISOString()
    result.failures = Math.max(failure.count, memoryFailureCount(ctx.db))
    if (failure.retryAfter !== undefined) result.retryAfter = failure.retryAfter
    return result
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
  const existing = relevantMemories(ctx.db, batch)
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
    return recordDreamFailure(ctx, result, `dream model call failed: ${errorMessage(error)} ${scale}`, now, poisonTo)
  }
  if (payload === undefined) {
    const scale = promptScale(systemPrompt, userPrompt, batch.events.length)
    return recordDreamFailure(ctx, result, `the model did not return a usable JSON object ${scale}`, now, poisonTo)
  }

  if (payload.focus.length > 0) {
    warn(ctx, `dream: ignored ${payload.focus.length} focus entr(ies) — dream no longer writes focus`)
  }

  const sourceSeqs = [batch.fromSeq, batch.toSeq]
  try {
    ctx.db.exec("BEGIN")
    try {
      for (const draft of payload.memories) {
        const written = addMemory(ctx.db, {
          text: draft.text,
          ...(draft.kind !== undefined ? { kind: draft.kind } : {}),
          ...(draft.tags !== undefined ? { tags: draft.tags } : {}),
          ...(draft.importance !== undefined ? { importance: draft.importance } : {}),
          sourceSeqs: draft.sourceSeqs ?? sourceSeqs,
          now: now(),
        })
        if (written.created) result.added += 1
        else result.merged += 1
        for (const oldId of draft.supersedes ?? []) {
          if (!allowedSupersedes.has(oldId)) {
            warn(ctx, `dream: ignored supersedes ${oldId} — not one of the existing memories shown to the model`)
            continue
          }
          if (supersedeMemory(ctx.db, oldId, written.memory.id, now())) {
            result.superseded += 1
            addMemoryEdge(ctx.db, written.memory.id, oldId, "refines", now())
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
      result.endedAt = now().toISOString()
      writeMeta(ctx.db, META_LAST_DREAM_SEQ, String(batch.toSeq))
      writeMeta(ctx.db, META_LAST_DREAM_AT, now().toISOString())
      recordRun(ctx.db, result, now())
      clearDreamFailure(ctx.db)
      ctx.db.exec("COMMIT")
      memoryFailureCounts.delete(ctx.db)
    } catch (error) {
      rollback(ctx.db)
      throw error
    }
  } catch (error) {

    return recordDreamFailure(ctx, result, `dream write failed: ${errorMessage(error)}`, now, poisonTo)
  }

  if (payload.profileRewrite !== undefined) {
    try {
      const written = writeProfile(ctx.agentHome, payload.profileRewrite, now())
      result.profileRewritten = written.unchanged !== true
    } catch (error) {
      warn(ctx, `dream: profile rewrite skipped: ${errorMessage(error)}`)
    }
  }

  await runRetro(ctx, batch, result, now, reasoningEffort, attempts)
  await refreshDreamEmbeddings(ctx, now)
  return result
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
  } catch {

  }
}

async function runRetro(
  ctx: DreamContext,
  batch: DreamBatch,
  result: DreamResult,
  now: () => Date,
  reasoningEffort: DreamReasoningEffort,
  attempts: number,
): Promise<void> {
  if (batch.events.length === 0) return
  const userPrompt = buildRetroPrompt(batch)
  let response: { text: string }
  try {
    response = await ctx.llm.complete({
      messages: [{ role: "user", content: userPrompt }],
      maxTokens: RETRO_MAX_TOKENS,
      reasoningEffort,
      attempts,
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    })
  } catch (error) {
    const scale = promptScale("", userPrompt, batch.events.length)
    warn(ctx, `dream retro failed: ${errorMessage(error)} ${scale}`)
    return
  }
  try {
    const lessons = parseRetroPayload(typeof response?.text === "string" ? response.text : "")
    if (lessons.length === 0) return
    ctx.db.exec("BEGIN")
    try {
      const written = applyLessons(ctx.db, lessons, { sourceSeqs: [batch.fromSeq, batch.toSeq], now: now() })
      result.lessons = written.created + written.merged
      recordRun(ctx.db, result, now())
      ctx.db.exec("COMMIT")
    } catch (error) {
      rollback(ctx.db)
      throw error
    }
  } catch (error) {
    result.lessons = 0
    warn(ctx, `dream retro failed: ${errorMessage(error)}`)
  }
}

function promptScale(system: string, user: string, events: number): string {
  const systemChars = Array.from(system).length
  const userChars = Array.from(user).length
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
): DreamResult {
  const at = now()
  result.error = message
  result.endedAt = at.toISOString()
  let count = 1
  let scale = DREAM_BATCH_SCALE_FULL
  let retryAfter: string | undefined
  let deadLettered = false
  const skipTo = Math.max(result.toSeq, poisonTo)
  try {
    const previous = dreamFailureState(ctx.db)
    count = previous.count + 1
    scale = nextDreamScale(previous.scale, count)
    if (count >= DREAM_POISON_FAIL_LIMIT) {
      deadLettered = true
      result.poisonSkipped = true
      result.error =
        `${message}; dead-letter: skipped poison range seq ${result.fromSeq}..${skipTo} ` +
        `after ${count} consecutive failures`
      writeMeta(ctx.db, META_LAST_DREAM_SEQ, String(skipTo))
      writeMeta(ctx.db, META_LAST_DREAM_AT, at.toISOString())
      clearDreamFailure(ctx.db)
    } else {
      retryAfter = new Date(at.getTime() + dreamBackoffMs(count)).toISOString()
      writeMeta(ctx.db, META_DREAM_FAIL_COUNT, String(count))
      writeMeta(ctx.db, META_DREAM_FAIL_FROM_SEQ, String(result.fromSeq))
      writeMeta(ctx.db, META_DREAM_RETRY_AFTER, retryAfter)
      writeMeta(ctx.db, META_DREAM_BATCH_SCALE, String(scale))
      result.failures = count
      result.retryAfter = retryAfter
      result.batchScale = scale
    }
  } catch {
    noteUnpersistedFailure(ctx, message)
  }
  try {
    recordRun(ctx.db, result, at)
  } catch {

  }
  if (deadLettered) {
    warn(
      ctx,
      `dream: dead-letter — skipping poison range seq ${result.fromSeq}..${skipTo} after ${count} ` +
        `consecutive failures, the watermark moved past it: ${message}`,
    )
  } else {
    warn(
      ctx,
      `dream: batch seq ${result.fromSeq}..${result.toSeq} failed ${count}/${DREAM_POISON_FAIL_LIMIT} ` +
        `(batch scale ${scale}%, next retry after ${String(retryAfter)}): ${message}`,
    )
  }
  return result
}

function recordRun(db: DatabaseSync, result: DreamResult, at: Date): void {
  db.prepare(
    "INSERT OR REPLACE INTO dream_runs(id, started_at, ended_at, from_seq, to_seq, added, merged, superseded, lessons, " +
      "summary_id, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)",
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
    result.error ?? null,
  )
}

function rollback(db: DatabaseSync): void {
  try {
    db.exec("ROLLBACK")
  } catch {

  }
}

function relevantMemories(db: DatabaseSync, batch: DreamBatch): MemoryRow[] {
  const words = new Set<string>()
  for (const event of batch.events) {
    for (const word of keywords(event.text)) {
      if (word.length >= 2) words.add(word)
    }
  }
  const query = [...words].sort((a, b) => b.length - a.length).slice(0, 12).join(" ")
  if (query.trim() === "") return []
  return listMemories(db, { query, limit: DREAM_EXISTING_MEMORIES })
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
      ...(text(row.error) !== undefined ? { error: text(row.error) as string } : {}),
    }
  })
}

export interface DreamTrigger {
  force: boolean
}

export interface DreamControllerOptions {

  run: (trigger: DreamTrigger) => Promise<DreamResult>

  hasWork?: () => boolean

  busy?: () => boolean

  lastActivity?: () => number | undefined
  idleMs?: number | (() => number)
  intervalMs?: number
  now?: () => number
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
    const last = this.opts.lastActivity?.()
    if (last === undefined || !Number.isFinite(last)) return false
    const now = this.opts.now?.() ?? Date.now()
    const raw = typeof this.opts.idleMs === "function" ? this.opts.idleMs() : this.opts.idleMs
    const idleMs = typeof raw === "number" && Number.isFinite(raw) ? raw : DREAM_IDLE_MS
    if (idleMs <= 0) return false
    if (now - last < idleMs) return false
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
