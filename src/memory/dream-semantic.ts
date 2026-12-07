import type { DatabaseSync } from "node:sqlite"
import {
  createHttpEmbedder,
  embedSafely,
  embeddingConfig,
  loadEmbeddings,
  saveEmbedding,
  cosineSimilarity,
  type Embedder,
} from "./embeddings.ts"
import { isRecord } from "./events.ts"
import { DEFAULT_MEMORY_KIND, cleanKindHint } from "./memories.ts"
import { memoryTokens, tokenSimilarity } from "./signature.ts"
import { normalizeMemoryText } from "./memory-text.ts"

export const DREAM_SEMANTIC_SIMILARITY = 0.85

export const DREAM_SEMANTIC_WINDOW_DAYS = 30

export const DREAM_SEMANTIC_CANDIDATES = 30

export const DREAM_SEMANTIC_ROWS = 400

export const DREAM_SEMANTIC_EMBED_LIMIT = 48

export interface DreamSemanticDraft {
  text: string
  kind?: string
}

export interface DreamSemanticMatch {
  score: number
  targetId: string
  targetText: string
  pinned: boolean
}

export interface DreamSemanticStats {
  enabled: boolean
  degraded: boolean
  calls: number
  texts: number
  chars: number
}

export interface DreamSemantic {
  stats: () => DreamSemanticStats
  judge: (draft: DreamSemanticDraft) => DreamSemanticMatch | undefined
  remember: (id: string, text: string) => void
}

interface Candidate {
  id: string
  text: string
  pinned: boolean
  tokens: Set<string>
}

function emptySemantic(stats: DreamSemanticStats): DreamSemantic {
  return {
    stats: () => ({ ...stats }),
    judge: () => undefined,
    remember: () => undefined,
  }
}

export function semanticKind(draft: DreamSemanticDraft): string {
  return cleanKindHint(draft.kind) ?? DEFAULT_MEMORY_KIND
}

export async function openDreamSemantic(
  db: DatabaseSync,
  drafts: DreamSemanticDraft[],
  opts: { now: Date; embedder?: Embedder; model?: string; threshold?: number; warn?: (message: string) => void } = {
    now: new Date(),
  },
): Promise<DreamSemantic> {
  const stats: DreamSemanticStats = { enabled: false, degraded: false, calls: 0, texts: 0, chars: 0 }
  const config = opts.embedder === undefined ? embeddingConfig() : undefined
  const embedder = opts.embedder ?? (config === undefined ? undefined : createHttpEmbedder(config))
  if (embedder === undefined || drafts.length === 0) return emptySemantic(stats)
  const threshold = opts.threshold ?? DREAM_SEMANTIC_SIMILARITY
  const windowStart = new Date(opts.now.getTime() - DREAM_SEMANTIC_WINDOW_DAYS * 86_400_000).toISOString()
  const { picked, draftTexts, missing } = resolveCandidates(db, drafts, windowStart)
  const model = opts.model ?? config?.model ?? "injected"
  const { vectors, pending } = loadCandidateVectors(db, missing, model)
  const texts = [...draftTexts.values()].concat(pending.map((row) => row.text))
  const embedded = await embedSafely(embedder, texts)
  stats.texts = texts.length
  stats.chars = texts.reduce((sum, text) => sum + Array.from(text).length, 0)
  stats.calls = Math.ceil(texts.length / 32)
  if (embedded === undefined) {
    stats.degraded = true
    opts.warn?.("dream: the semantic duplicate check was skipped — the embedding request failed")
    return emptySemantic(stats)
  }
  stats.enabled = true
  const draftVectors = new Map<string, number[]>()
  let at = 0
  for (const key of draftTexts.keys()) {
    const vector = embedded[at] ?? []
    if (vector.length > 0) draftVectors.set(key, vector)
    at += 1
  }
  pending.forEach((row, index) => {
    const vector = embedded[at + index] ?? []
    if (vector.length === 0) return
    vectors.set(row.id, vector)
    saveEmbedding(db, row.id, model, vector, opts.now)
  })
  const matches = judgeDrafts(drafts, picked, vectors, draftVectors, threshold)
  return {
    stats: () => ({ ...stats }),
    judge: (draft) => matches.get(normalizeMemoryText(draft.text)),
    remember: (id, text) => {
      const vector = draftVectors.get(normalizeMemoryText(text))
      if (vector !== undefined) saveEmbedding(db, id, model, vector, opts.now)
    },
  }
}

interface Resolved {
  picked: Map<string, Candidate[]>
  draftTexts: Map<string, string>
  missing: Array<{ id: string; text: string }>
}

function resolveCandidates(db: DatabaseSync, drafts: DreamSemanticDraft[], windowStart: string): Resolved {
  const byKind = new Map<string, Candidate[]>()
  const picked = new Map<string, Candidate[]>()
  const draftTexts = new Map<string, string>()
  const missing: Array<{ id: string; text: string }> = []
  const fresh = new Set<string>()
  for (const draft of drafts) {
    const kind = semanticKind(draft)
    const known = byKind.get(kind)
    const candidates = known ?? candidatesFor(db, kind, windowStart)
    if (known === undefined) byKind.set(kind, candidates)
    const key = normalizeMemoryText(draft.text)
    const ranked = picked.get(key) ?? rankCandidates(draft.text, candidates)
    picked.set(key, ranked)
    draftTexts.set(key, draft.text)
    for (const candidate of ranked) {
      if (fresh.has(candidate.id)) continue
      fresh.add(candidate.id)
      missing.push({ id: candidate.id, text: candidate.text })
    }
  }
  return { picked, draftTexts, missing }
}

function loadCandidateVectors(
  db: DatabaseSync,
  missing: Array<{ id: string; text: string }>,
  model: string,
): { vectors: Map<string, number[]>; pending: Array<{ id: string; text: string }> } {
  const vectors = loadEmbeddings(
    db,
    missing.map((row) => row.id),
    model,
  )
  const pending = missing.filter((row) => !vectors.has(row.id)).slice(0, DREAM_SEMANTIC_EMBED_LIMIT)
  return { vectors, pending }
}

function judgeDrafts(
  drafts: DreamSemanticDraft[],
  picked: Map<string, Candidate[]>,
  vectors: Map<string, number[]>,
  draftVectors: Map<string, number[]>,
  threshold: number,
): Map<string, DreamSemanticMatch | undefined> {
  const matches = new Map<string, DreamSemanticMatch | undefined>()
  for (const draft of drafts) {
    const key = normalizeMemoryText(draft.text)
    if (matches.has(key)) continue
    const vector = draftVectors.get(key)
    if (vector === undefined) {
      matches.set(key, undefined)
      continue
    }
    let best: DreamSemanticMatch | undefined
    for (const candidate of picked.get(key) ?? []) {
      const other = vectors.get(candidate.id)
      if (other === undefined) continue
      const score = cosineSimilarity(vector, other)
      if (score < threshold || (best !== undefined && score <= best.score)) continue
      best = { score, targetId: candidate.id, targetText: candidate.text, pinned: candidate.pinned }
    }
    matches.set(key, best)
  }
  return matches
}

function candidatesFor(db: DatabaseSync, kind: string, windowStart: string): Candidate[] {
  const rows = db
    .prepare(
      "SELECT id, text, pinned FROM memories WHERE superseded_by IS NULL AND kind = ? AND created_at >= ? " +
        "ORDER BY created_at DESC LIMIT ?",
    )
    .all(kind, windowStart, DREAM_SEMANTIC_ROWS) as unknown[]
  const found: Candidate[] = []
  for (const raw of rows) {
    if (!isRecord(raw)) continue
    const id = typeof raw.id === "string" ? raw.id : ""
    const text = typeof raw.text === "string" ? raw.text : ""
    if (id === "" || text === "") continue
    found.push({ id, text, pinned: raw.pinned === 1 || raw.pinned === true, tokens: memoryTokens(text) })
  }
  return found
}

function rankCandidates(text: string, candidates: Candidate[]): Candidate[] {
  const tokens = memoryTokens(text)
  const scored = candidates.map((candidate, index) => ({
    candidate,
    index,
    score: tokens.size === 0 ? 0 : tokenSimilarity(tokens, candidate.tokens),
  }))
  scored.sort((left, right) => right.score - left.score || left.index - right.index)
  return scored.slice(0, DREAM_SEMANTIC_CANDIDATES).map((entry) => entry.candidate)
}
