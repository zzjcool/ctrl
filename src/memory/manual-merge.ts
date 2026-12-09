import type { DatabaseSync } from "node:sqlite"
import { git } from "../selfedit/git.ts"
import { MERGE_AUDIT_BRANCH_PREFIX, MERGE_AUDIT_SELF_EDIT_SUBJECT_PREFIX, mergeAuditFor, recordMerge } from "./merge-audit.ts"
import type { MergeAuditRecord } from "./merge-audit.ts"

export const MANUAL_MERGED_BY = "manual_merge"

export const MANUAL_PROPOSAL_PREFIX = "manual-"

export const MANUAL_BRANCH_UNKNOWN = "unknown"

export const MANUAL_VERIFY_EXAMPLE = "typecheck=ok unit=3762/0 contract=107/0 e2e=47/0"

const PLACEHOLDER_RESULTS = new Set([
  "unverified",
  "unverify",
  "notverified",
  "unchecked",
  "unknown",
  "none",
  "null",
  "nil",
  "n/a",
  "na",
  "tbd",
  "todo",
  "later",
  "pending",
  "fake",
  "green",
  "-",
  "?",
])

const FULL_SHA = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/u

export interface ManualMergeInput {
  repo: string
  sha?: string
  verify: string
  branch?: string
}

export interface ManualMergeResult {
  repo: string
  sha: string
  branch: string
  mergedAt: string
  mergedBy: string
  proposalId: string
  requested: string
  created: boolean
  record: MergeAuditRecord
}

export function verifyProblem(raw: string | undefined): string | undefined {
  const value = (raw ?? "").trim()
  if (value === "") {
    return `a manual merge record needs --verify with the results you actually ran, for example --verify "${MANUAL_VERIFY_EXAMPLE}"`
  }
  for (const entry of value.split(/\s+/u)) {
    const gap = entry.indexOf("=")
    if (gap <= 0 || gap === entry.length - 1) {
      return `--verify entry "${entry}" is not gate=result: record what each gate returned, not a verdict like this`
    }
    if (PLACEHOLDER_RESULTS.has(entry.slice(gap + 1).toLowerCase())) {
      return `--verify entry "${entry}" carries no result: run the gate and record its real output`
    }
  }
  return undefined
}

export function manualProposalId(mergedSha: string): string {
  return `${MANUAL_PROPOSAL_PREFIX}${mergedSha.trim().toLowerCase().slice(0, 12)}`
}

export async function recordManualMerge(db: DatabaseSync, input: ManualMergeInput): Promise<ManualMergeResult> {
  const problem = verifyProblem(input.verify)
  if (problem !== undefined) throw new Error(problem)
  const requested = input.verify.trim()
  const sha = await fullSha(input.repo, refOf(input.sha))
  const branch = input.branch?.trim() ?? (await mergedBranch(input.repo, sha))
  const mergedAt = await committedAt(input.repo, sha)
  const known = mergeAuditFor(db, sha)
  const record = recordMerge(db, {
    mergedSha: sha,
    proposalId: manualProposalId(sha),
    branch: branch === "" ? MANUAL_BRANCH_UNKNOWN : branch,
    mergedAt,
    mergedBy: MANUAL_MERGED_BY,
    reason: null,
    verifyResult: requested,
  })
  return {
    repo: input.repo,
    sha,
    branch: record.branch,
    mergedAt: record.mergedAt,
    mergedBy: record.mergedBy,
    proposalId: record.proposalId,
    requested,
    created: known === undefined,
    record,
  }
}

function refOf(sha: string | undefined): string {
  const trimmed = sha?.trim() ?? ""
  return trimmed === "" ? "HEAD" : trimmed
}

async function fullSha(repo: string, ref: string): Promise<string> {
  const raw = await requiredGit(repo, ["rev-parse", "--verify", `${ref}^{commit}`], `git rev-parse ${ref}`)
  const sha = (raw.split("\n")[0] ?? "").trim().toLowerCase()
  if (!FULL_SHA.test(sha)) throw new Error(`${ref} does not resolve to a full commit sha`)
  return sha
}

async function committedAt(repo: string, sha: string): Promise<string> {
  const raw = await requiredGit(repo, ["show", "-s", "--format=%cI", sha], `git show ${sha}`)
  const at = new Date(raw)
  if (Number.isNaN(at.getTime())) throw new Error(`${sha} has no readable commit date: ${raw}`)
  return at.toISOString()
}

async function mergedBranch(repo: string, sha: string): Promise<string> {
  const subject = await git(repo, ["show", "-s", "--format=%s", sha])
  const named = subject.ok ? subject.stdout.trim() : ""
  if (named.startsWith(MERGE_AUDIT_SELF_EDIT_SUBJECT_PREFIX)) {
    const branch = named.slice(MERGE_AUDIT_SELF_EDIT_SUBJECT_PREFIX.length).trim()
    if (branch !== "") return branch
  }
  return await branchAtSecondParent(repo, sha)
}

async function branchAtSecondParent(repo: string, sha: string): Promise<string> {
  const parent = await git(repo, ["rev-parse", "--verify", `${sha}^2^{commit}`])
  if (!parent.ok) return MANUAL_BRANCH_UNKNOWN
  const tip = parent.stdout.trim().toLowerCase()
  if (!FULL_SHA.test(tip)) return MANUAL_BRANCH_UNKNOWN
  const points = await git(repo, ["for-each-ref", "--points-at", tip, "--format=%(refname:short)", "refs/heads"])
  if (!points.ok) return MANUAL_BRANCH_UNKNOWN
  const names = points.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((name) => name !== "")
  const selfBranch = names.find((name) => name.startsWith(MERGE_AUDIT_BRANCH_PREFIX))
  return selfBranch ?? names[0] ?? MANUAL_BRANCH_UNKNOWN
}

async function requiredGit(repo: string, args: string[], label: string): Promise<string> {
  const result = await git(repo, args)
  if (!result.ok) {
    const detail = result.stderr.trim() === "" ? result.stdout.trim() : result.stderr.trim()
    throw new Error(`${label} failed: ${detail === "" ? `exit ${String(result.code)}` : detail}`)
  }
  return result.stdout.trim()
}
