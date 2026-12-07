import type { DatabaseSync } from "node:sqlite"
import { openDreamBudget } from "./dream-budget.ts"
import { draftKind, openDreamDedupe, type DreamDedupeCounts, type DreamDedupeWrite } from "./dream-dedupe.ts"
import type { DreamMemoryDraft } from "./dream-json.ts"
import { addMemoryEdge } from "./edges.ts"
import { clipChars } from "./events.ts"
import { LESSON_KIND, addMemory, supersedeMemory } from "./memories.ts"
import { RETRO_MAX_LESSON_CHARS, type RetroLesson, type RetroWriteResult } from "./retro.ts"

export interface DreamSinkOptions {
  now: Date
}

export interface DreamSink {
  write: (draft: DreamMemoryDraft, opts: { sourceSeqs: number[]; now: Date }) => DreamDedupeWrite
  lessons: (lessons: RetroLesson[], opts: { sourceSeqs: number[]; now: Date }) => RetroWriteResult
  counts: () => DreamDedupeCounts
}

export async function openDreamSink(
  db: DatabaseSync,
  drafts: DreamMemoryDraft[],
  lessons: RetroLesson[],
  opts: DreamSinkOptions,
): Promise<DreamSink> {
  const budget = openDreamBudget(db, opts.now)
  const dedupe = openDreamDedupe(db, { gate: (draft) => budget.allow(draftKind(draft), draft.importance) })
  return {
    write(draft, writeOpts) {
      return dedupe.write(draft, writeOpts)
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
        if (!budget.allow(LESSON_KIND, lesson.confidence)) {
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
        if (verdict.action !== "supersede" || verdict.targetId === undefined) continue
        if (!supersedeMemory(db, verdict.targetId, result.memory.id, writeOpts.now)) continue
        addMemoryEdge(db, result.memory.id, verdict.targetId, "refines", writeOpts.now)
        dedupe.recordSupersede()
      }
      return written
    },
    counts: () => dedupe.counts(),
  }
}
