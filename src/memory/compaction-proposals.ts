import type { DatabaseSync } from "node:sqlite"
import { isRecord } from "./events.ts"
import { applyCompactionOp } from "./compaction-exec.ts"
import { opTargets, parseOpRequest, type CompactionOpRequest } from "./compaction-request.ts"
import { evidenceProblems } from "./compaction-guards.ts"
import { getMemory } from "./memories.ts"
import { asString, newPrefixedId, parseStringList } from "./values.ts"
import type { OpOutcome } from "./compaction-ops.ts"

export const MEMORY_PROPOSAL_STATUSES = ["pending", "approved", "rejected"] as const

export type MemoryProposalStatus = (typeof MEMORY_PROPOSAL_STATUSES)[number]

const MEMORY_PROPOSAL_ACTOR = "compactor"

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
  note?: string
  now: Date
}

export type ApproveOutcome =
  | { ok: true; proposal: MemoryProposal; result: OpOutcome; paste?: AgentsMdPaste }
  | { ok: false; reason: string; proposal?: MemoryProposal }

export interface AgentsMdPaste {
  section?: string
  text: string
}

export const AGENTS_MD_PASTE_NOTE =
  "AGENTS.md belongs to the human and no agent writes it: paste this section and text into AGENTS.md by hand"

function newMemoryProposalId(now: Date): string {
  return newPrefixedId("mprop", now)
}

export interface InsertedProposal {
  proposal: MemoryProposal
  duplicate: boolean
}

export function insertMemoryProposal(db: DatabaseSync, input: MemoryProposalInput): MemoryProposal {
  return insertMemoryProposalOnce(db, input).proposal
}

export function insertMemoryProposalOnce(db: DatabaseSync, input: MemoryProposalInput): InsertedProposal {
  const existing = pendingProposal(db, input)
  if (existing !== undefined) return { proposal: existing, duplicate: true }
  const targets = JSON.stringify(input.targets)
  const id = newMemoryProposalId(input.now)
  db.prepare(
    "INSERT INTO memory_proposals(id, run_id, at, op, actor, targets, evidence, payload, status, decided_at, note) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?)",
  ).run(
    id,
    input.runId ?? null,
    input.now.toISOString(),
    input.op,
    input.actor ?? MEMORY_PROPOSAL_ACTOR,
    targets,
    JSON.stringify(input.evidence),
    JSON.stringify(input.payload),
    input.note ?? null,
  )
  const stored = getMemoryProposal(db, id)
  if (stored === undefined) throw new Error(`memory proposal ${id} was not stored`)
  return { proposal: stored, duplicate: false }
}

function pendingProposal(db: DatabaseSync, input: MemoryProposalInput): MemoryProposal | undefined {
  const runClause = input.runId === undefined ? "run_id IS NULL" : "run_id = ?"
  const values: string[] = input.runId === undefined ? [] : [input.runId]
  const rows = db
    .prepare(`SELECT * FROM memory_proposals WHERE ${runClause} AND op = ? AND status = 'pending' ORDER BY at ASC`)
    .all(...values, input.op) as unknown[]
  const wanted = targetKey(input.targets)
  const wantedPayload = input.op === "promote" ? payloadKey(input.payload) : undefined
  for (const row of rows) {
    const proposal = mapProposal(row)
    if (targetKey(proposal.targets) !== wanted) continue
    if (wantedPayload !== undefined && payloadKey(proposal.payload) !== wantedPayload) continue
    return proposal
  }
  return undefined
}

function payloadKey(payload: Record<string, unknown>): string {
  const target = typeof payload.target === "string" ? payload.target : ""
  const section = typeof payload.section === "string" ? payload.section : ""
  const mode = typeof payload.mode === "string" ? payload.mode : ""
  const text = typeof payload.text === "string" ? payload.text : ""
  return JSON.stringify([target, section, mode, text])
}

function targetKey(targets: readonly string[]): string {
  return [...new Set(targets)].sort().join("\u0000")
}

export function listMemoryProposals(db: DatabaseSync, status?: MemoryProposalStatus): MemoryProposal[] {
  const rows =
    status === undefined
      ? (db.prepare("SELECT * FROM memory_proposals ORDER BY at DESC, rowid DESC").all() as unknown[])
      : (db.prepare("SELECT * FROM memory_proposals WHERE status = ? ORDER BY at DESC, rowid DESC").all(status) as unknown[])
  return rows.map((row) => mapProposal(row))
}

export function getMemoryProposal(db: DatabaseSync, id: string): MemoryProposal | undefined {
  const row = db.prepare("SELECT * FROM memory_proposals WHERE id = ?").get(id)
  return row === undefined ? undefined : mapProposal(row)
}

function decideMemoryProposal(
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
  if ("error" in parsed) return refuse(db, proposal, `cannot be replayed: ${parsed.error}`, now)
  const blocked = approvalProblems(db, parsed)
  if (blocked !== undefined) return refuse(db, proposal, blocked, now)
  const result = applyCompactionOp(db, parsed, {
    actor: HUMAN_ACTOR,
    ...(proposal.runId === undefined ? {} : { runId: proposal.runId }),
    proposalId: proposal.id,
    now,
  })
  if (!result.ok) return { ok: false, reason: result.reason, proposal }
  if (parsed.op === "promote") {
    const decided = decideMemoryProposal(db, id, "approved", AGENTS_MD_PASTE_NOTE, now)
    return { ok: true, proposal: decided ?? proposal, result, paste: agentsMdPaste(parsed) }
  }
  const decided = decideMemoryProposal(db, id, "approved", `approved by ${HUMAN_ACTOR}`, now)
  return { ok: true, proposal: decided ?? proposal, result }
}

function agentsMdPaste(request: Extract<CompactionOpRequest, { op: "promote" }>): AgentsMdPaste {
  return {
    ...(request.section === undefined ? {} : { section: request.section }),
    text: request.text,
  }
}

function refuse(db: DatabaseSync, proposal: MemoryProposal, reason: string, now: Date): ApproveOutcome {
  const decided = decideMemoryProposal(db, proposal.id, "rejected", `approval refused: ${reason}`, now)
  return { ok: false, reason: `memory proposal ${proposal.id} was refused: ${reason}`, ...(decided === undefined ? {} : { proposal: decided }) }
}

function approvalProblems(db: DatabaseSync, request: CompactionOpRequest): string | undefined {
  if (request.op === "promote") return undefined
  const problems = targetProblems(db, opTargets(request))
  if (request.op === "retire") {
    problems.push(...evidenceProblems(db, request.evidence, undefined), ...decisionProblems(db, request.ids))
  }
  if (request.op === "supersede") problems.push(...evidenceProblems(db, request.evidence, request.olds))
  return problems.length === 0 ? undefined : problems.join("; ")
}

function targetProblems(db: DatabaseSync, ids: readonly string[]): string[] {
  const problems: string[] = []
  for (const id of ids) {
    const row = getMemory(db, id)
    if (row === undefined) {
      problems.push(`${id} no longer exists`)
      continue
    }
    if (row.state !== "raw" && row.state !== "live") problems.push(`${id} is ${row.state}, not raw or live`)
  }
  return problems
}

function decisionProblems(db: DatabaseSync, ids: readonly string[]): string[] {
  const problems: string[] = []
  for (const id of ids) {
    if (getMemory(db, id)?.kind === "decision") problems.push(`${id} is a decision: decisions are never retired, not even by a human`)
  }
  return problems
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

function parsePayload(raw: string | undefined): Record<string, unknown> {
  if (raw === undefined || raw.trim() === "") return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}
