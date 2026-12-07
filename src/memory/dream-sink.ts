import type { DatabaseSync } from "node:sqlite"
import { openDreamBudget } from "./dream-budget.ts"
import { draftKind, openDreamDedupe, type DreamDedupeCounts, type DreamDedupeWrite } from "./dream-dedupe.ts"
import type { DreamMemoryDraft } from "./dream-json.ts"
import { openDreamSemantic, semanticKind, type DreamSemanticStats } from "./dream-semantic.ts"
import { addMemoryEdge } from "./edges.ts"
import type { Embedder } from "./embeddings.ts"
import { clipChars } from "./events.ts"
import { LESSON_KIND, addMemory, supersedeMemory } from "./memories.ts"
import { RETRO_MAX_LESSON_CHARS, type RetroLesson, type RetroWriteResult } from "./retro.ts"

export interface DreamSinkOptions {
  now: Date
  embedder?: Embedder
  threshold?: number
  growth?: number
  warn?: (message: string) => void
}

export interface DreamSink {
  write: (draft: DreamMemoryDraft, opts: { sourceSeqs: number[]; now: Date }) => DreamDedupeWrite
  lessons: (lessons: RetroLesson[], opts: { sourceSeqs: number[]; now: Date }) => RetroWriteResult
  counts: () => DreamDedupeCounts
  semantic: () => DreamSemanticStats
}

export async function openDreamSink(
  db: DatabaseSync,
  drafts: DreamMemoryDraft[],
  lessons: RetroLesson[],
  opts: DreamSinkOptions,
): Promise<DreamSink> {
  const budget = openDreamBudget(db, opts.now)
  const admitted = lessons.map((lesson) => ({
    text: clipChars(lesson.text, RETRO_MAX_LESSON_CHARS),
    kind: LESSON_KIND,
  }))
  const semantic = await openDreamSemantic(db, [...drafts, ...admitted], {
    now: opts.now,
    ...(opts.embedder !== undefined ? { embedder: opts.embedder } : {}),
    ...(opts.threshold !== undefined ? { threshold: opts.threshold } : {}),
    ...(opts.warn !== undefined ? { warn: opts.warn } : {}),
  })
  const dedupe = openDreamDedupe(db, {
    ...(opts.threshold !== undefined ? { threshold: opts.threshold } : {}),
    ...(opts.growth !== undefined ? { growth: opts.growth } : {}),
    semantic: (draft) => semantic.judge(draft),
    gate: (draft) => budget.allow(draftKind(draft), draft.importance),
  })
  const stats = semantic.stats()
  if (stats.enabled || stats.degraded) {
    opts.warn?.(
      `dream: semantic duplicate check — ${stats.calls} embedding call(s), ${stats.texts} text(s), ${stats.chars} char(s)`,
    )
  }
  return {
    write(draft, writeOpts) {
      const written = dedupe.write(draft, writeOpts)
      if (written.created) semantic.remember(written.id, draft.text)
      return written
    },
    lessons(list, writeOpts) {
      const written: RetroWriteResult = { created: 0, merged: 0 }
      for (const lesson of list) {
        const text = clipChars(lesson.text, RETRO_MAX_LESSON_CHARS)
        const draft: DreamMemoryDraft = { text, kind: LESSON_KIND, tags: [LESSON_KIND, lesson.scope], importance: lesson.confidence }
        const verdict = dedupe.plan(draft)
        if (verdict.action === "skip") {
          dedupe.recordSkip(verdict)
          continue
        }
        if (!budget.allow(semanticKind(draft), lesson.confidence)) {
          dedupe.recordBudgetSkip()
          continue
        }
        const result = addMemory(db, {
          text,
          kind: LESSON_KIND,
          tags: [LESSON_KIND, lesson.scope],
          importance: lesson.confidence,
          sourceSeqs: writeOpts.sourceSeqs,
          now: writeOpts.now,
        })
        if (result.created) written.created += 1
        else written.merged += 1
        semantic.remember(result.memory.id, text)
        if (verdict.action !== "supersede" || verdict.targetId === undefined) continue
        if (!supersedeMemory(db, verdict.targetId, result.memory.id, writeOpts.now)) continue
        addMemoryEdge(db, result.memory.id, verdict.targetId, "refines", writeOpts.now)
        dedupe.recordSupersede()
      }
      return written
    },
    counts: () => dedupe.counts(),
    semantic: () => semantic.stats(),
  }
}
