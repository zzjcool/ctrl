import { clipChars } from "../shared/strings.ts"
import { focusNoticeBody } from "../kernel/events/notice.ts"
import { isRecord } from "./events.ts"

export const INDEX_BODY_LIMIT = 2_000

export const INDEX_BODY_TOTAL = 40_000

export const INDEX_CHUNK_OVERLAP = 200

const CHUNK_STRIDE = 1_024

const MAX_FTS_TERMS = 16

export const SNIPPET_LIMIT = 400
export const SNIPPET_LEAD = 120

export const TRIGRAM_MIN_CHARS = 3

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? ""
  } catch {
    return String(value)
  }
}

export function eventBody(type: string, data: unknown): string | undefined {
  const record = isRecord(data) ? data : {}
  const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined)

  let body: string | undefined
  switch (type) {
    case "user_message":
      body = text(record.text)
      break
    case "assistant_message": {
      const content = text(record.text)
      const thinking = text(record.thinking)
      if (thinking === undefined || thinking === "") body = content
      else if (content === undefined || content === "") body = thinking
      else body = `${content}\n${thinking}`
      break
    }
    case "tool_call": {
      const name = text(record.name) ?? ""
      const args = record.args === undefined ? "" : safeJson(record.args)
      body = `${name} ${args}`.trim()
      break
    }
    case "tool_result":
      body = text(record.output)
      break
    case "error":
      body = text(record.message)
      break
    case "memory_write":

      body = text(record.text)
      break
    case "compaction":

      body = text(record.summary)
      break
    case "focus_notice":
      body = focusNoticeBody(record)
      break
    default:
      body = undefined
  }
  if (body === undefined) return undefined
  const clipped = clipChars(body, INDEX_BODY_TOTAL).trim()
  return clipped === "" ? undefined : clipped
}

export function eventChunks(body: string): string[] {
  const points = Array.from(body)
  if (points.length <= INDEX_BODY_LIMIT) return [body]
  const chunks: string[] = []
  const step = Math.max(1, INDEX_BODY_LIMIT - INDEX_CHUNK_OVERLAP)
  for (let start = 0; start < points.length; start += step) {
    chunks.push(points.slice(start, start + INDEX_BODY_LIMIT).join(""))
    if (start + INDEX_BODY_LIMIT >= points.length) break
  }
  return chunks.length === 0 ? [body] : chunks
}

export function ftsTerms(query: string): string[] {
  const terms: string[] = []
  for (const part of query.split(/[\s,;，。；、:：!?！？"'“”‘’()（）[\]【】{}]+/u)) {
    const term = part.trim()
    if (term === "" || terms.includes(term)) continue
    terms.push(term)
    if (terms.length >= MAX_FTS_TERMS) break
  }
  return terms
}

export function quoteFtsTerm(term: string): string {
  return `"${term.replace(/\0/g, "").replace(/"/g, '""')}"`
}

export function chunkRowid(seq: number, chunk: number): number {
  return seq * CHUNK_STRIDE + chunk
}

export function rowidSeq(rowid: number): { seq: number; chunk: number } {
  const chunk = rowid % CHUNK_STRIDE
  return { seq: (rowid - chunk) / CHUNK_STRIDE, chunk }
}

export function snippet(body: string, query: string, opts: { limit?: number; lead?: number } = {}): string {
  const limit = Math.max(1, Math.floor(opts.limit ?? SNIPPET_LIMIT))
  const lead = Math.max(0, Math.floor(opts.lead ?? SNIPPET_LEAD))
  const points = Array.from(body)
  if (points.length <= limit) return body

  const needle = query.trim()
  let at = -1
  if (needle !== "") {
    for (const candidate of [needle, ...needle.split(/\s+/).filter((word) => word !== "")]) {
      const index = body.toLowerCase().indexOf(candidate.toLowerCase())
      if (index >= 0) {
        at = Array.from(body.slice(0, index)).length
        break
      }
    }
  }

  const from = at < 0 ? 0 : Math.max(0, Math.min(at - lead, points.length - limit))
  const to = Math.min(points.length, from + limit)
  const head = from > 0 ? "…" : ""
  const tail = to < points.length ? "…" : ""

  const room = Math.max(0, limit - head.length - tail.length)
  const slice = points.slice(from, Math.min(to, from + room)).join("")
  return `${head}${slice}${tail}`
}

export function codePointLength(text: string): number {
  return Array.from(text).length
}
