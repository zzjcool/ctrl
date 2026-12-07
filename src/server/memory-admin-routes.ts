import type { IncomingMessage, ServerResponse } from "node:http"
import type { DatabaseSync } from "node:sqlite"
import {
  HUMAN_ACTOR,
  MEMORY_PROPOSAL_STATUSES,
  approveMemoryProposal,
  getMemoryProposal,
  listMemoryProposals,
  rejectMemoryProposal,
} from "../memory/compaction-proposals.ts"
import type { MemoryProposal, MemoryProposalStatus } from "../memory/compaction-proposals.ts"
import { pendingProposalCount } from "../memory/compaction-status.ts"
import { rollbackCompactionOps } from "../memory/compaction-rollback.ts"
import type { RollbackSummary } from "../memory/compaction-rollback.ts"
import { getMemory } from "../memory/memories.ts"
import {
  MEMORY_OP_HISTORY_LIMIT,
  MEMORY_OP_HISTORY_MAX,
  listMemoryOpsForTarget,
  readOpRollbackState,
} from "../memory/memory-op-history.ts"
import { HttpError, readJson, sendJson } from "./http.ts"
import { methodNotAllowed, notFound } from "./route-shared.ts"
import type { AppContext } from "./route-shared.ts"

const ID_PATTERN = /^[a-zA-Z0-9_-]{1,80}$/

export function isMemoryAdminPath(segments: string[]): boolean {
  if (segments[1] === "memory-proposals" || segments[1] === "memory-ops") return true
  return segments[1] === "memories" && segments[3] === "ops" && segments[4] === undefined
}

export async function handleMemoryAdminRoutes(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: AppContext,
  url: URL,
  method: string,
  segments: string[],
): Promise<void> {
  const db = memoryDb(ctx)
  if (segments[1] === "memory-proposals") {
    await handleMemoryProposalRoutes(request, response, db, url, method, segments)
    return
  }
  if (segments[1] === "memory-ops") {
    await handleOpRollback(request, response, db, ctx, method, segments)
    return
  }
  await handleOpHistory(response, db, url, method, segments)
}

async function handleMemoryProposalRoutes(
  request: IncomingMessage,
  response: ServerResponse,
  db: DatabaseSync,
  url: URL,
  method: string,
  segments: string[],
): Promise<void> {
  const id = segments[2]
  const action = segments[3]
  if (segments[4] !== undefined) {
    notFound(response)
    return
  }
  if (id === undefined) {
    handleProposalList(response, db, url, method)
    return
  }
  if (!ID_PATTERN.test(id)) throw new HttpError(400, "invalid memory proposal id")
  if (action !== "approve" && action !== "reject") {
    notFound(response)
    return
  }
  if (method !== "POST") {
    methodNotAllowed(response, method, ["POST"])
    return
  }
  if (action === "approve") {
    await approveRoute(request, response, db, id)
    return
  }
  await rejectRoute(request, response, db, id)
}

function handleProposalList(response: ServerResponse, db: DatabaseSync, url: URL, method: string): void {
  if (method !== "GET") {
    methodNotAllowed(response, method, ["GET"])
    return
  }
  const status = statusParam(url)
  const proposals = listMemoryProposals(db, status)
  sendJson(response, 200, { proposals: proposals.map(proposalView), count: proposals.length, pending: pendingProposalCount(db) })
}

function statusParam(url: URL): MemoryProposalStatus | undefined {
  const raw = (url.searchParams.get("status") ?? "").trim()
  if (raw === "") return undefined
  if (!(MEMORY_PROPOSAL_STATUSES as readonly string[]).includes(raw)) {
    throw new HttpError(400, `status must be one of ${MEMORY_PROPOSAL_STATUSES.join(", ")}`)
  }
  return raw as MemoryProposalStatus
}

async function approveRoute(request: IncomingMessage, response: ServerResponse, db: DatabaseSync, id: string): Promise<void> {
  await readJson(request)
  const existing = getMemoryProposal(db, id)
  if (existing === undefined) throw new HttpError(404, `no memory proposal ${id}`)
  if (existing.status !== "pending") {
    sendJson(response, 200, {
      proposal: proposalView(existing),
      result: null,
      paste: proposalPaste(existing),
      alreadyDecided: true,
    })
    return
  }
  const outcome = approveMemoryProposal(db, id, new Date())
  if (!outcome.ok) {
    throw new HttpError(409, outcome.reason)
  }
  sendJson(response, 200, {
    proposal: proposalView(outcome.proposal),
    result: { op: existing.op, targets: outcome.result.targets, createdId: outcome.result.ok ? outcome.result.createdId ?? null : null },
    paste: outcome.paste === undefined ? proposalPaste(outcome.proposal) : outcome.paste,
    alreadyDecided: false,
  })
}

async function rejectRoute(request: IncomingMessage, response: ServerResponse, db: DatabaseSync, id: string): Promise<void> {
  const body = await readJson(request)
  const note = typeof body.note === "string" && body.note.trim() !== "" ? body.note.trim() : undefined
  const existing = getMemoryProposal(db, id)
  if (existing === undefined) throw new HttpError(404, `no memory proposal ${id}`)
  if (existing.status !== "pending") {
    sendJson(response, 200, {
      proposal: proposalView(existing),
      result: null,
      paste: proposalPaste(existing),
      alreadyDecided: true,
    })
    return
  }
  const decided = rejectMemoryProposal(db, id, note, new Date())
  if (decided === undefined) throw new HttpError(409, `memory proposal ${id} changed while it was being rejected`)
  sendJson(response, 200, {
    proposal: proposalView(decided),
    result: null,
    paste: proposalPaste(decided),
    alreadyDecided: false,
  })
}

async function handleOpRollback(
  request: IncomingMessage,
  response: ServerResponse,
  db: DatabaseSync,
  ctx: AppContext,
  method: string,
  segments: string[],
): Promise<void> {
  if (segments[3] !== "rollback" || segments[4] !== undefined) {
    notFound(response)
    return
  }
  if (method !== "POST") {
    methodNotAllowed(response, method, ["POST"])
    return
  }
  const opId = segments[2]
  if (opId === undefined || !ID_PATTERN.test(opId)) throw new HttpError(400, "invalid memory op id")
  await readJson(request)
  const state = readOpRollbackState(db, opId)
  if (!state.found || state.row === undefined) throw new HttpError(404, state.reason ?? `no memory op ${opId}`)
  if (state.row.isRollback) throw new HttpError(400, `op ${opId} is a rollback: rolling back a rollback is not a thing`)
  if (!state.row.accepted) throw new HttpError(409, `op ${opId} was rejected, so there is nothing to undo`)
  if (state.row.rolledBackAt !== null) {
    throw new HttpError(409, `op ${opId} was already rolled back at ${state.row.rolledBackAt}`)
  }
  const summary = rollbackCompactionOps(db, { opId, actor: HUMAN_ACTOR, agentHome: ctx.agentHome, now: new Date() })
  if (summary.replayed === 0) {
    throw new HttpError(409, summary.reason ?? `nothing was replayed for op ${opId}`)
  }
  if (!summary.ok) {
    sendJson(response, 500, {
      error: summary.reason ?? `the rollback of op ${opId} only half finished`,
      rollback: rollbackView(opId, summary),
    })
    return
  }
  sendJson(response, 200, { rollback: rollbackView(opId, summary) })
}

function historyLimit(url: URL): number {
  const raw = (url.searchParams.get("limit") ?? "").trim()
  if (raw === "") return MEMORY_OP_HISTORY_LIMIT
  if (!/^\d+$/u.test(raw)) throw new HttpError(400, `limit must be an integer between 1 and ${MEMORY_OP_HISTORY_MAX}`)
  const parsed = Number.parseInt(raw, 10)
  if (parsed < 1 || parsed > MEMORY_OP_HISTORY_MAX) {
    throw new HttpError(400, `limit must be an integer between 1 and ${MEMORY_OP_HISTORY_MAX}`)
  }
  return parsed
}

function handleOpHistory(response: ServerResponse, db: DatabaseSync, url: URL, method: string, segments: string[]): void {
  const id = segments[2]
  if (segments[3] !== "ops" || segments[4] !== undefined || id === undefined) {
    notFound(response)
    return
  }
  if (method !== "GET") {
    methodNotAllowed(response, method, ["GET"])
    return
  }
  if (!ID_PATTERN.test(id)) throw new HttpError(400, "invalid memory id")
  if (getMemory(db, id) === undefined) throw new HttpError(404, `no memory ${id}`)
  const ops = listMemoryOpsForTarget(db, id, historyLimit(url))
  sendJson(response, 200, { id, ops, count: ops.length })
}

function rollbackView(opId: string, summary: RollbackSummary): Record<string, unknown> {
  return {
    opId,
    ok: summary.ok,
    replayed: summary.replayed,
    restored: summary.restored,
    deleted: summary.deleted,
    edgesRemoved: summary.edgesRemoved,
    proposalsReset: summary.proposalsReset,
    conflicts: summary.conflicts,
    missing: summary.missing,
    kept: summary.kept,
    profiles: summary.profiles,
    profilesRemoved: summary.profilesRemoved,
    reason: summary.reason ?? null,
  }
}

function proposalPaste(proposal: MemoryProposal): { section?: string; text: string } | null {
  if (proposal.op !== "promote") return null
  const target = proposal.payload.target
  if (target !== "agents_md") return null
  const text = typeof proposal.payload.text === "string" ? proposal.payload.text : ""
  const section = typeof proposal.payload.section === "string" ? proposal.payload.section : undefined
  return { ...(section === undefined ? {} : { section }), text }
}

function proposalView(proposal: MemoryProposal): Record<string, unknown> {
  return {
    id: proposal.id,
    runId: proposal.runId ?? null,
    at: proposal.at,
    op: proposal.op,
    actor: proposal.actor,
    targets: proposal.targets,
    evidence: proposal.evidence,
    status: proposal.status,
    decidedAt: proposal.decidedAt ?? null,
    note: proposal.note ?? null,
    paste: proposalPaste(proposal),
  }
}

function memoryDb(ctx: AppContext): DatabaseSync {
  const db = ctx.memory.handle()
  if (db === undefined) {
    throw new HttpError(503, `memory database unavailable${ctx.memory.error !== undefined ? `: ${ctx.memory.error}` : ""}`)
  }
  return db
}
