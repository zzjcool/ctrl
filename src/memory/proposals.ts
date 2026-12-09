import type { DatabaseSync } from "node:sqlite"
import { timed } from "../shared/slow-op.ts"

export const DEFAULT_PROPOSAL_LIMIT = 20

export const MAX_PROPOSAL_LIMIT = 100

export const PROPOSAL_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/

export type ProposalStatus = "open" | "failed" | "applied" | "discarded"

export type ProposalReason =
  | "green"
  | "verification_failed"
  | "no_changes"
  | "timeout"
  | "worker_failed"
  | "settle_refused"
  | "post_boot_failed"
  | "experience_failed"
  | "pre_merge_experience_failed"
  | "post_boot_experience_failed"
  | "timeout_green"
  | "auto_applied"
  | "manual"
  | "manual_merged"

export const PROPOSAL_REASONS: ProposalReason[] = [
  "green",
  "verification_failed",
  "no_changes",
  "timeout",
  "worker_failed",
  "settle_refused",
  "post_boot_failed",
  "experience_failed",
  "pre_merge_experience_failed",
  "post_boot_experience_failed",
  "timeout_green",
  "auto_applied",
  "manual",
  "manual_merged",
]

export const NO_CHANGES_ERROR = "the worker produced no changes"

export const VERIFICATION_FAILED_ERROR = "verification did not pass"

export interface ProposalTestResult {
  ok: boolean
  output?: string
  durationMs?: number
  attempts?: 1 | 2
  waitedMs?: number
  waitedForJobs?: number
  flaky?: true
  firstError?: string
}

export type ProposalTests = Record<string, ProposalTestResult>

export interface Proposal {
  id: string
  branch: string
  base: string
  task: string
  status: ProposalStatus
  createdAt: string
  jobId?: string
  focusId?: string
  parentProposalId?: string
  summary?: string
  diffstat?: string
  endedAt?: string
  appliedAt?: string
  mergedCommit?: string
  verifiedHeadSha?: string
  revertedAt?: string
  tests?: ProposalTests
  error?: string
  reason?: ProposalReason | null
}

export interface ProposalDraft {
  id: string
  branch: string
  base: string
  task: string
  createdAt?: string
  jobId?: string
  focusId?: string
  parentProposalId?: string
  summary?: string
  diffstat?: string
  status?: ProposalStatus
  tests?: ProposalTests
  verifiedHeadSha?: string
  error?: string
  reason?: ProposalReason | null
}

export interface ProposalPatch {
  status?: ProposalStatus
  jobId?: string
  focusId?: string
  summary?: string
  diffstat?: string
  endedAt?: string | null
  appliedAt?: string | null
  mergedCommit?: string | null
  verifiedHeadSha?: string | null
  revertedAt?: string | null
  tests?: ProposalTests
  error?: string | null
  reason?: ProposalReason | null
}

export function createProposal(db: DatabaseSync, draft: ProposalDraft): Proposal {
  const createdAt = draft.createdAt ?? new Date().toISOString()
  const status = draft.status ?? "open"
  const parentProposalId = cleanId(draft.parentProposalId)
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
    draft.id,
    draft.branch,
    draft.base,
    draft.task,
    draft.summary ?? null,
    draft.diffstat ?? null,
    status,
    createdAt,
    null,
    draft.tests === undefined ? null : JSON.stringify(draft.tests),
    draft.error ?? null,
    null,
    null,
    draft.jobId ?? null,
    draft.focusId ?? null,
    draft.reason ?? null,
    draft.verifiedHeadSha ?? null,
  ]
  if (parentProposalId !== undefined && hasParentProposalColumn(db)) {
    columns.push("parent_proposal_id")
    values.push(parentProposalId)
  }
  const placeholders = columns.map(() => "?").join(", ")
  db.prepare(`INSERT INTO proposals(${columns.join(", ")}) VALUES (${placeholders})`).run(...values)
  const stored = getProposal(db, draft.id)
  if (stored !== undefined) return stored
  return {
    id: draft.id,
    branch: draft.branch,
    base: draft.base,
    task: draft.task,
    status,
    createdAt,
    ...(draft.jobId !== undefined ? { jobId: draft.jobId } : {}),
    ...(draft.focusId !== undefined ? { focusId: draft.focusId } : {}),
    ...(parentProposalId !== undefined ? { parentProposalId } : {}),
    ...(draft.summary !== undefined ? { summary: draft.summary } : {}),
    ...(draft.diffstat !== undefined ? { diffstat: draft.diffstat } : {}),
    ...(draft.verifiedHeadSha !== undefined ? { verifiedHeadSha: draft.verifiedHeadSha } : {}),
    ...(draft.tests !== undefined ? { tests: draft.tests } : {}),
    ...(draft.error !== undefined ? { error: draft.error } : {}),
    ...(draft.reason !== undefined && draft.reason !== null ? { reason: draft.reason } : {}),
  }
}

export function updateProposal(db: DatabaseSync, id: string, patch: ProposalPatch): Proposal | undefined {
  const current = getProposal(db, id)
  if (current === undefined) return undefined
  db.prepare(
    "UPDATE proposals SET status = ?, summary = ?, diffstat = ?, ended_at = ?, tests = ?, error = ?, applied_at = ?, merged_commit = ?, job_id = ?, focus_id = ?, reason = ?, verified_head_sha = ?, reverted_at = ? WHERE id = ?",
  ).run(
    patch.status ?? current.status,
    patchOrCurrent(patch.summary, current.summary),
    patchOrCurrent(patch.diffstat, current.diffstat),
    patchOrCurrent(patch.endedAt, current.endedAt),
    patch.tests === undefined ? (current.tests === undefined ? null : JSON.stringify(current.tests)) : JSON.stringify(patch.tests),
    patchOrCurrent(patch.error, current.error),
    patchOrCurrent(patch.appliedAt, current.appliedAt),
    patchOrCurrent(patch.mergedCommit, current.mergedCommit),
    patchOrCurrent(patch.jobId, current.jobId),
    patchOrCurrent(patch.focusId, current.focusId),
    patch.reason !== undefined ? (patch.reason ?? null) : (current.reason ?? null),
    patchOrCurrent(patch.verifiedHeadSha, current.verifiedHeadSha),
    patchOrCurrent(patch.revertedAt, current.revertedAt),
    id,
  )
  return getProposal(db, id)
}

export function getProposal(db: DatabaseSync, id: string): Proposal | undefined {
  return toProposal(db.prepare("SELECT * FROM proposals WHERE id = ?").get(id))
}

export function getProposalByJob(db: DatabaseSync, jobId: string): Proposal | undefined {
  const key = jobId.trim()
  if (key === "") return undefined
  return toProposal(
    db.prepare("SELECT * FROM proposals WHERE job_id = ? ORDER BY created_at DESC, id DESC LIMIT 1").get(key),
  )
}

export function proposalStatusFor(tests: ProposalTests | undefined): ProposalStatus {
  return testsGreen(tests) ? "open" : "failed"
}

export type ProposalFailure = "ok" | "timeout" | "worker_failed" | "settle_refused"

export function reasonFor(input: {
  green: boolean
  changed: boolean
  failure: ProposalFailure
}): ProposalReason {
  if (input.failure === "timeout") return "timeout"
  if (input.failure === "settle_refused") return "settle_refused"
  if (input.failure === "worker_failed") return "worker_failed"
  if (!input.changed) return "no_changes"
  if (!input.green) return "verification_failed"
  return "green"
}

export function listProposals(
  db: DatabaseSync,
  opts: { limit?: number; status?: ProposalStatus } = {},
): Proposal[] {
  const limit = clampLimit(opts.limit)
  const rows = timed("proposals.list", () =>
    opts.status === undefined
      ? db.prepare("SELECT * FROM proposals ORDER BY created_at DESC, id DESC LIMIT ?").all(limit)
      : db.prepare("SELECT * FROM proposals WHERE status = ? ORDER BY created_at DESC, id DESC LIMIT ?").all(opts.status, limit),
  )
  return rows.map(toProposal).filter((proposal): proposal is Proposal => proposal !== undefined)
}

export function testsGreen(tests: ProposalTests | undefined): boolean {
  if (tests === undefined) return false
  const results = Object.values(tests)
  return results.length > 0 && results.every((result) => result.ok === true)
}

export function slimProposalTests(tests: ProposalTests | undefined): ProposalTests | undefined {
  if (tests === undefined) return undefined
  const out: ProposalTests = {}
  for (const [name, result] of Object.entries(tests)) {
    if (result === null || typeof result !== "object") continue
    const { output: _output, ...rest } = result
    out[name] = rest
  }
  return out
}

export function failingTests(tests: ProposalTests | undefined): string[] {
  if (tests === undefined) return []
  return Object.entries(tests)
    .filter(([, result]) => result.ok !== true)
    .map(([name]) => name)
}

export function parseProposalTests(raw: unknown): ProposalTests | undefined {
  const text = typeof raw === "string" ? raw : undefined
  if (text === undefined || text.trim() === "") return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined
  const tests: ProposalTests = {}
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null) continue
    const record = value as Record<string, unknown>
    if (typeof record.ok !== "boolean") continue
    const attempts = record.attempts
    const waitedMs = finiteNumber(record.waitedMs)
    const waitedForJobs = finiteNumber(record.waitedForJobs)
    tests[name] = {
      ok: record.ok,
      ...(typeof record.output === "string" ? { output: record.output } : {}),
      ...(waitedMs !== undefined ? { waitedMs } : {}),
      ...(waitedForJobs !== undefined ? { waitedForJobs } : {}),
      ...(attempts === 1 || attempts === 2 ? { attempts } : {}),
      ...(record.flaky === true ? { flaky: true as const } : {}),
      ...(typeof record.firstError === "string" && record.firstError !== "" ? { firstError: record.firstError } : {}),
    }
  }
  return Object.keys(tests).length > 0 ? tests : undefined
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function clampLimit(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested) || requested <= 0) return DEFAULT_PROPOSAL_LIMIT
  return Math.min(Math.floor(requested), MAX_PROPOSAL_LIMIT)
}

function toProposal(raw: unknown): Proposal | undefined {
  if (typeof raw !== "object" || raw === null) return undefined
  const row = raw as Record<string, unknown>
  const id = text(row.id)
  const branch = text(row.branch)
  const base = text(row.base)
  const task = text(row.task)
  const status = proposalStatus(row.status)
  const createdAt = text(row.created_at)
  if (id === undefined || branch === undefined || base === undefined || task === undefined) return undefined
  if (status === undefined || createdAt === undefined) return undefined
  const jobId = text(row.job_id)
  const focusId = text(row.focus_id)
  const parentProposalId = text(row.parent_proposal_id)
  const summary = text(row.summary)
  const diffstat = text(row.diffstat)
  const endedAt = text(row.ended_at)
  const appliedAt = text(row.applied_at)
  const mergedCommit = text(row.merged_commit)
  const verifiedHeadSha = text(row.verified_head_sha)
  const revertedAt = text(row.reverted_at)
  const error = text(row.error)
  const reason = proposalReason(row.reason)
  const tests = parseProposalTests(row.tests)
  return {
    id,
    branch,
    base,
    task,
    status,
    createdAt,
    ...(jobId !== undefined ? { jobId } : {}),
    ...(focusId !== undefined ? { focusId } : {}),
    ...(parentProposalId !== undefined ? { parentProposalId } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(diffstat !== undefined ? { diffstat } : {}),
    ...(endedAt !== undefined ? { endedAt } : {}),
    ...(appliedAt !== undefined ? { appliedAt } : {}),
    ...(mergedCommit !== undefined ? { mergedCommit } : {}),
    ...(verifiedHeadSha !== undefined ? { verifiedHeadSha } : {}),
    ...(revertedAt !== undefined ? { revertedAt } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(tests !== undefined ? { tests } : {}),
  }
}

function proposalStatus(value: unknown): ProposalStatus | undefined {
  return value === "open" || value === "failed" || value === "applied" || value === "discarded"
    ? value
    : undefined
}

function proposalReason(value: unknown): ProposalReason | undefined {
  return PROPOSAL_REASONS.find((reason) => reason === value)
}

function patchOrCurrent(patch: string | null | undefined, current: string | undefined): string | null {
  if (patch === undefined) return current === undefined ? null : current
  return patch
}

function cleanId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed === "" ? undefined : trimmed
}

function hasParentProposalColumn(db: DatabaseSync): boolean {
  try {
    const columns = db.prepare("PRAGMA table_info(proposals)").all() as Array<Record<string, unknown>>
    if (columns.length === 0) return false
    return columns.some((row) => String(row.name ?? "") === "parent_proposal_id")
  } catch {
    return false
  }
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined
}
