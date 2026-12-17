import { QUESTION_FOCUS_TITLE } from "./questions.ts"
import { oneLine } from "../shared/strings.ts"

const TICKET_TITLE_MAX = 100

function clipTicketTitle(value: string): string {
  const line = oneLine(value)
  return line.length > TICKET_TITLE_MAX ? `${line.slice(0, TICKET_TITLE_MAX - 1)}…` : line
}

export function questionTitle(text: string): string {
  const named = clipTicketTitle(/^[^。！？!?]+/u.exec(oneLine(text))?.[0] ?? oneLine(text))
  return named === "" ? QUESTION_FOCUS_TITLE : named
}
