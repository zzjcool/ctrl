import type { DatabaseSync } from "node:sqlite"
import { DEFAULT_MEMORY_EDGE_KIND, addMemoryEdge, cleanEdgeKind } from "./edges.ts"
import { errorMessage } from "./events.ts"
import { reindexMemory, unindexMemory } from "./memory-fts.ts"
import {
  DEFAULT_IMPORTANCE,
  MAX_MEMORY_TAGS,
  MAX_MEMORY_TEXT,
  MEMORY_KINDS,
  getMemory,
  isActiveState,
  isMemoryKind,
  newMemoryId,
  setMemoryState,
  type MemoryKindName,
  type MemoryRow,
} from "./memories.ts"
import { memoryHash } from "./memory-text.ts"
import { asNumber, asString } from "./values.ts"

export const COMPACTION_OP_SAVEPOINT = "compaction_op"

export const COMPACTION_OP_NAMES = ["keep", "merge", "supersede", "retire", "edge", "promote"] as const
export type CompactionOpName = (typeof COMPACTION_OP_NAMES)[number]

export const COMPACTION_PROMOTE_TARGETS = ["profile", "agents_md"] as const
export type CompactionPromoteTarget = (typeof COMPACTION_PROMOTE_TARGETS)[number]

export interface OpKeep {
  op: "keep"
  ids: string[]
}

export interface OpMerge {
  op: "merge"
  ids: string[]
  into?: string
  text: string
  tags?: string[]
  importance?: number
}

export interface OpSupersede {
  op: "supersede"
  olds: string[]
  kind: string
  text: string
  tags?: string[]
  importance?: number
  evidence: string[]
}

export interface OpRetire {
  op: "retire"
  ids: string[]
  evidence: string[]
  note?: string
}

export interface OpEdge {
  op: "edge"
  from: string
  to: string
  kind: string
}

export interface OpPromote {
  op: "promote"
  target: CompactionPromoteTarget
  section?: string
  text: string
  evidence: string[]
}

export type CompactionOpRequest = OpKeep | OpMerge | OpSupersede | OpRetire | OpEdge | OpPromote

export interface MemorySnapshot {
  id: string
  state: string
  into_id: string | null
  text: string
  tags: string[]
  importance: number
}

export interface OpContext {
  actor: string
  runId?: string
  now: Date
}

export interface OpSuccess {
  ok: true
  targets: string[]
  createdId?: string
}

export interface OpFailure {
  ok: false
  targets: string[]
  reason: string
}

export type OpOutcome = OpSuccess | OpFailure

export interface MemoryOpRecord {
  id: string
  runId?: string
  at: string
  op: string
  actor: string
  targets: string[]
  createdId?: string
  before: MemorySnapshot[]
  after: MemorySnapshot[]
  accepted: boolean
  rejectReason?: string
}

interface MergeFields {
  text: string
  tags: string[]
  importance: number
}

export function isCompactionOpName(value: unknown): value is CompactionOpName {
  return typeof value === "string" && (COMPACTION_OP_NAMES as readonly string[]).includes(value)
}

export function cleanIdList(value: unknown, limit: number = 20): string[] {
  const raw = Array.isArray(value) ? value : []
  const out: string[] = []
  for (const entry of raw) {
    const id = typeof entry === "string" ? entry.trim() : ""
    if (id === "" || out.includes(id)) continue
    out.push(id)
    if (out.length >= limit) break
  }
  return out
}

export function cleanStringList(value: unknown, limit: number = 20): string[] {
  return cleanIdList(value, limit)
}

export function foldTags(base: readonly string[], extra: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const tag of [...base, ...extra]) {
    const clean = typeof tag === "string" ? tag.trim().slice(0, 64) : ""
    if (clean === "" || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= MAX_MEMORY_TAGS) break
  }
  return out
}

export function parseCompactionOp<K extends CompactionOpName>(
  op: K,
  args: Record<string, unknown>,
): Extract<CompactionOpRequest, { op: K }> | { error: string } {
  const parsed = parseOpRequest(op, args)
  if ("error" in parsed) return parsed
  if (parsed.op !== op) return { error: `op ${parsed.op} cannot answer for ${op}` }
  return parsed as Extract<CompactionOpRequest, { op: K }>
}

export function parseOpRequest(op: unknown, args: Record<string, unknown>): CompactionOpRequest | { error: string } {
  if (!isCompactionOpName(op)) return { error: `unknown op ${JSON.stringify(op)}` }
  if (op === "keep") {
    const ids = cleanIdList(args.ids)
    return ids.length === 0 ? { error: "memory_keep needs ids" } : { op, ids }
  }
  if (op === "retire") {
    const ids = cleanIdList(args.ids)
    if (ids.length === 0) return { error: "memory_retire needs ids" }
    const note = asString(args.note)?.trim()
    return { op, ids, evidence: cleanStringList(args.evidence), ...(note === undefined || note === "" ? {} : { note }) }
  }
  if (op === "edge") {
    const from = asString(args.from)?.trim() ?? ""
    const to = asString(args.to)?.trim() ?? ""
    const kind = cleanEdgeKind(args.kind) ?? (args.kind === undefined ? DEFAULT_MEMORY_EDGE_KIND : undefined)
    if (from === "" || to === "") return { error: "memory_edge needs from and to" }
    if (kind === undefined) return { error: `memory_edge kind must be related, refines, contradicts, supports or derives` }
    return { op, from, to, kind }
  }
  if (op === "promote") {
    const target = asString(args.target)?.trim().toLowerCase() ?? ""
    if (!(COMPACTION_PROMOTE_TARGETS as readonly string[]).includes(target)) {
      return { error: `memory_promote target must be profile or agents_md` }
    }
    const text = asString(args.text)?.trim() ?? ""
    if (text === "") return { error: "memory_promote needs text" }
    if (Array.from(text).length > MAX_MEMORY_TEXT) return { error: `memory_promote text is over ${MAX_MEMORY_TEXT} characters` }
    const section = asString(args.section)?.trim()
    return {
      op,
      target: target as CompactionPromoteTarget,
      ...(section === undefined || section === "" ? {} : { section }),
      text,
      evidence: cleanStringList(args.evidence),
    }
  }
  return parseTextOp(op, args)
}

function parseTextOp(op: "merge" | "supersede", args: Record<string, unknown>): CompactionOpRequest | { error: string } {
  const ids = cleanIdList(op === "merge" ? args.ids : args.olds)
  if (ids.length === 0) return { error: `${op === "merge" ? "memory_merge needs ids" : "memory_supersede needs olds"}` }
  const text = asString(args.text)?.trim() ?? ""
  if (text === "") return { error: `${op} needs text` }
  if (Array.from(text).length > MAX_MEMORY_TEXT) return { error: `${op} text is over ${MAX_MEMORY_TEXT} characters` }
  const tags = cleanStringList(args.tags, MAX_MEMORY_TAGS + 1)
  const importance = asNumber(args.importance)
  if (op === "merge") {
    const into = asString(args.into)?.trim()
    return {
      op,
      ids,
      ...(into === undefined || into === "" ? {} : { into }),
      text,
      tags,
      importance: clampImportance(importance),
    }
  }
  const kind = asString(args.kind)?.trim() ?? ""
  if (!isMemoryKind(kind)) return { error: `memory_supersede kind must be one of ${MEMORY_KINDS.join(", ")}` }
  return { op, olds: ids, kind, text, tags, importance: clampImportance(importance), evidence: cleanStringList(args.evidence) }
}

function clampImportance(value: number | undefined): number {
  if (value === undefined) return DEFAULT_IMPORTANCE
  return Math.max(0, Math.min(1, value))
}

export function opTargets(request: CompactionOpRequest): string[] {
  if (request.op === "edge") return [request.from, request.to]
  if (request.op === "supersede") return [...request.olds]
  if (request.op === "promote") return []
  const into = request.op === "merge" && request.into !== undefined && !request.ids.includes(request.into) ? [request.into] : []
  return [...request.ids, ...into]
}

export function newCompactionOpId(now: Date): string {
  return `mop-${Math.max(0, now.getTime()).toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

export function toSnapshot(row: MemoryRow): MemorySnapshot {
  return {
    id: row.id,
    state: row.state,
    into_id: row.intoId ?? null,
    text: row.text,
    tags: [...row.tags],
    importance: row.importance,
  }
}

export function snapshotMemories(db: DatabaseSync, ids: readonly string[]): MemorySnapshot[] {
  const out: MemorySnapshot[] = []
  for (const id of ids) {
    const row = getMemory(db, id)
    if (row !== undefined) out.push(toSnapshot(row))
  }
  return out
}

export function auditMemoryOp(db: DatabaseSync, record: MemoryOpRecord): boolean {
  try {
    db.prepare(
      "INSERT INTO memory_ops(id, run_id, at, op, actor, targets, created_id, before, after, accepted, reject_reason) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      record.id,
      record.runId ?? null,
      record.at,
      record.op,
      record.actor,
      JSON.stringify(record.targets),
      record.createdId ?? null,
      JSON.stringify(record.before),
      JSON.stringify(record.after),
      record.accepted ? 1 : 0,
      record.rejectReason ?? null,
    )
    return true
  } catch (error) {
    process.stderr.write(`ctrl: memory_ops write failed (${record.op}): ${errorMessage(error)}\n`)
    return false
  }
}

export function auditRejectedOp(
  db: DatabaseSync,
  input: { runId?: string; actor: string; now: Date; op: string; targets: readonly string[]; reason: string },
): void {
  auditMemoryOp(db, {
    id: newCompactionOpId(input.now),
    ...(input.runId === undefined ? {} : { runId: input.runId }),
    at: input.now.toISOString(),
    op: input.op,
    actor: input.actor,
    targets: [...input.targets],
    before: snapshotMemories(db, input.targets),
    after: [],
    accepted: false,
    rejectReason: input.reason,
  })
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
    rollbackSavepoint(db)
    const reason = errorMessage(error)
    auditMemoryOp(db, {
      id: newCompactionOpId(ctx.now),
      ...(ctx.runId === undefined ? {} : { runId: ctx.runId }),
      at: ctx.now.toISOString(),
      op: request.op,
      actor: ctx.actor,
      targets,
      before,
      after: [],
      accepted: false,
      rejectReason: reason,
    })
    return { ok: false, targets, reason }
  }
}

function rollbackSavepoint(db: DatabaseSync): void {
  try {
    db.exec(`ROLLBACK TO ${COMPACTION_OP_SAVEPOINT}`)
    db.exec(`RELEASE ${COMPACTION_OP_SAVEPOINT}`)
  } catch (error) {
    process.stderr.write(`ctrl: compaction op rollback failed: ${errorMessage(error)}\n`)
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
  for (const id of ids) {
    setMemoryState(db, id, "live", { reason: reasonOf("keep", [], ctx) }, ctx.now)
  }
  return undefined
}

function runRetire(db: DatabaseSync, request: OpRetire, ctx: OpContext): undefined {
  for (const id of request.ids) {
    const state = setMemoryState(db, id, "retired", { reason: reasonOf("retire", request.evidence, ctx) }, ctx.now)
    if (state !== undefined) unindexMemory(db, id)
  }
  return undefined
}

function runEdge(db: DatabaseSync, request: OpEdge, ctx: OpContext): undefined {
  const written = addMemoryEdge(db, request.from, request.to, request.kind, ctx.now)
  if (!written) throw new Error(`edge ${request.from} -${request.kind}-> ${request.to} already exists`)
  return undefined
}

function runSupersede(db: DatabaseSync, request: OpSupersede, ctx: OpContext): string {
  if (request.evidence.length === 0) throw new Error("supersede needs evidence")
  const newId = newMemoryId(ctx.now)
  for (const id of request.olds) {
    setMemoryState(db, id, "superseded", { intoId: newId, reason: reasonOf("supersede", request.evidence, ctx) }, ctx.now)
    unindexMemory(db, id)
  }
  const tags = foldTags(collectTags(db, request.olds), request.tags ?? [])
  insertCompactedRow(db, {
    id: newId,
    kind: isMemoryKind(request.kind) ? (request.kind as MemoryKindName) : "fact",
    fields: { text: request.text, tags, importance: request.importance ?? DEFAULT_IMPORTANCE },
    ctx,
  })
  return newId
}

function runMerge(db: DatabaseSync, request: OpMerge, ctx: OpContext): string | undefined {
  if (request.ids.length < 2) throw new Error("merge needs at least two members")
  const rows = loadActiveRows(db, request.ids)
  const into = request.into?.trim() ?? ""
  if (into === "") return mergeIntoNewRow(db, rows, request, ctx)
  const keeper = getMemory(db, into)
  if (keeper === undefined || !isActiveState(keeper.state)) throw new Error(`merge into ${into}: not an active memory`)
  const fields: MergeFields = {
    text: request.text,
    tags: foldTags(
      [...(request.ids.includes(into) ? [] : keeper.tags), ...rows.flatMap((row) => row.tags)],
      request.tags ?? [],
    ),
    importance: Math.max(request.importance ?? DEFAULT_IMPORTANCE, keeper.importance, ...rows.map((row) => row.importance)),
  }
  for (const row of rows) {
    if (row.id === into) continue
    setMemoryState(db, row.id, "merged", { intoId: into, reason: reasonOf("merge", [into], ctx) }, ctx.now)
    unindexMemory(db, row.id)
  }
  rewriteMemoryText(db, keeper.id, fields, ctx.now)
  return undefined
}

function mergeIntoNewRow(db: DatabaseSync, rows: readonly MemoryRow[], request: OpMerge, ctx: OpContext): string {
  const newId = newMemoryId(ctx.now)
  for (const row of rows) {
    setMemoryState(db, row.id, "merged", { intoId: newId, reason: reasonOf("merge", [], ctx) }, ctx.now)
    unindexMemory(db, row.id)
  }
  const first = rows[0]
  insertCompactedRow(db, {
    id: newId,
    kind: first === undefined ? "fact" : kindOfRow(first),
    fields: {
      text: request.text,
      tags: foldTags(rows.flatMap((row) => row.tags), request.tags ?? []),
      importance: Math.max(request.importance ?? DEFAULT_IMPORTANCE, ...rows.map((row) => row.importance)),
    },
    ctx,
  })
  return newId
}

function kindOfRow(row: MemoryRow): MemoryKindName {
  return isMemoryKind(row.kind) ? (row.kind as MemoryKindName) : "fact"
}

function loadActiveRows(db: DatabaseSync, ids: readonly string[]): MemoryRow[] {
  const rows: MemoryRow[] = []
  for (const id of ids) {
    const row = getMemory(db, id)
    if (row === undefined) throw new Error(`merge member ${id} does not exist`)
    if (!isActiveState(row.state)) throw new Error(`merge member ${id} is ${row.state}, not raw or live`)
    rows.push(row)
  }
  return rows
}

function collectTags(db: DatabaseSync, ids: readonly string[]): string[] {
  const tags: string[] = []
  for (const id of ids) {
    const row = getMemory(db, id)
    if (row !== undefined) tags.push(...row.tags)
  }
  return tags
}

interface InsertCompactedRowInput {
  id: string
  kind: MemoryKindName
  fields: MergeFields
  ctx: OpContext
}

function insertCompactedRow(db: DatabaseSync, input: InsertCompactedRowInput): void {
  const stamp = input.ctx.now.toISOString()
  db.prepare(
    "INSERT INTO memories(id, kind, text, tags, importance, state, into_id, reason, source_from, source_to, " +
      "normalized_hash, pinned, created_at, updated_at, access_count, last_recalled_at) " +
      "VALUES (?, ?, ?, ?, ?, 'live', NULL, NULL, NULL, NULL, ?, 0, ?, ?, 0, NULL)",
  ).run(
    input.id,
    input.kind,
    input.fields.text,
    JSON.stringify(input.fields.tags),
    input.fields.importance,
    memoryHash(input.fields.text),
    stamp,
    stamp,
  )
  reindexMemory(db, input.id)
}

function rewriteMemoryText(db: DatabaseSync, id: string, fields: MergeFields, now: Date): void {
  const existing = getMemory(db, id)
  if (existing === undefined) throw new Error(`memory ${id} vanished before the merge rewrite`)
  db.prepare(
    "UPDATE memories SET text = ?, tags = ?, importance = ?, normalized_hash = ?, updated_at = ? WHERE id = ?",
  ).run(
    fields.text,
    JSON.stringify(fields.tags),
    fields.importance,
    memoryHash(fields.text),
    now.toISOString(),
    id,
  )
  if (isActiveState(existing.state)) reindexMemory(db, id, { text: existing.text, tags: existing.tags })
}

function reasonOf(op: string, evidence: readonly string[], ctx: OpContext): { op: string; evidence: string[]; runId?: string } {
  return { op, evidence: [...evidence], ...(ctx.runId === undefined ? {} : { runId: ctx.runId }) }
}
