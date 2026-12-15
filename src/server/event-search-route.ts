import type { ServerResponse } from "node:http"
import { MAX_SEARCH_LIMIT, type MemoryHit, type SearchOptions } from "../memory/index.ts"
import { HttpError, sendJson } from "./http.ts"
import { methodNotAllowed } from "./route-shared.ts"
import type { AppContext } from "./route-shared.ts"

export const DEFAULT_EVENT_SEARCH_LIMIT = 20

export const MAX_EVENT_SEARCH_LIMIT = MAX_SEARCH_LIMIT

export const MAX_EVENT_SEARCH_QUERY_CHARS = 200

export const EVENT_SEARCH_SNIPPET_CHARS = 280

export interface EventSearchHit {
  seq: number
  ts: string
  type: string
  snippet: string
  score: number
}

export function handleEventSearchRoute(
  response: ServerResponse,
  ctx: AppContext,
  url: URL,
  method: string,
): void {
  if (method !== "GET") {
    methodNotAllowed(response, method, ["GET"])
    return
  }
  const query = searchQuery(url)
  const limit = searchLimit(url)
  const before = searchBefore(url)
  const probeExtra = limit < MAX_SEARCH_LIMIT
  const options: SearchOptions = {
    limit: probeExtra ? limit + 1 : limit,
    ...(before === undefined ? {} : { beforeSeq: before }),
  }
  const raw = ctx.memory.search(query, options)
  const hits = raw.slice(0, limit).map(formatHit)
  const oldestSeq = hits.length > 0 ? Math.min(...hits.map((hit) => hit.seq)) : undefined
  const hasMore = hasOlderHits(ctx, query, raw, limit, oldestSeq, probeExtra)
  const nextBefore = hasMore && oldestSeq !== undefined ? oldestSeq : null
  sendJson(response, 200, { query, hits, hasMore, nextBefore })
}

function hasOlderHits(
  ctx: AppContext,
  query: string,
  raw: readonly MemoryHit[],
  limit: number,
  oldestSeq: number | undefined,
  probeExtra: boolean,
): boolean {
  if (oldestSeq === undefined || oldestSeq <= 0) return false
  if (probeExtra) {
    if (raw.length <= limit) return false
    if (raw.some((hit) => hit.seq < oldestSeq)) return true
  } else if (raw.length < limit) {
    return false
  }
  return ctx.memory.search(query, { limit: 1, beforeSeq: oldestSeq }).length > 0
}

function searchQuery(url: URL): string {
  const query = (url.searchParams.get("q") ?? "").trim()
  if (query === "") {
    throw new HttpError(400, "q must be a non-empty string")
  }
  if (Array.from(query).length > MAX_EVENT_SEARCH_QUERY_CHARS) {
    throw new HttpError(400, `q must be at most ${MAX_EVENT_SEARCH_QUERY_CHARS} characters`)
  }
  return query
}

function searchLimit(url: URL): number {
  const raw = url.searchParams.get("limit")
  if (raw === null) return DEFAULT_EVENT_SEARCH_LIMIT
  const parsed = decimalParam(raw)
  if (parsed === undefined || parsed < 1 || parsed > MAX_EVENT_SEARCH_LIMIT) {
    throw new HttpError(400, `limit must be an integer between 1 and ${MAX_EVENT_SEARCH_LIMIT}`)
  }
  return parsed
}

function searchBefore(url: URL): number | undefined {
  const raw = url.searchParams.get("before")
  if (raw === null) return undefined
  const parsed = decimalParam(raw)
  if (parsed === undefined) {
    throw new HttpError(400, "before must be a non-negative integer")
  }
  return parsed
}

function decimalParam(raw: string): number | undefined {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const parsed = Number.parseInt(trimmed, 10)
  return Number.isSafeInteger(parsed) ? parsed : undefined
}

function formatHit(hit: MemoryHit): EventSearchHit {
  return {
    seq: hit.seq,
    ts: hit.ts,
    type: hit.type,
    snippet: formatSnippet(hit.body),
    score: hit.score,
  }
}

const SNIPPET_TEXT_KEYS = ["title", "text", "message", "goal", "summary", "stageSummary", "why", "reason", "output", "content", "answer", "note"]

function unescapeBody(text: string): string {
  return text
    .replace(/\\r\\n/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\n")
    .replace(/\\t/g, " ")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\")
}

function collectReadable(value: unknown, parts: string[], depth: number): void {
  if (depth > 2 || parts.length >= 6) return
  if (typeof value === "string") {
    const text = value.trim()
    if (text !== "" && !parts.includes(text)) parts.push(text)
    return
  }
  if (Array.isArray(value)) {
    for (const entry of value.slice(0, 6)) collectReadable(entry, parts, depth + 1)
    return
  }
  if (value === null || typeof value !== "object") return
  const record = value as Record<string, unknown>
  for (const key of SNIPPET_TEXT_KEYS) {
    if (typeof record[key] === "string") collectReadable(record[key], parts, depth + 1)
  }
}

function jsonBodyText(body: string): string {
  const trimmed = body.trim()
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return ""
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return ""
  }
  const parts: string[] = []
  collectReadable(parsed, parts, 0)
  return parts.join(" ")
}

function stripMarkdown(text: string): string {
  return text
    .replace(/^ {0,3}(?:```|~~~).*$/gm, " ")
    .replace(/`+([^`]*)`+/g, "$1")
    .replace(/^ {0,3}#{1,6}\s*/gm, "")
    .replace(/^ {0,3}>\s?/gm, "")
    .replace(/^ {0,3}(?:[-*+]|\d+[.)])\s+/gm, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*\n]+)\*/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/^\s*\|?[\s:|-]+\|?\s*$/gm, " ")
    .replace(/\|/g, " ")
}

function formatSnippet(body: string): string {
  const parsed = jsonBodyText(body)
  const source = parsed === "" ? unescapeBody(body) : parsed
  const flat = stripMarkdown(source).replace(/\s+/gu, " ").trim()
  const points = Array.from(flat)
  if (points.length <= EVENT_SEARCH_SNIPPET_CHARS) return flat
  return `${points.slice(0, EVENT_SEARCH_SNIPPET_CHARS - 1).join("")}…`
}
