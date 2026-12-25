import { parseEvidenceJson } from "../kernel/focus/evidence.ts"
import { parseBlockedByJson } from "../kernel/focus/graph.ts"
import { parseFocusChecksJson } from "../kernel/focus/checks.ts"
import {
  DEFAULT_FOCUS_STATE,
  cleanFocusField,
  isFocusDispatchKind,
  isFocusKind,
  isFocusState,
} from "../kernel/focus/state.ts"
import type { FocusItem } from "../kernel/focus/types.ts"
import { isRecord } from "./events.ts"
import { listFocusParentRows, type MemoryDb } from "./store-focus.ts"
import { timed } from "../shared/slow-op.ts"

function sqlInteger(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === "bigint") return Number(value)
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number.parseInt(value, 10)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

export function focusFromRow(raw: unknown): FocusItem {
  const row = isRecord(raw) ? raw : {}
  const state = isFocusState(row.state) ? row.state : DEFAULT_FOCUS_STATE
  const seq = typeof row.seq === "number" ? row.seq : typeof row.seq === "bigint" ? Number(row.seq) : undefined
  const accept = typeof row.accept === "string" ? row.accept : undefined
  const checks = parseFocusChecksJson(row.checks)
  const why = typeof row.why === "string" ? row.why : undefined
  const reason = typeof row.reason === "string" ? row.reason : undefined
  const blockedBy = parseBlockedByJson(row.blocked_by)
  const parent = cleanFocusField(row.parent)
  const parentProposalId = cleanFocusField(row.parent_proposal_id)
  const dispatchKind = isFocusDispatchKind(row.dispatch_kind) ? row.dispatch_kind : undefined
  const kind = isFocusKind(row.kind) ? row.kind : undefined
  const deliverable = cleanFocusField(row.deliverable)
  const repo = cleanFocusField(row.repo)
  const roleId = cleanFocusField(row.role_id)
  const roleName = cleanFocusField(row.role_name)
  const triggerId = cleanFocusField(row.trigger_id)
  const triggerName = cleanFocusField(row.trigger_name)
  const key = cleanFocusField(row.key)
  const title = cleanFocusField(row.title)
  const leaseJobId = cleanFocusField(row.lease_job_id)
  const leaseUntil = cleanFocusField(row.lease_until)
  const leaseAttempt = sqlInteger(row.lease_attempt)
  const relayCount = sqlInteger(row.relay_count)
  const createdAt = cleanFocusField(row.created_at)
  const deliveredAt = cleanFocusField(row.delivered_at)
  const ackedAt = cleanFocusField(row.acked_at)
  const ackedBy = cleanFocusField(row.acked_by)
  const noticeSeq = sqlInteger(row.notice_seq)
  const noticeSummary = cleanFocusField(row.notice_summary)
  const nextCheckAt = cleanFocusField(row.next_check_at)
  const watchdogRenewals = sqlInteger(row.watchdog_renewals)
  const watchdogNote = cleanFocusField(row.watchdog_note)
  return {
    id: typeof row.id === "string" ? row.id : "",
    text: typeof row.text === "string" ? row.text : "",
    state,
    updatedAt: typeof row.updated_at === "string" ? row.updated_at : "",
    ...(createdAt !== undefined ? { createdAt } : {}),
    evidence: parseEvidenceJson(row.evidence),
    ...(parent !== undefined ? { parent } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(key !== undefined ? { key } : {}),
    ...(parentProposalId !== undefined ? { parentProposalId } : {}),
    ...(seq !== undefined ? { seq } : {}),
    ...(typeof row.source === "string" ? { source: row.source } : {}),
    ...(accept !== undefined ? { accept } : {}),
    ...(checks.length === 0 ? {} : { checks }),
    ...(why !== undefined ? { why } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(blockedBy.length > 0 ? { blockedBy } : {}),
    ...(dispatchKind !== undefined ? { dispatchKind } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(deliverable !== undefined ? { deliverable } : {}),
    ...(repo !== undefined ? { repo } : {}),
    ...(roleId !== undefined ? { roleId } : {}),
    ...(roleName !== undefined ? { roleName } : {}),
    ...(triggerId !== undefined ? { triggerId } : {}),
    ...(triggerName !== undefined ? { triggerName } : {}),
    ...(leaseJobId === undefined ? {} : { leaseJobId }),
    ...(leaseUntil === undefined ? {} : { leaseUntil }),
    ...(leaseAttempt === undefined || leaseAttempt === 0 ? {} : { leaseAttempt }),
    ...(relayCount === undefined || relayCount === 0 ? {} : { relayCount }),
    ...(deliveredAt === undefined ? {} : { deliveredAt }),
    ...(ackedAt === undefined ? {} : { ackedAt }),
    ...(ackedBy === undefined ? {} : { ackedBy }),
    ...(noticeSeq === undefined ? {} : { noticeSeq }),
    ...(noticeSummary === undefined ? {} : { noticeSummary }),
    ...(nextCheckAt === undefined ? {} : { nextCheckAt }),
    ...(watchdogRenewals === undefined || watchdogRenewals === 0 ? {} : { watchdogRenewals }),
    ...(watchdogNote === undefined ? {} : { watchdogNote }),
  }
}


export function focusChildren(db: MemoryDb): Map<string, string[]> {
  const rows = timed("focus.children", () => listFocusParentRows(db)) as unknown[]
  const index = new Map<string, string[]>()
  for (const raw of rows) {
    const row = isRecord(raw) ? raw : {}
    const id = cleanFocusField(row.id)
    const parent = cleanFocusField(row.parent)
    if (id === undefined || parent === undefined) continue
    const bucket = index.get(parent)
    if (bucket === undefined) index.set(parent, [id])
    else bucket.push(id)
  }
  for (const bucket of index.values()) bucket.sort()
  return index
}

