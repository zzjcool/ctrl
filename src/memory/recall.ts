import type { DatabaseSync } from "node:sqlite"
import type { JsonSchema, ToolResult, ToolSpec } from "../engine/durable.ts"
import { timed } from "../shared/slow-op.ts"
import { integerArg } from "./args.ts"
import { edgesFor } from "./edges.ts"
import { clipChars, isRecord } from "./events.ts"
import { focusAgeDays } from "./focus-age.ts"
import { ftsTerms, quoteFtsTerm } from "./index.ts"
import {
  ACTIVE_MEMORY_STATES,
  MEMORY_KINDS,
  MEMORY_STATES,
  cleanKindHint,
  cleanStateHint,
  getMemory,
  likePattern,
  listMemories,
  mapRow,
  type MemoryRow,
  type MemoryState,
} from "./memories.ts"
import { META_MEMORIES_FTS_DIRTY } from "./memory-fts.ts"
import { normalizeMemoryText } from "./memory-text.ts"
import { MEMORY_CATALOGUE_PREFIX } from "./prompt-tail.ts"

export const RECALL_TOOL_NAME = "recall"

export const RECALL_MAX_CHARS = 8_000
export const RECALL_MAX_CONTEXT = 200
export const MEMORY_CATALOGUE_MAX_CHARS = 200

export const RECALL_UNAVAILABLE = "recall is unavailable: the memory database is not open"

const RECALL_MODES = ["ls", "grep", "read"] as const
const RECALL_DEFAULT_LIMIT = 20
const RECALL_MAX_LIMIT = 100
const RECALL_READ_MAX_IDS = 20
const RECALL_DEFAULT_CONTEXT = 40
const RECALL_ROW_TEXT_CHARS = 80
const RECALL_OPS_LIMIT = 5
const MEMORY_CATALOGUE_KINDS = 4
const HEADER_PATTERN_CHARS = 60
const TRIGRAM_MIN_CHARS = 3
const RECALL_CAP_RESERVE = 160

interface RecallScope {
  states: readonly MemoryState[]
  label: string
}

interface RecallListOptions {
  states: readonly MemoryState[]
  kind?: string
  limit?: number
}

interface RecallGrepOptions extends RecallListOptions {
  pattern: string
}

interface RecallGrepResult {
  mode: "fts" | "like"
  rows: MemoryRow[]
}

interface RecallOp {
  op: string
  actor: string
  at: string
  accepted: boolean
}

interface RecallNeighbor {
  id: string
  kind: string
  state: string
}

interface RecallReadEntry {
  row: MemoryRow
  neighbors: RecallNeighbor[]
  ops: RecallOp[]
}

interface RecallFit {
  text: string
  kept: number
}

interface RecallToolOptions {
  db?: DatabaseSync
  now?: () => Date
  onHits?: (ids: string[]) => void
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

function inScope(scope: RecallScope, state: MemoryState): boolean {
  return scope.states.length === 0 || scope.states.includes(state)
}

function scopeHoldsDeleted(states: readonly MemoryState[]): boolean {
  return states.length === 0 || states.includes("deleted")
}

function recallDbReady(db: DatabaseSync): boolean {
  try {
    timed("recall.probe", () => db.prepare("SELECT 1 AS n").get())
    return true
  } catch {
    return false
  }
}

function recallStateCounts(db: DatabaseSync, kind?: string): Record<MemoryState, number> | undefined {
  const counts = {} as Record<MemoryState, number>
  for (const state of MEMORY_STATES) counts[state] = 0
  const where = kind === undefined ? "" : " WHERE kind = ?"
  const args = kind === undefined ? [] : [kind]
  try {
    const rows = timed(
      "recall.state_counts",
      () => db.prepare(`SELECT state, count(*) AS n FROM memories${where} GROUP BY state`).all(...args) as unknown[],
    )
    for (const raw of rows) {
      const row = isRecord(raw) ? raw : {}
      const state = cleanStateHint(row.state)
      if (state === undefined) continue
      counts[state] = integerArg(row.n) ?? 0
    }
  } catch {
    return undefined
  }
  return counts
}

function recallKindCounts(
  db: DatabaseSync,
  states: readonly MemoryState[],
  kind?: string,
): Array<{ kind: string; n: number }> | undefined {
  const where: string[] = []
  const args: string[] = []
  if (states.length > 0) {
    where.push(`state IN (${states.map(() => "?").join(", ")})`)
    for (const state of states) args.push(state)
  }
  if (kind !== undefined) {
    where.push("kind = ?")
    args.push(kind)
  }
  const clause = where.length === 0 ? "" : ` WHERE ${where.join(" AND ")}`
  const out: Array<{ kind: string; n: number }> = []
  try {
    const rows = timed(
      "recall.kind_counts",
      () => db.prepare(`SELECT kind, count(*) AS n FROM memories${clause} GROUP BY kind`).all(...args) as unknown[],
    )
    for (const raw of rows) {
      const row = isRecord(raw) ? raw : {}
      const kind = typeof row.kind === "string" ? row.kind : ""
      if (kind === "") continue
      out.push({ kind, n: integerArg(row.n) ?? 0 })
    }
  } catch {
    return undefined
  }
  return out.sort((left, right) => right.n - left.n || left.kind.localeCompare(right.kind))
}

export function memoryCatalogueLine(db: DatabaseSync | undefined): string {
  if (db === undefined) return ""
  const kinds = recallKindCounts(db, ACTIVE_MEMORY_STATES)
  const counts = recallStateCounts(db)
  if (kinds === undefined || counts === undefined) return ""
  const total = kinds.reduce((sum, entry) => sum + entry.n, 0)
  const raw = counts.raw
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
    limit: clampRecallLimit(opts.limit),
  })
}

function recallIndexDirty(db: DatabaseSync): boolean {
  try {
    const row = timed(
      "recall.index_dirty",
      () => db.prepare("SELECT value FROM meta WHERE key = ?").get(META_MEMORIES_FTS_DIRTY),
    )
    return isRecord(row) && row.value === "1"
  } catch {
    return true
  }
}

export function recallGrep(db: DatabaseSync, opts: RecallGrepOptions): RecallGrepResult {
  const pattern = stripNul(opts.pattern)
  const terms = ftsTerms(pattern)
  const usable =
    terms.length > 0 &&
    terms.every((term) => Array.from(term).length >= TRIGRAM_MIN_CHARS) &&
    !scopeHoldsDeleted(opts.states) &&
    !recallIndexDirty(db)
  if (usable) {
    const rows = grepFts(db, terms, { ...opts, pattern })
    if (rows !== undefined) return { mode: "fts", rows }
  }
  return { mode: "like", rows: grepLike(db, { ...opts, pattern }) }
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
    const rows = timed("recall.grep.fts", () => db.prepare(sql).all(...args) as unknown[])
    return rows.map((row) => mapRow(row))
  } catch {
    return undefined
  }
}

function grepLike(db: DatabaseSync, opts: RecallGrepOptions): MemoryRow[] {
  const terms = likeTerms(opts.pattern)
  if (terms.length === 0) return []
  const where: string[] = []
  const values: Array<string | number> = []
  if (opts.states.length > 0) {
    where.push(`state IN (${opts.states.map(() => "?").join(", ")})`)
    for (const state of opts.states) values.push(state)
  }
  if (opts.kind !== undefined) {
    where.push("kind = ?")
    values.push(opts.kind)
  }
  if (opts.states.length === 0) {
    where.push(
      "NOT (state = 'merged' AND EXISTS (SELECT 1 FROM memories keeper " +
        "WHERE keeper.id = memories.into_id AND keeper.state IN ('raw', 'live')))",
    )
  }
  for (const term of terms) {
    const pattern = likePattern(term)
    where.push("(text LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\')")
    values.push(pattern, pattern)
  }
  values.push(clampRecallLimit(opts.limit))
  const sql = `SELECT * FROM memories WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ?`
  try {
    const rows = timed("recall.grep.like", () => db.prepare(sql).all(...values) as unknown[])
    return rows.map((row) => mapRow(row))
  } catch {
    return []
  }
}

function likeTerms(pattern: string): string[] {
  const out: string[] = []
  for (const term of ftsTerms(stripNul(pattern))) {
    const clean = normalizeMemoryText(term)
    if (clean === "" || out.includes(clean)) continue
    out.push(clean)
  }
  return out
}

function stripNul(text: string): string {
  return text.replace(/\0/g, "")
}

function touchRecalled(db: DatabaseSync, ids: readonly string[], now: Date = new Date()): void {
  const unique = [...new Set(ids.filter((id) => id !== ""))]
  if (unique.length === 0) return
  const placeholders = unique.map(() => "?").join(", ")
  try {
    timed("recall.touch", () =>
      db
        .prepare(
          `UPDATE memories SET access_count = access_count + 1, last_recalled_at = ? WHERE id IN (${placeholders})`,
        )
        .run(now.toISOString(), ...unique),
    )
  } catch {
    return
  }
}

function readMemoryOps(db: DatabaseSync, id: string): RecallOp[] {
  const out: RecallOp[] = []
  try {
    const rows = timed(
      "recall.ops",
      () =>
        db
          .prepare(
            "SELECT op, actor, at, accepted FROM memory_ops WHERE created_id = ? OR instr(COALESCE(targets, ''), ?) > 0 " +
              "ORDER BY at DESC, id DESC LIMIT ?",
          )
          .all(id, `"${id}"`, RECALL_OPS_LIMIT) as unknown[],
    )
    for (const raw of rows) {
      const row = isRecord(raw) ? raw : {}
      out.push({
        op: typeof row.op === "string" ? row.op : "",
        actor: typeof row.actor === "string" ? row.actor : "",
        at: typeof row.at === "string" ? row.at : "",
        accepted: (integerArg(row.accepted) ?? 0) === 1,
      })
    }
  } catch {
    return out
  }
  return out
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
    const rows = timed(
      "recall.neighbor_states",
      () =>
        db
          .prepare(`SELECT id, state FROM memories WHERE id IN (${unique.map(() => "?").join(", ")})`)
          .all(...unique) as unknown[],
    )
    for (const raw of rows) {
      const row = isRecord(raw) ? raw : {}
      if (typeof row.id === "string" && typeof row.state === "string") states.set(row.id, row.state)
    }
  } catch {
    return states
  }
  return states
}

function renderCountsLine(db: DatabaseSync, scope: RecallScope, kind: string | undefined): string | undefined {
  const counts = recallStateCounts(db, kind)
  const kinds = recallKindCounts(db, scope.states, kind)
  if (counts === undefined || kinds === undefined) return undefined
  const all = MEMORY_STATES.reduce((sum, state) => sum + counts[state], 0)
  const states = MEMORY_STATES.map((state) => `${state} ${counts[state]}`).join(" · ")
  const kindPart = kinds.length === 0 ? "kinds none" : `kinds ${kinds.map((entry) => `${entry.kind} ${entry.n}`).join(" · ")}`
  return `counts: all ${all} · ${states} | ${kindPart} · 未整理 ${counts.raw}`
}

function renderListRow(row: MemoryRow, now: Date): string {
  const text = oneLine(row.text)
  const clipped = clipChars(text, RECALL_ROW_TEXT_CHARS) + (Array.from(text).length > RECALL_ROW_TEXT_CHARS ? "…" : "")
  const importance = row.importance.toFixed(2)
  return `[${row.id} ${row.kind} ${row.state} imp ${importance} ${focusAgeDays(row.createdAt, now)}d] ${clipped}`
}

export function renderGrepRow(row: MemoryRow, terms: readonly string[], context: number): string {
  return `[${row.id} ${row.kind} ${row.state}] ${fragmentOf(row.text, terms, context)}`
}

function renderReadEntry(entry: RecallReadEntry, now: Date): string[] {
  const row = entry.row
  const lines = [`[${row.id} ${row.kind} ${row.state} imp ${row.importance.toFixed(2)} ${focusAgeDays(row.createdAt, now)}d]`]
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
  return `seq ${from}..${to}（写入会话内编号；事件归档后可能不可解析）`
}

function neighborLine(neighbor: RecallNeighbor): string {
  return `${neighbor.kind}:${neighbor.id}(${neighbor.state})`
}

function opLine(op: RecallOp): string {
  const actor = op.actor === "" ? "?" : op.actor
  const at = op.at === "" ? "?" : op.at.slice(0, 10)
  return `${op.op} ${actor} ${at} ${op.accepted ? "accepted" : "rejected"}`
}

function fitRecall(blocks: ReadonlyArray<readonly string[]>, maxChars: number = RECALL_MAX_CHARS): RecallFit {
  const lines: string[] = []
  let used = 0
  let kept = 0
  const budget = Math.max(0, maxChars - RECALL_CAP_RESERVE)
  for (const block of blocks) {
    const cost = block.reduce((sum, line) => sum + line.length + 1, 0)
    if (used + cost > budget) break
    lines.push(...block)
    used += cost
    kept += 1
  }
  if (kept < blocks.length) {
    const dropped = blocks.length - kept
    lines.push(`…(recall output capped at ${maxChars} chars: ${dropped} more entries withheld, narrow with kind/state/limit)`)
  }
  return { text: lines.join("\n"), kept }
}

function fragmentOf(text: string, terms: readonly string[], context: number): string {
  const flat = oneLine(text)
  const points = Array.from(flat)
  const lowered = points.map((point) => point.toLowerCase())
  let at = -1
  let length = 0
  for (const term of terms) {
    const needle = Array.from(term.toLowerCase())
    if (needle.length === 0) continue
    const found = indexOfPoints(lowered, needle)
    if (found < 0) continue
    if (at < 0 || found < at) {
      at = found
      length = needle.length
    }
  }
  if (at < 0) return clipChars(flat, context * 2)
  const start = Math.max(0, at - context)
  const end = Math.min(points.length, at + length + context)
  return `${start > 0 ? "…" : ""}${points.slice(start, end).join("")}${end < points.length ? "…" : ""}`
}

function indexOfPoints(haystack: readonly string[], needle: readonly string[]): number {
  const last = haystack.length - needle.length
  for (let start = 0; start <= last; start += 1) {
    let hit = true
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (haystack[start + offset] !== needle[offset]) {
        hit = false
        break
      }
    }
    if (hit) return start
  }
  return -1
}

function clampRecallLimit(value: unknown): number {
  const parsed = integerArg(value)
  if (parsed === undefined) return RECALL_DEFAULT_LIMIT
  return Math.max(1, Math.min(parsed, RECALL_MAX_LIMIT))
}

function clampRecallContext(value: unknown): number {
  const parsed = integerArg(value)
  if (parsed === undefined) return RECALL_DEFAULT_CONTEXT
  return Math.max(0, Math.min(parsed, RECALL_MAX_CONTEXT))
}

export function createRecallTool(opts: RecallToolOptions): ToolSpec {
  return {
    name: RECALL_TOOL_NAME,
    description:
      "回忆 — read your memory library back, past the window the log replays. " +
      "ls lists it: one counts line, then one row per memory `[id kind state imp N Nd] text`, newest first. " +
      "grep finds memories holding every word: three characters or more per word goes through the full-text index, " +
      "shorter ones fall back to a substring scan; rows are `[id kind state] fragment`. " +
      "read takes up to 20 ids and returns each row in full: tags, state/into/reason, one-hop edges, source seq " +
      "range and its last five memory_ops. " +
      "Reach for it when a past decision, a lesson or a pitfall should shape this step.",
    parameters: schema(
      {
        mode: { type: "string", enum: [...RECALL_MODES], description: "ls | grep | read." },
        kind: { type: "string", enum: [...MEMORY_KINDS], description: "Only this kind." },
        state: {
          type: "string",
          description:
            "Scopes ls, grep and read: raw+live by default; name " +
            `${MEMORY_STATES.slice(2).join(" | ")}, or all, for the rest.`,
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: RECALL_MAX_LIMIT,
          description: `Default ${RECALL_DEFAULT_LIMIT}, at most ${RECALL_MAX_LIMIT}.`,
        },
        pattern: { type: "string", description: "grep only: the words to look for, each read as plain text." },
        context: {
          type: "integer",
          minimum: 0,
          maximum: RECALL_MAX_CONTEXT,
          description: `grep only: characters kept on each side. Default ${RECALL_DEFAULT_CONTEXT}, at most ${RECALL_MAX_CONTEXT}.`,
        },
        ids: {
          type: "array",
          items: { type: "string" },
          maxItems: RECALL_READ_MAX_IDS,
          description: `read only: ids to read, at most ${RECALL_READ_MAX_IDS}.`,
        },
      },
      ["mode"],
    ),
    async execute(args): Promise<ToolResult> {
      const db = opts.db
      if (db === undefined || !recallDbReady(db)) return { ok: true, output: RECALL_UNAVAILABLE }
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
      const hits = opts.onHits
      if (mode === "ls") return { ok: true, output: runRecallList(db, scope, options, now, hits) }
      if (mode === "grep") return { ok: true, output: runRecallGrep(db, scope, options, args, now, hits) }
      if (mode === "read") return { ok: true, output: runRecallRead(db, scope, args, now, hits) }
      return { ok: false, output: `recall needs mode: ${RECALL_MODES.join(", ")} (got ${JSON.stringify(args.mode)})` }
    },
  }
}

function runRecallList(
  db: DatabaseSync,
  scope: RecallScope,
  options: RecallListOptions,
  now: Date,
  onHits?: (ids: string[]) => void,
): string {
  const header = renderCountsLine(db, scope, options.kind)
  if (header === undefined) return RECALL_UNAVAILABLE
  const rows = recallList(db, options)
  const fit = fitRecall(rows.map((row) => [renderListRow(row, now)]))
  const kept = rows.slice(0, fit.kept).map((row) => row.id)
  touchRecalled(db, kept, now)
  onHits?.(kept)
  if (fit.text === "") return header
  return `${header}\n${fit.text}`
}

function runRecallGrep(
  db: DatabaseSync,
  scope: RecallScope,
  options: RecallListOptions,
  args: Record<string, unknown>,
  now: Date,
  onHits?: (ids: string[]) => void,
): string {
  const pattern = recallPattern(args)
  const result = recallGrep(db, { ...options, pattern })
  if (result.rows.length === 0) {
    return `no memories match ${JSON.stringify(pattern)} · mode ${result.mode} · states ${scope.label} · rows 0`
  }
  const context = clampRecallContext(args.context)
  const terms = ftsTerms(stripNul(pattern))
  const fit = fitRecall(result.rows.map((row) => [renderGrepRow(row, terms, context)]))
  const kept = result.rows.slice(0, fit.kept).map((row) => row.id)
  touchRecalled(db, kept, now)
  onHits?.(kept)
  const header = `mode ${result.mode} · states ${scope.label} · rows ${fit.kept} for ${JSON.stringify(clipChars(pattern, HEADER_PATTERN_CHARS))}`
  return `${header}\n${fit.text}`
}

function runRecallRead(
  db: DatabaseSync,
  scope: RecallScope,
  args: Record<string, unknown>,
  now: Date,
  onHits?: (ids: string[]) => void,
): string {
  const ids = recallIds(args)
  const entries: RecallReadEntry[] = []
  const hidden: string[] = []
  const missing: string[] = []
  for (const id of ids.slice(0, RECALL_READ_MAX_IDS)) {
    if (entries.some((entry) => entry.row.id === id)) continue
    const row = getMemory(db, id)
    if (row === undefined) {
      missing.push(id)
      continue
    }
    if (!inScope(scope, row.state)) {
      hidden.push(`${id} (${row.state})`)
      continue
    }
    entries.push({ row, neighbors: neighborsOf(db, id), ops: readMemoryOps(db, id) })
  }
  if (entries.length === 0 && hidden.length === 0) return `no memories for ${ids.join(", ")}`
  const header: string[] = []
  if (hidden.length > 0) header.push(`hidden: ${hidden.join(", ")} — ask for that state to read it`)
  if (missing.length > 0) header.push(`missing: ${missing.join(", ")}`)
  const fit = fitRecall(entries.map((entry) => renderReadEntry(entry, now)))
  const kept = entries.slice(0, fit.kept).map((entry) => entry.row.id)
  touchRecalled(db, kept, now)
  onHits?.(kept)
  const head = header.length === 0 ? "" : `${header.join("\n")}\n`
  return `${head}${fit.text}`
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
