import type { DatabaseSync } from "node:sqlite"
import { UNVERIFIED_TAG, hasAssertionEvidence, isConstraintClaim, isCountClaim } from "./claims.ts"
import type { DreamMemoryDraft } from "./dream-json.ts"
import { addMemoryEdge } from "./edges.ts"
import { addMemory } from "./memories.ts"

export const UNVERIFIED_CONFIDENCE = 0.3

export const CONSTRAINT_UNVERIFIED_CONFIDENCE = 0.45

export interface DreamMemoryWrite {
  id: string
  created: boolean
  contradicted: number
}

export function writeDreamMemory(
  db: DatabaseSync,
  draft: DreamMemoryDraft,
  opts: { sourceSeqs: number[]; now: Date },
): DreamMemoryWrite {
  const confidence = unverifiedConfidence(draft.text)
  const tags = confidence === undefined ? draft.tags : [...(draft.tags ?? []), UNVERIFIED_TAG]
  const written = addMemory(db, {
    text: draft.text,
    ...(draft.kind !== undefined ? { kind: draft.kind } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(draft.importance !== undefined ? { importance: draft.importance } : {}),
    ...(confidence !== undefined ? { confidence } : {}),
    sourceSeqs: draft.sourceSeqs ?? opts.sourceSeqs,
    now: opts.now,
  })
  const contradicted = written.supersededIds ?? []
  for (const oldId of contradicted) addMemoryEdge(db, written.memory.id, oldId, "contradicts", opts.now)
  return { id: written.memory.id, created: written.created, contradicted: contradicted.length }
}

function unverifiedConfidence(text: string): number | undefined {
  if (hasAssertionEvidence(text)) return undefined
  if (isCountClaim(text)) return UNVERIFIED_CONFIDENCE
  return isConstraintClaim(text) ? CONSTRAINT_UNVERIFIED_CONFIDENCE : undefined
}
