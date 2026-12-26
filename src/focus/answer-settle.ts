import { answerQuestion as answerQuestionRow, getQuestion } from "../memory/questions.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"

export async function settleFocusAnswer(
  db: MemoryDb,
  questionId: string,
  answer: string,
  answerQuestion?: (questionId: string, answer: string) => Promise<boolean> | boolean,
): Promise<string | undefined> {
  const existing = getQuestion(db, questionId)
  if (existing !== undefined) {
    if (existing.status !== "open") return `question ${questionId} is ${existing.status}`
    if (answerQuestion !== undefined) {
      const answered = await Promise.resolve(answerQuestion(questionId, answer))
      return answered === false ? `question ${questionId} could not be answered` : undefined
    }
    const answered = answerQuestionRow(db, { id: questionId, answer })
    return answered === undefined ? `question ${questionId} could not be answered` : undefined
  }
  if (answerQuestion !== undefined) {
    const answered = await Promise.resolve(answerQuestion(questionId, answer))
    return answered === false ? `question ${questionId} could not be answered` : undefined
  }
  return undefined
}
