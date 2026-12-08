import { QUESTION_FOCUS_TITLE } from "./questions.ts"
import { oneLine } from "../shared/strings.ts"

export const TICKET_TITLE_MAX = 100

export function clipTicketTitle(value: string): string {
  const line = oneLine(value)
  return line.length > TICKET_TITLE_MAX ? `${line.slice(0, TICKET_TITLE_MAX - 1)}…` : line
}

export function ticketTitle(task: string): string {
  const [line = ""] = task.trim().split("\n")
  const named = clipTicketTitle(line.replace(/^(\[[^\]]*\]\s*)+/u, ""))
  return named === "" ? "派单" : named
}

export function dispatchTicketTitle(task: string, title: string | undefined): string {
  if (title === undefined) return ticketTitle(task)
  const named = clipTicketTitle(title)
  return named === "" ? ticketTitle(task) : named
}

export function questionTitle(text: string): string {
  const named = clipTicketTitle(/^[^。！？!?]+/u.exec(oneLine(text))?.[0] ?? oneLine(text))
  return named === "" ? QUESTION_FOCUS_TITLE : named
}
