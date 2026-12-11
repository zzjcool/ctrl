import {
  deletePendingEditRow,
  insertPendingEditRow,
  listPendingEditRows,
  readPendingEditRow,
  renamePendingEditRow,
  updatePendingEditPhaseRow,
  type MemoryDb,
} from "./store-selfedit.ts"

export const PENDING_EDIT_PHASES = ["starting", "running", "settling"] as const

export type PendingEditPhase = (typeof PENDING_EDIT_PHASES)[number]

export const PENDING_EDIT_DEFAULT_PHASE: PendingEditPhase = "running"

export const STARTING_JOB_PREFIX = "starting:"

export interface PendingEditRow {
  proposalId: string
  jobId: string
  branch: string
  base: string
  task: string
  createdAt: string
  worktree?: string
  phase?: PendingEditPhase
}

export interface ClaimPendingEditOptions {
  warn?: (message: string) => void
}

const PENDING_EDIT_KEY_COLUMNS = ["job_id", "proposal_id", "branch", "base", "task", "created_at"]

const MISSING_COLUMN = /(?:no column named|no such column):? ?[`"'\[]?([A-Za-z_]+)/i

const DEGRADED_NOTES: Record<string, string> = {
  worktree: "self_edit_pending has no worktree column — the worktree path of {job} was not stored; settle still finds it through git worktree list",
  phase: "self_edit_pending has no phase column — the phase of {job} was not stored; it reads back as running",
}

export function pendingEditPhase(row: { phase?: PendingEditPhase } | undefined): PendingEditPhase {
  const phase = row?.phase
  return phase !== undefined && isPendingEditPhase(phase) ? phase : PENDING_EDIT_DEFAULT_PHASE
}

export function isPendingEditPhase(value: unknown): value is PendingEditPhase {
  return typeof value === "string" && (PENDING_EDIT_PHASES as readonly string[]).includes(value)
}

export function startingJobId(proposalId: string): string {
  return `${STARTING_JOB_PREFIX}${proposalId.trim()}`
}

export function isStartingJobId(jobId: string): boolean {
  return jobId.trim().startsWith(STARTING_JOB_PREFIX)
}

export function claimPendingEdit(db: MemoryDb, row: PendingEditRow, opts: ClaimPendingEditOptions = {}): void {
  const columns = [...PENDING_EDIT_KEY_COLUMNS]
  const values: string[] = [row.jobId, row.proposalId, row.branch, row.base, row.task, row.createdAt]
  if (row.worktree !== undefined) {
    columns.push("worktree")
    values.push(row.worktree)
  }
  if (row.phase !== undefined) {
    columns.push("phase")
    values.push(row.phase)
  }
  const warn = opts.warn ?? ((message: string) => process.stderr.write(`ctrl: ${message}\n`))
  while (true) {
    try {
      insertPendingEditRow(db, columns, values)
      return
    } catch (error) {
      const column = missingColumn(error)
      if (column === undefined || !columns.includes(column) || PENDING_EDIT_KEY_COLUMNS.includes(column)) throw error
      const index = columns.indexOf(column)
      columns.splice(index, 1)
      values.splice(index, 1)
      const note = (DEGRADED_NOTES[column] ?? "the {column} of {job} was not stored").replaceAll("{column}", column)
      warn(note.replaceAll("{job}", row.jobId))
    }
  }
}

function missingColumn(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined
  const match = MISSING_COLUMN.exec(error.message)
  return match === null ? undefined : match[1]
}

export function setPendingEditPhase(
  db: MemoryDb,
  jobId: string,
  phase: PendingEditPhase,
  opts: ClaimPendingEditOptions = {},
): void {
  const key = jobId.trim()
  if (key === "") return
  try {
    updatePendingEditPhaseRow(db, key, phase)
  } catch (error) {
    const warn = opts.warn ?? ((message: string) => process.stderr.write(`ctrl: ${message}\n`))
    if (missingColumn(error) !== "phase") throw error
    warn(`self_edit_pending has no phase column — ${key} keeps its running phase`)
  }
}

export function renamePendingEdit(
  db: MemoryDb,
  fromJobId: string,
  toJobId: string,
  phase?: PendingEditPhase,
): boolean {
  const from = fromJobId.trim()
  const to = toJobId.trim()
  if (from === "" || to === "" || from === to) return false
  return renamePendingEditRow(db, from, to, phase) > 0
}

export function getPendingEdit(db: MemoryDb, jobId: string): PendingEditRow | undefined {
  const key = jobId.trim()
  if (key === "") return undefined
  return toRow(readPendingEditRow(db, key))
}

export function releasePendingEdit(db: MemoryDb, jobId: string): void {
  const key = jobId.trim()
  if (key === "") return
  deletePendingEditRow(db, key)
}

export function listPendingEdits(db: MemoryDb): PendingEditRow[] {
  const rows = listPendingEditRows(db)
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
  const phase = isPendingEditPhase(row.phase) && row.phase !== PENDING_EDIT_DEFAULT_PHASE ? row.phase : undefined
  return {
    proposalId,
    jobId,
    branch,
    base,
    task: typeof row.task === "string" ? row.task : "",
    createdAt,
    ...(worktree !== undefined ? { worktree } : {}),
    ...(phase !== undefined ? { phase } : {}),
  }
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined
}
