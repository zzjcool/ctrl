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
import { HUMAN_ACTOR } from "./domain-rollback.ts"
import {
  AGENT_ACTOR,
  PROMOTE_OP,
  ROLLBACK_ACTIVE_STATES,
  ROLLBACK_OP,
  agentsMdSnapshotOf,
  agentsMdWriteFailureReason,
  auditFailedReason,
  changedAgainReason,
  emptyRollbackSummary,
  humanHeldOps,
  humanKeptReason,
  isAgentsMdSnapshot,
  isMemorySnapshot,
  isProfileSnapshot,
  memorySnapshotsOf,
  mergedConflictReason,
  noMatchReason,
  nothingReplayedReason,
  opTrimmedAway,
  parseErrorReason,
  planAgentsMdUndo,
  planProfileUndo,
  planSnapshotRestore,
  profileSnapshotOf,
  profileWriteFailureReason,
  profileWritesFailedReason,
  rollbackNeedsRef,
  rollbackOrder,
  snapshotRestoreReason,
  touchedMemoryIds,
  type AgentsMdOpSnapshot,
  type CompactionOpRow,
  type RollbackRef,
  type RollbackSummary,
} from "./domain-rollback.ts"
import { charLength } from "./events.ts"
import { errorMessage, isRecord } from "./events.ts"
import { reindexMemory, unindexMemory } from "./memory-fts.ts"
import { memoryHash } from "./memory-text.ts"
import { agentsMdPath } from "./agents-md.ts"
import { readAgentsMdRaw, writeAgentsMd } from "./agents-md-promote.ts"
import { restoreProfileSnapshot, type ProfileOpSnapshot } from "./profile-promote.ts"
import { profilePath, readProfile } from "./profile.ts"
import { asString, newPrefixedId, parseStringList } from "./values.ts"
import {
  beginSavepoint,
  deleteMemoryEdgeRowsBetween,
  listAcceptedMemoryOpRows,
  listMemoryOpTargetRowsByOp,
  readActiveMemoryIdByHashExcept,
  releaseSavepoint,
  restoreMemorySnapshotRow,
  type MemoryDb,
} from "./store-compaction.ts"
import { deleteMemoryEdgeRowsFor, deleteMemoryRow, readMemoryRow } from "./store-sqlite.ts"

export { AGENT_ACTOR, HUMAN_ACTOR, PROMOTE_OP, ROLLBACK_OP }

export type { CompactionOpRow, RollbackConflict, RollbackRef, RollbackSummary } from "./domain-rollback.ts"

export const ROLLBACK_SAVEPOINT = "compaction_rollback"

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

interface AgentsMdPlan {
  opId: string
  home: string
  remove?: boolean
  text?: string
  before?: AgentsMdOpSnapshot
}

interface AgentsMdPlanState {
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
  return rollbackOrder(rows.map((row) => mapOpRow(row)).filter((op) => !done.has(op.id)))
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
  if (rollbackNeedsRef(ref)) return emptyRollbackSummary("rollback needs a runId or an opId")
  const matched = listCompactionOps(db, ref)
  if (matched.length === 0) return emptyRollbackSummary(matchReason(db, ref))
  const human = humanHeldOps(matched, { actor, humanActor: HUMAN_ACTOR })
  const ops = matched.filter((op) => !human.includes(op))
  if (ops.length === 0) {
    return {
      ...emptyRollbackSummary(humanKeptReason(human.map((op) => op.id))),
      kept: human.map((op) => op.id),
    }
  }
  const summary = emptyRollbackSummary()
  summary.kept.push(...human.map((op) => op.id))
  const before = snapshotMemories(db, touchedMemoryIds(ops, PROMOTE_OP))
  const replay = replayOps(db, ops, ref, summary, now)
  if (replay.error !== undefined) return replay.error
  const unwritten = applyProfilePlans(replay.plans, summary, now)
  const agentsMdBad = applyAgentsMdPlans(replay.agentsMdPlans, summary, now)
  const recorded = replay.applied.filter((op) => !unwritten.has(op.id) && !agentsMdBad.has(op.id))
  summary.replayed = recorded.length
  if (recorded.length === 0) {
    return {
      ...emptyRollbackSummary(nothingReplayedReason(summary.conflicts.length)),
      conflicts: summary.conflicts,
      missing: summary.missing,
      kept: summary.kept,
    }
  }
  const recordedIds = new Set(recorded.map((op) => op.id))
  const profilesBefore = replay.plans
    .filter((plan) => plan.before !== undefined && recordedIds.has(plan.opId))
    .map((plan) => plan.before as ProfileOpSnapshot)
  const agentsMdBefore = replay.agentsMdPlans
    .filter((plan) => recordedIds.has(plan.opId))
    .map((plan) => plan.before)
    .filter((entry): entry is AgentsMdOpSnapshot => entry !== undefined)
  const audited = auditRollback(db, ref, actor, now, {
    applied: recorded,
    before,
    deleted: summary.deleted,
    profiles: profilesBefore,
    profilesRemoved: summary.profilesRemoved.length,
    agentsMd: agentsMdBefore,
  })
  summary.ok = unwritten.size === 0 && agentsMdBad.size === 0 && audited
  if (!audited) {
    summary.reason = auditFailedReason()
  } else if (unwritten.size > 0 || agentsMdBad.size > 0) {
    summary.reason = profileWritesFailedReason(unwritten.size + agentsMdBad.size)
  }
  return summary
}

interface ReplayOutcome {
  applied: CompactionOpRow[]
  plans: ProfilePlan[]
  agentsMdPlans: AgentsMdPlan[]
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
  const agentsMdPlans: AgentsMdPlan[] = []
  const planState: ProfilePlanState = { home: ref.agentHome, text: undefined, loaded: false }
  const agentsMdState: AgentsMdPlanState = { home: ref.agentHome, text: undefined, loaded: false }
  beginSavepoint(db, ROLLBACK_SAVEPOINT)
  try {
    for (const op of ops) {
      if (op.parseError !== undefined) {
        summary.conflicts.push({ id: op.id, activeId: "", reason: parseErrorReason(op.parseError) })
        continue
      }
      const agentsMdPlan = planAgentsMdOp(op, agentsMdState, summary)
      if (agentsMdPlan !== undefined) {
        if (agentsMdPlan === "skip") continue
        agentsMdPlans.push(agentsMdPlan)
        applied.push(op)
        continue
      }
      const plan = planProfileOp(op, planState, summary)
      if (plan !== undefined) {
        if (plan === "skip") continue
        plans.push(plan)
        applied.push(op)
        continue
      }
      const deleted = removeCreatedRow(db, op)
      const edgesRemoved = removeOpEdges(db, op)
      const restored = restoreSnapshots(db, op, summary, now)
      summary.deleted.push(...deleted)
      summary.edgesRemoved += edgesRemoved
      if (deleted.length === 0 && edgesRemoved === 0 && restored === 0) continue
      applied.push(op)
    }
    releaseSavepoint(db, ROLLBACK_SAVEPOINT)
    return { applied, plans, agentsMdPlans }
  } catch (error) {
    rollbackSavepoint(db, ROLLBACK_SAVEPOINT)
    return { applied: [], plans: [], agentsMdPlans: [], error: emptyRollbackSummary(`rollback failed: ${errorMessage(error)}`) }
  }
}

function matchReason(db: MemoryDb, ref: RollbackRef): string {
  return noMatchReason({
    trimmed: memoryOpsTrimmed(db),
    limit: MEMORY_OPS_LIMIT,
    ...(ref.opId === undefined ? {} : { opId: ref.opId }),
    ...(ref.runId === undefined ? {} : { runId: ref.runId }),
    ...(ref.opId === undefined ? {} : { opIdTrimmedAway: trimmedAway(db, ref.opId) }),
  })
}

function trimmedAway(db: MemoryDb, opId: string): boolean {
  return opTrimmedAway({ oldest: memoryOpsOldestStamp(db), stamp: opIdStamp(opId) })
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
  const home = state.home
  const current = plannedProfileText(state)
  const wrote = profileSnapshotOf(op, "after")
  const before = profileSnapshotOf(op, "before")
  const decision = planProfileUndo({
    opId: op.id,
    ...(home === undefined ? {} : { home }),
    ...(current === undefined ? {} : { currentText: current }),
    ...(wrote === undefined ? {} : { wrote }),
    ...(before === undefined ? {} : { before }),
  })
  if (decision.kind === "skip") {
    if (decision.reason !== undefined) summary.conflicts.push({ id: op.id, activeId: "", reason: decision.reason })
    return "skip"
  }
  if (home === undefined) return "skip"
  if (decision.kind === "remove") {
    state.text = ""
    return { opId: op.id, home }
  }
  state.text = decision.before.text
  return { opId: op.id, home, before: decision.before }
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
        reason: profileWriteFailureReason(plan.opId, errorMessage(error)),
      })
    }
  }
  return unwritten
}

function plannedAgentsMdText(state: AgentsMdPlanState): string | undefined {
  if (!state.loaded) {
    state.text = state.home === undefined ? undefined : (readAgentsMdRaw(state.home) ?? "")
    state.loaded = true
  }
  return state.text
}

function planAgentsMdOp(
  op: CompactionOpRow,
  state: AgentsMdPlanState,
  summary: RollbackSummary,
): AgentsMdPlan | "skip" | undefined {
  if (op.op !== PROMOTE_OP) return undefined
  const home = state.home
  const wrote = agentsMdSnapshotOf(op, "after")
  const before = agentsMdSnapshotOf(op, "before")
  if (wrote === undefined) return undefined
  const current = plannedAgentsMdText(state)
  const decision = planAgentsMdUndo({
    opId: op.id,
    ...(home === undefined ? {} : { home }),
    ...(current === undefined ? {} : { currentText: current }),
    wrote,
    ...(before === undefined ? {} : { before }),
  })
  if (decision.kind === "skip") {
    if (decision.reason !== undefined) summary.conflicts.push({ id: op.id, activeId: "", reason: decision.reason })
    return "skip"
  }
  if (home === undefined) return "skip"
  const snapshot = agentsMdSnapshotOf(op, "before")
  if (decision.kind === "remove") {
    state.text = ""
    return { opId: op.id, home, remove: true, ...(snapshot === undefined ? {} : { before: snapshot }) }
  }
  if (decision.kind === "restore") {
    state.text = decision.before.text
    return { opId: op.id, home, text: decision.before.text, before: decision.before }
  }
  state.text = decision.text
  return { opId: op.id, home, text: decision.text, ...(snapshot === undefined ? {} : { before: snapshot }) }
}

function applyAgentsMdPlans(plans: readonly AgentsMdPlan[], summary: RollbackSummary, now: Date): Set<string> {
  const unwritten = new Set<string>()
  for (const plan of plans) {
    try {
      if (plan.remove === true) {
        rmSync(agentsMdPath(plan.home), { force: true })
        summary.agentsMdRemoved.push(plan.opId)
        continue
      }
      if (plan.text === undefined) continue
      writeAgentsMd(plan.home, plan.text, now)
      summary.agentsMd.push(plan.opId)
    } catch (error) {
      unwritten.add(plan.opId)
      summary.conflicts.push({
        id: plan.opId,
        activeId: "",
        reason: agentsMdWriteFailureReason(plan.opId, errorMessage(error)),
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
    agentsMd: readonly AgentsMdOpSnapshot[]
  },
): boolean {
  const ids = [...new Set([...input.before.map((entry) => entry.id), ...input.deleted])]
  const before: MemoryOpEntry[] = [...input.before, ...input.profiles]
  const after: MemoryOpEntry[] = snapshotMemories(db, ids)
  if (input.profilesRemoved > 0 || input.profiles.length > 0) {
    after.push(...profileAuditEntries(ref.agentHome))
  }
  if (input.agentsMd.length > 0) {
    before.push(...input.agentsMd)
    after.push(...agentsMdAuditEntries(ref.agentHome))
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

function agentsMdAuditEntries(agentHome: string | undefined): AgentsMdOpSnapshot[] {
  if (agentHome === undefined) return []
  const text = (readAgentsMdRaw(agentHome) ?? "").trim()
  return [
    {
      snapshot: "agents_md",
      path: agentsMdPath(agentHome),
      chars: charLength(text),
      section: null,
      text,
      ...(text === "" ? { created: true } : {}),
    },
  ]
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
    const holder = ROLLBACK_ACTIVE_STATES.includes(snapshot.state) ? activeHashHolder(db, snapshot) : undefined
    const decision = planSnapshotRestore({
      snapshot,
      ...(after === undefined ? {} : { expectedAfter: { state: after.state, into_id: after.into_id } }),
      currentState: current.state,
      currentIntoId: current.into_id,
      ...(holder === undefined ? {} : { activeHashHolder: holder }),
    })
    if (decision.kind === "conflict") {
      summary.conflicts.push({ id: snapshot.id, activeId: "", reason: decision.reason })
      continue
    }
    const written = applySnapshot(db, {
      snapshot,
      state: decision.state,
      intoId: decision.intoId,
      current,
      now,
    })
    if (!written) {
      summary.conflicts.push({ id: snapshot.id, activeId: "", reason: changedAgainReason(snapshot.id) })
      continue
    }
    restored += 1
    if (!summary.restored.includes(snapshot.id)) summary.restored.push(snapshot.id)
    if (decision.mergedInto !== undefined) {
      summary.conflicts.push({
        id: snapshot.id,
        activeId: decision.mergedInto,
        reason: mergedConflictReason(snapshot.id, decision.mergedInto),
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
  const reason = snapshotRestoreReason(snapshot, input.state, input.intoId)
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
  if (!ROLLBACK_ACTIVE_STATES.includes(input.state)) {
    unindexMemory(db, snapshot.id)
    return true
  }
  const previous = ROLLBACK_ACTIVE_STATES.includes(current.state)
    ? { text: current.text, tags: parseStringList(current.tags) }
    : undefined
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
    if (isProfileSnapshot(entry)) {
      entries.push(entry)
      continue
    }
    if (isAgentsMdSnapshot(entry)) {
      entries.push(entry)
      continue
    }
    return { entries: [], error: `the ${field} column of memory_ops ${opId} holds a snapshot with no kind tag` }
  }
  return { entries }
}
