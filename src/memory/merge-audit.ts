import type { DatabaseSync } from "node:sqlite"
import { git } from "../selfedit/git.ts"
import { readMergeAuditEpoch } from "./db.ts"
import type { ProposalReason } from "./proposals.ts"

export const MERGE_AUDIT_TABLE = "self_merge_audit"

export const MERGE_AUDIT_BASE_BRANCH = "main"

export const MERGE_AUDIT_BRANCH_PREFIX = "self/"

export const MERGE_AUDIT_RECENT_WINDOW = 20

export const MERGE_AUDIT_SELF_EDIT_SUBJECT_PREFIX = "self-edit: merge "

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
  revertedAt?: string
  verifyResult?: string
}

export type MergeAuditStateCounts = Record<MergeAuditState, number>

export interface MergeAuditRecentWindow {
  n: number
  audited: number
  coverageRatio: number
}

export interface MergeAuditSelfEditWindow extends MergeAuditRecentWindow {
  unaudited: number
}

export interface MergeAuditCounts {
  totalMerges: number
  audited: number
  unaudited: number
  coverageRatio: number
  recentWindow: MergeAuditRecentWindow
  selfEditMerges: number
  selfEditAudited: number
  selfEditUnaudited: number
  selfEditWindow: MergeAuditSelfEditWindow
  liveBranches: MergeAuditStateCounts
}

export interface MergeAuditCountOptions {
  repo?: string
  base?: string
  prefix?: string
  recentWindow?: number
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

export function markMergeReverted(db: DatabaseSync, mergedSha: string, at?: string): MergeAuditRecord | undefined {
  const key = mergedSha.trim().toLowerCase()
  if (key === "") return undefined
  const target = resolveAuditRow(db, key)
  if (target === undefined) return undefined
  db.prepare("UPDATE self_merge_audit SET reverted_at = ? WHERE merged_sha = ?").run(
    at ?? new Date().toISOString(),
    target,
  )
  return mergeAuditFor(db, target)
}

export interface ListMergeAuditsOptions {
  limit?: number
}

export function listMergeAudits(db: DatabaseSync, opts: ListMergeAuditsOptions = {}): MergeAuditRecord[] {
  const requested = opts.limit
  const limit =
    requested === undefined || !Number.isFinite(requested) || requested <= 0
      ? MERGE_AUDIT_RECENT_WINDOW
      : Math.min(Math.floor(requested), 500)
  const rows = db
    .prepare("SELECT * FROM self_merge_audit ORDER BY merged_at DESC, merged_sha DESC LIMIT ?")
    .all(limit) as unknown[]
  const found: MergeAuditRecord[] = []
  for (const row of rows) {
    const audit = toMergeAudit(row)
    if (audit !== undefined) found.push(audit)
  }
  return found
}

function resolveAuditRow(db: DatabaseSync, key: string): string | undefined {
  const exact = db.prepare("SELECT merged_sha FROM self_merge_audit WHERE merged_sha = ?").get(key)
  const exactSha = shaOf(exact)
  if (exactSha !== undefined) return exactSha
  if (!/^[0-9a-f]{7,40}$/.test(key)) return undefined
  const prefixed = db
    .prepare(
      "SELECT merged_sha FROM self_merge_audit WHERE (length(merged_sha) >= 7 AND ? LIKE merged_sha || '%') OR merged_sha LIKE ? || '%' ORDER BY merged_at DESC LIMIT 2",
    )
    .all(key, key) as Array<Record<string, unknown>>
  if (prefixed.length !== 1) return undefined
  return shaOf(prefixed[0])
}

function shaOf(raw: unknown): string | undefined {
  if (typeof raw !== "object" || raw === null) return undefined
  const value = (raw as Record<string, unknown>).merged_sha
  return typeof value === "string" && value !== "" ? value : undefined
}

export async function countMergedWithoutAudit(
  db: DatabaseSync,
  opts: MergeAuditCountOptions = {},
): Promise<MergeAuditCounts> {
  const repo = opts.repo ?? process.cwd()
  const base = opts.base ?? MERGE_AUDIT_BASE_BRANCH
  const prefix = opts.prefix ?? MERGE_AUDIT_BRANCH_PREFIX
  const windowSize = recentWindowSize(opts.recentWindow)
  const audited = auditedShas(db)
  const history = await mergeHistory(repo, base)
  const epoch = readMergeAuditEpoch(db)
  const covered = history.filter((entry) => afterEpoch(entry, epoch))
  const auditedMerges = history.filter((entry) => audited.has(entry.sha)).length
  const window = covered.slice(0, windowSize)
  const windowAudited = window.filter((entry) => audited.has(entry.sha)).length
  const selfEdit = history.filter((entry) => entry.subject.startsWith(MERGE_AUDIT_SELF_EDIT_SUBJECT_PREFIX))
  const selfEditAudited = selfEdit.filter((entry) => audited.has(entry.sha)).length
  const selfEditFrame = covered
    .filter((entry) => entry.subject.startsWith(MERGE_AUDIT_SELF_EDIT_SUBJECT_PREFIX))
    .slice(0, windowSize)
  const selfEditFrameAudited = selfEditFrame.filter((entry) => audited.has(entry.sha)).length
  return {
    totalMerges: history.length,
    audited: auditedMerges,
    unaudited: history.length - auditedMerges,
    coverageRatio: coverageRatio(auditedMerges, history.length),
    recentWindow: {
      n: window.length,
      audited: windowAudited,
      coverageRatio: coverageRatio(windowAudited, window.length),
    },
    selfEditMerges: selfEdit.length,
    selfEditAudited,
    selfEditUnaudited: selfEdit.length - selfEditAudited,
    selfEditWindow: {
      n: selfEditFrame.length,
      audited: selfEditFrameAudited,
      unaudited: selfEditFrame.length - selfEditFrameAudited,
      coverageRatio: coverageRatio(selfEditFrameAudited, selfEditFrame.length),
    },
    liveBranches: await liveBranchCounts(repo, base, prefix, audited),
  }
}

function coverageRatio(audited: number, total: number): number {
  if (total <= 0) return 0
  const value = audited / total
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

function recentWindowSize(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return MERGE_AUDIT_RECENT_WINDOW
  const size = Math.floor(value)
  return size > 0 ? size : 0
}

function auditedShas(db: DatabaseSync): Set<string> {
  const rows = db.prepare("SELECT merged_sha FROM self_merge_audit").all() as Array<Record<string, unknown>>
  const shas = new Set<string>()
  for (const row of rows) {
    if (typeof row.merged_sha === "string" && row.merged_sha !== "") shas.add(row.merged_sha.toLowerCase())
  }
  return shas
}

interface MergeHistoryEntry {
  sha: string
  subject: string
  committedAt: number
}

function afterEpoch(entry: MergeHistoryEntry, epoch: number | undefined): boolean {
  if (epoch === undefined) return true
  if (!Number.isFinite(entry.committedAt)) return true
  return entry.committedAt >= epoch
}

async function mergeHistory(repo: string, base: string): Promise<MergeHistoryEntry[]> {
  const result = await git(repo, ["log", "--merges", "--format=%H %ct %s", base])
  if (!result.ok) return []
  const entries: MergeHistoryEntry[] = []
  for (const line of result.stdout.split("\n")) {
    const row = line.trim()
    if (row === "") continue
    const shaGap = row.indexOf(" ")
    const sha = (shaGap === -1 ? row : row.slice(0, shaGap)).toLowerCase()
    if (sha === "") continue
    const stampGap = shaGap === -1 ? -1 : row.indexOf(" ", shaGap + 1)
    const stamp = stampGap === -1 ? "" : row.slice(shaGap + 1, stampGap)
    entries.push({
      sha,
      subject: stampGap === -1 ? "" : row.slice(stampGap + 1),
      committedAt: Number.parseInt(stamp, 10),
    })
  }
  return entries
}

async function liveBranchCounts(
  repo: string,
  base: string,
  prefix: string,
  audited: Set<string>,
): Promise<MergeAuditStateCounts> {
  const counts: MergeAuditStateCounts = { merged_no_audit: 0, empty: 0, unmerged: 0 }
  const branches = await branchTips(repo, prefix)
  if (branches.length === 0) return counts
  const merges = await mergeShasByParent(repo, base)
  if (merges === undefined) return counts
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

async function branchTips(repo: string, prefix: string): Promise<string[]> {
  const result = await git(repo, ["for-each-ref", "--format=%(objectname)", `refs/heads/${prefix}`])
  if (!result.ok) return []
  const tips: string[] = []
  for (const line of result.stdout.split("\n")) {
    const tip = line.trim()
    if (tip !== "") tips.push(tip)
  }
  return tips
}

async function mergeShasByParent(repo: string, base: string): Promise<Map<string, string> | undefined> {
  const result = await git(repo, ["log", "--merges", "--format=%H %P", base])
  if (!result.ok) return undefined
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
  const revertedAt = text(row.reverted_at)
  const verifyResult = text(row.verify_result)
  return {
    mergedSha,
    proposalId,
    branch,
    mergedAt,
    mergedBy,
    ...(reason !== undefined ? { reason } : {}),
    ...(branchDeletedAt !== undefined ? { branchDeletedAt } : {}),
    ...(revertedAt !== undefined ? { revertedAt } : {}),
    ...(verifyResult !== undefined ? { verifyResult } : {}),
  }
}

function reasonValue(value: unknown): ProposalReason | undefined {
  return typeof value === "string" && value !== "" ? (value as ProposalReason) : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined
}
