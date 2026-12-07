import type { DatabaseSync } from "node:sqlite"
import { isRecord } from "./events.ts"
import { applyCompactionOp, parseOpRequest, type OpOutcome } from "./compaction-ops.ts"
import { asString } from "./values.ts"

export const MEMORY_PROPOSALS_DDL = `
CREATE TABLE IF NOT EXISTS memory_proposals (
  id TEXT PRIMARY KEY,
  run_id TEXT,
  at TEXT,
  op TEXT,
  actor TEXT,
  targets TEXT,
  evidence TEXT,
  payload TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  decided_at TEXT,
  note TEXT
);

CREATE INDEX IF NOT EXISTS memory_proposals_status ON memory_proposals(status);
CREATE INDEX IF NOT EXISTS memory_proposals_run ON memory_proposals(run_id);
`

export const MEMORY_PROPOSAL_STATUSES = ["pending", "approved", "rejected"] as const

export type MemoryProposalStatus = (typeof MEMORY_PROPOSAL_STATUSES)[number]

export const MEMORY_PROPOSAL_ACTOR = "compactor"

export const HUMAN_ACTOR = "human"

export interface MemoryProposal {
  id: string
  runId?: string
  at: string
  op: string
  actor: string
  targets: string[]
  evidence: string[]
  payload: Record<string, unknown>
  status: MemoryProposalStatus
  decidedAt?: string
  note?: string
}

export interface MemoryProposalInput {
  op: string
  actor?: string
  runId?: string
  targets: string[]
  evidence: string[]
  payload: Record<string, unknown>
  now: Date
}

export type ApproveOutcome =
  | { ok: true; proposal: MemoryProposal; result: OpOutcome }
  | { ok: false; reason: string; proposal?: MemoryProposal }

export function ensureMemoryProposalsTable(db: DatabaseSync): void {
  db.exec(MEMORY_PROPOSALS_DDL)
}

export function newMemoryProposalId(now: Date): string {
  return `mprop-${Math.max(0, now.getTime()).toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

export function insertMemoryProposal(db: DatabaseSync, input: MemoryProposalInput): MemoryProposal {
  const id = newMemoryProposalId(input.now)
  db.prepare(
    "INSERT INTO memory_proposals(id, run_id, at, op, actor, targets, evidence, payload, status, decided_at, note) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL)",
  ).run(
    id,
    input.runId ?? null,
    input.now.toISOString(),
    input.op,
    input.actor ?? MEMORY_PROPOSAL_ACTOR,
    JSON.stringify(input.targets),
    JSON.stringify(input.evidence),
    JSON.stringify(input.payload),
  )
  const stored = getMemoryProposal(db, id)
  if (stored === undefined) throw new Error(`memory proposal ${id} was not stored`)
  return stored
}

export function listMemoryProposals(db: DatabaseSync, status?: MemoryProposalStatus): MemoryProposal[] {
  let rows: unknown[]
  try {
    rows =
      status === undefined
        ? (db.prepare("SELECT * FROM memory_proposals ORDER BY at DESC, id DESC").all() as unknown[])
        : (db.prepare("SELECT * FROM memory_proposals WHERE status = ? ORDER BY at DESC, id DESC").all(status) as unknown[])
  } catch {
    return []
  }
  return rows.map((row) => mapProposal(row))
}

export function getMemoryProposal(db: DatabaseSync, id: string): MemoryProposal | undefined {
  const row = db.prepare("SELECT * FROM memory_proposals WHERE id = ?").get(id)
  return row === undefined ? undefined : mapProposal(row)
}

export function decideMemoryProposal(
  db: DatabaseSync,
  id: string,
  status: MemoryProposalStatus,
  note?: string,
  now: Date = new Date(),
): MemoryProposal | undefined {
  db.prepare("UPDATE memory_proposals SET status = ?, decided_at = ?, note = ? WHERE id = ?").run(
    status,
    now.toISOString(),
    note ?? null,
    id,
  )
  return getMemoryProposal(db, id)
}

export function rejectMemoryProposal(
  db: DatabaseSync,
  id: string,
  note?: string,
  now: Date = new Date(),
): MemoryProposal | undefined {
  const existing = getMemoryProposal(db, id)
  if (existing === undefined || existing.status !== "pending") return undefined
  return decideMemoryProposal(db, id, "rejected", note, now)
}

export function approveMemoryProposal(db: DatabaseSync, id: string, now: Date = new Date()): ApproveOutcome {
  const proposal = getMemoryProposal(db, id)
  if (proposal === undefined) return { ok: false, reason: `no memory proposal ${id}` }
  if (proposal.status !== "pending") return { ok: false, reason: `memory proposal ${id} is already ${proposal.status}`, proposal }
  const parsed = parseOpRequest(proposal.op, proposal.payload)
  if ("error" in parsed) return { ok: false, reason: `memory proposal ${id} cannot be replayed: ${parsed.error}`, proposal }
  const result = applyCompactionOp(db, parsed, { actor: HUMAN_ACTOR, now })
  if (!result.ok) return { ok: false, reason: result.reason, proposal }
  const decided = decideMemoryProposal(db, id, "approved", `approved by ${HUMAN_ACTOR}`, now)
  return { ok: true, proposal: decided ?? proposal, result }
}

function mapProposal(raw: unknown): MemoryProposal {
  const row = isRecord(raw) ? raw : {}
  const status = asString(row.status) ?? "pending"
  const decidedAt = asString(row.decided_at)
  const note = asString(row.note)
  const runId = asString(row.run_id)
  return {
    id: asString(row.id) ?? "",
    ...(runId === undefined ? {} : { runId }),
    at: asString(row.at) ?? "",
    op: asString(row.op) ?? "",
    actor: asString(row.actor) ?? MEMORY_PROPOSAL_ACTOR,
    targets: parseStringList(asString(row.targets)),
    evidence: parseStringList(asString(row.evidence)),
    payload: parsePayload(asString(row.payload)),
    status: (MEMORY_PROPOSAL_STATUSES as readonly string[]).includes(status) ? (status as MemoryProposalStatus) : "pending",
    ...(decidedAt === undefined ? {} : { decidedAt }),
    ...(note === undefined ? {} : { note }),
  }
}

function parseStringList(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === "") return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : []
  } catch {
    return []
  }
}

function parsePayload(raw: string | undefined): Record<string, unknown> {
  if (raw === undefined || raw.trim() === "") return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}
