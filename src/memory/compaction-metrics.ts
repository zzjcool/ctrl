import type { DatabaseSync } from "node:sqlite"
import { isRecord } from "./events.ts"
import { asInteger, asString, parseStringList } from "./values.ts"

export const COMPACTION_METRIC_RUNS = 10

export const VISIBILITY_REJECT_MARKS = [
  "is neither in this batch nor recalled this round",
  "does not exist",
  "not raw or live",
] as const

export const ANCHOR_REJECT_MARK = "the new text drops "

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
  inventedIds: number
}

export interface RollbackCounts {
  total: number
  human: number
  agent: number
}

export interface CompactionMetricsView {
  raw: RawBacklog
  live: MemoryChars
  ratio: CompactionRatio
  rejected: RejectedCounts
  rollbacks: RollbackCounts
  runs: { count: number; recent: CompactionRunMetric[]; totals: CompactionRunTotals }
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
  }
}

export function emptyCompactionMetrics(): CompactionMetricsView {
  return {
    raw: { count: 0, chars: 0, oldestAt: null, oldestAgeMs: null },
    live: { count: 0, chars: 0 },
    ratio: compactRatio(0, 0),
    rejected: { visibility: 0, anchors: 0, inventedIds: 0 },
    rollbacks: { total: 0, human: 0, agent: 0 },
    runs: {
      count: 0,
      recent: [],
      totals: {
        runs: 0,
        rounds: 0,
        opsAccepted: 0,
        opsRejected: 0,
        digested: 0,
        hallucinated: 0,
        charsIn: 0,
        charsOut: 0,
        tokensIn: 0,
        tokensOut: 0,
      },
    },
  }
}

function stateTotals(db: DatabaseSync, state: string): MemoryChars {
  const row = db.prepare("SELECT count(*) AS n, COALESCE(sum(length(text)), 0) AS chars FROM memories WHERE state = ?").get(state)
  if (!isRecord(row)) return { count: 0, chars: 0 }
  return { count: Math.max(0, asInteger(row.n) ?? 0), chars: Math.max(0, asInteger(row.chars) ?? 0) }
}

function oldestRaw(db: DatabaseSync, now: Date): { oldestAt: string | null; oldestAgeMs: number | null } {
  const row = db.prepare("SELECT min(created_at) AS at FROM memories WHERE state = 'raw'").get()
  const at = isRecord(row) ? asString(row.at) : undefined
  if (at === undefined || at === "") return { oldestAt: null, oldestAgeMs: null }
  const millis = Date.parse(at)
  if (!Number.isFinite(millis)) return { oldestAt: at, oldestAgeMs: null }
  return { oldestAt: at, oldestAgeMs: Math.max(0, now.getTime() - millis) }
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
  const rows = db.prepare("SELECT targets, reject_reason FROM memory_ops WHERE accepted = 0").all() as unknown[]
  const counts: RejectedCounts = { visibility: 0, anchors: 0, inventedIds: 0 }
  const invented = new Set<string>()
  for (const row of rows) {
    const reason = isRecord(row) ? asString(row.reject_reason) ?? "" : ""
    const targets = isRecord(row) ? parseStringList(asString(row.targets)) : []
    if (VISIBILITY_REJECT_MARKS.some((mark) => reason.includes(mark))) counts.visibility += 1
    if (reason.includes(ANCHOR_REJECT_MARK)) counts.anchors += 1
    for (const id of targets) if (!memoryExists(db, id)) invented.add(id)
  }
  counts.inventedIds = invented.size
  return counts
}

function memoryExists(db: DatabaseSync, id: string): boolean {
  return db.prepare("SELECT 1 AS hit FROM memories WHERE id = ?").get(id) !== undefined
}

function rollbackCounts(db: DatabaseSync): RollbackCounts {
  const rows = db.prepare("SELECT actor, count(*) AS n FROM memory_ops WHERE op = 'rollback' AND accepted = 1 GROUP BY actor").all() as unknown[]
  const counts: RollbackCounts = { total: 0, human: 0, agent: 0 }
  for (const row of rows) {
    const count = isRecord(row) ? Math.max(0, asInteger(row.n) ?? 0) : 0
    counts.total += count
    if (isRecord(row) && asString(row.actor) === "human") counts.human += count
  }
  counts.agent = Math.max(0, counts.total - counts.human)
  return counts
}

function runHistory(db: DatabaseSync): CompactionMetricsView["runs"] {
  const rows = db
    .prepare(`SELECT ${RUN_COLUMNS} FROM compaction_runs ORDER BY COALESCE(ended_at, started_at) DESC, rowid DESC LIMIT ?`)
    .all(COMPACTION_METRIC_RUNS) as unknown[]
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
