import { rmSync } from "node:fs"
import {
  MEMORY_OPS_LIMIT,
  auditMemoryOp,
  memoryOpsOldestStamp,
  memoryOpsTrimmed,
  opIdStamp,
  rollbackSavepoint,
  snapshotMemories,
  type MemoryOpEntry,
  type MemorySnapshot,
} from "./compaction-ops.ts"
import { errorMessage, isRecord } from "./events.ts"
import { reindexMemory, unindexMemory } from "./memory-fts.ts"
import { memoryHash } from "./memory-text.ts"
import { HUMAN_ACTOR } from "./compaction-proposals.ts"
import { isProfileOpSnapshot, restoreProfileSnapshot, type ProfileOpSnapshot } from "./profile-promote.ts"
import { profilePath, readProfile } from "./profile.ts"
import { asString, newPrefixedId, parseStringList } from "./values.ts"
import {
  beginSavepoint,
  deleteMemoryEdgeRowsBetween,
  listAcceptedMemoryOpRows,
  listMemoryOpTargetRowsByOp,
  readActiveMemoryIdByHashExcept,
  releaseSavepoint,
  resetMemoryProposalRow,
  restoreMemorySnapshotRow,
  type MemoryDb,
} from "./store-compaction.ts"
import { deleteMemoryEdgeRowsFor, deleteMemoryRow, readMemoryRow } from "./store-sqlite.ts"

export const ROLLBACK_OP = "rollback"

export const PROMOTE_OP = "promote"

export const AGENT_ACTOR = "agent"

export const ROLLBACK_SAVEPOINT = "compaction_rollback"

const ACTIVE_STATES: readonly string[] = ["raw", "live"]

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
  proposalsReset: string[]
  conflicts: RollbackConflict[]
  missing: string[]
  kept: string[]
  profiles: string[]
  profilesRemoved: string[]
  reason?: string
}

export interface RollbackRef {
  runId?: string
  opId?: string
  agentHome?: string
  actor?: string
  now?: Date
}

interface ProfilePlan {
  opId: string
  home: string
  before?: ProfileOpSnapshot
}

interface ProfilePlanState {
  home: string | undefined
  text: string | undefined
  loaded: boolean
}

function listCompactionOps(db: MemoryDb, ref: RollbackRef): CompactionOpRow[] {
  const rows = listAcceptedMemoryOpRows(db, {
    excludeOp: ROLLBACK_OP,
    ...(ref.opId === undefined ? {} : { opId: ref.opId }),
    ...(ref.runId === undefined ? {} : { runId: ref.runId }),
  }) as unknown[]
  const done = rolledBackOpIds(db)
  return rows.map((row) => mapOpRow(row)).filter((op) => !done.has(op.id))
}

function rolledBackOpIds(db: MemoryDb): Set<string> {
  const ids = new Set<string>()
  const rows = listMemoryOpTargetRowsByOp(db, ROLLBACK_OP) as unknown[]
  for (const row of rows) {
    for (const id of parseStringList(asString(isRecord(row) ? row.targets : undefined))) ids.add(id)
  }
  return ids
}

export function rollbackCompactionOps(db: MemoryDb, ref: RollbackRef): RollbackSummary {
  const now = ref.now ?? new Date()
  const actor = ref.actor ?? AGENT_ACTOR
  if (ref.opId === undefined && ref.runId === undefined) return emptySummary("rollback needs a runId or an opId")
  const matched = listCompactionOps(db, ref)
  if (matched.length === 0) return emptySummary(noMatchReason(db, ref))
  const human = actor === HUMAN_ACTOR ? [] : matched.filter((op) => op.actor === HUMAN_ACTOR)
  const ops = matched.filter((op) => !human.includes(op))
  if (ops.length === 0) {
    const ids = human.map((op) => op.id).join(", ")
    return {
      ...emptySummary(`op(s) ${ids} were approved by a human, so an agent cannot undo them: a human has to roll them back`),
      kept: human.map((op) => op.id),
    }
  }
  const summary = emptySummary()
  summary.kept.push(...human.map((op) => op.id))
  const before = snapshotMemories(db, touchedIds(ops))
  const replay = replayOps(db, ops, ref, summary, now)
  if (replay.error !== undefined) return replay.error
  const unwritten = applyProfilePlans(replay.plans, summary, now)
  const recorded = replay.applied.filter((op) => !unwritten.has(op.id))
  summary.replayed = recorded.length
  if (recorded.length === 0) {
    return {
      ...emptySummary(nothingReplayed(summary.conflicts.length)),
      conflicts: summary.conflicts,
      missing: summary.missing,
      kept: summary.kept,
    }
  }
  const recordedIds = new Set(recorded.map((op) => op.id))
  const profilesBefore = replay.plans
    .filter((plan) => plan.before !== undefined && recordedIds.has(plan.opId))
    .map((plan) => plan.before as ProfileOpSnapshot)
  const audited = auditRollback(db, ref, actor, now, {
    applied: recorded,
    before,
    deleted: summary.deleted,
    profiles: profilesBefore,
    profilesRemoved: summary.profilesRemoved.length,
  })
  summary.ok = unwritten.size === 0 && audited
  if (!audited) {
    summary.reason =
      "the rollback itself could not be written to memory_ops: replaying it again will conflict instead of duplicating"
  } else if (unwritten.size > 0) {
    summary.reason =
      `${unwritten.size} profile write(s) failed after the database was already rolled back: those ops keep their audit ` +
      `row, so run the rollback again once profile.md is writable`
  }
  return summary
}

function touchedIds(ops: readonly CompactionOpRow[]): string[] {
  const rows = ops.filter((op) => op.op !== PROMOTE_OP)
  return [...new Set(memorySnapshotsOf(rows, "before").map((entry) => entry.id))]
}

interface ReplayOutcome {
  applied: CompactionOpRow[]
  plans: ProfilePlan[]
  error?: RollbackSummary
}

function replayOps(
  db: MemoryDb,
  ops: readonly CompactionOpRow[],
  ref: RollbackRef,
  summary: RollbackSummary,
  now: Date,
): ReplayOutcome {
  const applied: CompactionOpRow[] = []
  const plans: ProfilePlan[] = []
  const planState: ProfilePlanState = { home: ref.agentHome, text: undefined, loaded: false }
  beginSavepoint(db, ROLLBACK_SAVEPOINT)
  try {
    for (const op of ops) {
      if (op.parseError !== undefined) {
        summary.conflicts.push({ id: op.id, activeId: "", reason: `${op.parseError}, so it cannot be replayed` })
        continue
      }
      const plan = planProfileOp(op, planState, summary)
      if (plan !== undefined) {
        if (plan === "skip") continue
        plans.push(plan)
        applied.push(op)
        resetProposal(db, op, summary, now)
        continue
      }
      const deleted = removeCreatedRow(db, op)
      const edgesRemoved = removeOpEdges(db, op)
      const restored = restoreSnapshots(db, op, summary, now)
      summary.deleted.push(...deleted)
      summary.edgesRemoved += edgesRemoved
      if (deleted.length === 0 && edgesRemoved === 0 && restored === 0) continue
      applied.push(op)
      resetProposal(db, op, summary, now)
    }
    releaseSavepoint(db, ROLLBACK_SAVEPOINT)
    return { applied, plans }
  } catch (error) {
    rollbackSavepoint(db, ROLLBACK_SAVEPOINT)
    return { applied: [], plans: [], error: emptySummary(`rollback failed: ${errorMessage(error)}`) }
  }
}

function noMatchReason(db: MemoryDb, ref: RollbackRef): string {
  const trimmed = memoryOpsTrimmed(db)
  if (trimmed === 0) return "no accepted op matches that runId or opId"
  if (ref.opId !== undefined) {
    if (!trimmedAway(db, ref.opId)) return "no accepted op matches that runId or opId"
    return (
      `op ${ref.opId} is older than the ${MEMORY_OPS_LIMIT} rows memory_ops keeps: ${trimmed} older op(s) were trimmed ` +
      `away, so it can no longer be replayed`
    )
  }
  return (
    `no accepted op of run ${ref.runId ?? ""} is left: memory_ops keeps the newest ${MEMORY_OPS_LIMIT} rows and ${trimmed} ` +
    `older op(s) were trimmed away, so a run that old can no longer be replayed`
  )
}

function trimmedAway(db: MemoryDb, opId: string): boolean {
  const oldest = memoryOpsOldestStamp(db)
  const stamp = opIdStamp(opId)
  if (oldest === undefined || stamp === undefined) return false
  return stamp < oldest
}

function nothingReplayed(conflicts: number): string {
  if (conflicts === 0) return "nothing to replay: every op of that run or opId was already rolled back or has moved on"
  return `nothing was replayed: ${conflicts} op(s) conflicted, see the conflict lines`
}

function plannedProfileText(state: ProfilePlanState): string | undefined {
  if (!state.loaded) {
    state.text = state.home === undefined ? undefined : readProfile(state.home)
    state.loaded = true
  }
  return state.text
}

function planProfileOp(
  op: CompactionOpRow,
  state: ProfilePlanState,
  summary: RollbackSummary,
): ProfilePlan | "skip" | undefined {
  if (op.op !== PROMOTE_OP) return undefined
  const wrote = profileSnapshotOf(op, "after")
  if (wrote === undefined) return "skip"
  const home = state.home
  if (home === undefined) {
    summary.conflicts.push({
      id: op.id,
      activeId: "",
      reason: `promote op ${op.id} moves profile.md and the rollback was not given an agent home: profile.md is untouched`,
    })
    return "skip"
  }
  const current = plannedProfileText(state)
  if (current === undefined || current.trim() !== wrote.text.trim()) {
    summary.conflicts.push({
      id: op.id,
      activeId: "",
      reason: `profile.md is not the ${wrote.bytes} byte version promote op ${op.id} wrote: not overwriting it`,
    })
    return "skip"
  }
  const before = profileSnapshotOf(op, "before")
  if (before === undefined || before.created === true || before.text.trim() === "") {
    state.text = ""
    return { opId: op.id, home }
  }
  state.text = before.text
  return { opId: op.id, home, before }
}

function applyProfilePlans(plans: readonly ProfilePlan[], summary: RollbackSummary, now: Date): Set<string> {
  const unwritten = new Set<string>()
  for (const plan of plans) {
    try {
      if (plan.before === undefined) {
        rmSync(profilePath(plan.home), { force: true })
        summary.profilesRemoved.push(plan.opId)
        continue
      }
      restoreProfileSnapshot(plan.home, plan.before, now)
      summary.profiles.push(plan.opId)
    } catch (error) {
      unwritten.add(plan.opId)
      summary.conflicts.push({
        id: plan.opId,
        activeId: "",
        reason:
          `profile.md could not be restored for promote op ${plan.opId}: ${errorMessage(error)}; ` +
          `the database is already rolled back and the op stays replayable`,
      })
    }
  }
  return unwritten
}

function auditRollback(
  db: MemoryDb,
  ref: RollbackRef,
  actor: string,
  now: Date,
  input: {
    applied: readonly CompactionOpRow[]
    before: MemorySnapshot[]
    deleted: readonly string[]
    profiles: readonly ProfileOpSnapshot[]
    profilesRemoved: number
  },
): boolean {
  const ids = [...new Set([...input.before.map((entry) => entry.id), ...input.deleted])]
  const before: MemoryOpEntry[] = [...input.before, ...input.profiles]
  const after: MemoryOpEntry[] = snapshotMemories(db, ids)
  if (input.profilesRemoved > 0 || input.profiles.length > 0) {
    after.push(...profileAuditEntries(ref.agentHome))
  }
  return auditMemoryOp(db, {
    id: newPrefixedId("mop-rollback", now),
    ...(ref.runId === undefined ? {} : { runId: ref.runId }),
    at: now.toISOString(),
    op: ROLLBACK_OP,
    actor,
    targets: input.applied.map((op) => op.id),
    before,
    after,
    accepted: true,
  })
}

function profileAuditEntries(agentHome: string | undefined): ProfileOpSnapshot[] {
  if (agentHome === undefined) return []
  const text = (readProfile(agentHome) ?? "").trim()
  return [
    {
      snapshot: "profile",
      path: profilePath(agentHome),
      bytes: Buffer.byteLength(text, "utf8"),
      section: null,
      mode: null,
      text,
      ...(text === "" ? { created: true } : {}),
    },
  ]
}

function resetProposal(db: MemoryDb, op: CompactionOpRow, summary: RollbackSummary, now: Date): void {
  const proposalId = op.proposalId
  if (proposalId === undefined || proposalId === "") return
  resetMemoryProposalRow(db, proposalId, `rolled back at ${now.toISOString()}`)
  summary.proposalsReset.push(proposalId)
}

function restoreSnapshots(db: MemoryDb, op: CompactionOpRow, summary: RollbackSummary, now: Date): number {
  const expected = memorySnapshotsOf([op], "after")
  let restored = 0
  for (const snapshot of memorySnapshotsOf([op], "before")) {
    const current = currentRow(db, snapshot.id)
    if (current === undefined) {
      if (!summary.missing.includes(snapshot.id)) summary.missing.push(snapshot.id)
      continue
    }
    const after = expected.find((entry) => entry.id === snapshot.id)
    if (after !== undefined && (current.state !== after.state || current.into_id !== after.into_id)) {
      summary.conflicts.push({
        id: snapshot.id,
        activeId: "",
        reason: `${snapshot.id} is ${current.state} now but this op left it ${after.state}: not overwriting it`,
      })
      continue
    }
    const conflict = ACTIVE_STATES.includes(snapshot.state) ? activeHashHolder(db, snapshot) : undefined
    const written = applySnapshot(db, {
      snapshot,
      state: conflict === undefined ? snapshot.state : "merged",
      intoId: conflict === undefined ? snapshot.into_id : conflict,
      current,
      now,
    })
    if (!written) {
      summary.conflicts.push({ id: snapshot.id, activeId: "", reason: `${snapshot.id} changed again before it could be restored` })
      continue
    }
    restored += 1
    if (!summary.restored.includes(snapshot.id)) summary.restored.push(snapshot.id)
    if (conflict !== undefined) {
      summary.conflicts.push({
        id: snapshot.id,
        activeId: conflict,
        reason: `${snapshot.id} was restored as merged into ${conflict}: that row already holds the same hash`,
      })
    }
  }
  return restored
}

interface CurrentRow {
  state: string
  into_id: string | null
  text: string
  tags: string
  updated_at: string
}

function currentRow(db: MemoryDb, id: string): CurrentRow | undefined {
  const row = readMemoryRow(db, id)
  if (!isRecord(row)) return undefined
  const state = asString(row.state) ?? ""
  return {
    state,
    into_id: asString(row.into_id) ?? null,
    text: asString(row.text) ?? "",
    tags: asString(row.tags) ?? "[]",
    updated_at: asString(row.updated_at) ?? "",
  }
}

interface ApplySnapshotInput {
  snapshot: MemorySnapshot
  state: string
  intoId: string | null
  current: CurrentRow
  now: Date
}

function applySnapshot(db: MemoryDb, input: ApplySnapshotInput): boolean {
  const { snapshot, current } = input
  const reason =
    input.intoId === snapshot.into_id && input.state === snapshot.state
      ? { op: ROLLBACK_OP, evidence: [snapshot.id], note: "restored from a memory_ops before snapshot" }
      : { op: ROLLBACK_OP, evidence: [String(input.intoId)], note: `hash held by ${String(input.intoId)}` }
  const changed = restoreMemorySnapshotRow(db, {
    id: snapshot.id,
    fromState: current.state,
    fromStamp: current.updated_at,
    state: input.state,
    intoId: input.intoId,
    reason: JSON.stringify(reason),
    text: snapshot.text,
    tags: JSON.stringify(snapshot.tags),
    importance: snapshot.importance,
    kind: snapshot.kind,
    pinned: snapshot.pinned,
    accessCount: snapshot.access_count,
    lastRecalledAt: snapshot.last_recalled_at,
    sourceFrom: snapshot.source_from,
    sourceTo: snapshot.source_to,
    hash: memoryHash(snapshot.text),
    stamp: input.now.toISOString(),
  })
  if (changed !== 1) return false
  if (!ACTIVE_STATES.includes(input.state)) {
    unindexMemory(db, snapshot.id)
    return true
  }
  const previous = ACTIVE_STATES.includes(current.state) ? { text: current.text, tags: parseStringList(current.tags) } : undefined
  reindexMemory(db, snapshot.id, previous)
  return true
}

function activeHashHolder(db: MemoryDb, snapshot: MemorySnapshot): string | undefined {
  const hash = memoryHash(snapshot.text)
  if (hash === "") return undefined
  const row = readActiveMemoryIdByHashExcept(db, hash, snapshot.id)
  const id = asString(isRecord(row) ? row.id : undefined)
  return id === undefined || id === "" ? undefined : id
}

function removeCreatedRow(db: MemoryDb, op: CompactionOpRow): string[] {
  const createdId = op.createdId
  if (createdId === undefined || createdId === "") return []
  if (memorySnapshotsOf([op], "before").some((entry) => entry.id === createdId)) return []
  const existing = readMemoryRow(db, createdId)
  if (existing === undefined) return []
  unindexMemory(db, createdId)
  deleteMemoryRow(db, createdId)
  deleteMemoryEdgeRowsFor(db, createdId)
  return [createdId]
}

function removeOpEdges(db: MemoryDb, op: CompactionOpRow): number {
  if (op.op !== "edge") return 0
  const from = op.targets[0] ?? ""
  const to = op.targets[1] ?? ""
  if (from === "" || to === "") return 0
  return deleteMemoryEdgeRowsBetween(db, from, to)
}

function emptySummary(reason?: string): RollbackSummary {
  return {
    ok: false,
    replayed: 0,
    restored: [],
    deleted: [],
    edgesRemoved: 0,
    proposalsReset: [],
    conflicts: [],
    missing: [],
    kept: [],
    profiles: [],
    profilesRemoved: [],
    ...(reason === undefined ? {} : { reason }),
  }
}

function mapOpRow(raw: unknown): CompactionOpRow {
  const row = isRecord(raw) ? raw : {}
  const runId = asString(row.run_id)
  const createdId = asString(row.created_id)
  const proposalId = asString(row.proposal_id)
  const id = asString(row.id) ?? ""
  const before = parseEntries(asString(row.before), "before", id)
  const after = parseEntries(asString(row.after), "after", id)
  const parseError = before.error ?? after.error
  return {
    id,
    ...(runId === undefined ? {} : { runId }),
    at: asString(row.at) ?? "",
    op: asString(row.op) ?? "",
    actor: asString(row.actor) ?? "",
    targets: parseStringList(asString(row.targets)),
    ...(createdId === undefined ? {} : { createdId }),
    ...(proposalId === undefined ? {} : { proposalId }),
    before: before.entries,
    after: after.entries,
    ...(parseError === undefined ? {} : { parseError }),
  }
}

interface ParsedEntries {
  entries: MemoryOpEntry[]
  error?: string
}

function parseEntries(raw: string | undefined, field: string, opId: string): ParsedEntries {
  if (raw === undefined || raw.trim() === "") return { entries: [] }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { entries: [], error: `the ${field} column of memory_ops ${opId} is not valid JSON` }
  }
  if (!Array.isArray(parsed)) return { entries: [], error: `the ${field} column of memory_ops ${opId} holds no list` }
  const entries: MemoryOpEntry[] = []
  for (const entry of parsed) {
    if (isMemorySnapshot(entry)) {
      entries.push(entry)
      continue
    }
    if (isProfileOpSnapshot(entry)) {
      entries.push(entry)
      continue
    }
    return { entries: [], error: `the ${field} column of memory_ops ${opId} holds a snapshot with no kind tag` }
  }
  return { entries }
}

function isMemorySnapshot(value: unknown): value is MemorySnapshot {
  if (!isRecord(value)) return false
  return value.snapshot === "memory" && typeof value.id === "string" && typeof value.state === "string"
}

function memorySnapshotsOf(ops: readonly CompactionOpRow[], which: "before" | "after"): MemorySnapshot[] {
  const out: MemorySnapshot[] = []
  for (const op of ops) {
    for (const entry of op[which]) if (isMemorySnapshot(entry)) out.push(entry)
  }
  return out
}

function profileSnapshotOf(op: CompactionOpRow, which: "before" | "after"): ProfileOpSnapshot | undefined {
  return op[which].find(isProfileOpSnapshot)
}
