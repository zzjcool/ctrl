import type { DatabaseSync } from "node:sqlite"
import { charLength, isRecord } from "./events.ts"

export const MIN_QUERY_CHARS = 8

export const MAX_QUERY_CHARS = 120

export const MIN_COPIED_QUERIES = 2

export const MIN_REPEATED_MESSAGES = 2

export const SNIPPET_CHARS = 60

export const DEFAULT_EVENT_LIMIT = 500

const SENTENCE_SPLIT =
  /[\n\r\t。！？!?；;：:、，,．.…—–\-/|\\「」『』“”‘’"'`()（）[\]【】《》〈〉{}<>\s]+/u

const HAN = /\p{Script=Han}/u

export interface QuerySentence {
  text: string
  messages: number
}

export interface CorpusMemory {
  id: string
  kind: string
  text: string
}

export interface CorpusFinding {
  id: string
  kind: string
  matchedQueries: string[]
  snippet: string
}

export interface ScanOptions {
  limit?: number
  minMatches?: number
  minMessages?: number
  includeSuperseded?: boolean
}

export interface ScanResult {
  messages: number
  sentences: number
  findings: CorpusFinding[]
}

export function normalizeCorpusText(input: string): string {
  return input
    .normalize("NFKC")
    .replace(/\s+/gu, " ")
    .trim()
}

export function sentenceCandidates(message: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of message.split(SENTENCE_SPLIT)) {
    const text = normalizeCorpusText(raw)
    if (charLength(text) < MIN_QUERY_CHARS || charLength(text) > MAX_QUERY_CHARS) continue
    if (!HAN.test(text) || seen.has(text)) continue
    seen.add(text)
    out.push(text)
  }
  return out
}

export function querySentencesFromMessages(messages: readonly string[]): QuerySentence[] {
  const counts = new Map<string, number>()
  for (const message of messages) {
    for (const sentence of sentenceCandidates(message)) {
      counts.set(sentence, (counts.get(sentence) ?? 0) + 1)
    }
  }
  return [...counts.entries()]
    .map(([text, occurrences]) => ({ text, messages: occurrences }))
    .sort((a, b) => b.messages - a.messages || charLength(b.text) - charLength(a.text))
}

export function matchCopiedQueries(text: string, sentences: readonly QuerySentence[]): QuerySentence[] {
  const haystack = normalizeCorpusText(text)
  return sentences.filter((sentence) => haystack.includes(sentence.text))
}

export function detectCopiedQueries(
  memories: readonly CorpusMemory[],
  sentences: readonly QuerySentence[],
  opts: ScanOptions = {},
): CorpusFinding[] {
  const minMatches = Math.max(2, opts.minMatches ?? MIN_COPIED_QUERIES)
  const minMessages = Math.max(2, opts.minMessages ?? MIN_REPEATED_MESSAGES)
  const findings: CorpusFinding[] = []
  for (const memory of memories) {
    const matched = matchCopiedQueries(memory.text, sentences)
    if (matched.length < minMatches) continue
    const repeated = matched.some((sentence) => sentence.messages >= minMessages)
    if (!repeated) continue
    findings.push({
      id: memory.id,
      kind: memory.kind,
      matchedQueries: matched.map((sentence) => sentence.text),
      snippet: snippetAround(memory.text, matched[0].text),
    })
  }
  return findings.sort((a, b) => b.matchedQueries.length - a.matchedQueries.length || a.id.localeCompare(b.id))
}

export function snippetAround(text: string, fragment: string, width: number = SNIPPET_CHARS): string {
  const flat = normalizeCorpusText(text)
  const at = flat.indexOf(normalizeCorpusText(fragment))
  const points = Array.from(flat)
  if (at < 0) return points.slice(0, width).join("")
  const start = Math.max(0, Array.from(flat.slice(0, at)).length - 12)
  const body = points.slice(start, start + width).join("")
  return start === 0 ? body : `…${body}`
}

export function recentUserMessages(db: DatabaseSync, limit: number = DEFAULT_EVENT_LIMIT): string[] {
  const rows = db
    .prepare("SELECT data FROM events WHERE type = 'user_message' ORDER BY seq DESC LIMIT ?")
    .all(Math.max(1, Math.trunc(limit)))
  const messages: string[] = []
  for (const raw of rows) {
    const row = isRecord(raw) ? raw : {}
    const data = row.data
    if (typeof data !== "string") continue
    try {
      const parsed: unknown = JSON.parse(data)
      if (!isRecord(parsed)) continue
      const text = parsed.text
      if (typeof text === "string" && text.trim() !== "") messages.push(text)
    } catch {
      continue
    }
  }
  return messages
}

export function readCorpusMemories(db: DatabaseSync, includeSuperseded: boolean = false): CorpusMemory[] {
  const sql = includeSuperseded
    ? "SELECT id, kind, text FROM memories ORDER BY id"
    : "SELECT id, kind, text FROM memories WHERE superseded_by IS NULL ORDER BY id"
  const rows = db.prepare(sql).all()
  const out: CorpusMemory[] = []
  for (const raw of rows) {
    const row = isRecord(raw) ? raw : {}
    const id = typeof row.id === "string" ? row.id : ""
    if (id === "") continue
    out.push({
      id,
      kind: typeof row.kind === "string" ? row.kind : "fact",
      text: typeof row.text === "string" ? row.text : "",
    })
  }
  return out
}

export function scanRecallCorpus(db: DatabaseSync, opts: ScanOptions = {}): ScanResult {
  const messages = recentUserMessages(db, opts.limit)
  const sentences = querySentencesFromMessages(messages)
  const findings = detectCopiedQueries(readCorpusMemories(db, opts.includeSuperseded === true), sentences, opts)
  return { messages: messages.length, sentences: sentences.length, findings }
}
