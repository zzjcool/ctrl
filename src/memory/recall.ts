import type { JsonSchema, ToolResult, ToolSpec } from "../engine/durable.ts"
import { charLimit, countLimit, limitExceededMessage, type LimitKind, type LimitSpec } from "../shared/limits.ts"
import { RECALL_MODES, recallModeArg } from "./recall-mode.ts"
import { parseStringBatch } from "../shared/tool-batch.ts"
import { timed } from "../shared/slow-op.ts"
import { oneLine } from "../shared/strings.ts"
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
import { countMemoryPointers, getMemoryPointer, getMemoryPointerByLegacyId, type MemoryPointer } from "./pointers.ts"
import { MEMORY_CATALOGUE_PREFIX } from "./prompt-tail.ts"
import { runtimeText } from "../shared/i18n.ts"
import {
  countMemoryKindsByName,
  countMemoryStatesByName,
  listMemoryIdStateRows,
  listMemoryOpRowsFor,
  readMemoryProbeRow,
  searchMemoryRowsFts,
  searchMemoryRowsLike,
  touchRecalledMemoryRows,
} from "./store-recall.ts"
import { readMemoryMeta, type MemoryDb } from "./store-sqlite.ts"

export const RECALL_TOOL_NAME = "recall"

export const RECALL_MAX_CHARS = 8_000
export const RECALL_GREP_MAX_PATTERNS = 6
export const RECALL_GREP_PATTERNS_LIMIT = countLimit(RECALL_GREP_MAX_PATTERNS), RECALL_GREP_MAX_PATTERNS_HARD = RECALL_GREP_PATTERNS_LIMIT.hard
export const RECALL_MAX_CONTEXT = 200
export const RECALL_CONTEXT_LIMIT = charLimit(RECALL_MAX_CONTEXT), RECALL_MAX_CONTEXT_HARD = RECALL_CONTEXT_LIMIT.hard
export const MEMORY_CATALOGUE_MAX_CHARS = 200
export const RECALL_MAX_LIMIT = 100
export const RECALL_LIMIT_SPEC = countLimit(RECALL_MAX_LIMIT), RECALL_MAX_LIMIT_HARD = RECALL_LIMIT_SPEC.hard
export const RECALL_READ_MAX_IDS = 20
export const RECALL_READ_IDS_LIMIT = countLimit(RECALL_READ_MAX_IDS), RECALL_READ_MAX_IDS_HARD = RECALL_READ_IDS_LIMIT.hard
export const RECALL_DEFAULT_LIMIT = 20
export const RECALL_DEFAULT_CONTEXT = 40

export const RECALL_UNAVAILABLE = "recall is unavailable: the memory database is not open"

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
  db?: MemoryDb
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

function recallDbReady(db: MemoryDb): boolean {
  try {
    timed("recall.probe", () => readMemoryProbeRow(db))
    return true
  } catch {
    return false
  }
}

function recallStateCounts(db: MemoryDb, kind?: string): Record<MemoryState, number> | undefined {
  const counts = {} as Record<MemoryState, number>
  for (const state of MEMORY_STATES) counts[state] = 0
  try {
    const rows = timed("recall.state_counts", () => countMemoryStatesByName(db, kind) as unknown[])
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
  db: MemoryDb,
  states: readonly MemoryState[],
  kind?: string,
): Array<{ kind: string; n: number }> | undefined {
  const out: Array<{ kind: string; n: number }> = []
  try {
    const rows = timed("recall.kind_counts", () => countMemoryKindsByName(db, states, kind) as unknown[])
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

function cataloguePointerCount(db: MemoryDb): number {
  try {
    return countMemoryPointers(db)
  } catch {
    return 0
  }
}

const CATALOGUE_HINT = "—— 需要过去的经验时先 search_context"

export function memoryCatalogueLine(db: MemoryDb | undefined): string {
  if (db === undefined) return ""
  const kinds = recallKindCounts(db, ACTIVE_MEMORY_STATES)
  const counts = recallStateCounts(db)
  if (kinds === undefined || counts === undefined) return ""
  const total = kinds.reduce((sum, entry) => sum + entry.n, 0)
  const raw = counts.raw
  const pointers = cataloguePointerCount(db)
  if (total === 0 && pointers === 0) {
    return clipChars(runtimeText(`${MEMORY_CATALOGUE_PREFIX}还是空的（未整理 ${raw}）${CATALOGUE_HINT}`, "server.memory-catalogue-empty", [String(raw)]), MEMORY_CATALOGUE_MAX_CHARS)
  }
  const shown = kinds.slice(0, MEMORY_CATALOGUE_KINDS).map((entry) => `${entry.kind} ${entry.n}`)
  const more = kinds.length > MEMORY_CATALOGUE_KINDS ? " · …" : ""
  const pointerPart = pointers > 0 ? `${shown.length === 0 ? "" : " · "}pointer ${pointers}` : ""
  const body = `${shown.join(" · ")}${more}${pointerPart}（未整理 ${raw}）`
  return clipChars(runtimeText(`${MEMORY_CATALOGUE_PREFIX}${body}${CATALOGUE_HINT}`, "server.memory-catalogue-line", [body, String(raw)]), MEMORY_CATALOGUE_MAX_CHARS)
}

function recallList(db: MemoryDb, opts: RecallListOptions): MemoryRow[] {
  return listMemories(db, {
    states: opts.states,
    ...(opts.kind === undefined ? {} : { kind: opts.kind }),
    limit: clampRecallLimit(opts.limit),
  })
}

function recallIndexDirty(db: MemoryDb): boolean {
  try {
    return timed("recall.index_dirty", () => readMemoryMeta(db, META_MEMORIES_FTS_DIRTY)) === "1"
  } catch {
    return true
  }
}

export function recallGrep(db: MemoryDb, opts: RecallGrepOptions): RecallGrepResult {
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

function grepFts(db: MemoryDb, terms: readonly string[], opts: RecallGrepOptions): MemoryRow[] | undefined {
  const match = terms.map(quoteFtsTerm).join(" AND ")
  const query = {
    match,
    states: opts.states,
    ...(opts.kind === undefined ? {} : { kind: opts.kind }),
    limit: clampRecallLimit(opts.limit),
  }
  try {
    const rows = timed("recall.grep.fts", () => searchMemoryRowsFts(db, query) as unknown[])
    return rows.map((row) => mapRow(row))
  } catch {
    return undefined
  }
}

function grepLike(db: MemoryDb, opts: RecallGrepOptions): MemoryRow[] {
  const patterns = likeTerms(opts.pattern).map(likePattern)
  if (patterns.length === 0) return []
  const query = {
    patterns,
    states: opts.states,
    ...(opts.kind === undefined ? {} : { kind: opts.kind }),
    limit: clampRecallLimit(opts.limit),
  }
  try {
    const rows = timed("recall.grep.like", () => searchMemoryRowsLike(db, query) as unknown[])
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

function touchRecalled(db: MemoryDb, ids: readonly string[], now: Date = new Date()): void {
  const unique = [...new Set(ids.filter((id) => id !== ""))]
  if (unique.length === 0) return
  try {
    timed("recall.touch", () => touchRecalledMemoryRows(db, unique, now.toISOString()))
  } catch {
    return
  }
}

function readMemoryOps(db: MemoryDb, id: string): RecallOp[] {
  const out: RecallOp[] = []
  try {
    const rows = timed("recall.ops", () => listMemoryOpRowsFor(db, id, RECALL_OPS_LIMIT) as unknown[])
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

function neighborsOf(db: MemoryDb, id: string): RecallNeighbor[] {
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

function neighborStates(db: MemoryDb, ids: readonly string[]): Map<string, string> {
  const states = new Map<string, string>()
  const unique = [...new Set(ids)]
  if (unique.length === 0) return states
  try {
    const rows = timed("recall.neighbor_states", () => listMemoryIdStateRows(db, unique) as unknown[])
    for (const raw of rows) {
      const row = isRecord(raw) ? raw : {}
      if (typeof row.id === "string" && typeof row.state === "string") states.set(row.id, row.state)
    }
  } catch {
    return states
  }
  return states
}

function renderCountsLine(db: MemoryDb, scope: RecallScope, kind: string | undefined): string | undefined {
  const counts = recallStateCounts(db, kind)
  const kinds = recallKindCounts(db, scope.states, kind)
  if (counts === undefined || kinds === undefined) return undefined
  const all = MEMORY_STATES.reduce((sum, state) => sum + counts[state], 0)
  const states = MEMORY_STATES.map((state) => `${state} ${counts[state]}`).join(" · ")
  const kindPart = kinds.length === 0 ? "kinds none" : `kinds ${kinds.map((entry) => `${entry.kind} ${entry.n}`).join(" · ")}`
  return runtimeText(`counts: all ${all} · ${states} | ${kindPart} · 未整理 ${counts.raw}`, "server.memory-counts-line", [String(all), states, kindPart, String(counts.raw)])
}

function renderListRow(row: MemoryRow, now: Date): string {
  const text = oneLine(row.text)
  const clipped = clipChars(text, RECALL_ROW_TEXT_CHARS) + (Array.from(text).length > RECALL_ROW_TEXT_CHARS ? "…" : "")
  const importance = row.importance.toFixed(2)
  const origin = row.origin === undefined ? "" : ` origin=${row.origin}`
  return `[${row.id} ${row.kind} ${row.state} imp ${importance} ${focusAgeDays(row.createdAt, now)}d${origin}] ${clipped}`
}

export function renderGrepRow(row: MemoryRow, terms: readonly string[], context: number): string {
  return `[${row.id} ${row.kind} ${row.state}] ${fragmentOf(row.text, terms, context)}`
}

function renderPointerReadEntry(pointer: MemoryPointer, now: Date): string[] {
  const tags = pointer.tags.length === 0 ? "-" : pointer.tags.join(", ")
  const refs = pointer.refs.length === 0 ? "-" : pointer.refs.join(", ")
  const head = `[${pointer.id} pointer${pointer.pinned ? " pinned" : ""} ${focusAgeDays(pointer.createdAt, now)}d]`
  const lines = [head, `  tags: ${tags}`, `  refs: ${refs}`, `  pinned: ${pointer.pinned}`]
  if (pointer.origin !== undefined) lines.push(`  origin ${pointer.origin}`)
  const body = pointer.note.split("\n")
  lines.push(`  note: ${body[0] ?? ""}`)
  for (const extra of body.slice(1)) lines.push(`    ${extra}`)
  return lines
}

function renderReadEntry(entry: RecallReadEntry, now: Date): string[] {
  const row = entry.row
  const lines = [`[${row.id} ${row.kind} ${row.state} imp ${row.importance.toFixed(2)} ${focusAgeDays(row.createdAt, now)}d]`]
  lines.push(`  tags: ${row.tags.length === 0 ? "-" : row.tags.join(", ")}`)
  lines.push(`  state ${row.state} · into ${row.intoId ?? "-"} · ${reasonLine(row)}`)
  lines.push(`  source ${sourceLine(row)}`)
  if (row.origin !== undefined) lines.push(`  origin ${row.origin}`)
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
  return Math.max(1, Math.min(parsed, RECALL_MAX_LIMIT_HARD))
}

function clampRecallContext(value: unknown): number {
  const parsed = integerArg(value)
  if (parsed === undefined) return RECALL_DEFAULT_CONTEXT
  return Math.max(0, Math.min(parsed, RECALL_MAX_CONTEXT_HARD))
}

export const RECALL_TOOL_DESCRIPTION =
  "Recall a past decision, lesson or pitfall. " +
  "mode optional: inferred (ids→read, pattern/patterns→grep, none→ls); pass mode (ls|grep|read) to override. " +
  "ls lists counts then [id kind state imp N Nd] text, newest first. " +
  "grep finds memories holding every word (3+ chars FTS, shorter substring scan) via pattern or up to 6 patterns merged and de-duplicated. " +
  "read takes up to 20 ids and returns tags, state/into/reason, edges, source seq range, last 5 memory_ops. " +
  `Limits: limit 1–${RECALL_MAX_LIMIT} (default ${RECALL_DEFAULT_LIMIT}), context 0–${RECALL_MAX_CONTEXT} (default ${RECALL_DEFAULT_CONTEXT}), patterns ≤${RECALL_GREP_MAX_PATTERNS}, ids ≤${RECALL_READ_MAX_IDS}; extremes rejected, never clamped.`

export const RECALL_TOOL_PARAMETERS: JsonSchema = schema(
  {
    mode: { type: "string", enum: [...RECALL_MODES], description: "Optional; inferred: ids→read, pattern/patterns→grep, else ls." },
    kind: { type: "string", enum: [...MEMORY_KINDS], description: "Kind filter." },
    state: { type: "string", description: `raw+live by default; or ${MEMORY_STATES.slice(2).join("|")}|all.` },
    limit: { type: "integer", minimum: 1, maximum: RECALL_MAX_LIMIT, description: `Default ${RECALL_DEFAULT_LIMIT}, 1–${RECALL_MAX_LIMIT}.` },
    pattern: { type: "string", description: "Grep words; implies grep." },
    patterns: { type: "array", items: { type: "string" }, maxItems: RECALL_GREP_MAX_PATTERNS, description: `1–${RECALL_GREP_MAX_PATTERNS} non-empty patterns, merged and de-duplicated; implies grep.` },
    context: { type: "integer", minimum: 0, maximum: RECALL_MAX_CONTEXT, description: `0–${RECALL_MAX_CONTEXT} side chars (default ${RECALL_DEFAULT_CONTEXT}).` },
    ids: { type: "array", items: { type: "string" }, maxItems: RECALL_READ_MAX_IDS, description: `1–${RECALL_READ_MAX_IDS} non-empty ids; implies read.` },
  },
  [],
)

export async function executeRecall(
  db: MemoryDb | undefined,
  args: Record<string, unknown>,
  opts: RecallToolOptions = {},
): Promise<ToolResult> {
  if (db === undefined || !recallDbReady(db)) return { ok: true, output: RECALL_UNAVAILABLE }
  const modeResult = recallModeArg(args)
  if (!modeResult.ok) return { ok: false, output: modeResult.error }
  const mode = modeResult.mode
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
  return { ok: true, output: runRecallRead(db, scope, args, now, hits) }
}

export function createRecallTool(opts: RecallToolOptions): ToolSpec {
  return {
    name: RECALL_TOOL_NAME,
    parallel: true,
    description: RECALL_TOOL_DESCRIPTION,
    parameters: RECALL_TOOL_PARAMETERS,
    async execute(args): Promise<ToolResult> {
      return await executeRecall(opts.db, args, opts)
    },
  }
}

function runRecallList(
  db: MemoryDb,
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
  onHits?.(kept)
  if (fit.text === "") return header
  return `${header}\n${fit.text}`
}

function parseGrepPatterns(args: Record<string, unknown>) {
  const parsed = parseStringBatch(args, { singleKey: "pattern", batchKey: "patterns", maxItems: RECALL_GREP_MAX_PATTERNS, hardMaxItems: RECALL_GREP_MAX_PATTERNS_HARD, rejectOverflow: true, prefix: "recall: ", emptyError: "recall grep needs pattern or patterns" })
  if (parsed.ok) return parsed
  return { ok: false as const, error: `${parsed.error}；请传 pattern 字符串或 patterns 非空字符串数组（最多 ${RECALL_GREP_MAX_PATTERNS} 个，如 recall({pattern:"部署"}) 或 recall({patterns:["部署","回滚"]})；也可省略 mode 自动推断 grep）` }
}

function quotedPatterns(patterns: readonly string[]): string {
  return patterns.map((pattern) => JSON.stringify(clipChars(pattern, HEADER_PATTERN_CHARS))).join(", ")
}

function runRecallGrep(
  db: MemoryDb,
  scope: RecallScope,
  options: RecallListOptions,
  args: Record<string, unknown>,
  now: Date,
  onHits?: (ids: string[]) => void,
): string {
  const parsed = parseGrepPatterns(args)
  if (!parsed.ok) return parsed.error
  if (parsed.values.length === 1) {
    return runRecallGrepSingle(db, scope, options, parsed.values[0] as string, args, now, onHits)
  }
  return runRecallGrepMulti(db, scope, options, parsed.values, args, now, onHits)
}

function runRecallGrepSingle(
  db: MemoryDb,
  scope: RecallScope,
  options: RecallListOptions,
  pattern: string,
  args: Record<string, unknown>,
  now: Date,
  onHits?: (ids: string[]) => void,
): string {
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

function runRecallGrepMulti(
  db: MemoryDb,
  scope: RecallScope,
  options: RecallListOptions,
  patterns: readonly string[],
  args: Record<string, unknown>,
  now: Date,
  onHits?: (ids: string[]) => void,
): string {
  const merged: MemoryRow[] = []
  const seen = new Set<string>()
  const termsById = new Map<string, string[]>()
  const modes = new Set<"fts" | "like">()
  const empty: string[] = []
  for (const pattern of patterns) {
    const result = recallGrep(db, { ...options, pattern })
    modes.add(result.mode)
    if (result.rows.length === 0) {
      empty.push(pattern)
      continue
    }
    const terms = ftsTerms(stripNul(pattern))
    for (const row of result.rows) {
      if (!seen.has(row.id)) {
        seen.add(row.id)
        merged.push(row)
        termsById.set(row.id, [])
      }
      const known = termsById.get(row.id) as string[]
      for (const term of terms) {
        if (!known.includes(term)) known.push(term)
      }
    }
  }
  const modeLabel = modes.size === 1 ? Array.from(modes)[0] ?? "mixed" : "mixed"
  if (merged.length === 0) {
    return `no memories match ${quotedPatterns(patterns)} · mode ${modeLabel} · states ${scope.label} · rows 0`
  }
  const context = clampRecallContext(args.context)
  const fit = fitRecall(merged.map((row) => [renderGrepRow(row, termsById.get(row.id) ?? [], context)]))
  const kept = merged.slice(0, fit.kept).map((row) => row.id)
  touchRecalled(db, kept, now)
  onHits?.(kept)
  const header = `mode ${modeLabel} · states ${scope.label} · rows ${fit.kept} for ${patterns.length} patterns`
  const lines = [header, fit.text]
  if (empty.length > 0) lines.push(`no memories match ${quotedPatterns(empty)}`)
  return lines.filter((line) => line !== "").join("\n")
}

type RecallReadBlock =
  | { kind: "memory"; entry: RecallReadEntry }
  | { kind: "pointer"; pointer: MemoryPointer }

function findRecallPointer(db: MemoryDb, id: string): MemoryPointer | undefined {
  try {
    return getMemoryPointer(db, id) ?? getMemoryPointerByLegacyId(db, id)
  } catch {
    return undefined
  }
}

function renderReadBlock(block: RecallReadBlock, now: Date): string[] {
  return block.kind === "pointer" ? renderPointerReadEntry(block.pointer, now) : renderReadEntry(block.entry, now)
}

function blockId(block: RecallReadBlock): string {
  return block.kind === "pointer" ? block.pointer.id : block.entry.row.id
}

function runRecallRead(
  db: MemoryDb,
  scope: RecallScope,
  args: Record<string, unknown>,
  now: Date,
  onHits?: (ids: string[]) => void,
): string {
  const ids = recallIds(args)
  const blocks: RecallReadBlock[] = []
  const hidden: string[] = []
  const missing: string[] = []
  const seen = new Set<string>()
  for (const id of ids.slice(0, RECALL_READ_MAX_IDS_HARD)) {
    if (seen.has(id)) continue
    const pointer = findRecallPointer(db, id)
    if (pointer !== undefined) {
      seen.add(id)
      blocks.push({ kind: "pointer", pointer })
      continue
    }
    const row = getMemory(db, id)
    if (row === undefined) {
      missing.push(id)
      continue
    }
    if (!inScope(scope, row.state)) {
      hidden.push(`${id} (${row.state})`)
      continue
    }
    seen.add(id)
    blocks.push({ kind: "memory", entry: { row, neighbors: neighborsOf(db, id), ops: readMemoryOps(db, id) } })
  }
  if (blocks.length === 0 && hidden.length === 0) return `no memories for ${ids.join(", ")}`
  const header: string[] = []
  if (hidden.length > 0) header.push(`hidden: ${hidden.join(", ")} — ask for that state to read it`)
  if (missing.length > 0) header.push(`missing: ${missing.join(", ")}`)
  const fit = fitRecall(blocks.map((block) => renderReadBlock(block, now)))
  const keptBlocks = blocks.slice(0, fit.kept)
  const kept = keptBlocks.map(blockId)
  const memoryKept = keptBlocks.flatMap((block) => (block.kind === "memory" ? [block.entry.row.id] : []))
  touchRecalled(db, memoryKept, now)
  onHits?.(kept)
  const head = header.length === 0 ? "" : `${header.join("\n")}\n`
  return `${head}${fit.text}`
}

function recallIds(args: Record<string, unknown>): string[] {
  const raw = Array.isArray(args.ids) ? args.ids : []
  return raw.filter((id): id is string => typeof id === "string" && id.trim() !== "").map((id) => id.trim())
}

function recallLimitProblem(field: string, raw: unknown, min: number, spec: LimitSpec, fallback: number, kind: LimitKind, fix: string): string | undefined {
  if (raw === undefined || raw === null) return undefined
  const parsed = integerArg(raw)
  if (typeof raw === "number" && !Number.isInteger(raw) || parsed === undefined || !Number.isInteger(parsed)) {
    return `recall: ${field} 当前 ${JSON.stringify(raw)}，必须是 ${min}–${spec.nominal} 之间的整数（got ${JSON.stringify(raw)}, range ${min}–${spec.nominal}, hard max ${spec.hard}）；请传整数（默认 ${fallback}）`
  }
  if (parsed < min) return `recall: ${field} 当前 ${parsed}，低于下限 ${min}（got ${parsed}, min ${min}）；请改成 ≥${min} 且 ≤${spec.nominal} 的整数（默认 ${fallback}）`
  if (parsed > spec.hard) return limitExceededMessage({ prefix: "recall: ", label: field, current: parsed, spec, kind, fix })
  return undefined
}

function recallArgumentError(mode: string, args: Record<string, unknown>): string | undefined {
  const limitProblem = recallLimitProblem("limit", args.limit, 1, RECALL_LIMIT_SPEC, RECALL_DEFAULT_LIMIT, "count",
    `请改成 ≤${RECALL_MAX_LIMIT} 的整数（容错上限 ${RECALL_MAX_LIMIT_HARD}；例如 limit:${RECALL_DEFAULT_LIMIT}，需要更多结果用 kind/state 缩小范围）`)
  if (limitProblem !== undefined) return limitProblem
  const contextProblem = recallLimitProblem("context", args.context, 0, RECALL_CONTEXT_LIMIT, RECALL_DEFAULT_CONTEXT, "char",
    `请把 context 降到 ≤${RECALL_MAX_CONTEXT} 字（容错上限 ${RECALL_MAX_CONTEXT_HARD} 字；例如 context:${RECALL_DEFAULT_CONTEXT}）`)
  if (contextProblem !== undefined) return contextProblem
  if (mode === "grep") {
    const parsed = parseGrepPatterns(args)
    if (!parsed.ok) return parsed.error
  }
  if (mode !== "read") return undefined
  const rawIds = args.ids
  if (rawIds !== undefined && !Array.isArray(rawIds)) {
    return `recall read: ids 必须是字符串数组（提示上限 ${RECALL_READ_MAX_IDS} 个 id，容错上限 ${RECALL_READ_MAX_IDS_HARD} 个；示例 ["mem-xxx"]）`
  }
  if (Array.isArray(rawIds)) {
    for (let index = 0; index < rawIds.length; index += 1) {
      const entry = rawIds[index]
      if (typeof entry !== "string" || entry.trim() === "") {
        return `recall read: ids[${index}]（第 ${index + 1} 项）必须是非空字符串；请传 memory id（如 "mem-xxx"）`
      }
    }
  }
  const ids = recallIds(args)
  if (ids.length === 0) return `recall read needs ids（1–${RECALL_READ_MAX_IDS} 个 memory id；示例 recall({ids:["mem-xxx"]})，也可省略 mode 自动推断 read）`
  if (ids.length > RECALL_READ_MAX_IDS_HARD) {
    return limitExceededMessage({ prefix: "recall read: ", label: "ids", current: ids.length, spec: RECALL_READ_IDS_LIMIT, kind: "count",
      fix: `请保留最关键的前 ${RECALL_READ_MAX_IDS} 个 id（容错上限 ${RECALL_READ_MAX_IDS_HARD} 个；如 ["mem-xxx","mem-yyy"]），或分两次调用 recall read` })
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
