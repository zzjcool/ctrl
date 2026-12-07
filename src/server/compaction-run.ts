import type { DatabaseSync } from "node:sqlite"
import type { LlmClient } from "../engine/types.ts"
import { runCompaction } from "../memory/compaction.ts"
import type { CompactionRunSummary } from "../memory/compaction.ts"
import { compactionRetryAfter, recordCompactionFailure } from "../memory/compaction-backoff.ts"
import { claimCompaction, releaseCompactionClaim } from "../memory/compaction-claim.ts"
import { compactionDue, compactionGateNote } from "../memory/compaction-gate.ts"
import { compactionDispatchAt, rawMemoryCount, readCompactionStatus } from "../memory/compaction-status.ts"
import type { CompactionStatusView } from "../memory/compaction-status.ts"
import { errorMessage } from "../memory/events.ts"
import { getIntSetting } from "../settings/settings.ts"
import { registerTask } from "./task-registry.ts"

export const COMPACTION_TASK_NAME = "compaction"

export type CompactionStartKind = "busy" | "claimed" | "not-due" | "failed"

export interface CompactionRunRequest {
  db: DatabaseSync
  llm: () => LlmClient
  home: string
  cwd?: string
  model?: string
  force?: boolean
  join?: boolean
  idleMinutes?: number
  lastEventAt?: Date | null
  now?: () => Date
  pid?: number
  signal?: AbortSignal
}

export type CompactionStart =
  | { ok: true; summary: CompactionRunSummary; joined: boolean; status: CompactionStatusView }
  | { ok: false; kind: CompactionStartKind; reason: string; retryAt?: string }

const inFlight = new Map<string, Promise<CompactionRunSummary>>()

export function compactionInFlight(): boolean {
  return inFlight.size > 0
}

export function __resetCompactionRunForTests(): void {
  inFlight.clear()
}

export async function startCompactionRun(request: CompactionRunRequest): Promise<CompactionStart> {
  const running = inFlight.get(request.home)
  if (running !== undefined) {
    if (request.join === true) {
      const summary = await running
      return { ok: true, summary, joined: true, status: readCompactionStatus(request.db, request.now?.() ?? new Date()) }
    }
    return { ok: false, kind: "busy", reason: "a compaction run is already in flight in this process" }
  }
  const now = request.now?.() ?? new Date()
  const refusal = gateRefusal(request, now)
  if (refusal !== undefined) return refusal
  const claimed = claimCompaction(request.db, { now, ...(request.pid === undefined ? {} : { pid: request.pid }) })
  if (!claimed.ok) return { ok: false, kind: "claimed", reason: claimed.reason }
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
    noteEscapedFailure(request.db, now, `the compaction model could not be built: ${errorMessage(error)}`)
    releaseCompactionClaim(request.db, claimed.claim.token)
    task.unregister()
    return { ok: false, kind: "failed", reason: `the compaction model could not be built: ${errorMessage(error)}` }
  }
  inFlight.set(request.home, promise)
  try {
    const summary = await promise
    return { ok: true, summary, joined: false, status: readCompactionStatus(request.db, now) }
  } catch (error) {
    noteEscapedFailure(request.db, now, `the compaction run could not finish: ${errorMessage(error)}`)
    return { ok: false, kind: "failed", reason: `the compaction run could not finish: ${errorMessage(error)}` }
  } finally {
    releaseCompactionClaim(request.db, claimed.claim.token)
    task.unregister()
    if (inFlight.get(request.home) === promise) inFlight.delete(request.home)
  }
}

function gateRefusal(request: CompactionRunRequest, now: Date): CompactionStart | undefined {
  if (request.force === true) return undefined
  const gate = compactionDue({
    rawCount: rawMemoryCount(request.db),
    lastEventAt: request.lastEventAt ?? null,
    lastDispatchAt: compactionDispatchAt(request.db) ?? null,
    now,
    idleMinutes: request.idleMinutes ?? getIntSetting("dreamIdleMinutes"),
    retryAfter: compactionRetryAfter(request.db) ?? null,
  })
  if (gate.due) return undefined
  const retry = gate.retryAt
  return { ok: false, kind: "not-due", reason: compactionGateNote(gate), ...(retry === undefined ? {} : { retryAt: retry }) }
}

function noteEscapedFailure(db: DatabaseSync, now: Date, reason: string): void {
  try {
    recordCompactionFailure(db, now)
  } catch (error) {
    process.stderr.write(`ctrl: could not record the compaction failure: ${errorMessage(error)}\n`)
  }
  process.stderr.write(`ctrl: ${reason}\n`)
}
