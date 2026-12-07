import type { DatabaseSync } from "node:sqlite"
import type { DreamBatch, DreamMemoryDraft } from "./dream-json.ts"
import type { DreamSemanticMatch } from "./dream-semantic.ts"
import { writeDreamMemory, type DreamMemoryWrite } from "./dream-writes.ts"
import { addMemoryEdge } from "./edges.ts"
import { charLength, isRecord } from "./events.ts"
import {
  DEFAULT_MEMORY_KIND,
  cleanKindHint,
  keywords,
  listMemories,
  supersedeMemory,
  type MemoryRow,
} from "./memories.ts"
import { memoryTokens, numericSignature, polaritySignature, tokenSimilarity } from "./signature.ts"
import { normalizeMemoryText } from "./memory-text.ts"

export const DREAM_EXISTING_MEMORIES = 8

export const DREAM_DUPLICATE_SIMILARITY = 0.6

export const DREAM_DUPLICATE_GROWTH = 1.5

export const DREAM_DEDUPE_MIN_TOKENS = 3

const DREAM_DEDUPE_ACTIVE_SQL = "SELECT id, kind, text, pinned FROM memories WHERE superseded_by IS NULL"

export interface DreamDedupeEntry {
  id: string
  kind: string
  text: string
  pinned: boolean
  numbers: string
  polarity: string
  tokens: Set<string>
}

export interface DreamDedupeIndex {
  entries: DreamDedupeEntry[]
  postings: Map<string, number[]>
}

export interface DreamDedupeVerdict {
  action: "write" | "skip" | "supersede"
  score?: number
  targetId?: string
  via?: "token" | "semantic"
}

export interface DreamDedupeWrite extends DreamMemoryWrite {
  skipped: boolean
  supersededDuplicate: number
}

export interface DreamDedupeCounts {
  skippedDuplicate: number
  supersededDuplicate: number
  skippedSemantic: number
  skippedBudget: number
}

export interface DreamDedupeOptions {
  threshold?: number
  growth?: number
  gate?: (draft: DreamMemoryDraft) => boolean
  semantic?: (draft: DreamMemoryDraft) => DreamSemanticMatch | undefined
}

export interface DreamDedupe {
  plan: (draft: DreamMemoryDraft) => DreamDedupeVerdict
  write: (draft: DreamMemoryDraft, opts: { sourceSeqs: number[]; now: Date }) => DreamDedupeWrite
  recordSkip: (verdict: DreamDedupeVerdict) => void
  recordBudgetSkip: () => void
  recordSupersede: () => void
  counts: () => DreamDedupeCounts
}

export function dreamPromptMemories(db: DatabaseSync, batch: DreamBatch): MemoryRow[] {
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

export function dreamDedupeEntry(id: string, kind: string, text: string, pinned: boolean): DreamDedupeEntry {
  const tokens = memoryTokens(text)
  return {
    id,
    kind,
    text,
    pinned,
    numbers: numericSignature(text),
    polarity: polaritySignature(text),
    tokens: tokens.size >= DREAM_DEDUPE_MIN_TOKENS ? tokens : new Set<string>(),
  }
}

export function readDreamDedupeEntries(db: DatabaseSync): DreamDedupeEntry[] {
  const rows = db.prepare(DREAM_DEDUPE_ACTIVE_SQL).all() as unknown[]
  const entries: DreamDedupeEntry[] = []
  for (const raw of rows) {
    if (!isRecord(raw)) continue
    const id = typeof raw.id === "string" ? raw.id : ""
    const text = typeof raw.text === "string" ? raw.text : ""
    if (id === "" || text === "") continue
    const kind = cleanKindHint(raw.kind) ?? DEFAULT_MEMORY_KIND
    const entry = dreamDedupeEntry(id, kind, text, raw.pinned === 1 || raw.pinned === true)
    if (entry.tokens.size > 0) entries.push(entry)
  }
  return entries
}

export function dreamDedupeIndex(entries: DreamDedupeEntry[]): DreamDedupeIndex {
  const postings = new Map<string, number[]>()
  entries.forEach((entry, at) => {
    for (const token of entry.tokens) {
      const list = postings.get(token)
      if (list === undefined) postings.set(token, [at])
      else list.push(at)
    }
  })
  return { entries, postings }
}

export function addDreamDedupeEntry(index: DreamDedupeIndex, entry: DreamDedupeEntry): void {
  const at = index.entries.length
  index.entries.push(entry)
  for (const token of entry.tokens) {
    const list = index.postings.get(token)
    if (list === undefined) index.postings.set(token, [at])
    else list.push(at)
  }
}

export function dropDreamDedupeEntry(index: DreamDedupeIndex, id: string): void {
  for (const entry of index.entries) {
    if (entry.id !== id) continue
    entry.tokens = new Set<string>()
  }
}

export function planDreamDuplicate(
  index: DreamDedupeIndex,
  draft: { text: string; kind?: string },
  opts: { threshold?: number; growth?: number; semantic?: (draft: { text: string; kind?: string }) => DreamSemanticMatch | undefined } = {},
): DreamDedupeVerdict {
  const threshold = clampUnit(opts.threshold, DREAM_DUPLICATE_SIMILARITY)
  const growth = Math.max(1, opts.growth ?? DREAM_DUPLICATE_GROWTH)
  const tokens = memoryTokens(draft.text)
  if (tokens.size < DREAM_DEDUPE_MIN_TOKENS) return { action: "write" }
  const kind = cleanKindHint(draft.kind) ?? DEFAULT_MEMORY_KIND
  const numbers = numericSignature(draft.text)
  const polarity = polaritySignature(draft.text)
  const shared = new Map<number, number>()
  for (const token of tokens) {
    for (const at of index.postings.get(token) ?? []) shared.set(at, (shared.get(at) ?? 0) + 1)
  }
  let best: DreamDedupeEntry | undefined
  let bestScore = 0
  for (const [at, count] of shared) {
    const entry = index.entries[at]
    if (entry === undefined || entry.tokens.size === 0) continue
    if (entry.kind !== kind || entry.numbers !== numbers || entry.polarity !== polarity) continue
    if (count < (threshold * (tokens.size + entry.tokens.size)) / (1 + threshold)) continue
    const score = tokenSimilarity(tokens, entry.tokens)
    if (score < threshold || score <= bestScore) continue
    best = entry
    bestScore = score
  }
  if (best === undefined) {
    const match = opts.semantic?.(draft)
    if (match === undefined) return { action: "write" }
    if (normalizeMemoryText(match.targetText) === normalizeMemoryText(draft.text)) {
      return { action: "write", score: match.score, targetId: match.targetId, via: "semantic" }
    }
    const expansive = charLength(draft.text) > charLength(match.targetText) * growth
    if (expansive && !match.pinned) {
      return { action: "supersede", score: match.score, targetId: match.targetId, via: "semantic" }
    }
    return { action: "skip", score: match.score, targetId: match.targetId, via: "semantic" }
  }
  if (normalizeMemoryText(best.text) === normalizeMemoryText(draft.text)) {
    return { action: "write", score: bestScore, targetId: best.id, via: "token" }
  }
  const longer = charLength(draft.text) > charLength(best.text) * growth
  if (longer && !best.pinned) return { action: "supersede", score: bestScore, targetId: best.id, via: "token" }
  return { action: "skip", score: bestScore, targetId: best.id, via: "token" }
}

export function openDreamDedupe(db: DatabaseSync, options: DreamDedupeOptions = {}): DreamDedupe {
  const counts: DreamDedupeCounts = { skippedDuplicate: 0, supersededDuplicate: 0, skippedSemantic: 0, skippedBudget: 0 }
  let index: DreamDedupeIndex | undefined
  const loaded = (): DreamDedupeIndex => (index ??= dreamDedupeIndex(readDreamDedupeEntries(db)))
  const recordSkip = (verdict: DreamDedupeVerdict): void => {
    if (verdict.via === "semantic") counts.skippedSemantic += 1
    else counts.skippedDuplicate += 1
  }
  return {
    plan(draft) {
      return planDreamDuplicate(loaded(), draft, options)
    },
    recordSkip,
    recordBudgetSkip() {
      counts.skippedBudget += 1
    },
    recordSupersede() {
      counts.supersededDuplicate += 1
    },
    write(draft, writeOpts) {
      const verdict = planDreamDuplicate(loaded(), draft, options)
      if (verdict.action === "skip") {
        recordSkip(verdict)
        return { id: "", created: false, contradicted: 0, skipped: true, supersededDuplicate: 0 }
      }
      if (options.gate !== undefined && !options.gate(draft)) {
        counts.skippedBudget += 1
        return { id: "", created: false, contradicted: 0, skipped: true, supersededDuplicate: 0 }
      }
      const written = writeDreamMemory(db, draft, writeOpts)
      if (written.created) addDreamDedupeEntry(loaded(), dreamDedupeEntry(written.id, draftKind(draft), draft.text, false))
      if (verdict.action !== "supersede" || verdict.targetId === undefined) {
        return { ...written, skipped: false, supersededDuplicate: 0 }
      }
      if (!supersedeMemory(db, verdict.targetId, written.id, writeOpts.now)) {
        return { ...written, skipped: false, supersededDuplicate: 0 }
      }
      addMemoryEdge(db, written.id, verdict.targetId, "refines", writeOpts.now)
      dropDreamDedupeEntry(loaded(), verdict.targetId)
      counts.supersededDuplicate += 1
      return { ...written, skipped: false, supersededDuplicate: 1 }
    },
    counts() {
      return { ...counts }
    },
  }
}

export function draftKind(draft: DreamMemoryDraft): string {
  return cleanKindHint(draft.kind) ?? DEFAULT_MEMORY_KIND
}

function clampUnit(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  return Math.max(0, Math.min(1, value))
}
