import type { DatabaseSync } from "node:sqlite"
import type { JsonSchema, ToolResult, ToolSpec } from "../engine/durable.ts"
import { edgesFor } from "./edges.ts"
import { clipChars, isRecord } from "./events.ts"
import { ftsTerms, quoteFtsTerm } from "./index.ts"
import {
  ACTIVE_MEMORY_STATES,
  MEMORY_KINDS,
  MEMORY_STATES,
  META_MEMORIES_FTS_DIRTY,
  cleanKindHint,
  cleanStateHint,
  getMemory,
  listMemories,
  mapRow,
  type MemoryRow,
  type MemoryState,
} from "./memories.ts"
import { normalizeMemoryText } from "./memory-text.ts"
import { MEMORY_CATALOGUE_PREFIX } from "./prompt-tail.ts"

export const RECALL_TOOL_NAME = "recall"

export const RECALL_MODES = ["ls", "grep", "read"] as const

export const RECALL_DEFAULT_LIMIT = 20
export const RECALL_MAX_LIMIT = 100
export const RECALL_READ_MAX_IDS = 20
export const RECALL_DEFAULT_CONTEXT = 40
export const RECALL_MAX_CONTEXT = 200
export const RECALL_MAX_CHARS = 8_000
export const RECALL_ROW_TEXT_CHARS = 80
export const RECALL_OPS_LIMIT = 5
export const MEMORY_CATALOGUE_MAX_CHARS = 200
export const MEMORY_CATALOGUE_KINDS = 4

const TRIGRAM_MIN_CHARS = 3
const MILLISECONDS_PER_DAY = 86_400_000
const RECALL_CAP_RESERVE = 160

export interface RecallScope {
  states: readonly MemoryState[]
  label: string
}

export interface RecallListOptions {
  states: readonly MemoryState[]
  kind?: string
  query?: string
  limit?: number
}

export interface RecallGrepOptions extends RecallListOptions {
  pattern: string
}

export interface RecallGrepResult {
  mode: "fts" | "like"
  rows: MemoryRow[]
}

export interface RecallOp {
  op: string
  actor: string
  at: string
  accepted: boolean
}

export interface RecallNeighbor {
  id: string
  kind: string
  state: string
}

export interface RecallReadEntry {
  row: MemoryRow
  neighbors: RecallNeighbor[]
  ops: RecallOp[]
}

function recallScope(raw: unknown): RecallScope | { error: string } {
  const text = typeof raw === "string" ? raw.trim().toLowerCase() : ""
  if (text === "" || text === "active") return { states: ACTIVE_MEMORY_STATES, label: ACTIVE_MEMORY_STATES.join("+") }
  if (text === "all") return { states: [], label: "all" }
  const state = cleanStateHint(text)
  if (state === undefined) {
    return { error: `unknown state "${text}": use ${MEMORY_STATES.join(", ")}, or all` }
  }
  return { states: [state], label: state }
}

function recallStateCounts(db: DatabaseSync): Record<MemoryState, number> {
  const counts = {} as Record<MemoryState, number>
  for (const state of MEMORY_STATES) counts[state] = 0
  try {
    const rows = db.prepare("SELECT state, count(*) AS n FROM memories GROUP BY state").all() as unknown[]
    for (const raw of rows) {
      const row = isRecord(raw) ? raw : {}
      const state = cleanStateHint(row.state)
      if (state === undefined) continue
      counts[state] = intOf(row.n) ?? 0
    }
  } catch {
    return counts
  }
  return counts
}

function recallKindCounts(db: DatabaseSync, states: readonly MemoryState[]): Array<{ kind: string; n: number }> {
  const clause = states.length === 0 ? "" : ` WHERE state IN (${states.map(() => "?").join(", ")})`
  const out: Array<{ kind: string; n: number }> = []
  try {
    const rows = db.prepare(`SELECT kind, count(*) AS n FROM memories${clause} GROUP BY kind`).all(...states) as unknown[]
    for (const raw of rows) {
      const row = isRecord(raw) ? raw : {}
      const kind = typeof row.kind === "string" ? row.kind : ""
      if (kind === "") continue
      out.push({ kind, n: intOf(row.n) ?? 0 })
    }
  } catch {
    return out
  }
  return out.sort((left, right) => right.n - left.n || left.kind.localeCompare(right.kind))
}

export function memoryCatalogueLine(db: DatabaseSync | undefined): string {
  if (db === undefined) return ""
  const kinds = recallKindCounts(db, ACTIVE_MEMORY_STATES)
  const raw = recallStateCounts(db).raw
  const total = kinds.reduce((sum, entry) => sum + entry.n, 0)
  if (total === 0) {
    return clipChars(`${MEMORY_CATALOGUE_PREFIX}还是空的（未整理 ${raw}）—— 需要过去的经验时先 recall`, MEMORY_CATALOGUE_MAX_CHARS)
  }
  const shown = kinds.slice(0, MEMORY_CATALOGUE_KINDS).map((entry) => `${entry.kind} ${entry.n}`)
  const more = kinds.length > MEMORY_CATALOGUE_KINDS ? " · …" : ""
  const body = `${shown.join(" · ")}${more}（未整理 ${raw}）`
  return clipChars(`${MEMORY_CATALOGUE_PREFIX}${body}—— 需要过去的经验时先 recall`, MEMORY_CATALOGUE_MAX_CHARS)
}

function recallList(db: DatabaseSync, opts: RecallListOptions): MemoryRow[] {
  return listMemories(db, {
    states: opts.states,
    ...(opts.kind === undefined ? {} : { kind: opts.kind }),
    ...(opts.query === undefined ? {} : { query: opts.query }),
    limit: clampRecallLimit(opts.limit),
  })
}

function recallIndexDirty(db: DatabaseSync): boolean {
  try {
    const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(META_MEMORIES_FTS_DIRTY)
    return isRecord(row) && row.value === "1"
  } catch {
    return true
  }
}

export function recallGrep(db: DatabaseSync, opts: RecallGrepOptions): RecallGrepResult {
  const terms = ftsTerms(opts.pattern)
  const usable =
    terms.length > 0 && terms.every((term) => Array.from(term).length >= TRIGRAM_MIN_CHARS) && !recallIndexDirty(db)
  if (usable) {
    const rows = grepFts(db, terms, opts)
    if (rows !== undefined) return { mode: "fts", rows }
  }
  return { mode: "like", rows: grepLike(db, opts) }
}

function grepFts(db: DatabaseSync, terms: readonly string[], opts: RecallGrepOptions): MemoryRow[] | undefined {
  const match = terms.map(quoteFtsTerm).join(" AND ")
  const args: Array<string | number> = [match]
  const where: string[] = []
  if (opts.states.length > 0) {
    where.push(`m.state IN (${opts.states.map(() => "?").join(", ")})`)
    for (const state of opts.states) args.push(state)
  }
  if (opts.kind !== undefined) {
    where.push("m.kind = ?")
    args.push(opts.kind)
  }
  const filtered = where.length === 0 ? "" : ` AND ${where.join(" AND ")}`
  const sql =
    "SELECT m.* FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid" +
    ` WHERE memories_fts MATCH ?${filtered} ORDER BY bm25(memories_fts), m.created_at DESC, m.id DESC LIMIT ?`
  args.push(clampRecallLimit(opts.limit))
  try {
    const rows = db.prepare(sql).all(...args) as unknown[]
    return rows.map((row) => mapRow(row))
  } catch {
    return undefined
  }
}

function grepLike(db: DatabaseSync, opts: RecallGrepOptions): MemoryRow[] {
  const needle = normalizeMemoryText(opts.pattern)
  if (needle === "") return []
  const terms = ftsTerms(opts.pattern).filter((term) => term !== "")
  const longest = [...terms].sort((left, right) => Array.from(right).length - Array.from(left).length)[0]
  if (longest === undefined) return recallList(db, { ...opts, query: opts.pattern })
  const limit = clampRecallLimit(opts.limit)
  const scan = recallList(db, { ...opts, query: longest, limit: Math.min(limit * 4, RECALL_MAX_LIMIT) })
  if (terms.length <= 1) return scan.slice(0, limit)
  const lowered = terms.map((term) => term.toLowerCase())
  return scan
    .filter((row) => {
      const body = `${row.text} ${row.tags.join(" ")}`.toLowerCase()
      return lowered.every((term) => body.includes(term))
    })
    .slice(0, limit)
}

function touchRecalled(db: DatabaseSync, ids: readonly string[], now: Date = new Date()): void {
  const unique = [...new Set(ids.filter((id) => id !== ""))]
  if (unique.length === 0) return
  const placeholders = unique.map(() => "?").join(", ")
  try {
    db.prepare(
      `UPDATE memories SET access_count = access_count + 1, last_recalled_at = ? WHERE id IN (${placeholders})`,
    ).run(now.toISOString(), ...unique)
  } catch {
    return
  }
}

function readMemoryOps(db: DatabaseSync, id: string): RecallOp[] {
  const out: RecallOp[] = []
  try {
    const rows = db
      .prepare(
        "SELECT op, actor, at, accepted FROM memory_ops WHERE created_id = ? OR instr(COALESCE(targets, ''), ?) > 0 " +
          "ORDER BY at DESC, id DESC LIMIT ?",
      )
      .all(id, `"${id}"`, RECALL_OPS_LIMIT) as unknown[]
    for (const raw of rows) {
      const row = isRecord(raw) ? raw : {}
      out.push({
        op: typeof row.op === "string" ? row.op : "",
        actor: typeof row.actor === "string" ? row.actor : "",
        at: typeof row.at === "string" ? row.at : "",
        accepted: (intOf(row.accepted) ?? 0) === 1,
      })
    }
  } catch {
    return out
  }
  return out
}

function recallRead(db: DatabaseSync, ids: readonly string[]): RecallReadEntry[] {
  const wanted = [...new Set(ids.map((id) => id.trim()).filter((id) => id !== ""))]
  const entries: RecallReadEntry[] = []
  for (const id of wanted.slice(0, RECALL_READ_MAX_IDS)) {
    const row = getMemory(db, id)
    if (row === undefined) continue
    entries.push({ row, neighbors: neighborsOf(db, id), ops: readMemoryOps(db, id) })
  }
  return entries
}

function neighborsOf(db: DatabaseSync, id: string): RecallNeighbor[] {
  const edges = edgesFor(db, id)
  if (edges.length === 0) return []
  const others = edges.map((edge) => (edge.fromId === id ? edge.toId : edge.fromId)).filter((other) => other !== "")
  const states = neighborStates(db, others)
  const out: RecallNeighbor[] = []
  for (const edge of edges) {
    const other = edge.fromId === id ? edge.toId : edge.fromId
    if (other === "" || other === id) continue
    out.push({ id: other, kind: edge.kind, state: states.get(other) ?? "unknown" })
  }
  return out
}

function neighborStates(db: DatabaseSync, ids: readonly string[]): Map<string, string> {
  const states = new Map<string, string>()
  const unique = [...new Set(ids)]
  if (unique.length === 0) return states
  try {
    const rows = db
      .prepare(`SELECT id, state FROM memories WHERE id IN (${unique.map(() => "?").join(", ")})`)
      .all(...unique) as unknown[]
    for (const raw of rows) {
      const row = isRecord(raw) ? raw : {}
      if (typeof row.id === "string" && typeof row.state === "string") states.set(row.id, row.state)
    }
  } catch {
    return states
  }
  return states
}

function renderCountsLine(db: DatabaseSync, scope: RecallScope): string {
  const counts = recallStateCounts(db)
  const all = MEMORY_STATES.reduce((sum, state) => sum + counts[state], 0)
  const states = MEMORY_STATES.map((state) => `${state} ${counts[state]}`).join(" · ")
  const kinds = recallKindCounts(db, scope.states)
  const kindPart = kinds.length === 0 ? "kinds none" : `kinds ${kinds.map((entry) => `${entry.kind} ${entry.n}`).join(" · ")}`
  return `counts: all ${all} · ${states} | ${kindPart} · 未整理 ${counts.raw}`
}

function renderListRow(row: MemoryRow, now: Date): string {
  const text = oneLine(row.text)
  const clipped = clipChars(text, RECALL_ROW_TEXT_CHARS) + (Array.from(text).length > RECALL_ROW_TEXT_CHARS ? "…" : "")
  const importance = row.importance.toFixed(2)
  return `[${row.id} ${row.kind} ${row.state} imp ${importance} ${ageDays(row.createdAt, now)}d] ${clipped}`
}

export function renderGrepRow(row: MemoryRow, terms: readonly string[], context: number): string {
  return `[${row.id} ${row.kind} ${row.state}] ${fragmentOf(row.text, terms, context)}`
}

function renderReadEntry(entry: RecallReadEntry, now: Date): string[] {
  const row = entry.row
  const lines = [`[${row.id} ${row.kind} ${row.state} imp ${row.importance.toFixed(2)} ${ageDays(row.createdAt, now)}d]`]
  lines.push(`  tags: ${row.tags.length === 0 ? "-" : row.tags.join(", ")}`)
  lines.push(`  state ${row.state} · into ${row.intoId ?? "-"} · ${reasonLine(row)}`)
  lines.push(`  source ${sourceLine(row)}`)
  lines.push(`  edges: ${entry.neighbors.length === 0 ? "(none)" : entry.neighbors.map(neighborLine).join("; ")}`)
  lines.push(`  ops: ${entry.ops.length === 0 ? "(none)" : entry.ops.map(opLine).join("; ")}`)
  const body = row.text.split("\n")
  lines.push(`  text: ${body[0] ?? ""}`)
  for (const extra of body.slice(1)) lines.push(`    ${extra}`)
  return lines
}

function reasonLine(row: MemoryRow): string {
  const reason = row.reason
  if (reason === undefined) return "reason -"
  const evidence = reason.evidence.length === 0 ? "" : ` evidence ${reason.evidence.join(",")}`
  const note = reason.note === undefined || reason.note === "" ? "" : ` note ${oneLine(reason.note)}`
  return `reason ${reason.op}${evidence}${note}`
}

function sourceLine(row: MemoryRow): string {
  if (row.sourceFrom === undefined && row.sourceTo === undefined) return "seq -"
  const from = row.sourceFrom ?? row.sourceTo
  const to = row.sourceTo ?? row.sourceFrom
  return `seq ${from}..${to}`
}

function neighborLine(neighbor: RecallNeighbor): string {
  return `${neighbor.kind}:${neighbor.id}(${neighbor.state})`
}

function opLine(op: RecallOp): string {
  const actor = op.actor === "" ? "?" : op.actor
  const at = op.at === "" ? "?" : op.at.slice(0, 10)
  return `${op.op} ${actor} ${at} ${op.accepted ? "accepted" : "rejected"}`
}

function fitRecall(blocks: ReadonlyArray<readonly string[]>, maxChars: number = RECALL_MAX_CHARS): string {
  const kept: string[] = []
  let used = 0
  let dropped = 0
  const budget = Math.max(0, maxChars - RECALL_CAP_RESERVE)
  for (const [index, block] of blocks.entries()) {
    const cost = block.reduce((sum, line) => sum + line.length + 1, 0)
    if (used + cost > budget) {
      dropped = blocks.length - index
      break
    }
    kept.push(...block)
    used += cost
  }
  if (dropped > 0) {
    kept.push(`…(recall output capped at ${maxChars} chars: ${dropped} more entries withheld, narrow with kind/state/limit)`)
  }
  return kept.join("\n")
}

function fragmentOf(text: string, terms: readonly string[], context: number): string {
  const flat = oneLine(text)
  const lowered = flat.toLowerCase()
  let at = -1
  let length = 0
  for (const term of terms) {
    const needle = term.toLowerCase()
    if (needle === "") continue
    const found = lowered.indexOf(needle)
    if (found < 0) continue
    if (at < 0 || found < at) {
      at = found
      length = needle.length
    }
  }
  if (at < 0) return clipChars(flat, context * 2)
  const start = Math.max(0, at - context)
  const end = Math.min(flat.length, at + length + context)
  return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`
}

function clampRecallLimit(value: unknown): number {
  const parsed = intOf(value)
  if (parsed === undefined) return RECALL_DEFAULT_LIMIT
  return Math.max(1, Math.min(parsed, RECALL_MAX_LIMIT))
}

function clampRecallContext(value: unknown): number {
  const parsed = intOf(value)
  if (parsed === undefined) return RECALL_DEFAULT_CONTEXT
  return Math.max(0, Math.min(parsed, RECALL_MAX_CONTEXT))
}

export interface RecallToolOptions {
  db?: DatabaseSync
  now?: () => Date
}

export function createRecallTool(opts: RecallToolOptions): ToolSpec {
  return {
    name: RECALL_TOOL_NAME,
    description:
      "回忆 — read your memory library back: every memory you wrote down, past the window the log still replays. " +
      "Three modes. ls lists the library: one counts line (per state, per kind, and how much raw is still unorganized), " +
      "then one row per memory `[id kind state imp <score> <age>d] text`, newest first. " +
      "grep finds memories by their text: three or more characters per word uses the full-text index ranked by relevance, " +
      "shorter words fall back to a substring scan ordered newest first; each row is `[id kind state] fragment` " +
      "with `context` characters kept on both sides of the match. " +
      "read takes up to 20 ids and returns the full text, tags, importance, state/into/reason, its one-hop edges, " +
      "the event seq range it came from (hand it to search_context) and its last five memory_ops. " +
      "Reach for it whenever a past decision, a lesson or a pitfall should shape this step, before you act.",
    parameters: schema(
      {
        mode: { type: "string", enum: [...RECALL_MODES], description: "ls | grep | read." },
        kind: { type: "string", enum: [...MEMORY_KINDS], description: "Keep only memories of this kind." },
        state: {
          type: "string",
          description:
            `${MEMORY_STATES.join(" | ")} | all. Scopes ls and grep: it defaults to raw+live, so merged, superseded, ` +
            "retired and deleted are only listed when you name them, and `all` lists every state. read follows the ids.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: RECALL_MAX_LIMIT,
          description: `How many rows to return. Default ${RECALL_DEFAULT_LIMIT}, at most ${RECALL_MAX_LIMIT}.`,
        },
        pattern: {
          type: "string",
          description:
            "grep only: the words to look for. Every word of three or more characters is quoted and ANDed into the " +
            "full-text query, so punctuation, quotes and operators are read as text.",
        },
        context: {
          type: "integer",
          minimum: 0,
          maximum: RECALL_MAX_CONTEXT,
          description:
            `grep only: characters of context kept on each side of the match. Default ${RECALL_DEFAULT_CONTEXT}, ` +
            `at most ${RECALL_MAX_CONTEXT}.`,
        },
        ids: {
          type: "array",
          items: { type: "string" },
          maxItems: RECALL_READ_MAX_IDS,
          description: `read only: the ids to read, at most ${RECALL_READ_MAX_IDS}.`,
        },
      },
      ["mode"],
    ),
    async execute(args): Promise<ToolResult> {
      const db = opts.db
      if (db === undefined) return { ok: true, output: "recall is unavailable: the memory database is not open" }
      const mode = typeof args.mode === "string" ? args.mode.trim().toLowerCase() : ""
      const argumentError = recallArgumentError(mode, args)
      if (argumentError !== undefined) return { ok: false, output: argumentError }
      const scope = recallScope(args.state)
      if ("error" in scope) return { ok: false, output: `recall failed: ${scope.error}` }
      const kind = recallKindArg(args.kind)
      if ("error" in kind) return { ok: false, output: `recall failed: ${kind.error}` }
      const now = opts.now?.() ?? new Date()
      const options: RecallListOptions = {
        states: scope.states,
        ...(kind.value === undefined ? {} : { kind: kind.value }),
        limit: clampRecallLimit(args.limit),
      }
      if (mode === "ls") return { ok: true, output: runRecallList(db, scope, options, now) }
      if (mode === "grep") return { ok: true, output: runRecallGrep(db, scope, options, args, now) }
      if (mode === "read") return { ok: true, output: runRecallRead(db, args, now) }
      return { ok: false, output: `recall needs mode: ${RECALL_MODES.join(", ")} (got ${JSON.stringify(args.mode)})` }
    },
  }
}

function runRecallList(db: DatabaseSync, scope: RecallScope, options: RecallListOptions, now: Date): string {
  const rows = recallList(db, options)
  touchRecalled(db, rows.map((row) => row.id), now)
  const blocks = rows.map((row) => [renderListRow(row, now)])
  return fitRecall([[renderCountsLine(db, scope)], ...blocks])
}

function runRecallGrep(
  db: DatabaseSync,
  scope: RecallScope,
  options: RecallListOptions,
  args: Record<string, unknown>,
  now: Date,
): string {
  const pattern = recallPattern(args)
  const result = recallGrep(db, { ...options, pattern })
  touchRecalled(db, result.rows.map((row) => row.id), now)
  if (result.rows.length === 0) {
    return `no memories match ${JSON.stringify(pattern)} · mode ${result.mode} · states ${scope.label} · hits 0`
  }
  const header = `mode ${result.mode} · states ${scope.label} · hits ${result.rows.length} for ${JSON.stringify(pattern)}`
  const context = clampRecallContext(args.context)
  const terms = ftsTerms(pattern)
  const blocks = result.rows.map((row) => [renderGrepRow(row, terms, context)])
  return fitRecall([[header], ...blocks])
}

function runRecallRead(db: DatabaseSync, args: Record<string, unknown>, now: Date): string {
  const ids = recallIds(args)
  const entries = recallRead(db, ids)
  if (entries.length === 0) return `no memories for ${ids.join(", ")}`
  touchRecalled(db, entries.map((entry) => entry.row.id), now)
  const missing = ids.filter((id) => !entries.some((entry) => entry.row.id === id))
  const blocks = entries.map((entry) => renderReadEntry(entry, now))
  if (missing.length > 0) blocks.unshift([`missing: ${missing.join(", ")}`])
  return fitRecall(blocks)
}

function recallPattern(args: Record<string, unknown>): string {
  return typeof args.pattern === "string" ? args.pattern.trim() : ""
}

function recallIds(args: Record<string, unknown>): string[] {
  const raw = Array.isArray(args.ids) ? args.ids : []
  return raw.filter((id): id is string => typeof id === "string" && id.trim() !== "").map((id) => id.trim())
}

function recallArgumentError(mode: string, args: Record<string, unknown>): string | undefined {
  if (mode === "grep" && recallPattern(args) === "") return "recall grep needs a pattern"
  if (mode !== "read") return undefined
  const ids = recallIds(args)
  if (ids.length === 0) return "recall read needs ids (up to 20 memory ids)"
  if (ids.length > RECALL_READ_MAX_IDS) {
    return `recall read takes at most ${RECALL_READ_MAX_IDS} ids (got ${ids.length})`
  }
  return undefined
}

function recallKindArg(raw: unknown): { value?: string } | { error: string } {
  if (raw === undefined) return {}
  if (typeof raw !== "string") return { error: "kind must be a string" }
  const text = raw.trim()
  if (text === "") return {}
  const kind = cleanKindHint(text)
  if (kind === undefined) return { error: `unknown kind "${text}": use ${MEMORY_KINDS.join(", ")}` }
  return { value: kind }
}

function schema(properties: Record<string, unknown>, required: string[]): JsonSchema {
  return { type: "object", properties, required, additionalProperties: false }
}

function oneLine(text: string): string {
  return text.replace(/\s+/gu, " ").trim()
}

function ageDays(createdAt: string, now: Date): number {
  const stamp = Date.parse(createdAt)
  if (!Number.isFinite(stamp)) return 0
  return Math.max(0, Math.floor((now.getTime() - stamp) / MILLISECONDS_PER_DAY))
}

function intOf(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === "bigint") return Number(value)
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return Number.parseInt(value.trim(), 10)
  return undefined
}
