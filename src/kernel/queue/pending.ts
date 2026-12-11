export const PENDING_TURNS_FILE = "pending-turns.json"

export const MAX_PENDING_TURNS = 5

export const ABORTED_TURN_ERROR = "turn aborted before it finished"

export const SHUTDOWN_TURN_ERROR = "turn interrupted by shutdown"

export const RESUME_TEXT =
  "[继续] 上一轮被打断了：把那轮没做完的事做完，已经做过的不要再做一遍。"

export interface PendingTurn {
  text: string
  origin: string
  attempts: number
  at: string
  lastError: string
}

interface PendingFile {
  turns: PendingTurn[]
}

export type ErrorSpent = (lastError: string | undefined) => boolean

export function pendingTurnsIn(parsed: unknown): PendingTurn[] {
  const raw = (typeof parsed === "object" && parsed !== null ? parsed : {}) as Partial<PendingFile>
  if (!Array.isArray(raw.turns)) return []
  return raw.turns.filter(
    (turn): turn is PendingTurn =>
      typeof turn === "object" &&
      turn !== null &&
      typeof turn.text === "string" &&
      turn.text !== "" &&
      typeof turn.origin === "string" &&
      typeof turn.attempts === "number",
  )
}

export function pendingTurnsText(turns: PendingTurn[]): string {
  return `{"turns":${JSON.stringify(turns)}}\n`
}

export function pendingHttpBody(message: string): string {
  const match = /HTTP \d{3} from \S+: ([\s\S]*)$/.exec(message)
  return match?.[1] ?? message
}

export function pendingTurnSpent(turn: PendingTurn, maxAttempts: number, spent: ErrorSpent): boolean {
  return turn.attempts >= maxAttempts || spent(turn.lastError)
}

export function pendingAttemptsLabel(count: number): string {
  return count === 1 ? "1 attempt" : `${count} attempts`
}

export function pendingDropReason(turn: PendingTurn, permanent: boolean): string {
  return permanent ? "a permanent error" : pendingAttemptsLabel(turn.attempts)
}

export function pendingDropLine(turn: PendingTurn, permanent: boolean): string {
  return `dropping pending turn after ${pendingDropReason(turn, permanent)}: ${turn.lastError}`
}

export function pendingAttemptRecorded(turn: PendingTurn, error: string, at: string): PendingTurn {
  turn.attempts += 1
  turn.at = at
  turn.lastError = error
  return turn
}

export function pendingAttemptNoted(
  existing: PendingTurn,
  error: string,
  at: string,
  maxAttempts: number,
  spent: ErrorSpent,
): { kept: PendingTurn | undefined; lines: string[] } {
  pendingAttemptRecorded(existing, error, at)
  if (!pendingTurnSpent(existing, maxAttempts, spent)) return { kept: existing, lines: [] }
  return { kept: undefined, lines: [pendingDropLine(existing, spent(existing.lastError))] }
}

export function pendingEviction(
  turns: PendingTurn[],
  maxAttempts: number,
  spent: ErrorSpent,
): { index: number; exhausted: boolean } | undefined {
  const found = turns.findIndex((turn) => pendingTurnSpent(turn, maxAttempts, spent))
  const index = found >= 0 ? found : 0
  if (turns[index] === undefined) return undefined
  return { index, exhausted: found >= 0 }
}

export function pendingEvictLine(turn: PendingTurn, exhausted: boolean): string {
  return exhausted
    ? `evicting an exhausted pending turn to make room: ${turn.text}`
    : `evicting the oldest retryable pending turn: ${turn.text}`
}

export function pendingFullLine(count: number, text: string): string {
  return `the queue already holds ${count} turns, so this one is not queued for retry: ${text}`
}

export function pendingTurnCreated(text: string, origin: string, error: string, at: string): PendingTurn {
  return { text, origin, attempts: 1, at, lastError: error }
}

export function pendingRetained(
  turns: PendingTurn[],
  maxAttempts: number,
  spent: ErrorSpent,
): { kept: PendingTurn[]; dropped: PendingTurn[] } {
  const kept: PendingTurn[] = []
  const dropped: PendingTurn[] = []
  for (const turn of turns) {
    if (pendingTurnSpent(turn, maxAttempts, spent)) dropped.push(turn)
    else kept.push(turn)
  }
  return { kept, dropped }
}

export function pendingRetryable(turns: PendingTurn[], maxAttempts: number): PendingTurn | undefined {
  return turns.find((turn) => turn.attempts < maxAttempts)
}
