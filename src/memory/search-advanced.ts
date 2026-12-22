import { timed } from "../shared/slow-op.ts"
import { asInteger, asNumber, asString } from "./values.ts"
import { isRecord } from "../shared/strings.ts"
import { eventMatchesTypes, eventTimeInRange, normaliseEventTypes } from "./events.ts"
import {
  TRIGRAM_MIN_CHARS,
  chunkRowid,
  codePointLength,
  eventBody,
  ftsTerms,
  quoteFtsTerm,
  rowidSeq,
  snippet,
} from "./index-text.ts"
import {
  listEventChunkRowsForSeqs,
  listEventRowsForSeqs,
  listLatestEventRows,
  searchEventFtsRows,
  type EventsDb,
  type EventRowData,
} from "./store-events.ts"

interface Hit { seq: number; ts: string; type: string; body: string; score: number }

export interface AdvancedSearchInput {
  limit?: number
  beforeSeq?: number
  types?: readonly string[]
  since?: number
  until?: number
  offset?: number
  sort?: "relevant" | "recent"
  snippetChars?: number
}

export interface SearchSpec {
  limit: number
  beforeSeq: number | undefined
  types: readonly string[] | undefined
  since: number | undefined
  until: number | undefined
  offset: number
  sort: "relevant" | "recent"
  snippetChars: number | undefined
  advanced: boolean
}

const ADVANCED_DEFAULT_LIMIT = 8

const ADVANCED_MAX_LIMIT = 20

const ADVANCED_SUBSTRING_CHUNK = 500

const ADVANCED_SUBSTRING_MAX_SCAN = 50_000

const MAX_ADVANCED_SCAN = 50_000

export function normaliseSearchOptions(opts: AdvancedSearchInput, limit: number, beforeSeq: number | undefined): SearchSpec {
  const types = normaliseEventTypes(opts.types)
  const since = normaliseMs(opts.since)
  const until = normaliseMs(opts.until)
  const rawOffset = asInteger(opts.offset)
  const offset = rawOffset !== undefined && rawOffset > 0 ? rawOffset : 0
  const sort = opts.sort === "recent" ? "recent" : "relevant"
  const rawSnippet = asInteger(opts.snippetChars)
  const snippetChars = rawSnippet !== undefined && rawSnippet > 0 ? rawSnippet : undefined
  const advanced =
    types !== undefined ||
    since !== undefined ||
    until !== undefined ||
    offset > 0 ||
    sort === "recent" ||
    snippetChars !== undefined
  return { limit, beforeSeq, types, since, until, offset, sort, snippetChars, advanced }
}

export function clampAdvancedLimit(value: unknown): number {
  const parsed = asInteger(value)
  if (parsed === undefined) return ADVANCED_DEFAULT_LIMIT
  return Math.max(1, Math.min(parsed, ADVANCED_MAX_LIMIT))
}

function normaliseMs(value: unknown): number | undefined {
  const parsed = asNumber(value)
  return parsed === undefined ? undefined : Math.trunc(parsed)
}

function parseJson(text: string | undefined): unknown {
  if (text === undefined) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function matchesRowFilter(spec: SearchSpec, type: string, ts: string, data: unknown): boolean {
  if (!eventTimeInRange(ts, spec.since, spec.until)) return false
  return eventMatchesTypes(type, data, spec.types)
}

function compareRecentHits(left: Hit, right: Hit): number {
  const leftAt = Date.parse(left.ts)
  const rightAt = Date.parse(right.ts)
  const leftValid = Number.isFinite(leftAt)
  const rightValid = Number.isFinite(rightAt)
  if (leftValid && rightValid && leftAt !== rightAt) return rightAt - leftAt
  if (leftValid !== rightValid) return leftValid ? -1 : 1
  return right.seq - left.seq
}

function rankRows(rows: Array<{ seq: number; chunk: number; score: number }>): Array<{ seq: number; chunk: number; score: number }> {
  const best = new Map<number, { seq: number; chunk: number; score: number }>()
  for (const row of rows) {
    const seen = best.get(row.seq)
    if (seen === undefined || row.score < seen.score) best.set(row.seq, row)
  }
  return [...best.values()].sort((a, b) => a.score - b.score || b.seq - a.seq)
}

function runFts(
  db: EventsDb,
  match: string,
  limit: number,
  before: number | undefined,
): Array<{ seq: number; chunk: number; score: number }> {
  const rows = timed("recall.select", () =>
    searchEventFtsRows(db, match, limit, before === undefined ? undefined : chunkRowid(before, 0)),
  )
  const hits: Array<{ seq: number; chunk: number; score: number }> = []
  for (const row of rows) {
    const rid = asInteger(row.rid)
    if (rid === undefined) continue
    const { seq, chunk } = rowidSeq(rid)
    hits.push({ seq, chunk, score: asNumber(row.score) ?? 0 })
  }
  return hits
}

function hydrateFiltered(
  db: EventsDb,
  ranked: Array<{ seq: number; chunk: number; score: number }>,
  query: string,
  shortTerms: readonly string[],
  spec: SearchSpec,
): Hit[] {
  if (ranked.length === 0) return []
  const seqs = [...new Set(ranked.map((row) => row.seq))]
  const chunkRows = timed("recall.hydrate", () => listEventChunkRowsForSeqs(db, seqs) as unknown[])
  const bodies = new Map<string, string>()
  for (const raw of chunkRows) {
    const row = isRecord(raw) ? raw : {}
    const seq = asInteger(row.seq)
    const chunk = asInteger(row.chunk)
    const body = asString(row.body)
    if (seq === undefined || chunk === undefined || body === undefined) continue
    bodies.set(`${seq}:${chunk}`, body)
  }
  const eventRows = timed("recall.hydrate", () => listEventRowsForSeqs(db, seqs) as unknown[])
  const events = new Map<number, EventRowData>()
  for (const raw of eventRows) {
    const row = isRecord(raw) ? raw : {}
    const seq = asInteger(row.seq)
    if (seq !== undefined) events.set(seq, row as EventRowData)
  }
  const hits: Hit[] = []
  for (const { seq, chunk, score } of ranked) {
    const row = events.get(seq)
    if (row === undefined) continue
    const type = asString(row.type) ?? ""
    const ts = asString(row.ts) ?? ""
    const data = parseJson(asString(row.data))
    if (!matchesRowFilter(spec, type, ts, data)) continue
    const body = bodies.get(`${seq}:${chunk}`) ?? eventBody(type, data) ?? undefined
    if (body === undefined) continue
    hits.push({ seq, ts, type, body: snippetFor(body, query, spec), score })
  }
  if (shortTerms.length === 0) return hits
  const matched = hits.filter((hit) => shortTerms.every((term) => hit.body.toLowerCase().includes(term)))
  return matched.length > 0 ? matched : hits
}

function snippetFor(body: string, query: string, spec: SearchSpec): string {
  return spec.snippetChars === undefined ? snippet(body, query) : snippet(body, query, { limit: spec.snippetChars })
}

export function searchFtsAdvanced(db: EventsDb, query: string, spec: SearchSpec): Hit[] {
  const terms = ftsTerms(query)
  if (terms.length === 0) return []
  const longTerms = terms.filter((term) => codePointLength(term) >= TRIGRAM_MIN_CHARS)
  const shortTerms = terms.filter((term) => codePointLength(term) < TRIGRAM_MIN_CHARS).map((term) => term.toLowerCase())
  if (longTerms.length === 0) return searchSubstringAdvanced(db, query, spec)
  const phrases = longTerms.map(quoteFtsTerm)
  const target = spec.limit + spec.offset
  const collectAll = spec.sort === "recent"
  let budget = Math.min(Math.max(target * 8, 50), 200)
  let hits: Hit[] = []
  for (;;) {
    const conjunctive = runFts(db, phrases.join(" "), budget, spec.beforeSeq)
    let exhausted = conjunctive.length < budget
    let ranked = rankRows(conjunctive)
    let filtered = hydrateFiltered(db, ranked, query, shortTerms, spec)
    if (!collectAll && filtered.length >= target) return finishHits(filtered, spec)
    if (phrases.length > 1 && filtered.length < target) {
      const disjunctive = runFts(db, phrases.join(" OR "), budget, spec.beforeSeq)
      exhausted = exhausted && disjunctive.length < budget
      ranked = rankRows([...conjunctive, ...disjunctive])
      filtered = hydrateFiltered(db, ranked, query, shortTerms, spec)
    }
    hits = filtered
    if (exhausted || budget >= MAX_ADVANCED_SCAN) break
    if (collectAll) {
      budget = Math.min(budget * 4, MAX_ADVANCED_SCAN)
      continue
    }
    if (hits.length >= target) break
    budget = Math.min(budget * 4, MAX_ADVANCED_SCAN)
  }
  return finishHits(hits, spec)
}

export function searchSubstringAdvanced(db: EventsDb, query: string, spec: SearchSpec): Hit[] {
  const needle = query.toLowerCase()
  const terms = ftsTerms(query).map((term) => term.toLowerCase())
  const hits: Hit[] = []
  let cursor = spec.beforeSeq
  let scanned = 0
  const target = spec.limit + spec.offset
  const collectAll = spec.sort === "recent"
  const needed = collectAll ? MAX_ADVANCED_SCAN : target
  for (;;) {
    const rows = timed("recall.scan", () => listLatestEventRows(db, cursor, ADVANCED_SUBSTRING_CHUNK))
    if (rows.length === 0) break
    for (const row of rows) {
      scanned += 1
      const seq = asInteger(row.seq)
      if (seq === undefined) continue
      cursor = seq
      const type = asString(row.type) ?? ""
      const ts = asString(row.ts) ?? ""
      const data = parseJson(asString(row.data))
      if (!matchesRowFilter(spec, type, ts, data)) continue
      const body = eventBody(type, data)
      if (body === undefined) continue
      const lowered = body.toLowerCase()
      const matched = lowered.includes(needle) || (terms.length > 1 && terms.every((term) => lowered.includes(term)))
      if (!matched) continue
      hits.push({ seq, ts, type, body: snippetFor(body, query, spec), score: 0 })
      if (!collectAll && hits.length >= target) return finishHits(hits, spec)
    }
    if (scanned >= ADVANCED_SUBSTRING_MAX_SCAN || hits.length >= needed) break
  }
  return finishHits(hits, spec)
}

function finishHits(hits: Hit[], spec: SearchSpec): Hit[] {
  const ordered = spec.sort === "recent" ? [...hits].sort(compareRecentHits) : hits
  return ordered.slice(spec.offset, spec.offset + spec.limit)
}
