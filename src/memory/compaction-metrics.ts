import type { DatabaseSync } from "node:sqlite"
import { COMPACTION_RUN_HISTORY } from "./compaction.ts"
import { MEMORY_OPS_LIMIT, memoryOpsTrimmed } from "./compaction-ops.ts"
import {
  REJECT_ANCHORS,
  REJECT_EVIDENCE,
  REJECT_INVENTED,
  REJECT_OTHER,
  REJECT_PROTECTED,
  REJECT_VISIBILITY,
  isMemoryOpRejectCode,
  type MemoryOpRejectCode,
} from "./compaction-reject.ts"
import { isRecord } from "./events.ts"
import { asInteger, asString, parseStringList } from "./values.ts"

const METRIC_RUNS = 10

const OP_CODE_FIELDS: Array<[MemoryOpRejectCode, keyof RejectedCounts]> = [
  [REJECT_VISIBILITY, "visibility"],
  [REJECT_ANCHORS, "anchors"],
  [REJECT_EVIDENCE, "evidence"],
  [REJECT_PROTECTED, "protected"],
  [REJECT_OTHER, "other"],
]

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u

const AGENT_ACTORS = new Set(["agent", "compactor"])

const HUMAN_ACTOR_NAME = "human"

export interface CompactionRunMetric {
  runId: string
  startedAt: string
  endedAt: string | null
  stopped: string
  rounds: number
  opsAccepted: number
  opsRejected: number
  digested: number
  hallucinated: number
  charsIn: number
  charsOut: number
  tokensIn: number
  tokensOut: number
}

export interface CompactionRunTotals {
  runs: number
  rounds: number
  opsAccepted: number
  opsRejected: number
  digested: number
  hallucinated: number
  charsIn: number
  charsOut: number
  tokensIn: number
  tokensOut: number
}

export interface MemoryChars {
  count: number
  chars: number
}

export interface RawBacklog extends MemoryChars {
  oldestAt: string | null
  oldestAgeMs: number | null
}

export interface CompactionRatio {
  value: number | null
  numerator: number
  denominator: number
  definition: string
}

export interface RejectedCounts {
  visibility: number
  anchors: number
  evidence: number
  protected: number
  other: number
  invented: number
  inventedIds: number
}

export interface RollbackCounts {
  total: number
  human: number
  agent: number
  other: number
}

export interface MetricsWindow {
  memoryOps: number
  compactionRuns: number
  opsTrimmed: number
}

export interface CompactionMetricsView {
  raw: RawBacklog
  live: MemoryChars
  ratio: CompactionRatio
  rejected: RejectedCounts
  rollbacks: RollbackCounts
  runs: { count: number; recent: CompactionRunMetric[]; totals: CompactionRunTotals }
  window: MetricsWindow
}

const RUN_COLUMNS =
  "id, started_at, ended_at, stopped, rounds, ops_accepted, ops_rejected, digested, hallucinated, " +
  "chars_in, chars_out, tokens_in, tokens_out"

export function readCompactionMetrics(db: DatabaseSync, now: Date = new Date()): CompactionMetricsView {
  const raw = stateTotals(db, "raw")
  const live = stateTotals(db, "live")
  return {
    raw: { ...raw, ...oldestRaw(db, now) },
    live,
    ratio: compactRatio(raw.chars, live.chars),
    rejected: rejectedCounts(db),
    rollbacks: rollbackCounts(db),
    runs: runHistory(db),
    window: metricsWindow(db),
  }
}

function stateTotals(db: DatabaseSync, state: string): MemoryChars {
  const row = db.prepare("SELECT count(*) AS n, COALESCE(sum(length(text)), 0) AS chars FROM memories WHERE state = ?").get(state)
  if (!isRecord(row)) return { count: 0, chars: 0 }
  return { count: Math.max(0, asInteger(row.n) ?? 0), chars: Math.max(0, asInteger(row.chars) ?? 0) }
}

function oldestRaw(db: DatabaseSync, now: Date): { oldestAt: string | null; oldestAgeMs: number | null } {
  const rows = db.prepare("SELECT created_at FROM memories WHERE state = 'raw'").all() as unknown[]
  let oldestAt: string | null = null
  let oldest = Number.POSITIVE_INFINITY
  for (const row of rows) {
    const text = isRecord(row) ? asString(row.created_at) : undefined
    const millis = instantOf(text)
    if (millis === undefined || millis >= oldest) continue
    oldest = millis
    oldestAt = text ?? null
  }
  if (oldestAt === null) return { oldestAt: null, oldestAgeMs: null }
  return { oldestAt, oldestAgeMs: Math.max(0, now.getTime() - oldest) }
}

function instantOf(raw: string | undefined): number | undefined {
  if (raw === undefined || !ISO_INSTANT.test(raw)) return undefined
  const millis = Date.parse(raw)
  return Number.isFinite(millis) ? millis : undefined
}

export function compactRatio(rawChars: number, liveChars: number): CompactionRatio {
  const numerator = Math.max(0, liveChars)
  const denominator = Math.max(0, rawChars) + numerator
  return {
    value: denominator === 0 ? null : numerator / denominator,
    numerator,
    denominator,
    definition: "liveChars / (rawChars + liveChars)",
  }
}

function rejectedCounts(db: DatabaseSync): RejectedCounts {
  const rows = db.prepare("SELECT reject_code, targets, before FROM memory_ops WHERE accepted = 0").all() as unknown[]
  const counts: RejectedCounts = {
    visibility: 0,
    anchors: 0,
    evidence: 0,
    protected: 0,
    other: 0,
    invented: 0,
    inventedIds: 0,
  }
  const invented = new Set<string>()
  for (const row of rows) {
    const code = rejectCode(row)
    if (code === REJECT_INVENTED) {
      counts.invented += 1
      const existed = snapshotIds(asString(isRecord(row) ? row.before : undefined))
      for (const id of parseStringList(asString(isRecord(row) ? row.targets : undefined))) {
        if (!existed.has(id)) invented.add(id)
      }
      continue
    }
    const field = OP_CODE_FIELDS.find(([value]) => value === code)?.[1] ?? "other"
    counts[field] += 1
  }
  counts.inventedIds = invented.size
  return counts
}

function snapshotIds(raw: string | undefined): Set<string> {
  const ids = new Set<string>()
  if (raw === undefined || raw === "") return ids
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return ids
  }
  for (const entry of Array.isArray(parsed) ? parsed : []) {
    const id = isRecord(entry) ? asString(entry.id) : undefined
    if (id !== undefined && id !== "") ids.add(id)
  }
  return ids
}

function rejectCode(row: unknown): MemoryOpRejectCode {
  const raw = isRecord(row) ? (asString(row.reject_code) ?? "").trim() : ""
  return isMemoryOpRejectCode(raw) ? raw : REJECT_OTHER
}

function rollbackCounts(db: DatabaseSync): RollbackCounts {
  const rows = db.prepare("SELECT actor, count(*) AS n FROM memory_ops WHERE op = 'rollback' AND accepted = 1 GROUP BY actor").all() as unknown[]
  const counts: RollbackCounts = { total: 0, human: 0, agent: 0, other: 0 }
  for (const row of rows) {
    const count = isRecord(row) ? Math.max(0, asInteger(row.n) ?? 0) : 0
    if (count === 0) continue
    counts.total += count
    const actor = isRecord(row) ? (asString(row.actor) ?? "") : ""
    if (actor === HUMAN_ACTOR_NAME) counts.human += count
    else if (AGENT_ACTORS.has(actor)) counts.agent += count
    else counts.other += count
  }
  return counts
}

function metricsWindow(db: DatabaseSync): MetricsWindow {
  return {
    memoryOps: MEMORY_OPS_LIMIT,
    compactionRuns: COMPACTION_RUN_HISTORY,
    opsTrimmed: memoryOpsTrimmed(db),
  }
}

function runHistory(db: DatabaseSync): CompactionMetricsView["runs"] {
  const rows = db
    .prepare(`SELECT ${RUN_COLUMNS} FROM compaction_runs ORDER BY COALESCE(ended_at, started_at) DESC, rowid DESC LIMIT ?`)
    .all(METRIC_RUNS) as unknown[]
  const totals = runTotals(db)
  return {
    count: totals.runs,
    recent: rows.map((row) => runMetric(row)),
    totals,
  }
}

function runTotals(db: DatabaseSync): CompactionRunTotals {
  const row = db
    .prepare(
      "SELECT count(*) AS runs, COALESCE(sum(rounds), 0) AS rounds, COALESCE(sum(ops_accepted), 0) AS ops_accepted, " +
        "COALESCE(sum(ops_rejected), 0) AS ops_rejected, COALESCE(sum(digested), 0) AS digested, " +
        "COALESCE(sum(hallucinated), 0) AS hallucinated, COALESCE(sum(chars_in), 0) AS chars_in, " +
        "COALESCE(sum(chars_out), 0) AS chars_out, COALESCE(sum(tokens_in), 0) AS tokens_in, " +
        "COALESCE(sum(tokens_out), 0) AS tokens_out FROM compaction_runs",
    )
    .get()
  const source = isRecord(row) ? row : {}
  return {
    runs: Math.max(0, asInteger(source.runs) ?? 0),
    rounds: Math.max(0, asInteger(source.rounds) ?? 0),
    opsAccepted: Math.max(0, asInteger(source.ops_accepted) ?? 0),
    opsRejected: Math.max(0, asInteger(source.ops_rejected) ?? 0),
    digested: Math.max(0, asInteger(source.digested) ?? 0),
    hallucinated: Math.max(0, asInteger(source.hallucinated) ?? 0),
    charsIn: Math.max(0, asInteger(source.chars_in) ?? 0),
    charsOut: Math.max(0, asInteger(source.chars_out) ?? 0),
    tokensIn: Math.max(0, asInteger(source.tokens_in) ?? 0),
    tokensOut: Math.max(0, asInteger(source.tokens_out) ?? 0),
  }
}

function runMetric(row: unknown): CompactionRunMetric {
  const source = isRecord(row) ? row : {}
  return {
    runId: asString(source.id) ?? "",
    startedAt: asString(source.started_at) ?? "",
    endedAt: asString(source.ended_at) ?? null,
    stopped: asString(source.stopped) ?? "",
    rounds: Math.max(0, asInteger(source.rounds) ?? 0),
    opsAccepted: Math.max(0, asInteger(source.ops_accepted) ?? 0),
    opsRejected: Math.max(0, asInteger(source.ops_rejected) ?? 0),
    digested: Math.max(0, asInteger(source.digested) ?? 0),
    hallucinated: Math.max(0, asInteger(source.hallucinated) ?? 0),
    charsIn: Math.max(0, asInteger(source.chars_in) ?? 0),
    charsOut: Math.max(0, asInteger(source.chars_out) ?? 0),
    tokensIn: Math.max(0, asInteger(source.tokens_in) ?? 0),
    tokensOut: Math.max(0, asInteger(source.tokens_out) ?? 0),
  }
}
