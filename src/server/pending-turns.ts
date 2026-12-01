import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { isQuotaBody } from "../engine/llm.ts"
import { getIntSetting } from "../settings/settings.ts"

export const PENDING_TURNS_FILE = "pending-turns.json"

export const MAX_PENDING_TURNS = 5

export { MAX_PENDING_ATTEMPTS, PENDING_RETRY_MS } from "../settings/defaults.ts"

export const ABORTED_TURN_ERROR = "turn aborted before it finished"

export const SHUTDOWN_TURN_ERROR = "turn interrupted by shutdown"

export const RESUME_TEXT =
  "[继续] 上一轮被打断了，接着处理上一条消息：先确认它已经做到哪一步，做过的不要再做一遍。"

export const LOST_TURN_ERROR = "the turn never finished (the process went down)"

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

function filePath(agentHome: string): string {
  return path.join(agentHome, PENDING_TURNS_FILE)
}

function readAll(agentHome: string): PendingTurn[] {
  try {
    const raw = JSON.parse(readFileSync(filePath(agentHome), "utf8")) as Partial<PendingFile>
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
  } catch {
    return []
  }
}

function writeAll(agentHome: string, turns: PendingTurn[]): void {
  try {
    writeFileSync(filePath(agentHome), `{"turns":${JSON.stringify(turns)}}\n`)
  } catch {
    return
  }
}

function attemptsLimit(): number {
  return getIntSetting("maxPendingAttempts")
}

function httpBody(message: string): string {
  const match = /HTTP \d{3} from \S+: ([\s\S]*)$/.exec(message)
  return match?.[1] ?? message
}

function isPermanentFailure(message: string | undefined): boolean {
  if (message === undefined || message === "") return false
  return isQuotaBody(message) || isQuotaBody(httpBody(message))
}

function isSpent(turn: PendingTurn, maxAttempts: number): boolean {
  return turn.attempts >= maxAttempts || isPermanentFailure(turn.lastError)
}

function attemptsLabel(count: number): string {
  return count === 1 ? "1 attempt" : `${count} attempts`
}

function warn(line: string): void {
  process.stderr.write(`ctrl: ${line}\n`)
}

function warnDrop(turn: PendingTurn): void {
  const reason = isPermanentFailure(turn.lastError) ? "a permanent error" : attemptsLabel(turn.attempts)
  warn(`dropping pending turn after ${reason}: ${turn.lastError}`)
}

function removeTurn(turns: PendingTurn[], target: PendingTurn): void {
  const index = turns.indexOf(target)
  if (index >= 0) turns.splice(index, 1)
}

function countAttempt(target: PendingTurn, error: string, now: Date): void {
  target.attempts += 1
  target.at = now.toISOString()
  target.lastError = error
}

function evictTurn(turns: PendingTurn[], maxAttempts: number): void {
  const spent = turns.findIndex((turn) => isSpent(turn, maxAttempts))
  const index = spent >= 0 ? spent : 0
  const dropped = turns[index]
  if (dropped === undefined) return
  turns.splice(index, 1)
  if (spent >= 0) warn(`evicting an exhausted pending turn to make room: ${dropped.text}`)
  else warn(`evicting the oldest retryable pending turn: ${dropped.text}`)
}

function pruneSpent(agentHome: string): PendingTurn[] {
  const maxAttempts = attemptsLimit()
  const turns = readAll(agentHome)
  const kept = turns.filter((turn) => !isSpent(turn, maxAttempts))
  if (kept.length === turns.length) return turns
  for (const turn of turns) if (isSpent(turn, maxAttempts)) warnDrop(turn)
  writeAll(agentHome, kept)
  return kept
}

export interface TurnAckView {
  ack: number | undefined
  lastUser: { seq: number; text: string } | undefined
  queued: PendingTurn[]
}

export function lostTurn(view: TurnAckView): { seq: number; text: string } | undefined {
  const { ack, lastUser } = view
  if (ack === undefined || lastUser === undefined) return undefined
  if (lastUser.seq <= ack) return undefined
  if (lastUser.text.trim() === "") return undefined
  if (view.queued.some((turn) => turn.text === lastUser.text)) return undefined
  return lastUser
}

export function listPendingTurns(agentHome: string): PendingTurn[] {
  return readAll(agentHome)
}

function noteAttempt(existing: PendingTurn, error: string, now: Date, maxAttempts: number): PendingTurn | undefined {
  countAttempt(existing, error, now)
  if (!isSpent(existing, maxAttempts)) return existing
  warnDrop(existing)
  return undefined
}

export function enqueuePendingTurn(
  agentHome: string,
  input: { text: string; origin: string; error: string },
  now = new Date(),
): PendingTurn | undefined {
  if (input.text.trim() === "") return undefined
  const maxAttempts = attemptsLimit()
  const turns = readAll(agentHome)
  const existing = turns.find((turn) => turn.text === input.text)
  if (existing !== undefined) {
    const kept = noteAttempt(existing, input.error, now, maxAttempts)
    if (kept === undefined) removeTurn(turns, existing)
    writeAll(agentHome, turns)
    return kept
  }
  const created: PendingTurn = {
    text: input.text,
    origin: input.origin,
    attempts: 1,
    at: now.toISOString(),
    lastError: input.error,
  }
  if (isSpent(created, maxAttempts)) {
    warnDrop(created)
    return undefined
  }
  if (turns.length >= MAX_PENDING_TURNS) evictTurn(turns, maxAttempts)
  turns.push(created)
  writeAll(agentHome, turns)
  return created
}

export function enqueueInterruptedTurn(
  agentHome: string,
  input: { text: string; origin: string; error: string },
  now = new Date(),
): PendingTurn | undefined {
  if (input.text.trim() === "") return undefined
  const maxAttempts = attemptsLimit()
  const turns = readAll(agentHome)
  const existing = turns.find((turn) => turn.text === input.text)
  if (existing !== undefined) {
    const kept = noteAttempt(existing, input.error, now, maxAttempts)
    if (kept === undefined) removeTurn(turns, existing)
    writeAll(agentHome, turns)
    return kept
  }
  if (turns.length >= MAX_PENDING_TURNS) {
    warn(`the queue already holds ${turns.length} turns, so this one is not queued for retry: ${input.text}`)
    return undefined
  }
  const created: PendingTurn = {
    text: input.text,
    origin: input.origin,
    attempts: 1,
    at: now.toISOString(),
    lastError: input.error,
  }
  if (isSpent(created, maxAttempts)) {
    warnDrop(created)
    return undefined
  }
  turns.push(created)
  writeAll(agentHome, turns)
  return created
}

export function noteAbortedTurn(agentHome: string, text: string, now = new Date()): void {
  const maxAttempts = attemptsLimit()
  const turns = readAll(agentHome)
  const existing = turns.find((turn) => turn.text === text)
  if (existing === undefined) return
  countAttempt(existing, ABORTED_TURN_ERROR, now)
  if (isSpent(existing, maxAttempts)) {
    removeTurn(turns, existing)
    warnDrop(existing)
    writeAll(agentHome, turns)
    return
  }
  writeAll(agentHome, turns)
}

export function takeRetryableTurn(agentHome: string): PendingTurn | undefined {
  const maxAttempts = attemptsLimit()
  return pruneSpent(agentHome).find((turn) => turn.attempts < maxAttempts)
}

export function dropPendingTurn(agentHome: string, text: string): void {
  const turns = readAll(agentHome)
  const kept = turns.filter((turn) => turn.text !== text)
  if (kept.length !== turns.length) writeAll(agentHome, kept)
}
