import { FOCUS_CONDITIONS_DDL } from "../kernel/ask/conditions.ts"
import { QUESTIONS_DDL } from "../kernel/ask/questions.ts"
import { ensureMemoryColumn } from "./store-sqlite.ts"
import type { MemoryDb, MemoryRowData } from "./store-sqlite.ts"

export type { MemoryDb, MemoryRowData } from "./store-sqlite.ts"

export interface QuestionInsert {
  id: string
  text: string
  options: string | null
  focusId: string | null
  key: string | null
  seq: number | null
  askedAt: string
  status: string
}

export interface QuestionListQuery {
  status?: string
  focusId?: string
  limit?: number
}

export interface QuestionAnswerWrite {
  id: string
  fromStatus: string
  status: string
  answer: string
  closedAt: string
}

export interface QuestionWithdrawWrite {
  id: string
  fromStatus: string
  status: string
  closedAt: string
  reason: string
}

export function ensureQuestionsTable(db: MemoryDb): void {
  db.exec(QUESTIONS_DDL)
  ensureMemoryColumn(db, "questions", "dedupe_key", "TEXT")
}

export function insertQuestionRow(db: MemoryDb, row: QuestionInsert): void {
  db.prepare(
    "INSERT INTO questions(id, text, options, focus_id, dedupe_key, seq, asked_at, status, answer, closed_at, closed_reason) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)",
  ).run(row.id, row.text, row.options, row.focusId, row.key, row.seq, row.askedAt, row.status)
}

export function readQuestionRow(db: MemoryDb, id: string): MemoryRowData | undefined {
  return db.prepare("SELECT * FROM questions WHERE id = ?").get(id)
}

export function listQuestionRows(db: MemoryDb, query: QuestionListQuery): MemoryRowData[] {
  const where: string[] = []
  const params: Array<string | number> = []
  if (query.status !== undefined) {
    where.push("status = ?")
    params.push(query.status)
  }
  if (query.focusId !== undefined) {
    where.push("focus_id = ?")
    params.push(query.focusId)
  }
  const sql =
    "SELECT * FROM questions" +
    (where.length === 0 ? "" : ` WHERE ${where.join(" AND ")}`) +
    " ORDER BY asked_at DESC, rowid DESC" +
    (query.limit !== undefined && query.limit > 0 ? ` LIMIT ${Math.trunc(query.limit)}` : "")
  return db.prepare(sql).all(...params)
}

export function countQuestionRowsByStatus(db: MemoryDb, status: string): number {
  const value = Number(db.prepare("SELECT count(*) AS n FROM questions WHERE status = ?").get(status)?.n)
  return Number.isFinite(value) ? Math.trunc(value) : 0
}

export function answerQuestionRow(db: MemoryDb, write: QuestionAnswerWrite): number {
  const changed = db
    .prepare("UPDATE questions SET status = ?, answer = ?, closed_at = ?, closed_reason = NULL WHERE id = ? AND status = ?")
    .run(write.status, write.answer, write.closedAt, write.id, write.fromStatus)
  return Number(changed.changes ?? 0)
}

export function withdrawQuestionRow(db: MemoryDb, write: QuestionWithdrawWrite): number {
  const changed = db
    .prepare("UPDATE questions SET status = ?, closed_at = ?, closed_reason = ? WHERE id = ? AND status = ?")
    .run(write.status, write.closedAt, write.reason, write.id, write.fromStatus)
  return Number(changed.changes ?? 0)
}

export function updateQuestionFocusRow(db: MemoryDb, id: string, focusId: string): number {
  const changed = db.prepare("UPDATE questions SET focus_id = ? WHERE id = ?").run(focusId, id)
  return Number(changed.changes ?? 0)
}

export function readQuestionStatus(db: MemoryDb, id: string): string | undefined {
  const value = db.prepare("SELECT status FROM questions WHERE id = ?").get(id)?.status
  return typeof value === "string" ? value : value === undefined || value === null ? undefined : String(value)
}

export interface ConditionUpsert {
  key: string
  check: string
  target: string
  expect: string | null
  met: boolean
  detail: string
  checkedAt: string
}

export function ensureFocusConditionsTable(db: MemoryDb): void {
  db.exec(FOCUS_CONDITIONS_DDL)
}

export function readConditionRow(db: MemoryDb, key: string): MemoryRowData | undefined {
  return db
    .prepare(
      "SELECT condition_key, check_kind, target, expect, met, detail, checked_at FROM focus_conditions WHERE condition_key = ?",
    )
    .get(key)
}

export function listConditionRows(db: MemoryDb): MemoryRowData[] {
  return db
    .prepare(
      "SELECT condition_key, check_kind, target, expect, met, detail, checked_at FROM focus_conditions ORDER BY condition_key",
    )
    .all()
}

export function upsertConditionRow(db: MemoryDb, state: ConditionUpsert): void {
  db.prepare(
    "INSERT INTO focus_conditions(condition_key, check_kind, target, expect, met, detail, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(condition_key) DO UPDATE SET met = excluded.met, detail = excluded.detail, checked_at = excluded.checked_at",
  ).run(state.key, state.check, state.target, state.expect, state.met ? 1 : 0, state.detail, state.checkedAt)
}

export function listPendingFocusBlockedByRows(db: MemoryDb): MemoryRowData[] {
  return db
    .prepare("SELECT blocked_by FROM focus WHERE state IS NULL OR (state <> 'done' AND state <> 'dropped')")
    .all()
}

export interface ProposalInsert {
  id: string
  branch: string
  base: string
  task: string
  summary: string | null
  diffstat: string | null
  status: string
  createdAt: string
  tests: string | null
  error: string | null
  jobId: string | null
  focusId: string | null
  reason: string | null
  verifiedHeadSha: string | null
  parentProposalId: string | undefined
}

export interface ProposalUpdate {
  id: string
  status: string
  summary: string | null
  diffstat: string | null
  endedAt: string | null
  tests: string | null
  error: string | null
  appliedAt: string | null
  mergedCommit: string | null
  jobId: string | null
  focusId: string | null
  reason: string | null
  verifiedHeadSha: string | null
  revertedAt: string | null
}

export interface ProposalListQuery {
  limit: number
  status?: string
}

export function insertProposalRow(db: MemoryDb, row: ProposalInsert): void {
  const columns = [
    "id",
    "branch",
    "base",
    "task",
    "summary",
    "diffstat",
    "status",
    "created_at",
    "ended_at",
    "tests",
    "error",
    "applied_at",
    "merged_commit",
    "job_id",
    "focus_id",
    "reason",
    "verified_head_sha",
  ]
  const values: Array<string | null> = [
    row.id,
    row.branch,
    row.base,
    row.task,
    row.summary,
    row.diffstat,
    row.status,
    row.createdAt,
    null,
    row.tests,
    row.error,
    null,
    null,
    row.jobId,
    row.focusId,
    row.reason,
    row.verifiedHeadSha,
  ]
  if (row.parentProposalId !== undefined && hasProposalColumn(db, "parent_proposal_id")) {
    columns.push("parent_proposal_id")
    values.push(row.parentProposalId)
  }
  const placeholders = columns.map(() => "?").join(", ")
  db.prepare(`INSERT INTO proposals(${columns.join(", ")}) VALUES (${placeholders})`).run(...values)
}

export function updateProposalRow(db: MemoryDb, row: ProposalUpdate): void {
  db.prepare(
    "UPDATE proposals SET status = ?, summary = ?, diffstat = ?, ended_at = ?, tests = ?, error = ?, applied_at = ?, merged_commit = ?, job_id = ?, focus_id = ?, reason = ?, verified_head_sha = ?, reverted_at = ? WHERE id = ?",
  ).run(
    row.status,
    row.summary,
    row.diffstat,
    row.endedAt,
    row.tests,
    row.error,
    row.appliedAt,
    row.mergedCommit,
    row.jobId,
    row.focusId,
    row.reason,
    row.verifiedHeadSha,
    row.revertedAt,
    row.id,
  )
}

export function readProposalRow(db: MemoryDb, id: string): MemoryRowData | undefined {
  return db.prepare("SELECT * FROM proposals WHERE id = ?").get(id)
}

export function readProposalRowByJob(db: MemoryDb, jobId: string): MemoryRowData | undefined {
  return db
    .prepare("SELECT * FROM proposals WHERE job_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
    .get(jobId)
}

export function listProposalRows(db: MemoryDb, query: ProposalListQuery): MemoryRowData[] {
  if (query.status === undefined) {
    return db.prepare("SELECT * FROM proposals ORDER BY created_at DESC, id DESC LIMIT ?").all(query.limit)
  }
  return db
    .prepare("SELECT * FROM proposals WHERE status = ? ORDER BY created_at DESC, id DESC LIMIT ?")
    .all(query.status, query.limit)
}

export function hasProposalColumn(db: MemoryDb, column: string): boolean {
  const columns = db.prepare("PRAGMA table_info(proposals)").all()
  if (columns.length === 0) return false
  return columns.some((row) => String(row.name ?? "") === column)
}

export function listFocusIdsByEvidenceLike(db: MemoryDb, like: string): string[] {
  const rows = db.prepare("SELECT id FROM focus WHERE evidence LIKE ? ESCAPE '\\'").all(like)
  const ids: string[] = []
  for (const row of rows) {
    if (typeof row.id === "string") ids.push(row.id)
  }
  return ids
}

export function listAppliedProposalCommitRows(db: MemoryDb, sha: string, limit: number): MemoryRowData[] {
  return db
    .prepare(
      "SELECT id, merged_commit FROM proposals WHERE status = 'applied' AND (" +
        "merged_commit = ? OR (length(merged_commit) >= 7 AND ? LIKE merged_commit || '%') OR merged_commit LIKE ? || '%'" +
        ") ORDER BY applied_at DESC, created_at DESC, id DESC LIMIT ?",
    )
    .all(sha, sha, sha, limit)
}
