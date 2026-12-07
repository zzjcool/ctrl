import type { DatabaseSync } from "node:sqlite"
import { SUPERSEDE_IMPORTANCE_CEILING } from "./claims.ts"
import { isRecord } from "./events.ts"
import { memoryTokens, numericSignature, polaritySignature, tokenSimilarity } from "./signature.ts"

export const RESTATEMENT_SIMILARITY = 0.85

export const RESTATEMENT_CANDIDATE_WINDOW = 200

export const RESTATEMENT_MIN_TOKENS = 3

export interface RestatementQuery {
  id: string
  text: string
  kind: string
  createdAt: string
}

export interface RestatementTarget {
  id: string
}

const RESTATEMENT_SQL =
  "SELECT id, text, importance, pinned FROM memories WHERE kind = ? AND superseded_by IS NULL " +
  "AND created_at < ? ORDER BY created_at DESC, id DESC LIMIT ?"

export function restatementTargets(db: DatabaseSync, query: RestatementQuery): RestatementTarget[] {
  const text = typeof query.text === "string" ? query.text : ""
  const tokens = memoryTokens(text)
  if (tokens.size < RESTATEMENT_MIN_TOKENS) return []
  const numbers = numericSignature(text)
  const polarity = polaritySignature(text)
  let rows: unknown[]
  try {
    rows = db
      .prepare(RESTATEMENT_SQL)
      .all(query.kind, query.createdAt, RESTATEMENT_CANDIDATE_WINDOW) as unknown[]
  } catch {
    return []
  }
  const targets: RestatementTarget[] = []
  for (const raw of rows) {
    if (!isRecord(raw)) continue
    const id = typeof raw.id === "string" ? raw.id : undefined
    const oldText = typeof raw.text === "string" ? raw.text : undefined
    if (id === undefined || id === query.id || oldText === undefined) continue
    if (raw.pinned === 1 || raw.pinned === true) continue
    const importance = typeof raw.importance === "number" ? raw.importance : 0
    if (importance >= SUPERSEDE_IMPORTANCE_CEILING) continue
    if (numericSignature(oldText) !== numbers) continue
    if (polaritySignature(oldText) !== polarity) continue
    if (tokenSimilarity(tokens, memoryTokens(oldText)) < RESTATEMENT_SIMILARITY) continue
    targets.push({ id })
  }
  return targets
}
