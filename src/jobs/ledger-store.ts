import { DatabaseSync } from "node:sqlite"
import { openMemoryDb } from "../memory/db.ts"
import { errorMessage } from "../shared/strings.ts"

export const LEDGER_APPLIED_MERGE_QUERY =
  "SELECT merged_commit, branch FROM proposals WHERE status = 'applied' AND merged_commit IS NOT NULL AND merged_commit <> ''"

export const LEDGER_PENDING_BRANCH_QUERY =
  "SELECT branch FROM proposals WHERE status <> 'discarded' AND (merged_commit IS NULL OR merged_commit = '') AND branch IS NOT NULL AND branch <> ''"

export const LEDGER_JOB_STARTED_QUERY = "SELECT id, started_at FROM jobs"

export const LEDGER_JOB_ID_QUERY = "SELECT id FROM jobs"

export type LedgerRows<T> = { rows: T[] } | { error: string }

export interface ProposalMergeRow {
  sha: string
  branch: string
}

function readOnly(file: string): DatabaseSync {
  return new DatabaseSync(file, { readOnly: true })
}

function allRows(file: string, sql: string): LedgerRows<Record<string, unknown>> {
  let db: DatabaseSync | undefined
  try {
    db = readOnly(file)
    return { rows: db.prepare(sql).all() as Record<string, unknown>[] }
  } catch (error) {
    return { error: errorMessage(error) }
  } finally {
    if (db !== undefined) {
      try {
        db.close()
      } catch {}
    }
  }
}

export function readProposalMergeRows(file: string): LedgerRows<ProposalMergeRow> {
  const read = allRows(file, LEDGER_APPLIED_MERGE_QUERY)
  if ("error" in read) return read
  const merges: ProposalMergeRow[] = []
  for (const row of read.rows) {
    const sha = typeof row.merged_commit === "string" ? row.merged_commit.trim() : ""
    if (sha === "") continue
    const branch = typeof row.branch === "string" ? row.branch.trim() : ""
    merges.push({ sha, branch })
  }
  return { rows: merges }
}

export function readPendingProposalBranchRows(file: string): LedgerRows<string> {
  const read = allRows(file, LEDGER_PENDING_BRANCH_QUERY)
  if ("error" in read) return read
  const branches: string[] = []
  for (const row of read.rows) {
    const branch = typeof row.branch === "string" ? row.branch.trim() : ""
    if (branch === "") continue
    if (branches.includes(branch)) continue
    branches.push(branch)
  }
  return { rows: branches }
}

function openJobLedger(file: string): DatabaseSync {
  try {
    return readOnly(file)
  } catch {
    return openMemoryDb(file)
  }
}

function jobRows(db: DatabaseSync): unknown[] {
  try {
    return db.prepare(LEDGER_JOB_STARTED_QUERY).all() as unknown[]
  } catch {
    return db.prepare(LEDGER_JOB_ID_QUERY).all() as unknown[]
  }
}

export function readJobLedgerRows(file: string): unknown[] {
  const db = openJobLedger(file)
  try {
    return jobRows(db)
  } finally {
    db.close()
  }
}
