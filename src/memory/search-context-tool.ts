import { countLimit } from "../shared/limits.ts"
import { oneLine } from "../shared/strings.ts"
import { formatBatchSummary, parseStringBatch } from "../shared/tool-batch.ts"
type JsonSchema = Record<string, unknown>

interface ToolResult { ok: boolean; output: string }

interface ToolSpec {
  name: string
  description: string
  parameters: JsonSchema
  parallel?: boolean
  execute(args: Record<string, unknown>, ctx?: unknown): Promise<ToolResult>
}

import { clipChars, errorMessage, normaliseEventTypes } from "./events.ts"
import { integerArg, searchBeforeProblem, searchLimitProblem, searchOffsetProblem, searchSeqProblem } from "./args.ts"
import { DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT, type MemoryHit, type MemoryIndex } from "./index.ts"
import { searchWithArchives } from "./events-archive-store.ts"
import { MAX_SEARCH_CHARS, MAX_SEARCH_QUERIES } from "../settings/defaults.ts"
import { OFFSET_SEARCH_NOTE, SEQ_SEARCH_NOTE, seqWindow } from "./event-page.ts"
import { getIntSetting } from "../settings/settings.ts"

const MEMORY_TOOL = { searchContext: "search_context" } as const

export function formatEventTime(ts: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/.exec(ts)
  return match === null ? ts : `${match[1]} ${match[2]}`
}

export function eventKind(type: string): string {
  if (type === "user_message") return "user"
  if (type === "assistant_message") return "assistant"
  return type
}

function renderHit(hit: MemoryHit): string {
  const body = oneLine(hit.body)
  return `[${formatEventTime(hit.ts)} seq ${hit.seq} ${eventKind(hit.type)}] ${body}`
}

function pagingHint(oldestSeq: number): string {
  return `(older: search_context with before=${oldestSeq})`
}

export const SEARCH_CONTEXT_TOOL_NAME = "search_context"

interface SearchContextOptions {
  index?: MemoryIndex
  unavailableReason?: string

  defaultLimit?: number

  archives?: boolean
}

function schema(properties: Record<string, unknown>, required: string[] = []): JsonSchema {
  return { type: "object", properties, required, additionalProperties: false }
}

function offsetArg(value: unknown): number | undefined {
  if (value === undefined) return 0
  const parsed =
    typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : undefined
  return parsed !== undefined && Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined
}

function requestedQueries(args: Record<string, unknown>) {
  const nominal = Math.max(1, Math.floor(getIntSetting("maxSearchQueries")))
  const parsed = parseStringBatch(args, {
    singleKey: "query",
    batchKey: "queries",
    maxItems: nominal,
    hardMaxItems: countLimit(nominal).hard,
    rejectOverflow: true,
    allowEmpty: true,
    prefix: "search_context: ",
  })
  if (!parsed.ok) return { ok: false as const, error: parsed.error }
  return { ok: true as const, queries: parsed.values }
}

function verbatimHit(hit: MemoryHit): string {
  return `[${formatEventTime(hit.ts)} seq ${hit.seq} ${eventKind(hit.type)}] ${hit.body}`
}

function quoted(queries: string[]): string {
  return queries.map((query) => `"${query}"`).join(", ")
}

interface CollectedEntries {
  entries: Array<{ line: string }>
  empty: string[]
  cursor?: number
}

interface SearchFilters {
  types?: readonly string[]
  since?: number
  until?: number
  sort?: "relevant" | "recent"
  snippetChars?: number
}

const SEARCH_TYPE_VALUES = [
  "user", "assistant", "tool", "tool_call", "tool_result", "system", "worker",
  "memory", "memory_write", "compaction", "focus_notice", "error", "queued_message", "session_created",
] as const

function parseSearchFilters(args: Record<string, unknown>): { filters: SearchFilters } | { error: string } {
  const rawTypes: unknown[] = []
  if (args.types !== undefined) {
    if (!Array.isArray(args.types) || args.types.some((item) => typeof item !== "string")) {
      return { error: "search_context: types must be an array of strings (如 [\"user\",\"tool_result\"])；请传事件类型或角色数组" }
    }
    rawTypes.push(...args.types)
  }
  if (args.type !== undefined) {
    if (typeof args.type !== "string") return { error: "search_context: type must be a string (如 user/assistant/tool_result/error)；请传一个事件类型" }
    rawTypes.push(args.type)
  }
  if (args.role !== undefined) {
    if (typeof args.role !== "string") return { error: "search_context: role must be a string (user|assistant|tool|system|worker)；请传一个角色" }
    rawTypes.push(args.role)
  }
  const cleaned = normaliseEventTypes(rawTypes as string[])
  const invalid = (cleaned ?? []).filter((value) => !(SEARCH_TYPE_VALUES as readonly string[]).includes(value))
  if (invalid.length > 0) {
    return { error: `search_context: unknown type/role ${JSON.stringify(invalid)}（有效值: ${SEARCH_TYPE_VALUES.join(", ")}）；请改用有效类型或省略过滤` }
  }
  const since = parseSearchTime(args.since, "since", false)
  if (since !== undefined && typeof since === "object") return { error: since.error }
  const until = parseSearchTime(args.until, "until", true)
  if (until !== undefined && typeof until === "object") return { error: until.error }
  let sort: "relevant" | "recent" | undefined
  if (args.sort !== undefined) {
    if (args.sort !== "relevant" && args.sort !== "recent") {
      return { error: `search_context: sort must be relevant or recent (got ${JSON.stringify(args.sort)})；请传 \"recent\" 或 \"relevant\"` }
    }
    sort = args.sort
  }
  let snippetChars: number | undefined
  if (args.snippetChars !== undefined) {
    const parsed = typeof args.snippetChars === "number" ? args.snippetChars : typeof args.snippetChars === "string" && /^\d+$/.test(args.snippetChars) ? Number(args.snippetChars) : NaN
    if (!Number.isInteger(parsed) || parsed < 50 || parsed > 2_000) {
      return { error: `search_context: snippetChars must be an integer between 50 and 2000 (got ${JSON.stringify(args.snippetChars)})；请传如 400` }
    }
    snippetChars = parsed
  }
  return {
    filters: {
      ...(cleaned === undefined ? {} : { types: cleaned }),
      ...(since === undefined ? {} : { since: since as number }),
      ...(until === undefined ? {} : { until: until as number }),
      ...(sort === undefined ? {} : { sort }),
      ...(snippetChars === undefined ? {} : { snippetChars }),
    },
  }
}

function parseSearchTime(raw: unknown, label: string, endOfDay: boolean): number | undefined | { error: string } {
  if (raw === undefined) return undefined
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return { error: `search_context: ${label} must be a valid date/time (got ${JSON.stringify(raw)})；请传 ISO 时间或毫秒时间戳` }
    return Math.trunc(raw)
  }
  if (typeof raw !== "string" || raw.trim() === "") {
    return { error: `search_context: ${label} must be an ISO date/time string or millisecond timestamp (got ${JSON.stringify(raw)})；请传如 2026-12-01、2026-12-01T10:00:00Z 或毫秒时间戳 1767225600000` }
  }
  const text = raw.trim()
  if (/^-?\d+$/.test(text)) return Math.trunc(Number(text))
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(text) ? Date.parse(`${text}T00:00:00.000Z`) : Date.parse(text)
  if (!Number.isFinite(parsed)) return { error: `search_context: ${label} could not parse ${JSON.stringify(raw)}；请传如 2026-12-01 或 2026-12-01T10:00:00Z` }
  return /^\d{4}-\d{2}-\d{2}$/.test(text) && endOfDay ? parsed + 86_399_999 : parsed
}

function collectEntries(
  index: MemoryIndex,
  queries: string[],
  limit: number,
  before: number | undefined,
  fetched: { seq: number; line: string } | undefined,
  archives: boolean = true,
  filters: SearchFilters = {},
  resultOffset: number = 0,
): CollectedEntries {
  const seen = new Set<string>()
  const seenSeqs = new Set<number>()
  const entries: Array<{ line: string }> = []
  if (fetched !== undefined) {
    seen.add(fetched.line)
    seenSeqs.add(fetched.seq)
    entries.push({ line: fetched.line })
  }
  const empty: string[] = []
  let cursor: number | undefined
  const fetchLimit = Math.min(limit + resultOffset, MAX_SEARCH_LIMIT)
  for (const query of queries) {
    const searchOptions = { limit: fetchLimit, ...(before !== undefined && before >= 0 ? { beforeSeq: before } : {}), ...filters }
    const hits = archives ? searchWithArchives(index, query, searchOptions) : index.search(query, searchOptions)
    if (hits.length === 0) {
      empty.push(query)
      continue
    }
    for (const hit of hits) {
      if (seenSeqs.has(hit.seq)) continue
      const line = renderHit(hit)
      if (seen.has(line)) continue
      seen.add(line)
      seenSeqs.add(hit.seq)
      entries.push({ line })
    }
    if (hits.length >= fetchLimit) {
      const smallest = Math.min(...hits.map((hit) => hit.seq))
      cursor = cursor === undefined ? smallest : Math.min(cursor, smallest)
    }
  }
  const skipped = fetched === undefined && resultOffset > 0 ? entries.splice(0, resultOffset) : []
  const shifted = skipped.length === resultOffset ? entries : entries.slice(Math.max(0, resultOffset - (fetched === undefined ? 0 : 1)))
  return { entries: shifted, empty, ...(cursor !== undefined ? { cursor } : {}) }
}

function capLines(entries: Array<{ line: string }>, searchChars: number): string[] {
  const capped: string[] = []
  let used = 0
  for (const entry of entries) {
    if (capped.length >= MAX_SEARCH_LINES) break
    if (used + entry.line.length > searchChars && capped.length > 0) break
    capped.push(entry.line.slice(0, searchChars))
    used += entry.line.length + 1
  }
  return capped
}

export function searchContextDescription(defaultLimit: number): string {
  return (
    "Default way to recall anything from the past — every user message, reply, tool call/result, error, memory_write, " +
    "compaction and focus notice — by full-text/substring search. Use it first for past decisions, preferences, lessons, " +
    "focus details or failure conclusions; cite hits by seq. Each hit is one line: [timestamp seq N kind] snippet. " +
    `queries runs 1–${MAX_SEARCH_QUERIES} non-empty searches in one call (merged and de-duplicated; prefer queries over repeated calls; more rejected with a fix hint). ` +
    `limit is 1–${MAX_SEARCH_LIMIT} (default ${defaultLimit}); before/seq/offset are non-negative integers. ` +
    "Optional filters: type/types/role (user, assistant, tool, tool_call, tool_result, error, memory_write, compaction, focus_notice), " +
    "since/until (ISO date/time or ms), sort=recent|relevant, snippetChars 50–2000. " +
    `Page older results with before=<the smallest seq returned>. Output is capped at ${MAX_SEARCH_CHARS} chars so narrow the query or page with before.`
  )
}

export function searchContextParameters(defaultLimit: number): Record<string, unknown> {
  return schema(
    {
      query: {
        type: "string",
        description: "Text to look for; non-empty string. Three or more characters uses a full-text index; shorter queries are substring scans.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: MAX_SEARCH_LIMIT,
        description: `How many hits to return. Default ${defaultLimit}, range 1–${MAX_SEARCH_LIMIT}; out-of-range rejected with a fix hint.`,
      },
      before: {
        type: "integer",
        minimum: 0,
        description: "Paging token from a previous call: non-negative integer seq; only hits older than this seq are returned (invalid values rejected).",
      },
      seq: { type: "integer", minimum: 0, description: `${SEQ_SEARCH_NOTE} Non-negative integer; invalid values rejected.` },
      offset: { type: "integer", minimum: 0, description: `${OFFSET_SEARCH_NOTE} Non-negative integer; invalid values rejected.` },
      queries: {
        type: "array",
        items: { type: "string" },
        maxItems: MAX_SEARCH_QUERIES,
        description: `Several searches in one call: 1–${MAX_SEARCH_QUERIES} non-empty query strings, merged and de-duplicated; more rejected with a fix hint (not skipped). Prefer this over calling search_context repeatedly.`,
      },
      type: { type: "string", description: "Optional event type filter, e.g. user, assistant, tool_call, tool_result, error, memory_write, compaction, focus_notice." },
      types: { type: "array", items: { type: "string" }, description: "Optional list of event types/roles to include (OR)." },
      role: { type: "string", description: "Optional role filter: user, assistant, tool, system, worker, memory or error." },
      since: { type: "string", description: "Optional lower time bound: ISO date/time (YYYY-MM-DD or ISO 8601) or millisecond epoch timestamp string (e.g. \"1767225600000\")." },
      until: { type: "string", description: "Optional upper time bound: ISO date/time (date-only includes that whole UTC day) or millisecond epoch timestamp string (e.g. \"1767312000000\")." },
      sort: { type: "string", enum: ["relevant", "recent"], description: "Result order: relevant (default full-text rank) or recent (newest first)." },
      snippetChars: { type: "integer", minimum: 50, maximum: 2000, description: "Snippet window size per hit, 50–2000 chars (default 400)." },
    },
    [],
  )
}

export const SEARCH_CONTEXT_TOOL_DESCRIPTION = searchContextDescription(DEFAULT_SEARCH_LIMIT)

export const SEARCH_CONTEXT_TOOL_PARAMETERS = searchContextParameters(DEFAULT_SEARCH_LIMIT)

export function createSearchContextTool(opts: SearchContextOptions): ToolSpec {
  const defaultLimit = Math.max(1, Math.min(opts.defaultLimit ?? DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT))
  return {
    name: SEARCH_CONTEXT_TOOL_NAME,
    parallel: true,
    description: searchContextDescription(defaultLimit),
    parameters: searchContextParameters(defaultLimit) as JsonSchema,
    execute: (args) => executeSearchContext(opts, defaultLimit, args),
  }
}

async function executeSearchContext(
  opts: SearchContextOptions,
  defaultLimit: number,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const index = opts.index
  const parsedQueries = requestedQueries(args)
  if (!parsedQueries.ok) return { ok: false, output: parsedQueries.error }
  const queries = parsedQueries.queries
  const seqProblem = searchSeqProblem(args.seq)
  if (seqProblem !== undefined) return { ok: false, output: seqProblem }
  const beforeProblem = searchBeforeProblem(args.before)
  if (beforeProblem !== undefined) return { ok: false, output: beforeProblem }
  const limitProblem = searchLimitProblem(args.limit, MAX_SEARCH_LIMIT, defaultLimit)
  if (limitProblem !== undefined) return { ok: false, output: limitProblem }
  const wantedSeq = integerArg(args.seq)
  if (queries.length === 0 && (wantedSeq === undefined || wantedSeq < 0)) {
    return { ok: true, output: "search_context needs a non-empty query or a seq" }
  }
  const offsetProblem = searchOffsetProblem(args.offset)
  if (offsetProblem !== undefined) return { ok: false, output: offsetProblem }
  const offset = offsetArg(args.offset) ?? 0
  const parsedFilters = parseSearchFilters(args)
  if ("error" in parsedFilters) return { ok: false, output: parsedFilters.error }
  if (index === undefined || !index.available) {
    const reason = index?.error ?? opts.unavailableReason ?? "the memory index is not open"
    return { ok: true, output: `search_context is unavailable: ${reason}` }
  }
  index.importEvents()
  const fetched = wantedSeq === undefined || wantedSeq < 0 ? undefined : index.eventAt(wantedSeq)
  const fetchedLine = fetched === undefined ? undefined : verbatimHit(fetched)
  if (queries.length === 0) {
    if (fetchedLine === undefined) return { ok: true, output: `no event at seq ${String(wantedSeq)}` }
    return { ok: true, output: seqWindow(fetchedLine, Number(wantedSeq), offset, getIntSetting("maxSearchChars")) }
  }
  const limit = requestedLimit(args, defaultLimit)
  const collected = collectEntries(
    index,
    queries,
    limit,
    integerArg(args.before),
    fetched === undefined || fetchedLine === undefined ? undefined : { seq: fetched.seq, line: fetchedLine },
    opts.archives !== false,
    parsedFilters.filters,
    offset,
  )
  if (collected.entries.length === 0) {
    const none = [`no matches for ${quoted(collected.empty)}`, ...archiveNote(opts.archives)].join("\n")
    return { ok: true, output: none }
  }
  const capped = capLines(collected.entries, getIntSetting("maxSearchChars"))
  if (collected.cursor !== undefined) capped.push(pagingHint(collected.cursor))
  if (collected.empty.length > 0) capped.push(`no matches for ${quoted(collected.empty)}`)
  if (collected.entries.length > capped.length) capped.push("(more hits withheld — narrow the query or page with before=)")
  capped.push(...archiveNote(opts.archives))
  return { ok: true, output: capped.join("\n") }
}

const MAX_SEARCH_LINES = 40

const ARCHIVE_SKIPPED_NOTE = "archives are not searched in this pass"

function requestedLimit(args: Record<string, unknown>, defaultLimit: number): number {
  const requested = integerArg(args.limit)
  return requested === undefined ? defaultLimit : Math.max(1, Math.min(requested, MAX_SEARCH_LIMIT))
}

function archiveNote(archives: boolean | undefined): string[] {
  return archives === false ? [`(${ARCHIVE_SKIPPED_NOTE})`] : []
}

export { MAX_SEARCH_CHARS, MAX_SEARCH_QUERIES, MAX_SEARCH_QUERIES_HARD } from "../settings/defaults.ts"
