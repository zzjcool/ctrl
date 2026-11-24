import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { getIntSetting } from "../settings/settings.ts"

export const PENDING_TURNS_FILE = "pending-turns.json"

export const MAX_PENDING_ATTEMPTS = 3

export const PENDING_RETRY_MS = 30_000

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

export function listPendingTurns(agentHome: string): PendingTurn[] {
  return readAll(agentHome)
}

export function enqueuePendingTurn(agentHome: string, input: { text: string; origin: string; error: string }, now = new Date()): PendingTurn | undefined {
  if (input.text.trim() === "") return undefined
  const turns = readAll(agentHome)
  const existing = turns.find((turn) => turn.text === input.text)
  if (existing !== undefined) {
    existing.attempts += 1
    existing.lastError = input.error
    writeAll(agentHome, turns)
    return existing
  }
  if (turns.length >= 5) turns.shift()
  const created: PendingTurn = {
    text: input.text,
    origin: input.origin,
    attempts: 1,
    at: now.toISOString(),
    lastError: input.error,
  }
  turns.push(created)
  writeAll(agentHome, turns)
  return created
}

export function takeRetryableTurn(agentHome: string): PendingTurn | undefined {
  const maxAttempts = getIntSetting("maxPendingAttempts")
  return readAll(agentHome).find((turn) => turn.attempts < maxAttempts)
}

export function exhaustedTurns(agentHome: string): PendingTurn[] {
  const maxAttempts = getIntSetting("maxPendingAttempts")
  return readAll(agentHome).filter((turn) => turn.attempts >= maxAttempts)
}

export function dropPendingTurn(agentHome: string, text: string): void {
  const turns = readAll(agentHome)
  const kept = turns.filter((turn) => turn.text !== text)
  if (kept.length !== turns.length) writeAll(agentHome, kept)
}
