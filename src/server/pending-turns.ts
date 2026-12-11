import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { isQuotaBody } from "../engine/llm.ts"
import { getIntSetting } from "../settings/settings.ts"
import {
  ABORTED_TURN_ERROR,
  MAX_PENDING_TURNS,
  PENDING_TURNS_FILE,
  pendingAttemptNoted,
  pendingAttemptRecorded,
  pendingDropLine,
  pendingEviction,
  pendingEvictLine,
  pendingFullLine,
  pendingHttpBody,
  pendingRetained,
  pendingRetryable,
  pendingTurnCreated,
  pendingTurnSpent,
  pendingTurnsIn,
  pendingTurnsText,
} from "../kernel/queue/pending.ts"
import type { PendingTurn } from "../kernel/queue/pending.ts"

export { ABORTED_TURN_ERROR, SHUTDOWN_TURN_ERROR } from "../kernel/queue/pending.ts"
export { MAX_PENDING_TURNS, PENDING_TURNS_FILE, RESUME_TEXT } from "../kernel/queue/pending.ts"
export type { PendingTurn } from "../kernel/queue/pending.ts"

export { MAX_PENDING_ATTEMPTS, PENDING_RETRY_MS } from "../settings/defaults.ts"

function filePath(agentHome: string): string {
  return path.join(agentHome, PENDING_TURNS_FILE)
}

function readAll(agentHome: string): PendingTurn[] {
  try {
    return pendingTurnsIn(JSON.parse(readFileSync(filePath(agentHome), "utf8")))
  } catch {
    return []
  }
}

function writeAll(agentHome: string, turns: PendingTurn[]): void {
  try {
    writeFileSync(filePath(agentHome), pendingTurnsText(turns))
  } catch {
    return
  }
}

function attemptsLimit(): number {
  return getIntSetting("maxPendingAttempts")
}

function isPermanentFailure(message: string | undefined): boolean {
  if (message === undefined || message === "") return false
  return isQuotaBody(message) || isQuotaBody(pendingHttpBody(message))
}

function warn(line: string): void {
  process.stderr.write(`ctrl: ${line}\n`)
}

function warnDrop(turn: PendingTurn): void {
  warn(pendingDropLine(turn, isPermanentFailure(turn.lastError)))
}

function removeTurn(turns: PendingTurn[], target: PendingTurn): void {
  const index = turns.indexOf(target)
  if (index >= 0) turns.splice(index, 1)
}

function noteAttempt(existing: PendingTurn, error: string, now: Date, maxAttempts: number): PendingTurn | undefined {
  const noted = pendingAttemptNoted(existing, error, now.toISOString(), maxAttempts, isPermanentFailure)
  for (const line of noted.lines) warn(line)
  return noted.kept
}

function evictTurn(turns: PendingTurn[], maxAttempts: number): void {
  const decision = pendingEviction(turns, maxAttempts, isPermanentFailure)
  if (decision === undefined) return
  const dropped = turns[decision.index] as PendingTurn
  turns.splice(decision.index, 1)
  warn(pendingEvictLine(dropped, decision.exhausted))
}

function pruneSpent(agentHome: string): PendingTurn[] {
  const maxAttempts = attemptsLimit()
  const turns = readAll(agentHome)
  const { kept, dropped } = pendingRetained(turns, maxAttempts, isPermanentFailure)
  if (dropped.length === 0) return turns
  for (const turn of dropped) warnDrop(turn)
  writeAll(agentHome, kept)
  return kept
}

export function listPendingTurns(agentHome: string): PendingTurn[] {
  return readAll(agentHome)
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
  const created = pendingTurnCreated(input.text, input.origin, input.error, now.toISOString())
  if (pendingTurnSpent(created, maxAttempts, isPermanentFailure)) {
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
    warn(pendingFullLine(turns.length, input.text))
    return undefined
  }
  const created = pendingTurnCreated(input.text, input.origin, input.error, now.toISOString())
  if (pendingTurnSpent(created, maxAttempts, isPermanentFailure)) {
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
  pendingAttemptRecorded(existing, ABORTED_TURN_ERROR, now.toISOString())
  if (pendingTurnSpent(existing, maxAttempts, isPermanentFailure)) {
    removeTurn(turns, existing)
    warnDrop(existing)
    writeAll(agentHome, turns)
    return
  }
  writeAll(agentHome, turns)
}

export function takeRetryableTurn(agentHome: string): PendingTurn | undefined {
  const maxAttempts = attemptsLimit()
  return pendingRetryable(pruneSpent(agentHome), maxAttempts)
}

export function dropPendingTurn(agentHome: string, text: string): void {
  const turns = readAll(agentHome)
  const kept = turns.filter((turn) => turn.text !== text)
  if (kept.length !== turns.length) writeAll(agentHome, kept)
}
