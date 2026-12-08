import type { DatabaseSync } from "node:sqlite"
import type { LlmClient } from "../engine/types.ts"
import { runCompaction } from "../memory/compaction.ts"
import type { CompactionRunSummary } from "../memory/compaction.ts"
import { compactionRetryAfter, recordCompactionFailure } from "../memory/compaction-backoff.ts"
import { claimCompaction, releaseCompactionClaim } from "../memory/compaction-claim.ts"
import { compactionDue, compactionGateNote } from "../memory/compaction-gate.ts"
import type { CompactionGateReason } from "../memory/compaction-gate.ts"
import {
  compactionDispatchAt,
  compactionLastRunAt,
  compactionWorkCounts,
  readCompactionStatus,
} from "../memory/compaction-status.ts"
import type { CompactionStatusView } from "../memory/compaction-status.ts"
import { errorMessage } from "../memory/events.ts"
import { getIntSetting } from "../settings/settings.ts"
import { registerTask } from "./task-registry.ts"

export const COMPACTION_TASK_NAME = "compaction"

type CompactionStartKind = "busy" | "claimed" | "busy-db" | "not-due" | "failed"

type CompactionTrigger = "auto" | "manual"

export interface CompactionRunRequest {
  db: DatabaseSync
  llm: () => LlmClient
  home: string
  cwd?: string
  model?: string
  force?: boolean
  trigger?: CompactionTrigger
  idleMinutes?: number
  lastEventAt?: Date | null
  now?: () => Date
  pid?: number
  signal?: AbortSignal
  log?: (line: string) => void
}

export type CompactionStart =
  | { ok: true; summary: CompactionRunSummary; status: CompactionStatusView }
  | { ok: false; kind: "not-due"; gateReason: CompactionGateReason; reason: string; retryAt?: string }
  | { ok: false; kind: Exclude<CompactionStartKind, "not-due">; reason: string; retryAt?: string }

const inFlight = new Map<string, Promise<CompactionRunSummary>>()

export function compactionInFlight(): boolean {
  return inFlight.size > 0
}

export async function startCompactionRun(request: CompactionRunRequest): Promise<CompactionStart> {
  const warn = request.log ?? ((line: string) => process.stderr.write(`ctrl: ${line}\n`))
  if (inFlight.has(request.home)) {
    return { ok: false, kind: "busy", reason: "a compaction run is already in flight in this process" }
  }
  const now = request.now?.() ?? new Date()
  const refusal = gateRefusal(request, now)
  if (refusal !== undefined) return refusal
  const claimed = claimCompaction(request.db, { now, ...(request.pid === undefined ? {} : { pid: request.pid }) })
  if (!claimed.ok) return { ok: false, kind: claimed.kind === "held" ? "claimed" : claimed.kind, reason: claimed.reason }
  const task = registerTask(COMPACTION_TASK_NAME)
  let promise: Promise<CompactionRunSummary>
  try {
    promise = runCompaction({
      db: request.db,
      llm: request.llm(),
      home: request.home,
      now: request.now,
      ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
      ...(request.model === undefined ? {} : { model: request.model }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    })
  } catch (error) {
    noteEscapedFailure(request.db, now, `the compaction model could not be built: ${errorMessage(error)}`, warn)
    releaseCompactionClaim(request.db, claimed.claim.token)
    task.unregister()
    return { ok: false, kind: "failed", reason: `the compaction model could not be built: ${errorMessage(error)}` }
  }
  inFlight.set(request.home, promise)
  let summary: CompactionRunSummary
  try {
    summary = await promise
  } catch (error) {
    noteEscapedFailure(request.db, now, `the compaction run could not finish: ${errorMessage(error)}`, warn)
    return { ok: false, kind: "failed", reason: `the compaction run could not finish: ${errorMessage(error)}` }
  } finally {
    releaseCompactionClaim(request.db, claimed.claim.token)
    task.unregister()
    if (inFlight.get(request.home) === promise) inFlight.delete(request.home)
  }
  return { ok: true, summary, status: readCompactionStatus(request.db, request.now?.() ?? new Date()) }
}

function gateRefusal(request: CompactionRunRequest, now: Date): CompactionStart | undefined {
  if (request.force === true) return undefined
  const counts = compactionWorkCounts(request.db)
  const gate = compactionDue({
    rawCount: counts.batchable,
    parkedCount: counts.parked,
    lastEventAt: request.lastEventAt ?? null,
    lastDispatchAt: compactionDispatchAt(request.db) ?? null,
    lastRunAt: compactionLastRunAt(request.db) ?? null,
    now,
    idleMinutes: request.idleMinutes ?? getIntSetting("dreamIdleMinutes"),
    retryAfter: compactionRetryAfter(request.db) ?? null,
    trigger: request.trigger ?? "auto",
  })
  if (gate.due) return undefined
  const retry = gate.retryAt
  return {
    ok: false,
    kind: "not-due",
    gateReason: gate.reason,
    reason: compactionGateNote(gate),
    ...(retry === undefined ? {} : { retryAt: retry }),
  }
}

function noteEscapedFailure(db: DatabaseSync, now: Date, reason: string, warn: (line: string) => void): void {
  try {
    recordCompactionFailure(db, now)
  } catch (error) {
    warn(`could not record the compaction failure: ${errorMessage(error)}`)
  }
  warn(reason)
}
