import {
  consumeFocusRevision,
  isFocusRevisionKind,
  isFocusRevisionStatus,
  requeueFocusRevision,
  revisionText,
  steerFocusRevision,
} from "../kernel/focus/revisions.ts"
import type { FocusRevision, FocusRevisionKind, FocusRevisionStatus } from "../kernel/focus/revisions.ts"
import { cleanFocusField } from "../kernel/focus/state.ts"
import type { FocusItem } from "../kernel/focus/types.ts"
import { isRecord } from "./events.ts"
import { newFocusRevisionId } from "./focus-ids.ts"
import {
  focusLoopCountRow,
  insertFocusOriginRow,
  insertFocusRevisionRow,
  listAllFocusRevisionRows,
  listFocusIdRowsByOriginSeq,
  listFocusOriginIndexRows,
  listFocusOriginRows,
  listFocusRevisionRows,
  listPendingFocusRevisionCountRows,
  readFocusRevisionRow,
  readFocusRow,
  supersedeOpenFocusRevisionRows,
  transaction,
  writeFocusRevisionRow,
  type MemoryDb,
} from "./store-focus.ts"

export {
  FOCUS_REVISION_KINDS,
  FOCUS_REVISION_STATUSES,
  MAX_FOCUS_REVISION_TEXT,
  isFocusRevisionKind,
  isFocusRevisionStatus,
  revisionText,
} from "../kernel/focus/revisions.ts"
export type { FocusRevision, FocusRevisionKind, FocusRevisionStatus } from "../kernel/focus/revisions.ts"

export function sqlInteger(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === "bigint") return Number(value)
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number.parseInt(value, 10)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function normalFocusSeq(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : sqlInteger(value)
  if (parsed === undefined || !Number.isInteger(parsed) || parsed < 0) return undefined
  return parsed
}

function focusOriginIndex(db: MemoryDb): Map<string, number[]> {
  const index = new Map<string, number[]>()
  for (const raw of listFocusOriginIndexRows(db) as unknown[]) {
    const row = isRecord(raw) ? raw : {}
    const id = typeof row.focus_id === "string" ? row.focus_id : ""
    const seq = normalFocusSeq(row.seq)
    if (id === "" || seq === undefined) continue
    const bucket = index.get(id)
    if (bucket === undefined) index.set(id, [seq])
    else bucket.push(seq)
  }
  return index
}

function pendingRevisionIndex(db: MemoryDb): Map<string, number> {
  const index = new Map<string, number>()
  for (const raw of listPendingFocusRevisionCountRows(db) as unknown[]) {
    const row = isRecord(raw) ? raw : {}
    const id = typeof row.focus_id === "string" ? row.focus_id : ""
    const count = sqlInteger(row.n)
    if (id === "" || count === undefined || count <= 0) continue
    index.set(id, count)
  }
  return index
}

export function withFocusLedgers(db: MemoryDb, items: FocusItem[]): FocusItem[] {
  if (items.length === 0) return items
  const origins = focusOriginIndex(db)
  const revisions = pendingRevisionIndex(db)
  return items.map((item) => {
    const seqs = origins.get(item.id)
    const waiting = revisions.get(item.id)
    return {
      ...item,
      ...(seqs === undefined ? {} : { originSeqs: [...seqs] }),
      ...(waiting === undefined ? {} : { pendingRevisions: waiting }),
    }
  })
}

export function recordFocusOrigins(
  db: MemoryDb,
  focusId: string,
  seqs: readonly number[],
  now: Date = new Date(),
): number[] {
  const stamp = now.toISOString()
  const recorded: number[] = []
  const seen = new Set<number>(listFocusOrigins(db, focusId))
  for (const raw of seqs) {
    const seq = normalFocusSeq(raw)
    if (seq === undefined || seen.has(seq)) continue
    seen.add(seq)
    insertFocusOriginRow(db, { focusId, seq, createdAt: stamp })
    recorded.push(seq)
  }
  return recorded
}

export function listFocusOrigins(db: MemoryDb, focusId: string): number[] {
  const seqs: number[] = []
  for (const raw of listFocusOriginRows(db, focusId) as unknown[]) {
    const row = isRecord(raw) ? raw : {}
    const seq = normalFocusSeq(row.seq)
    if (seq !== undefined) seqs.push(seq)
  }
  return seqs.sort((a, b) => a - b)
}

export function listFocusIdsByOriginSeq(db: MemoryDb, seq: number): string[] {
  const wanted = normalFocusSeq(seq)
  if (wanted === undefined) return []
  const ids: string[] = []
  for (const raw of listFocusIdRowsByOriginSeq(db, wanted) as unknown[]) {
    const row = isRecord(raw) ? raw : {}
    if (typeof row.focus_id === "string" && row.focus_id !== "") ids.push(row.focus_id)
  }
  return ids
}

interface FocusRevisionRowWrite {
  id: string
  focusId: string
  seq: number | null
  kind: string
  text: string
  status: string
  deliveredJobId: string | null
  createdAt: string
  consumedAt: string | null
}

function revisionRow(revision: FocusRevision): FocusRevisionRowWrite {
  return {
    id: revision.id,
    focusId: revision.focusId,
    seq: revision.seq ?? null,
    kind: revision.kind,
    text: revision.text,
    status: revision.status,
    deliveredJobId: revision.deliveredJobId ?? null,
    createdAt: revision.createdAt,
    consumedAt: revision.consumedAt ?? null,
  }
}

function focusRevisionFromRow(raw: unknown): FocusRevision | undefined {
  const row = isRecord(raw) ? raw : {}
  const id = typeof row.id === "string" ? row.id : ""
  const focusId = typeof row.focus_id === "string" ? row.focus_id : ""
  if (id === "" || focusId === "") return undefined
  if (!isFocusRevisionKind(row.kind) || !isFocusRevisionStatus(row.status)) return undefined
  const text = typeof row.text === "string" ? row.text : ""
  const createdAt = typeof row.created_at === "string" ? row.created_at : ""
  const seq = normalFocusSeq(row.seq)
  const deliveredJobId = cleanFocusField(row.delivered_job_id)
  const consumedAt = cleanFocusField(row.consumed_at)
  return {
    id,
    focusId,
    kind: row.kind,
    text,
    status: row.status,
    createdAt,
    ...(seq === undefined ? {} : { seq }),
    ...(deliveredJobId === undefined ? {} : { deliveredJobId }),
    ...(consumedAt === undefined ? {} : { consumedAt }),
  }
}

export interface AppendFocusRevisionInput {
  focusId: string
  seq?: number
  kind: FocusRevisionKind
  text: string
  now?: Date
}

export function appendFocusRevision(db: MemoryDb, input: AppendFocusRevisionInput): FocusRevision {
  const text = revisionText(input.text)
  if (text === "") throw new Error("a focus revision needs text")
  if (!isFocusRevisionKind(input.kind)) throw new Error(`unknown focus revision kind: ${String(input.kind)}`)
  if (readFocusRow(db, input.focusId) === undefined) throw new Error(`focus ${input.focusId} does not exist`)
  const now = input.now ?? new Date()
  const seq = input.seq === undefined ? undefined : normalFocusSeq(input.seq)
  const revision: FocusRevision = {
    id: newFocusRevisionId(now),
    focusId: input.focusId,
    kind: input.kind,
    text,
    status: "pending",
    createdAt: now.toISOString(),
    ...(seq === undefined ? {} : { seq }),
  }
  transaction(db, () => {
    if (input.kind === "redirect") supersedeOpenFocusRevisionRows(db, input.focusId)
    insertFocusRevisionRow(db, revisionRow(revision))
    if (seq !== undefined) recordFocusOrigins(db, input.focusId, [seq], now)
  })
  return revision
}

export function listFocusRevisions(
  db: MemoryDb,
  focusId: string,
  opts: { status?: FocusRevisionStatus[] } = {},
): FocusRevision[] {
  const statuses = opts.status?.filter((status) => isFocusRevisionStatus(status))
  if (opts.status !== undefined && statuses !== undefined && statuses.length === 0) return []
  const revisions: FocusRevision[] = []
  for (const raw of listFocusRevisionRows(db, focusId, statuses) as unknown[]) {
    const revision = focusRevisionFromRow(raw)
    if (revision !== undefined) revisions.push(revision)
  }
  return revisions
}

export function listPendingFocusRevisions(db: MemoryDb, focusId: string): FocusRevision[] {
  return listFocusRevisions(db, focusId, { status: ["pending"] })
}

export function focusRevisionIndex(db: MemoryDb): Map<string, FocusRevision[]> {
  const index = new Map<string, FocusRevision[]>()
  for (const raw of listAllFocusRevisionRows(db) as unknown[]) {
    const revision = focusRevisionFromRow(raw)
    if (revision === undefined) continue
    const bucket = index.get(revision.focusId)
    if (bucket === undefined) index.set(revision.focusId, [revision])
    else bucket.push(revision)
  }
  return index
}

export interface FocusLoopTotals {
  relays: number
  steered: number
  fallback: number
}

export function focusLoopTotals(db: MemoryDb): FocusLoopTotals {
  const row = focusLoopCountRow(db)
  return {
    relays: sqlInteger(row.relays) ?? 0,
    steered: sqlInteger(row.steered) ?? 0,
    fallback: sqlInteger(row.fallback) ?? 0,
  }
}

export function markFocusRevisionSteered(
  db: MemoryDb,
  revisionId: string,
  jobId: string,
): FocusRevision | undefined {
  const revision = focusRevisionFromRow(readFocusRevisionRow(db, revisionId))
  if (revision === undefined) return undefined
  const steered = steerFocusRevision(revision, jobId)
  if (steered === undefined) return undefined
  writeFocusRevisionRow(db, revisionRow(steered))
  return steered
}

export function markFocusRevisionsConsumed(
  db: MemoryDb,
  focusId: string,
  revisionIds: readonly string[],
  jobId: string,
  now: Date = new Date(),
): number {
  let consumed = 0
  for (const id of revisionIds) {
    const revision = focusRevisionFromRow(readFocusRevisionRow(db, id))
    if (revision === undefined || revision.focusId !== focusId) continue
    const next = consumeFocusRevision(revision, jobId, now)
    if (next === undefined) continue
    writeFocusRevisionRow(db, revisionRow(next))
    consumed += 1
  }
  return consumed
}

export function requeueSteeredRevisionsForJob(db: MemoryDb, focusId: string, jobId: string): number {
  let requeued = 0
  for (const revision of listFocusRevisions(db, focusId, { status: ["steered"] })) {
    const next = requeueFocusRevision(revision, jobId)
    if (next === undefined) continue
    writeFocusRevisionRow(db, revisionRow(next))
    requeued += 1
  }
  return requeued
}
