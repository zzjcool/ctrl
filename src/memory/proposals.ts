import { timed } from "../shared/slow-op.ts"
import {
  insertProposalRow,
  listProposalRows,
  readProposalRow,
  readProposalRowByJob,
  updateProposalRow,
} from "./store-ask.ts"
import type { MemoryDb } from "./store-sqlite.ts"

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

export function createProposal(db: MemoryDb, draft: ProposalDraft): Proposal {
  const createdAt = draft.createdAt ?? new Date().toISOString()
  const status = draft.status ?? "open"
  const parentProposalId = cleanId(draft.parentProposalId)
  insertProposalRow(db, {
    id: draft.id,
    branch: draft.branch,
    base: draft.base,
    task: draft.task,
    summary: draft.summary ?? null,
    diffstat: draft.diffstat ?? null,
    status,
    createdAt,
    tests: draft.tests === undefined ? null : JSON.stringify(draft.tests),
    error: draft.error ?? null,
    jobId: draft.jobId ?? null,
    focusId: draft.focusId ?? null,
    reason: draft.reason ?? null,
    verifiedHeadSha: draft.verifiedHeadSha ?? null,
    parentProposalId,
  })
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

export function updateProposal(db: MemoryDb, id: string, patch: ProposalPatch): Proposal | undefined {
  const current = getProposal(db, id)
  if (current === undefined) return undefined
  updateProposalRow(db, {
    id,
    status: patch.status ?? current.status,
    summary: patchOrCurrent(patch.summary, current.summary),
    diffstat: patchOrCurrent(patch.diffstat, current.diffstat),
    endedAt: patchOrCurrent(patch.endedAt, current.endedAt),
    tests:
      patch.tests === undefined
        ? current.tests === undefined
          ? null
          : JSON.stringify(current.tests)
        : JSON.stringify(patch.tests),
    error: patchOrCurrent(patch.error, current.error),
    appliedAt: patchOrCurrent(patch.appliedAt, current.appliedAt),
    mergedCommit: patchOrCurrent(patch.mergedCommit, current.mergedCommit),
    jobId: patchOrCurrent(patch.jobId, current.jobId),
    focusId: patchOrCurrent(patch.focusId, current.focusId),
    reason: patch.reason !== undefined ? (patch.reason ?? null) : (current.reason ?? null),
    verifiedHeadSha: patchOrCurrent(patch.verifiedHeadSha, current.verifiedHeadSha),
    revertedAt: patchOrCurrent(patch.revertedAt, current.revertedAt),
  })
  return getProposal(db, id)
}

export function getProposal(db: MemoryDb, id: string): Proposal | undefined {
  return toProposal(readProposalRow(db, id))
}

export function getProposalByJob(db: MemoryDb, jobId: string): Proposal | undefined {
  const key = jobId.trim()
  if (key === "") return undefined
  return toProposal(readProposalRowByJob(db, key))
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
  db: MemoryDb,
  opts: { limit?: number; status?: ProposalStatus } = {},
): Proposal[] {
  const limit = clampLimit(opts.limit)
  const rows = timed("proposals.list", () =>
    listProposalRows(db, opts.status === undefined ? { limit } : { limit, status: opts.status }),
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

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined
}
