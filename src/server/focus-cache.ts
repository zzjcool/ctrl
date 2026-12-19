import type { DatabaseSync } from "node:sqlite"
import { listQuestions } from "../memory/questions.ts"
import type { Question } from "../memory/questions.ts"
import type { AppContext } from "./route-shared.ts"
import { jobsMetaSignature, memorySignature } from "./hot-cache.ts"
import { getIntSetting } from "../settings/settings.ts"

export interface FocusQuestionMemo {
  byFocus: Map<string, Question[]>
  byId: Map<string, Question>
}

export function focusQuestionMemo(db: DatabaseSync): FocusQuestionMemo {
  const byFocus = new Map<string, Question[]>()
  const byId = new Map<string, Question>()
  for (const question of listQuestions(db)) {
    byId.set(question.id, question)
    if (question.focusId === undefined) continue
    const bucket = byFocus.get(question.focusId)
    if (bucket === undefined) byFocus.set(question.focusId, [question])
    else bucket.push(question)
  }
  return { byFocus, byId }
}

export function panelFocusCacheKey(ctx: AppContext, db: DatabaseSync, url: URL): string | undefined {
  const memory = memorySignature(db)
  if (memory === undefined) return undefined
  const jobs = jobsMetaSignature(ctx.agentHome)
  if (jobs === undefined) return undefined
  const finished = url.searchParams.get("finished") ?? ""
  const all = url.searchParams.get("all") ?? ""
  const actors = ctx.focusActors === undefined ? "0" : "1"
  const queue = getIntSetting("workQueueLimit")
  return `focus-panel:${finished}:${all}:${actors}:${queue}:${memory}:${jobs}`
}
