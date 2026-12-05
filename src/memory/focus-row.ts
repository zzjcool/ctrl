import type { DatabaseSync } from "node:sqlite"
import type { BlockedRef, FocusEvidence, FocusState } from "./focus-types.ts"

export interface FocusRowInput {
  id: string
  text: string
  title: string | null
  state: FocusState
  stamp: string
  source: string
  seq: number | null
  evidence: string | null
  accept: string | null
  why: string | null
  reason: string | null
  blockedBy: string | null
  parent: string | null
  key: string | null
  dispatchKind: string | null
  repo: string | null
  parentProposalId: string | null
  kind: string | null
  schedule: string | null
  releaseKey?: boolean
}

export function blockedByJson(refs: BlockedRef[]): string | null {
  if (refs.length === 0) return null
  return JSON.stringify(refs.map(publicRef))
}

export function publicRef(ref: BlockedRef): unknown {
  if (ref.kind !== "condition") return ref
  return {
    kind: "condition",
    check: ref.check,
    target: ref.target,
    ...(ref.expect === undefined ? {} : { expect: ref.expect }),
  }
}

export function evidenceJson(evidence: FocusEvidence[]): string | null {
  return evidence.length === 0 ? null : JSON.stringify(evidence)
}

export function insertFocusRow(db: DatabaseSync, row: FocusRowInput): void {
  const columns = [
    "id",
    "text",
    "title",
    "state",
    "updated_at",
    "source",
    "seq",
    "evidence",
    "accept",
    "why",
    "reason",
    "blocked_by",
    "parent",
    "key",
    "dispatch_kind",
    "repo",
    "kind",
    "schedule",
  ]
  const values: Array<string | number | null> = [
    row.id,
    row.text,
    row.title,
    row.state,
    row.stamp,
    row.source,
    row.seq,
    row.evidence,
    row.accept,
    row.why,
    row.reason,
    row.blockedBy,
    row.parent,
    row.key,
    row.dispatchKind,
    row.repo,
    row.kind,
    row.schedule,
  ]
  if (hasParentProposalColumn(db)) {
    columns.push("parent_proposal_id")
    values.push(row.parentProposalId)
  }
  const placeholders = columns.map(() => "?").join(", ")
  db.prepare(`INSERT INTO focus(${columns.join(", ")}) VALUES (${placeholders})`).run(...values)
}

export function updateFocusRow(db: DatabaseSync, row: FocusRowInput): void {
  const assignments = [
    "text = ?",
    "title = COALESCE(?, title)",
    "state = ?",
    "updated_at = ?",
    "source = ?",
    "seq = ?",
    "evidence = ?",
    "accept = ?",
    "why = ?",
    "reason = ?",
    "blocked_by = ?",
    "parent = ?",
    "key = CASE WHEN ? THEN NULL ELSE COALESCE(?, key) END",
    "dispatch_kind = COALESCE(?, dispatch_kind)",
    "repo = COALESCE(?, repo)",
    "kind = COALESCE(?, kind)",
    "schedule = CASE WHEN ? = '' THEN NULL ELSE COALESCE(NULLIF(?, ''), schedule) END",
  ]
  const values: Array<string | number | null> = [
    row.text,
    row.title,
    row.state,
    row.stamp,
    row.source,
    row.seq,
    row.evidence,
    row.accept,
    row.why,
    row.reason,
    row.blockedBy,
    row.parent,
    row.releaseKey === true ? 1 : 0,
    row.key,
    row.dispatchKind,
    row.repo,
    row.kind,
    row.schedule,
    row.schedule,
  ]
  if (hasParentProposalColumn(db)) {
    assignments.push("parent_proposal_id = COALESCE(?, parent_proposal_id)")
    values.push(row.parentProposalId)
  }
  db.prepare(`UPDATE focus SET ${assignments.join(", ")} WHERE id = ?`).run(...values, row.id)
}

export function isDuplicateFocusKey(error: unknown): boolean {
  const message = error instanceof Error ? error.message : ""
  if (!message.includes("UNIQUE constraint failed")) return false
  return message.includes("focus_key") || message.includes("focus.key")
}

export function hasParentProposalColumn(db: DatabaseSync): boolean {
  if (parentProposalDbs.has(db)) return true
  try {
    const columns = db.prepare("PRAGMA table_info(focus)").all() as Array<Record<string, unknown>>
    if (!columns.some((row) => String(row.name ?? "") === "parent_proposal_id")) return false
    parentProposalDbs.add(db)
    return true
  } catch {
    return false
  }
}

const parentProposalDbs = new WeakSet<DatabaseSync>()
