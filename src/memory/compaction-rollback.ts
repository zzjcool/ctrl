import type { DatabaseSync } from "node:sqlite"
import { rmSync } from "node:fs"
import {
  auditMemoryOp,
  rollbackSavepoint,
  snapshotMemories,
  type MemoryOpEntry,
  type MemorySnapshot,
} from "./compaction-ops.ts"
import { errorMessage, isRecord } from "./events.ts"
import { reindexMemory, unindexMemory } from "./memory-fts.ts"
import { memoryHash } from "./memory-text.ts"
import { HUMAN_ACTOR } from "./compaction-proposals.ts"
import { isProfileOpSnapshot, type ProfileOpSnapshot } from "./profile-promote.ts"
import { profilePath, readProfile, writeProfile } from "./profile.ts"
import { asString, newPrefixedId, parseStringList } from "./values.ts"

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
  before: MemorySnapshot[]
  after: MemorySnapshot[]
  profileBefore?: ProfileOpSnapshot
  profileAfter?: ProfileOpSnapshot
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

function listCompactionOps(db: DatabaseSync, ref: RollbackRef): CompactionOpRow[] {
  const where: string[] = ["accepted = 1", "op <> ?"]
  const values: string[] = [ROLLBACK_OP]
  if (ref.opId !== undefined) {
    where.push("id = ?")
    values.push(ref.opId)
  }
  if (ref.runId !== undefined) {
    where.push("run_id = ?")
    values.push(ref.runId)
  }
  const rows = db
    .prepare(`SELECT * FROM memory_ops WHERE ${where.join(" AND ")} ORDER BY rowid DESC`)
    .all(...values) as unknown[]
  const done = rolledBackOpIds(db)
  return rows.map((row) => mapOpRow(row)).filter((op) => !done.has(op.id))
}

function rolledBackOpIds(db: DatabaseSync): Set<string> {
  const ids = new Set<string>()
  const rows = db.prepare("SELECT targets FROM memory_ops WHERE op = ? AND accepted = 1").all(ROLLBACK_OP) as unknown[]
  for (const row of rows) {
    for (const id of parseStringList(asString(isRecord(row) ? row.targets : undefined))) ids.add(id)
  }
  return ids
}

export function rollbackCompactionOps(db: DatabaseSync, ref: RollbackRef): RollbackSummary {
  const now = ref.now ?? new Date()
  const actor = ref.actor ?? AGENT_ACTOR
  if (ref.opId === undefined && ref.runId === undefined) return emptySummary("rollback needs a runId or an opId")
  const matched = listCompactionOps(db, ref)
  if (matched.length === 0) return emptySummary("no accepted op matches that runId or opId")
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
  const rowOps = ops.filter((op) => op.op !== PROMOTE_OP)
  const touched = [...new Set(rowOps.flatMap((op) => op.before.map((entry) => entry.id)))]
  const before = snapshotMemories(db, touched)
  const profilesBefore: ProfileOpSnapshot[] = []
  const applied: CompactionOpRow[] = []
  db.exec(`SAVEPOINT ${ROLLBACK_SAVEPOINT}`)
  try {
    for (const op of ops) {
      const profileReplay = replayProfileOp(op, ref, summary, now)
      if (profileReplay !== undefined) {
        if (!profileReplay.replayed) continue
        if (profileReplay.before !== undefined) profilesBefore.push(profileReplay.before)
        summary.replayed += 1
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
      summary.replayed += 1
      applied.push(op)
      resetProposal(db, op, summary, now)
    }
    db.exec(`RELEASE ${ROLLBACK_SAVEPOINT}`)
  } catch (error) {
    rollbackSavepoint(db, ROLLBACK_SAVEPOINT)
    return emptySummary(`rollback failed: ${errorMessage(error)}`)
  }
  if (applied.length === 0) {
    return {
      ...emptySummary(nothingReplayed(summary.conflicts.length)),
      conflicts: summary.conflicts,
      missing: summary.missing,
      kept: summary.kept,
    }
  }
  summary.ok = true
  auditRollback(db, ref, actor, now, {
    applied,
    before,
    deleted: summary.deleted,
    profiles: profilesBefore,
    profilesRemoved: summary.profilesRemoved.length,
  })
  return summary
}

function nothingReplayed(conflicts: number): string {
  if (conflicts === 0) return "nothing to replay: every op of that run or opId was already rolled back or has moved on"
  return `nothing was replayed: ${conflicts} op(s) conflicted, see the conflict lines`
}

function replayProfileOp(
  op: CompactionOpRow,
  ref: RollbackRef,
  summary: RollbackSummary,
  now: Date,
): { replayed: boolean; before?: ProfileOpSnapshot } | undefined {
  if (op.op !== PROMOTE_OP) return undefined
  const home = ref.agentHome
  const wrote = op.profileAfter
  if (home === undefined || wrote === undefined) {
    summary.conflicts.push({
      id: op.id,
      activeId: "",
      reason: `promote op ${op.id} carries no profile snapshot, so profile.md cannot be compared: leaving it alone`,
    })
    return { replayed: false }
  }
  const current = readProfile(home)
  if (current === undefined || current.trim() !== wrote.text.trim()) {
    summary.conflicts.push({
      id: op.id,
      activeId: "",
      reason: `profile.md is not the ${wrote.bytes} byte version promote op ${op.id} wrote: not overwriting it`,
    })
    return { replayed: false }
  }
  const before = op.profileBefore
  if (before === undefined || before.created === true || before.text.trim() === "") {
    rmSync(profilePath(home), { force: true })
    summary.profilesRemoved.push(op.id)
    return { replayed: true }
  }
  try {
    writeProfile(home, before.text, now, { allowShrink: true })
  } catch (error) {
    summary.conflicts.push({
      id: op.id,
      activeId: "",
      reason: `profile.md could not be restored to the ${before.bytes} byte version: ${errorMessage(error)}`,
    })
    return { replayed: false }
  }
  summary.profiles.push(op.id)
  return { replayed: true, before }
}

function auditRollback(
  db: DatabaseSync,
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
): void {
  const ids = [...new Set([...input.before.map((entry) => entry.id), ...input.deleted])]
  const before: MemoryOpEntry[] = [...input.before, ...input.profiles]
  const after: MemoryOpEntry[] = snapshotMemories(db, ids)
  if (input.profilesRemoved > 0 || input.profiles.length > 0) {
    after.push(...profileAuditEntries(ref.agentHome))
  }
  auditMemoryOp(db, {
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
      path: profilePath(agentHome),
      bytes: Buffer.byteLength(text, "utf8"),
      section: null,
      mode: null,
      text,
      ...(text === "" ? { created: true } : {}),
    },
  ]
}

function resetProposal(db: DatabaseSync, op: CompactionOpRow, summary: RollbackSummary, now: Date): void {
  const proposalId = op.proposalId
  if (proposalId === undefined || proposalId === "") return
  db.prepare("UPDATE memory_proposals SET status = 'pending', decided_at = NULL, note = ? WHERE id = ?").run(
    `rolled back at ${now.toISOString()}`,
    proposalId,
  )
  summary.proposalsReset.push(proposalId)
}

function restoreSnapshots(db: DatabaseSync, op: CompactionOpRow, summary: RollbackSummary, now: Date): number {
  let restored = 0
  for (const snapshot of op.before) {
    const current = currentRow(db, snapshot.id)
    if (current === undefined) {
      if (!summary.missing.includes(snapshot.id)) summary.missing.push(snapshot.id)
      continue
    }
    const expected = op.after.find((entry) => entry.id === snapshot.id)
    if (expected !== undefined && (current.state !== expected.state || current.into_id !== expected.into_id)) {
      summary.conflicts.push({
        id: snapshot.id,
        activeId: "",
        reason: `${snapshot.id} is ${current.state} now but this op left it ${expected.state}: not overwriting it`,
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

function currentRow(db: DatabaseSync, id: string): CurrentRow | undefined {
  const row = db.prepare("SELECT * FROM memories WHERE id = ?").get(id)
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

function applySnapshot(db: DatabaseSync, input: ApplySnapshotInput): boolean {
  const { snapshot, current } = input
  const reason =
    input.intoId === snapshot.into_id && input.state === snapshot.state
      ? { op: ROLLBACK_OP, evidence: [snapshot.id], note: "restored from a memory_ops before snapshot" }
      : { op: ROLLBACK_OP, evidence: [String(input.intoId)], note: `hash held by ${String(input.intoId)}` }
  const result = db
    .prepare(
      "UPDATE memories SET state = ?, into_id = ?, reason = ?, text = ?, tags = ?, importance = ?, kind = ?, pinned = ?, " +
        "access_count = ?, last_recalled_at = ?, source_from = ?, source_to = ?, normalized_hash = ?, updated_at = ? " +
        "WHERE id = ? AND state = ? AND updated_at = ?",
    )
    .run(
      input.state,
      input.intoId,
      JSON.stringify(reason),
      snapshot.text,
      JSON.stringify(snapshot.tags),
      snapshot.importance,
      snapshot.kind,
      snapshot.pinned ? 1 : 0,
      snapshot.access_count,
      snapshot.last_recalled_at,
      snapshot.source_from,
      snapshot.source_to,
      memoryHash(snapshot.text),
      input.now.toISOString(),
      snapshot.id,
      current.state,
      current.updated_at,
    )
  if (Number(result.changes) !== 1) return false
  if (!ACTIVE_STATES.includes(input.state)) {
    unindexMemory(db, snapshot.id)
    return true
  }
  const previous = ACTIVE_STATES.includes(current.state) ? { text: current.text, tags: parseStringList(current.tags) } : undefined
  reindexMemory(db, snapshot.id, previous)
  return true
}

function activeHashHolder(db: DatabaseSync, snapshot: MemorySnapshot): string | undefined {
  const hash = memoryHash(snapshot.text)
  if (hash === "") return undefined
  const row = db
    .prepare("SELECT id FROM memories WHERE normalized_hash = ? AND state IN ('raw', 'live') AND id <> ? LIMIT 1")
    .get(hash, snapshot.id)
  const id = asString(isRecord(row) ? row.id : undefined)
  return id === undefined || id === "" ? undefined : id
}

function removeCreatedRow(db: DatabaseSync, op: CompactionOpRow): string[] {
  const createdId = op.createdId
  if (createdId === undefined || createdId === "") return []
  if (op.before.some((entry) => entry.id === createdId)) return []
  const existing = db.prepare("SELECT 1 AS n FROM memories WHERE id = ?").get(createdId)
  if (existing === undefined) return []
  unindexMemory(db, createdId)
  db.prepare("DELETE FROM memories WHERE id = ?").run(createdId)
  db.prepare("DELETE FROM memory_edges WHERE from_id = ? OR to_id = ?").run(createdId, createdId)
  return [createdId]
}

function removeOpEdges(db: DatabaseSync, op: CompactionOpRow): number {
  if (op.op !== "edge") return 0
  const from = op.targets[0] ?? ""
  const to = op.targets[1] ?? ""
  if (from === "" || to === "") return 0
  const result = db
    .prepare("DELETE FROM memory_edges WHERE (from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)")
    .run(from, to, to, from)
  return Number(result.changes ?? 0)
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
  const before = asString(row.before)
  const after = asString(row.after)
  const profileBefore = parseProfileEntry(before)
  const profileAfter = parseProfileEntry(after)
  return {
    id: asString(row.id) ?? "",
    ...(runId === undefined ? {} : { runId }),
    at: asString(row.at) ?? "",
    op: asString(row.op) ?? "",
    actor: asString(row.actor) ?? "",
    targets: parseStringList(asString(row.targets)),
    ...(createdId === undefined ? {} : { createdId }),
    ...(proposalId === undefined ? {} : { proposalId }),
    before: parseSnapshots(before),
    after: parseSnapshots(after),
    ...(profileBefore === undefined ? {} : { profileBefore }),
    ...(profileAfter === undefined ? {} : { profileAfter }),
  }
}

function parseProfileEntry(raw: string | undefined): ProfileOpSnapshot | undefined {
  if (raw === undefined || raw.trim() === "") return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return undefined
    for (const entry of parsed) {
      if (isProfileOpSnapshot(entry)) return entry
    }
    return undefined
  } catch {
    return undefined
  }
}

function parseSnapshots(raw: string | undefined): MemorySnapshot[] {
  if (raw === undefined || raw.trim() === "") return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const out: MemorySnapshot[] = []
    for (const entry of parsed) {
      if (!isRecord(entry)) continue
      const id = asString(entry.id) ?? ""
      if (id === "") continue
      out.push(snapshotOf(entry, id))
    }
    return out
  } catch {
    return []
  }
}

function snapshotOf(entry: Record<string, unknown>, id: string): MemorySnapshot {
  return {
    id,
    state: asString(entry.state) ?? "raw",
    into_id: asString(entry.into_id) ?? null,
    text: asString(entry.text) ?? "",
    tags: Array.isArray(entry.tags) ? entry.tags.filter((tag): tag is string => typeof tag === "string") : [],
    importance: typeof entry.importance === "number" ? entry.importance : 0.5,
    kind: asString(entry.kind) ?? "fact",
    pinned: entry.pinned === true,
    access_count: typeof entry.access_count === "number" ? entry.access_count : 0,
    last_recalled_at: asString(entry.last_recalled_at) ?? null,
    source_from: typeof entry.source_from === "number" ? entry.source_from : null,
    source_to: typeof entry.source_to === "number" ? entry.source_to : null,
  }
}
