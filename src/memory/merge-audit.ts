import type { DatabaseSync } from "node:sqlite"
import { git } from "../selfedit/git.ts"
import type { ProposalReason } from "./proposals.ts"

export const MERGE_AUDIT_TABLE = "self_merge_audit"

export const MERGE_AUDIT_BASE_BRANCH = "main"

export const MERGE_AUDIT_BRANCH_PREFIX = "self/"

export type MergeAuditState = "merged_no_audit" | "empty" | "unmerged"

export interface MergeAuditInput {
  mergedSha: string
  proposalId: string
  branch: string
  mergedBy: string
  mergedAt?: string
  reason?: ProposalReason | null
  verifyResult?: string | null
}

export interface MergeAuditRecord {
  mergedSha: string
  proposalId: string
  branch: string
  mergedAt: string
  mergedBy: string
  reason?: ProposalReason
  branchDeletedAt?: string
  verifyResult?: string
}

export type MergeAuditCounts = Record<MergeAuditState, number>

export interface MergeAuditCountOptions {
  repo?: string
  base?: string
  prefix?: string
}

const MERGE_AUDIT_INSERT =
  "INSERT INTO self_merge_audit(merged_sha, proposal_id, branch, merged_at, merged_by, reason, branch_deleted_at, verify_result) " +
  "VALUES (?, ?, ?, ?, ?, ?, NULL, ?) ON CONFLICT(merged_sha) DO NOTHING"

export function recordMerge(db: DatabaseSync, input: MergeAuditInput): MergeAuditRecord {
  const mergedSha = required(input.mergedSha, "merged sha").toLowerCase()
  const proposalId = required(input.proposalId, "proposal id")
  const branch = required(input.branch, "branch")
  const mergedBy = required(input.mergedBy, "merged by")
  const mergedAt = required(input.mergedAt ?? new Date().toISOString(), "merged at")
  db.prepare(MERGE_AUDIT_INSERT).run(
    mergedSha,
    proposalId,
    branch,
    mergedAt,
    mergedBy,
    input.reason ?? null,
    input.verifyResult ?? null,
  )
  const stored = mergeAuditFor(db, mergedSha)
  if (stored === undefined) throw new Error(`merge audit for ${mergedSha} was not stored`)
  return stored
}

export function markBranchDeleted(db: DatabaseSync, mergedSha: string, at?: string): MergeAuditRecord | undefined {
  const key = mergedSha.trim().toLowerCase()
  if (key === "") return undefined
  db.prepare("UPDATE self_merge_audit SET branch_deleted_at = ? WHERE merged_sha = ?").run(
    at ?? new Date().toISOString(),
    key,
  )
  return mergeAuditFor(db, key)
}

export function mergeAuditFor(db: DatabaseSync, mergedSha: string): MergeAuditRecord | undefined {
  const key = mergedSha.trim().toLowerCase()
  if (key === "") return undefined
  return toMergeAudit(db.prepare("SELECT * FROM self_merge_audit WHERE merged_sha = ?").get(key))
}

export async function countMergedWithoutAudit(
  db: DatabaseSync,
  opts: MergeAuditCountOptions = {},
): Promise<MergeAuditCounts> {
  const repo = opts.repo ?? process.cwd()
  const base = opts.base ?? MERGE_AUDIT_BASE_BRANCH
  const prefix = opts.prefix ?? MERGE_AUDIT_BRANCH_PREFIX
  const audited = auditedShas(db)
  const merges = await mergeShasByParent(repo, base)
  const branches = await branchTips(repo, prefix)
  const counts: MergeAuditCounts = { merged_no_audit: 0, empty: 0, unmerged: 0 }
  for (const tip of branches) {
    const mergeSha = merges.get(tip)
    if (mergeSha !== undefined) {
      if (!audited.has(mergeSha)) counts.merged_no_audit += 1
      continue
    }
    if (!(await isAncestor(repo, tip, base))) {
      counts.unmerged += 1
      continue
    }
    counts.empty += 1
  }
  return counts
}

function auditedShas(db: DatabaseSync): Set<string> {
  const rows = db.prepare("SELECT merged_sha FROM self_merge_audit").all() as Array<Record<string, unknown>>
  const shas = new Set<string>()
  for (const row of rows) {
    if (typeof row.merged_sha === "string" && row.merged_sha !== "") shas.add(row.merged_sha)
  }
  return shas
}

async function branchTips(repo: string, prefix: string): Promise<string[]> {
  const result = await git(repo, ["for-each-ref", "--format=%(objectname)", `refs/heads/${prefix}`])
  if (!result.ok) throw new Error(`git for-each-ref failed: ${result.stderr.trim()}`)
  const tips: string[] = []
  for (const line of result.stdout.split("\n")) {
    const tip = line.trim()
    if (tip !== "") tips.push(tip)
  }
  return tips
}

async function mergeShasByParent(repo: string, base: string): Promise<Map<string, string>> {
  const result = await git(repo, ["log", "--merges", "--format=%H %P", base])
  if (!result.ok) throw new Error(`git log --merges failed: ${result.stderr.trim()}`)
  const index = new Map<string, string>()
  for (const line of result.stdout.split("\n")) {
    const fields = line.trim().split(" ")
    const sha = fields[0]
    if (sha === undefined || sha === "") continue
    for (const parent of fields.slice(2)) {
      if (parent === "" || index.has(parent)) continue
      index.set(parent, sha)
    }
  }
  return index
}

async function isAncestor(repo: string, tip: string, base: string): Promise<boolean> {
  const result = await git(repo, ["merge-base", "--is-ancestor", tip, base])
  if (result.code === 0) return true
  if (result.code === 1) return false
  throw new Error(`git merge-base --is-ancestor failed: ${result.stderr.trim()}`)
}

function required(value: string, field: string): string {
  const trimmed = value.trim()
  if (trimmed === "") throw new Error(`recordMerge requires a non-empty ${field}`)
  return trimmed
}

function toMergeAudit(raw: unknown): MergeAuditRecord | undefined {
  if (typeof raw !== "object" || raw === null) return undefined
  const row = raw as Record<string, unknown>
  const mergedSha = text(row.merged_sha)
  const proposalId = text(row.proposal_id)
  const branch = text(row.branch)
  const mergedAt = text(row.merged_at)
  const mergedBy = text(row.merged_by)
  if (mergedSha === undefined || proposalId === undefined || branch === undefined) return undefined
  if (mergedAt === undefined || mergedBy === undefined) return undefined
  const reason = reasonValue(row.reason)
  const branchDeletedAt = text(row.branch_deleted_at)
  const verifyResult = text(row.verify_result)
  return {
    mergedSha,
    proposalId,
    branch,
    mergedAt,
    mergedBy,
    ...(reason !== undefined ? { reason } : {}),
    ...(branchDeletedAt !== undefined ? { branchDeletedAt } : {}),
    ...(verifyResult !== undefined ? { verifyResult } : {}),
  }
}

function reasonValue(value: unknown): ProposalReason | undefined {
  return typeof value === "string" && value !== "" ? (value as ProposalReason) : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined
}
