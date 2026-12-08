import type { DatabaseSync } from "node:sqlite"
import { DEFAULT_MEMORY_EDGE_KIND, addMemoryEdge, cleanEdgeKind } from "./edges.ts"
import { errorMessage } from "./events.ts"
import { reindexMemory, unindexMemory } from "./memory-fts.ts"
import {
  isActiveState,
  isMemoryKind,
  newMemoryId,
  type MemoryKindName,
  type MemoryRow,
  type MemoryState,
  getMemory,
} from "./memories.ts"
import {
  COMPACTION_OP_SAVEPOINT,
  auditMemoryOp,
  newCompactionOpId,
  rollbackSavepoint,
  snapshotMemories,
  type OpContext,
  type OpOutcome,
} from "./compaction-ops.ts"
import {
  REJECT_EVIDENCE,
  REJECT_INVENTED,
  REJECT_OTHER,
  REJECT_PROTECTED,
  REJECT_VISIBILITY,
  MemoryOpRejection,
  rejectCodeOf,
} from "./compaction-reject.ts"
import { foldTags, opTargets, type CompactionOpRequest } from "./compaction-request.ts"
import { memoryHash } from "./memory-text.ts"

export interface CompactedRowFields {
  kind: MemoryKindName
  text: string
  tags: string[]
  importance: number
  pinned: boolean
}

export function applyCompactionOp(db: DatabaseSync, request: CompactionOpRequest, ctx: OpContext): OpOutcome {
  const targets = opTargets(request)
  const before = snapshotMemories(db, targets)
  db.exec(`SAVEPOINT ${COMPACTION_OP_SAVEPOINT}`)
  try {
    const createdId = runOpBody(db, request, ctx)
    const after = snapshotMemories(db, createdId === undefined ? targets : [...targets, createdId])
    db.exec(`RELEASE ${COMPACTION_OP_SAVEPOINT}`)
    auditMemoryOp(db, {
      id: newCompactionOpId(ctx.now),
      ...(ctx.runId === undefined ? {} : { runId: ctx.runId }),
      ...(ctx.proposalId === undefined ? {} : { proposalId: ctx.proposalId }),
      at: ctx.now.toISOString(),
      op: request.op,
      actor: ctx.actor,
      targets,
      ...(createdId === undefined ? {} : { createdId }),
      before,
      after,
      accepted: true,
    })
    return { ok: true, targets, ...(createdId === undefined ? {} : { createdId }) }
  } catch (error) {
    rollbackSavepoint(db, COMPACTION_OP_SAVEPOINT)
    const reason = errorMessage(error)
    auditMemoryOp(db, {
      id: newCompactionOpId(ctx.now),
      ...(ctx.runId === undefined ? {} : { runId: ctx.runId }),
      ...(ctx.proposalId === undefined ? {} : { proposalId: ctx.proposalId }),
      at: ctx.now.toISOString(),
      op: request.op,
      actor: ctx.actor,
      targets,
      before,
      after: [],
      accepted: false,
      rejectReason: reason,
      rejectCode: rejectCodeOf(error),
    })
    return { ok: false, targets, reason, code: rejectCodeOf(error) }
  }
}

function runOpBody(db: DatabaseSync, request: CompactionOpRequest, ctx: OpContext): string | undefined {
  if (request.op === "keep") return runKeep(db, request.ids, ctx)
  if (request.op === "merge") return runMerge(db, request, ctx)
  if (request.op === "supersede") return runSupersede(db, request, ctx)
  if (request.op === "retire") return runRetire(db, request, ctx)
  if (request.op === "edge") return runEdge(db, request, ctx)
  return undefined
}

function runKeep(db: DatabaseSync, ids: readonly string[], ctx: OpContext): undefined {
  for (const id of ids) transition(db, requireRow(db, id, "keep"), "live", {}, ctx)
  return undefined
}

function runRetire(db: DatabaseSync, request: Extract<CompactionOpRequest, { op: "retire" }>, ctx: OpContext): undefined {
  if (request.evidence.length === 0) throw new MemoryOpRejection(REJECT_EVIDENCE, "retire needs evidence")
  for (const id of request.ids) {
    const row = requireRow(db, id, "retire")
    if (row.kind === "decision") {
      throw new MemoryOpRejection(REJECT_PROTECTED, `memory ${id} is a decision: decisions are never retired`)
    }
    transition(db, row, "retired", { reason: reasonOf("retire", request.evidence, ctx, request.note) }, ctx)
    unindexMemory(db, id)
  }
  return undefined
}

function runEdge(db: DatabaseSync, request: Extract<CompactionOpRequest, { op: "edge" }>, ctx: OpContext): undefined {
  const kind = cleanEdgeKind(request.kind) ?? DEFAULT_MEMORY_EDGE_KIND
  const written = addMemoryEdge(db, request.from, request.to, kind, ctx.now)
  if (!written) {
    throw new MemoryOpRejection(REJECT_OTHER, `edge ${request.from} -${kind}-> ${request.to} already exists`)
  }
  return undefined
}

function runSupersede(db: DatabaseSync, request: Extract<CompactionOpRequest, { op: "supersede" }>, ctx: OpContext): string {
  if (request.evidence.length === 0) throw new MemoryOpRejection(REJECT_EVIDENCE, "supersede needs evidence")
  const olds = loadActiveRows(db, request.olds, "supersede")
  const newId = newMemoryId(ctx.now)
  for (const row of olds) {
    transition(db, row, "superseded", { intoId: newId, reason: reasonOf("supersede", request.evidence, ctx) }, ctx)
    unindexMemory(db, row.id)
  }
  const folded = foldProtection(olds, request.importance)
  insertCompactedRow(db, {
    id: newId,
    fields: {
      kind: decisionAware(kindOf(request.kind), olds),
      text: request.text,
      tags: foldTags(olds.flatMap((row) => row.tags), request.tags ?? []),
      importance: folded.importance,
      pinned: folded.pinned,
    },
    ctx,
  })
  return newId
}

function runMerge(db: DatabaseSync, request: Extract<CompactionOpRequest, { op: "merge" }>, ctx: OpContext): string | undefined {
  if (request.ids.length < 2) throw new MemoryOpRejection(REJECT_OTHER, "merge needs at least two members")
  const rows = loadActiveRows(db, request.ids, "merge")
  const into = request.into?.trim() ?? ""
  if (into === "") return mergeIntoNewRow(db, rows, request, ctx)
  return mergeIntoKeeper(db, rows, into, request, ctx)
}

function mergeIntoNewRow(
  db: DatabaseSync,
  rows: readonly MemoryRow[],
  request: Extract<CompactionOpRequest, { op: "merge" }>,
  ctx: OpContext,
): string {
  const newId = newMemoryId(ctx.now)
  for (const row of rows) {
    transition(db, row, "merged", { intoId: newId, reason: reasonOf("merge", [], ctx) }, ctx)
    unindexMemory(db, row.id)
  }
  const folded = foldProtection(rows, request.importance)
  insertCompactedRow(db, {
    id: newId,
    fields: {
      kind: decisionAware(kindOf(rows[0]?.kind), rows),
      text: request.text,
      tags: foldTags(rows.flatMap((row) => row.tags), request.tags ?? []),
      importance: folded.importance,
      pinned: folded.pinned,
    },
    ctx,
  })
  return newId
}

function mergeIntoKeeper(
  db: DatabaseSync,
  rows: readonly MemoryRow[],
  into: string,
  request: Extract<CompactionOpRequest, { op: "merge" }>,
  ctx: OpContext,
): undefined {
  const keeper = getMemory(db, into)
  if (keeper === undefined) throw new MemoryOpRejection(REJECT_INVENTED, `merge into ${into}: not an active memory`)
  if (!isActiveState(keeper.state)) {
    throw new MemoryOpRejection(REJECT_VISIBILITY, `merge into ${into}: not an active memory`)
  }
  const members = rows.some((row) => row.id === into) ? rows : [...rows, keeper]
  for (const row of members) {
    if (row.id === into) continue
    transition(db, row, "merged", { intoId: into, reason: reasonOf("merge", [into], ctx) }, ctx)
    unindexMemory(db, row.id)
  }
  const folded = foldProtection(members, request.importance)
  rewriteKeeper(db, keeper, {
    kind: decisionAware(kindOf(keeper.kind), members),
    text: request.text,
    tags: foldTags(members.flatMap((row) => row.tags), request.tags ?? []),
    importance: folded.importance,
    pinned: folded.pinned,
  })
  return undefined
}

function foldProtection(rows: readonly MemoryRow[], requested: number | undefined): { pinned: boolean; importance: number } {
  const pinned = rows.some((row) => row.pinned)
  const importance = Math.max(requested ?? 0, ...rows.map((row) => row.importance))
  return { pinned, importance }
}

function decisionAware(fallback: MemoryKindName, rows: readonly MemoryRow[]): MemoryKindName {
  return rows.some((row) => row.kind === "decision") ? "decision" : fallback
}

function kindOf(value: string | undefined): MemoryKindName {
  return isMemoryKind(value) ? (value as MemoryKindName) : "fact"
}

function loadActiveRows(db: DatabaseSync, ids: readonly string[], op: string): MemoryRow[] {
  const rows: MemoryRow[] = []
  for (const id of ids) {
    const row = getMemory(db, id)
    if (row === undefined) throw new MemoryOpRejection(REJECT_INVENTED, `${op} member ${id} does not exist`)
    if (!isActiveState(row.state)) {
      throw new MemoryOpRejection(REJECT_VISIBILITY, `${op} member ${id} is ${row.state}, not raw or live`)
    }
    rows.push(row)
  }
  return rows
}

function requireRow(db: DatabaseSync, id: string, op: string): MemoryRow {
  const row = getMemory(db, id)
  if (row === undefined) throw new MemoryOpRejection(REJECT_INVENTED, `${op} target ${id} does not exist`)
  if (!isActiveState(row.state)) {
    throw new MemoryOpRejection(REJECT_VISIBILITY, `${op} target ${id} is ${row.state}, not raw or live`)
  }
  return row
}

interface TransitionOptions {
  intoId?: string
  reason?: OpReason
}

function transition(db: DatabaseSync, row: MemoryRow, state: MemoryState, opts: TransitionOptions, ctx: OpContext): void {
  const intoId = opts.intoId === undefined ? (isActiveState(state) ? null : row.intoId ?? null) : opts.intoId
  const reason = opts.reason === undefined ? row.reason : opts.reason
  const result = db
    .prepare(
      "UPDATE memories SET state = ?, into_id = ?, reason = ?, updated_at = ? " +
        "WHERE id = ? AND state = ? AND updated_at = ?",
    )
    .run(state, intoId, reason === undefined ? null : JSON.stringify(reason), ctx.now.toISOString(), row.id, row.state, row.updatedAt)
  requireOneChange(result, row, `state ${state}`)
}

function rewriteKeeper(db: DatabaseSync, keeper: MemoryRow, fields: CompactedRowFields): void {
  const result = db
    .prepare(
      "UPDATE memories SET kind = ?, text = ?, tags = ?, importance = ?, pinned = ?, normalized_hash = ? " +
        "WHERE id = ? AND state = ? AND updated_at = ?",
    )
    .run(
      fields.kind,
      fields.text,
      JSON.stringify(fields.tags),
      fields.importance,
      fields.pinned ? 1 : 0,
      memoryHash(fields.text),
      keeper.id,
      keeper.state,
      keeper.updatedAt,
    )
  requireOneChange(result, keeper, "merge rewrite")
  if (isActiveState(keeper.state)) reindexMemory(db, keeper.id, { text: keeper.text, tags: keeper.tags })
}

interface InsertCompactedRowInput {
  id: string
  fields: CompactedRowFields
  ctx: OpContext
}

function insertCompactedRow(db: DatabaseSync, input: InsertCompactedRowInput): void {
  const stamp = input.ctx.now.toISOString()
  db.prepare(
    "INSERT INTO memories(id, kind, text, tags, importance, state, into_id, reason, source_from, source_to, " +
      "normalized_hash, pinned, created_at, updated_at, access_count, last_recalled_at) " +
      "VALUES (?, ?, ?, ?, ?, 'live', NULL, NULL, NULL, NULL, ?, ?, ?, ?, 0, NULL)",
  ).run(
    input.id,
    input.fields.kind,
    input.fields.text,
    JSON.stringify(input.fields.tags),
    input.fields.importance,
    memoryHash(input.fields.text),
    input.fields.pinned ? 1 : 0,
    stamp,
    stamp,
  )
  reindexMemory(db, input.id)
}

function requireOneChange(result: { changes?: number | bigint }, row: MemoryRow, what: string): void {
  if (Number(result.changes) === 1) return
  throw new MemoryOpRejection(REJECT_OTHER, `memory ${row.id} changed while the ${what} ran (expected state ${row.state})`)
}

interface OpReason {
  op: string
  evidence: string[]
  note?: string
  runId?: string
}

function reasonOf(op: string, evidence: readonly string[], ctx: OpContext, note?: string): OpReason {
  return {
    op,
    evidence: [...evidence],
    ...(note === undefined || note.trim() === "" ? {} : { note: note.trim() }),
    ...(ctx.runId === undefined ? {} : { runId: ctx.runId }),
  }
}
