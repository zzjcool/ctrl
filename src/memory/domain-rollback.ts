import { isRecord } from "../shared/strings.ts"
import type { AgentsMdOpSnapshot } from "./agents-md-promote.ts"
import type { MemoryOpEntry, MemorySnapshot } from "./compaction-ops.ts"
import type { ProfileOpSnapshot } from "./profile-promote.ts"
import { diffHunks, reverseApplyHunks } from "./text-diff.ts"

export type { AgentsMdOpSnapshot }

export const ROLLBACK_OP = "rollback"

export const PROMOTE_OP = "promote"

export const HUMAN_DELETE_OP = "delete"

export const PURGE_OP = "purge"

export const HUMAN_ACTOR = "human"

export const AGENT_ACTOR = "agent"

export const ROLLBACK_ACTIVE_STATES: readonly string[] = ["raw", "live"]

export interface CompactionOpRow {
  id: string
  runId?: string
  at: string
  op: string
  actor: string
  targets: string[]
  createdId?: string
  proposalId?: string
  before: MemoryOpEntry[]
  after: MemoryOpEntry[]
  parseError?: string
}

export interface RollbackConflict {
  id: string
  activeId: string
  reason: string
}

export interface RollbackSummary {
  ok: boolean
  replayed: number
  restored: string[]
  deleted: string[]
  edgesRemoved: number
  conflicts: RollbackConflict[]
  missing: string[]
  kept: string[]
  profiles: string[]
  profilesRemoved: string[]
  agentsMd: string[]
  agentsMdRemoved: string[]
  reason?: string
}

export interface RollbackRef {
  runId?: string
  opId?: string
  agentHome?: string
  actor?: string
  now?: Date
}

export interface RollbackMark {
  at: string
  runId?: string
  targets: readonly string[]
}

export type ProfileUndoDecision =
  | { kind: "skip"; reason?: string }
  | { kind: "remove" }
  | { kind: "restore"; before: ProfileOpSnapshot }

export interface ProfileUndoInput {
  opId: string
  home?: string
  currentText?: string
  wrote?: ProfileOpSnapshot
  before?: ProfileOpSnapshot
}

export interface AgentsMdUndoInput {
  opId: string
  home?: string
  currentText?: string
  wrote?: AgentsMdOpSnapshot
  before?: AgentsMdOpSnapshot
}

export type AgentsMdUndoDecision =
  | { kind: "skip"; reason?: string }
  | { kind: "remove" }
  | { kind: "restore"; before: AgentsMdOpSnapshot }
  | { kind: "rewrite"; text: string }

export interface SnapshotRestoreInput {
  snapshot: MemorySnapshot
  expectedAfter?: { state: string; into_id: string | null }
  currentState: string
  currentIntoId: string | null
  activeHashHolder?: string
}

export type SnapshotRestoreDecision =
  | { kind: "conflict"; reason: string }
  | { kind: "restore"; state: string; intoId: string | null; mergedInto?: string }

export interface MemoryRestoreReason {
  op: string
  evidence: string[]
  note: string
}

export function rollbackNeedsRef(ref: { runId?: string; opId?: string }): boolean {
  return ref.opId === undefined && ref.runId === undefined
}

export function rollbackOrder(ops: readonly CompactionOpRow[]): CompactionOpRow[] {
  return [...ops].reverse()
}

export function humanHeldOps(
  ops: readonly CompactionOpRow[],
  input: { actor: string; humanActor: string },
): CompactionOpRow[] {
  if (input.actor === input.humanActor) return []
  return ops.filter((op) => op.actor === input.humanActor && op.op === HUMAN_DELETE_OP)
}

export function humanKeptReason(ids: readonly string[]): string {
  return `op(s) ${ids.join(", ")} deleted a memory by hand: only a human rolls one of those back`
}

export function isMemorySnapshot(value: unknown): value is MemorySnapshot {
  if (!isRecord(value)) return false
  return value.snapshot === "memory" && typeof value.id === "string" && typeof value.state === "string"
}

export function memorySnapshotsOf(ops: readonly CompactionOpRow[], which: "before" | "after"): MemorySnapshot[] {
  const out: MemorySnapshot[] = []
  for (const op of ops) {
    for (const entry of op[which]) if (isMemorySnapshot(entry)) out.push(entry)
  }
  return out
}

export function isProfileSnapshot(value: unknown): value is ProfileOpSnapshot {
  if (!isRecord(value)) return false
  return value.snapshot === "profile" && typeof value.path === "string" && typeof value.text === "string"
}

export function isAgentsMdSnapshot(value: unknown): value is AgentsMdOpSnapshot {
  if (!isRecord(value)) return false
  return value.snapshot === "agents_md" && typeof value.path === "string" && typeof value.text === "string"
}

export function agentsMdSnapshotOf(op: CompactionOpRow, which: "before" | "after"): AgentsMdOpSnapshot | undefined {
  return op[which].find(isAgentsMdSnapshot)
}

export function profileSnapshotOf(op: CompactionOpRow, which: "before" | "after"): ProfileOpSnapshot | undefined {
  return op[which].find(isProfileSnapshot)
}

export function touchedMemoryIds(ops: readonly CompactionOpRow[], promoteOp: string): string[] {
  const rows = ops.filter((op) => op.op !== promoteOp)
  return [...new Set(memorySnapshotsOf(rows, "before").map((entry) => entry.id))]
}

export function emptyRollbackSummary(reason?: string): RollbackSummary {
  return {
    ok: false,
    replayed: 0,
    restored: [],
    deleted: [],
    edgesRemoved: 0,
    conflicts: [],
    missing: [],
    kept: [],
    profiles: [],
    profilesRemoved: [],
    agentsMd: [],
    agentsMdRemoved: [],
    ...(reason === undefined ? {} : { reason }),
  }
}

export function nothingReplayedReason(conflicts: number): string {
  if (conflicts === 0) return "nothing to replay: every op of that run or opId was already rolled back or has moved on"
  return `nothing was replayed: ${conflicts} op(s) conflicted, see the conflict lines`
}

export function opTrimmedAway(input: { stamp?: number; oldest?: number }): boolean {
  if (input.oldest === undefined || input.stamp === undefined) return false
  return input.stamp < input.oldest
}

export function noMatchReason(input: {
  trimmed: number
  limit: number
  opId?: string
  runId?: string
  opIdTrimmedAway?: boolean
}): string {
  if (input.trimmed === 0) return "no accepted op matches that runId or opId"
  if (input.opId !== undefined) {
    if (input.opIdTrimmedAway !== true) return "no accepted op matches that runId or opId"
    return (
      `op ${input.opId} is older than the ${input.limit} rows memory_ops keeps: ${input.trimmed} older op(s) were trimmed ` +
      `away, so it can no longer be replayed`
    )
  }
  return (
    `no accepted op of run ${input.runId ?? ""} is left: memory_ops keeps the newest ${input.limit} rows and ${input.trimmed} ` +
    `older op(s) were trimmed away, so a run that old can no longer be replayed`
  )
}

export function parseErrorReason(parseError: string): string {
  return `${parseError}, so it cannot be replayed`
}

export function promoteNeedsHomeReason(opId: string): string {
  return `promote op ${opId} moves profile.md and the rollback was not given an agent home: profile.md is untouched`
}

export function profileMovedReason(opId: string, bytes: number): string {
  return `profile.md is not the ${bytes} byte version promote op ${opId} wrote: not overwriting it`
}

export function agentsMdNeedsHomeReason(opId: string): string {
  return `promote op ${opId} writes AGENTS.md and the rollback was not given an agent home: AGENTS.md is untouched`
}

export function agentsMdGoneReason(opId: string): string {
  return `AGENTS.md is gone, so promote op ${opId} has nothing to undo`
}

export function agentsMdConflictReason(opId: string, why: string): string {
  return (
    `AGENTS.md was edited after promote op ${opId} and the hunk it added no longer matches: ${why}. ` +
    "Pick a version from agents-md.history and merge by hand"
  )
}

export function agentsMdWriteFailureReason(opId: string, message: string): string {
  return (
    `AGENTS.md could not be rewritten for promote op ${opId}: ${message}; ` +
    "the database is already rolled back and the op stays replayable"
  )
}

export function planAgentsMdUndo(input: AgentsMdUndoInput): AgentsMdUndoDecision {
  const wrote = input.wrote
  if (wrote === undefined) return { kind: "skip" }
  if (input.home === undefined) return { kind: "skip", reason: agentsMdNeedsHomeReason(input.opId) }
  const current = input.currentText
  if (current === undefined) return { kind: "skip", reason: agentsMdGoneReason(input.opId) }
  const before = input.before
  const created = before === undefined || before.created === true || before.text.trim() === ""
  if (current.trim() === wrote.text.trim()) {
    if (created || before === undefined) return { kind: "remove" }
    return { kind: "restore", before }
  }
  if (created) {
    return {
      kind: "skip",
      reason: agentsMdConflictReason(
        input.opId,
        "that promote created the file, so the only exact undo is removing it and it has been edited since",
      ),
    }
  }
  const hunks = diffHunks(before.text, wrote.text)
  const applied = reverseApplyHunks(current, hunks)
  if (!applied.ok) return { kind: "skip", reason: agentsMdConflictReason(input.opId, applied.reason ?? "no block matched") }
  return { kind: "rewrite", text: applied.text }
}
export function planProfileUndo(input: ProfileUndoInput): ProfileUndoDecision {
  if (input.wrote === undefined) return { kind: "skip" }
  if (input.home === undefined) return { kind: "skip", reason: promoteNeedsHomeReason(input.opId) }
  if (input.currentText === undefined || input.currentText.trim() !== input.wrote.text.trim()) {
    return { kind: "skip", reason: profileMovedReason(input.opId, input.wrote.bytes) }
  }
  if (input.before === undefined || input.before.created === true || input.before.text.trim() === "") {
    return { kind: "remove" }
  }
  return { kind: "restore", before: input.before }
}

export function snapshotMovedReason(id: string, currentState: string, expectedState: string): string {
  return `${id} is ${currentState} now but this op left it ${expectedState}: not overwriting it`
}

export function planSnapshotRestore(input: SnapshotRestoreInput): SnapshotRestoreDecision {
  const after = input.expectedAfter
  if (after !== undefined && (input.currentState !== after.state || input.currentIntoId !== after.into_id)) {
    return { kind: "conflict", reason: snapshotMovedReason(input.snapshot.id, input.currentState, after.state) }
  }
  const holder = ROLLBACK_ACTIVE_STATES.includes(input.snapshot.state) ? input.activeHashHolder : undefined
  if (holder === undefined) {
    return { kind: "restore", state: input.snapshot.state, intoId: input.snapshot.into_id }
  }
  return { kind: "restore", state: "merged", intoId: holder, mergedInto: holder }
}

export function mergedConflictReason(id: string, holder: string): string {
  return `${id} was restored as merged into ${holder}: that row already holds the same hash`
}

export function changedAgainReason(id: string): string {
  return `${id} changed again before it could be restored`
}

export function snapshotRestoreReason(
  snapshot: MemorySnapshot,
  state: string,
  intoId: string | null,
): MemoryRestoreReason {
  if (intoId === snapshot.into_id && state === snapshot.state) {
    return { op: ROLLBACK_OP, evidence: [snapshot.id], note: "restored from a memory_ops before snapshot" }
  }
  return { op: ROLLBACK_OP, evidence: [String(intoId)], note: `hash held by ${String(intoId)}` }
}

export function profileWriteFailureReason(opId: string, message: string): string {
  return (
    `profile.md could not be restored for promote op ${opId}: ${message}; ` +
    `the database is already rolled back and the op stays replayable`
  )
}

export function auditFailedReason(): string {
  return "the rollback itself could not be written to memory_ops: replaying it again will conflict instead of duplicating"
}

export function profileWritesFailedReason(unwritten: number): string {
  return (
    `${unwritten} profile write(s) failed after the database was already rolled back: those ops keep their audit ` +
    `row, so run the rollback again once profile.md is writable`
  )
}

export function replayGuardReason(
  ref: { runId?: string; opId?: string },
  marks: readonly RollbackMark[],
): string | undefined {
  for (const mark of marks) {
    const at = mark.at === "" ? "an unrecorded time" : mark.at
    if (ref.runId !== undefined && mark.runId === ref.runId) {
      return `run ${ref.runId} was already rolled back at ${at}; replaying it twice would undo the later work`
    }
    if (ref.opId !== undefined && mark.targets.includes(ref.opId)) {
      return `op ${ref.opId} was already rolled back at ${at}; replaying it twice would undo the later work`
    }
  }
  return undefined
}

function conflictLines(summary: RollbackSummary): string[] {
  return summary.conflicts.map((conflict) => `conflict: ${conflict.reason}`)
}

function keptLines(summary: RollbackSummary): string[] {
  return summary.kept.map((id) => `kept: ${id} deleted a memory by hand, so it stays as it is`)
}

function missingLines(summary: RollbackSummary): string[] {
  return summary.missing.map((id) => `missing: ${id} is gone, so there was nothing to restore`)
}

export function renderRollback(summary: RollbackSummary, guard?: string): string {
  if (summary.replayed === 0) {
    const reason = guard ?? summary.reason ?? "the rollback replayed nothing"
    return [reason, ...conflictLines(summary), ...missingLines(summary), ...keptLines(summary)].join("\n")
  }
  const lines = [
    `rolled back ${summary.replayed} op(s): restored ${summary.restored.length}, deleted ${summary.deleted.length}, ` +
      `edges removed ${summary.edgesRemoved}, AGENTS.md rewrites ${summary.agentsMd.length + summary.agentsMdRemoved.length}, ` +
      `profile rewritten ${summary.profiles.length + summary.profilesRemoved.length}`,
  ]
  if (summary.deleted.length > 0) lines.push(`deleted: ${summary.deleted.join(", ")}`)
  if (summary.restored.length > 0) lines.push(`restored: ${summary.restored.join(", ")}`)
  if (summary.agentsMd.length > 0) lines.push(`AGENTS.md restored: ${summary.agentsMd.join(", ")}`)
  if (summary.agentsMdRemoved.length > 0) {
    lines.push(`AGENTS.md removed (those promotions created it): ${summary.agentsMdRemoved.join(", ")}`)
  }
  if (summary.profiles.length > 0) lines.push(`profile.md restored: ${summary.profiles.join(", ")}`)
  if (summary.profilesRemoved.length > 0) {
    lines.push(`profile.md removed (those promotions created it): ${summary.profilesRemoved.join(", ")}`)
  }
  lines.push(...conflictLines(summary), ...missingLines(summary), ...keptLines(summary))
  if (summary.reason !== undefined) lines.push(`note: ${summary.reason}`)
  return lines.join("\n")
}
