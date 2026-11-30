import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"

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

export function recordCheckpoint(db: DatabaseSync, input: CheckpointInput): void {
  const sha = input.sha.trim().toLowerCase()
  if (!isValidSha(sha)) return
  db.prepare(
    "INSERT INTO known_good_checkpoints(sha, recorded_at, source, subject, proposal_id) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT(sha) DO UPDATE SET " +
      "subject = COALESCE(known_good_checkpoints.subject, excluded.subject), " +
      "proposal_id = COALESCE(known_good_checkpoints.proposal_id, excluded.proposal_id)",
  ).run(
    sha,
    input.recordedAt ?? new Date().toISOString(),
    input.source,
    input.subject ?? null,
    input.proposalId ?? null,
  )
}

export function listCheckpoints(
  db: DatabaseSync,
  opts: { limit?: number } = {},
): KnownGoodCheckpoint[] {
  const requested = opts.limit
  const limit =
    requested === undefined || !Number.isFinite(requested) || requested <= 0
      ? DEFAULT_CHECKPOINT_LIMIT
      : Math.min(Math.floor(requested), 500)
  const rows = db
    .prepare(
      "SELECT sha, recorded_at, source, subject, proposal_id FROM known_good_checkpoints " +
        "ORDER BY recorded_at DESC, sha DESC LIMIT ?",
    )
    .all(limit) as Array<Record<string, unknown>>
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

export function checkpointShas(db: DatabaseSync): Set<string> {
  const rows = db.prepare("SELECT sha FROM known_good_checkpoints").all() as Array<Record<string, unknown>>
  const found = new Set<string>()
  for (const row of rows) {
    const sha = text(row.sha)
    if (sha !== undefined) found.add(sha.toLowerCase())
  }
  return found
}

export function findCheckpoint(db: DatabaseSync, sha: string): KnownGoodCheckpoint | undefined {
  const key = sha.trim().toLowerCase()
  if (key === "") return undefined
  const rows = db
    .prepare(
      "SELECT sha, recorded_at, source, subject, proposal_id FROM known_good_checkpoints " +
        "WHERE sha = ? OR (length(sha) >= 7 AND sha LIKE ? || '%') ORDER BY recorded_at DESC LIMIT 2",
    )
    .all(key, key) as Array<Record<string, unknown>>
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
