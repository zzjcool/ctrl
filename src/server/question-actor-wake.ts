import type { DatabaseSync } from "node:sqlite"
import type { FocusActionResult } from "../focus/service.ts"
import type { FocusMessageSender } from "../ports/focus-actor.ts"
import { isActorFocus } from "../memory/focus-actor-ledger.ts"
import { QUESTION_ANSWERED, getQuestion } from "../memory/questions.ts"
import type { Question } from "../memory/questions.ts"
import { errorMessage } from "../shared/strings.ts"
import type { AppContext } from "./route-shared.ts"

export async function wakeActorQuestion(
  ctx: AppContext,
  db: DatabaseSync,
  question: Question,
  answer: string,
  sender: FocusMessageSender = "human",
): Promise<Question | undefined> {
  const focusId = question.focusId
  if (focusId === undefined || ctx.focusActors === undefined || !isActorFocus(db, focusId)) return undefined
  let result: FocusActionResult | undefined
  try {
    result = await ctx.focusActors.answerQuestionAndWake(focusId, question.id, answer, sender)
  } catch (error) {
    process.stderr.write(`ctrl: question ${question.id} could not wake focus ${focusId}: ${errorMessage(error)}\n`)
  }
  if (result !== undefined && !result.ok) {
    process.stderr.write(`ctrl: question ${question.id} could not wake focus ${focusId}: ${result.error}\n`)
  }
  const settled = getQuestion(db, question.id)
  return settled?.status === QUESTION_ANSWERED ? settled : undefined
}
