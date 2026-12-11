import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  listCheckpointRows,
  listCheckpointRowsBySha,
  listCheckpointShaRows,
  upsertCheckpointRow,
  type MemoryDb,
} from "./store-selfedit.ts"

export const KNOWN_GOOD_FILE = "known-good"

export const KNOWN_GOOD_PREV_FILE = "known-good-prev"

export const SHA_PATTERN = /^[0-9a-f]{7,40}$/

export const DEFAULT_CHECKPOINT_LIMIT = 50

export interface KnownGoodCheckpoint {
  sha: string
  recordedAt: string
  source: string
  subject?: string
  proposalId?: string
}

export interface CheckpointInput {
  sha: string
  source: string
  recordedAt?: string
  subject?: string
  proposalId?: string
}

export function isValidSha(value: string): boolean {
  return SHA_PATTERN.test(value.trim().toLowerCase())
}

export function knownGoodPath(root: string, name: string = KNOWN_GOOD_FILE): string {
  return join(root, name)
}

export function readKnownGood(root: string, name: string = KNOWN_GOOD_FILE): string | undefined {
  try {
    const text = readFileSync(knownGoodPath(root, name), "utf8").trim().toLowerCase()
    return isValidSha(text) ? text : undefined
  } catch {
    return undefined
  }
}

export function writeKnownGood(root: string, sha: string): { previous?: string } {
  const next = sha.trim().toLowerCase()
  if (!isValidSha(next)) throw new Error(`known-good needs a commit sha, got "${sha}"`)
  const previous = readKnownGood(root)
  mkdirSync(root, { recursive: true })
  if (previous !== undefined && previous !== next) {
    writeFileSync(knownGoodPath(root, KNOWN_GOOD_PREV_FILE), `${previous}\n`, "utf8")
  }
  writeFileSync(knownGoodPath(root), `${next}\n`, "utf8")
  return previous !== undefined && previous !== next ? { previous } : {}
}

export function recordCheckpoint(db: MemoryDb, input: CheckpointInput): void {
  const sha = input.sha.trim().toLowerCase()
  if (!isValidSha(sha)) return
  upsertCheckpointRow(db, {
    sha,
    recordedAt: input.recordedAt ?? new Date().toISOString(),
    source: input.source,
    subject: input.subject ?? null,
    proposalId: input.proposalId ?? null,
  })
}

export function listCheckpoints(
  db: MemoryDb,
  opts: { limit?: number } = {},
): KnownGoodCheckpoint[] {
  const requested = opts.limit
  const limit =
    requested === undefined || !Number.isFinite(requested) || requested <= 0
      ? DEFAULT_CHECKPOINT_LIMIT
      : Math.min(Math.floor(requested), 500)
  const rows = listCheckpointRows(db, limit)
  const found: KnownGoodCheckpoint[] = []
  for (const row of rows) {
    const sha = text(row.sha)
    const recordedAt = text(row.recorded_at)
    const source = text(row.source)
    if (sha === undefined || recordedAt === undefined || source === undefined) continue
    found.push({
      sha,
      recordedAt,
      source,
      ...(text(row.subject) !== undefined ? { subject: text(row.subject) as string } : {}),
      ...(text(row.proposal_id) !== undefined ? { proposalId: text(row.proposal_id) as string } : {}),
    })
  }
  return found
}

export function checkpointShas(db: MemoryDb): Set<string> {
  const rows = listCheckpointShaRows(db)
  const found = new Set<string>()
  for (const row of rows) {
    const sha = text(row.sha)
    if (sha !== undefined) found.add(sha.toLowerCase())
  }
  return found
}

export function findCheckpoint(db: MemoryDb, sha: string): KnownGoodCheckpoint | undefined {
  const key = sha.trim().toLowerCase()
  if (key === "") return undefined
  const rows = listCheckpointRowsBySha(db, key) as Array<Record<string, unknown>>
  if (rows.length !== 1) return undefined
  const row = rows[0] as Record<string, unknown>
  const found = text(row.sha)
  const recordedAt = text(row.recorded_at)
  const source = text(row.source)
  if (found === undefined || recordedAt === undefined || source === undefined) return undefined
  return {
    sha: found,
    recordedAt,
    source,
    ...(text(row.subject) !== undefined ? { subject: text(row.subject) as string } : {}),
    ...(text(row.proposal_id) !== undefined ? { proposalId: text(row.proposal_id) as string } : {}),
  }
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined
}
