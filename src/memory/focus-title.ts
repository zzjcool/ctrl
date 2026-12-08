import { QUESTION_FOCUS_TITLE } from "./questions.ts"

export const TICKET_TITLE_MAX = 100

const ENVIRONMENT_NOTE = /(——这是为这个 job 单独开的|不要 cd 到其它目录)/u

const PATH_ONLY = /^[/~]\S*$/u

function oneLineText(text: string): string {
  return text.replace(/\s+/gu, " ").trim()
}

export function clipTicketTitle(value: string): string {
  const line = oneLineText(value)
  return line.length > TICKET_TITLE_MAX ? `${line.slice(0, TICKET_TITLE_MAX - 1)}…` : line
}

function isEnvironmentNote(line: string): boolean {
  return line.startsWith("[工作目录]") || ENVIRONMENT_NOTE.test(line) || PATH_ONLY.test(line)
}

export function stripEnvFootnotes(task: string): string {
  return task
    .split("\n")
    .map((part) => part.trim())
    .filter((part) => part !== "" && !isEnvironmentNote(part))
    .join("\n")
}

export function ticketTitle(task: string): string {
  const [line = ""] = stripEnvFootnotes(task).split("\n")
  const named = clipTicketTitle(line.replace(/^(\[[^\]]*\]\s*)+/u, ""))
  return named === "" ? "派单" : named
}

export function dispatchTicketTitle(task: string, title: string | undefined): string {
  if (title === undefined) return ticketTitle(task)
  const named = clipTicketTitle(title)
  return named === "" ? ticketTitle(task) : named
}

export function questionTitle(text: string): string {
  const named = clipTicketTitle(/^[^。！？!?]+/u.exec(oneLineText(text))?.[0] ?? oneLineText(text))
  return named === "" ? QUESTION_FOCUS_TITLE : named
}
