import type { DatabaseSync } from "node:sqlite"

export interface PendingEditRow {
  proposalId: string
  jobId: string
  branch: string
  base: string
  task: string
  createdAt: string
  worktree?: string
}

export interface ClaimPendingEditOptions {
  warn?: (message: string) => void
}

const PENDING_EDIT_KEY_COLUMNS = "job_id, proposal_id, branch, base, task, created_at"

const INSERT_WITH_WORKTREE = `INSERT OR REPLACE INTO self_edit_pending(${PENDING_EDIT_KEY_COLUMNS}, worktree) VALUES (?, ?, ?, ?, ?, ?, ?)`

const INSERT_WITHOUT_WORKTREE = `INSERT OR REPLACE INTO self_edit_pending(${PENDING_EDIT_KEY_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?)`

const MISSING_WORKTREE_COLUMN = /no column named [`"'\[]?worktree/i

export function claimPendingEdit(db: DatabaseSync, row: PendingEditRow, opts: ClaimPendingEditOptions = {}): void {
  const values = [row.jobId, row.proposalId, row.branch, row.base, row.task, row.createdAt]
  if (row.worktree === undefined) {
    db.prepare(INSERT_WITHOUT_WORKTREE).run(...values)
    return
  }
  try {
    db.prepare(INSERT_WITH_WORKTREE).run(...values, row.worktree)
  } catch (error) {
    if (!isMissingWorktreeColumn(error)) throw error
    db.prepare(INSERT_WITHOUT_WORKTREE).run(...values)
    const warn = opts.warn ?? ((message: string) => process.stderr.write(`ctrl: ${message}\n`))
    warn(
      `self_edit_pending has no worktree column — the worktree path of ${row.jobId} was not stored; settle still finds it through git worktree list`,
    )
  }
}

function isMissingWorktreeColumn(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return MISSING_WORKTREE_COLUMN.test(error.message)
}

export function getPendingEdit(db: DatabaseSync, jobId: string): PendingEditRow | undefined {
  const key = jobId.trim()
  if (key === "") return undefined
  return toRow(db.prepare("SELECT * FROM self_edit_pending WHERE job_id = ?").get(key))
}

export function releasePendingEdit(db: DatabaseSync, jobId: string): void {
  const key = jobId.trim()
  if (key === "") return
  db.prepare("DELETE FROM self_edit_pending WHERE job_id = ?").run(key)
}

export function listPendingEdits(db: DatabaseSync): PendingEditRow[] {
  const rows = db.prepare("SELECT * FROM self_edit_pending ORDER BY created_at ASC, job_id ASC").all()
  return rows.map(toRow).filter((row): row is PendingEditRow => row !== undefined)
}

function toRow(raw: unknown): PendingEditRow | undefined {
  if (typeof raw !== "object" || raw === null) return undefined
  const row = raw as Record<string, unknown>
  const jobId = text(row.job_id)
  const proposalId = text(row.proposal_id)
  const branch = text(row.branch)
  const base = text(row.base)
  const createdAt = text(row.created_at)
  if (jobId === undefined || proposalId === undefined || branch === undefined) return undefined
  if (base === undefined || createdAt === undefined) return undefined
  const worktree = text(row.worktree)
  return {
    proposalId,
    jobId,
    branch,
    base,
    task: typeof row.task === "string" ? row.task : "",
    createdAt,
    ...(worktree !== undefined ? { worktree } : {}),
  }
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined
}
