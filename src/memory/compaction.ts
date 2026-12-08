import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { createSession } from "../engine/log.ts"
import type { Session } from "../engine/log.ts"
import { runAgent } from "../engine/sdk-agent.ts"
import type { LlmClient, LlmCompleteRequest, LlmResponse, ToolSpec } from "../engine/types.ts"
import { errorMessage } from "./events.ts"
import { createCompactionTools } from "./compaction-tools.ts"
import { clearCompactionFailure, recordCompactionFailure } from "./compaction-backoff.ts"
import { COMPACTION_CLAIM_STALE_MS } from "./compaction-claim.ts"
import { pendingBatchIds, pendingProposalTargets } from "./compaction-guards.ts"
import { createMemoryIndex, type MemoryIndex } from "./index.ts"
import { PROFILE_MAX_BYTES, PROFILE_SHRINK_GUARD_MIN_BYTES } from "./profile.ts"
import { profileBudgetLine } from "./profile-promote.ts"
import {
  createCompactionRunState,
  startCompactionRound,
  type CompactionRunState,
  type RejectedCompactionOp,
} from "./compaction-run-state.ts"
import { getMemory } from "./memories.ts"
import { asInteger, newPrefixedId } from "./values.ts"
import { recordUsage } from "./usage.ts"

export const COMPACTION_STOPS = ["batch-empty", "no-progress", "round-cap", "budget", "failed", "aborted"] as const

export type CompactionStop = (typeof COMPACTION_STOPS)[number]

export const COMPACTION_RUNNING = "running"

export const COMPACTION_DEFAULT_BATCH = 20
export const COMPACTION_MAX_BATCH = 100
export const COMPACTION_ROUND_CAP = 12
export const COMPACTION_TOKEN_BUDGET = 400_000
export const COMPACTION_MAX_STEPS = 8
export const COMPACTION_SESSION_PREFIX = "compaction-"
export const COMPACTION_USAGE_KIND = "compaction"
export const COMPACTION_EVENTS_FILE = join("sessions", "main", "events.jsonl")
export const COMPACTION_PENDING_PREVIEW = 40
export const COMPACTION_ROW_CHARS = 200
export const COMPACTION_STALE_ERROR = "stale run: the process that started it never finished it"
export const COMPACTION_RUN_TIMEOUT_MS = 45 * 60_000
export const COMPACTION_RUN_HISTORY = 200
export const COMPACTION_TIMEOUT_ERROR = "compaction timed out"

export const COMPACTION_CONTRACT = [
  "You are the compaction pass over your own memory library. Your only way to change memory is the memory_* tools;",
  "you cannot write files and you cannot talk to the user.",
  "",
  "memory_keep — the memory is right as written: raw becomes live and leaves the batch.",
  "memory_merge — several memories say the same thing: fold them into one row. Members become merged.",
  "memory_supersede — old memories are out of date: write one new row and point the olds at it.",
  "memory_retire — a memory should stop shaping future work. Lossy: evidence must name the memories it rests on.",
  "memory_edge — link two memories with refines, contradicts, supports, derives or related.",
  "memory_promote — something belongs in the profile or in AGENTS.md. target=profile writes profile.md straight away;",
  "  target=agents_md only files a proposal for a human, because AGENTS.md belongs to the human.",
  "",
  "The host checks every call and rejects what it cannot verify, and the rejection names what went wrong:",
  "- Ids must be real: either in the batch below or returned by recall this round. Invented ids are rejected.",
  "- A merged text must keep every number, every path and every command line its members hold.",
  "  Abstracting 'npm run typecheck fails after 3 retries in src/memory/db.ts' into 'tests are flaky' is rejected.",
  "- A superseding text replaces the olds, so it may carry different numbers and paths; evidence must still name them.",
  `- The profile is capped at ${PROFILE_MAX_BYTES} bytes, and the prompt tail injects at most ${PROFILE_MAX_BYTES} bytes of it:`,
  "  an append that would grow an over-budget profile is rejected, while a shrinking replace may cut as deep as it likes",
  `  as long as it sheds at least ${PROFILE_SHRINK_GUARD_MIN_BYTES} bytes (or 1% of the file) in one go.`,
  "- Retiring needs evidence. Pinned, high-importance, decision and keeper rows are protected: retiring one only",
  "  files a proposal a human must approve, and a decision is never retired, not even by that approval.",
  "",
  "Work through the batch until nothing is left to do, then stop calling tools and say what you changed.",
].join("\n")

export interface CompactionRunOptions {
  db: DatabaseSync
  llm: LlmClient
  home: string
  cwd?: string
  model?: string
  batchLimit?: number
  roundCap?: number
  tokenBudget?: number
  maxSteps?: number
  timeoutMs?: number
  signal?: AbortSignal
  now?: () => Date
}

export interface CompactionRunSummary {
  runId: string
  batch: string[]
  pendingAtStart: number
  pending: string[]
  rounds: number
  opsAccepted: number
  opsRejected: number
  hallucinated: number
  digested: number
  charsIn: number
  charsOut: number
  tokensIn: number
  tokensOut: number
  stopped: CompactionStop
  error?: string
  rejected: RejectedCompactionOp[]
  createdIds: string[]
}

export interface RoundUsage {
  promptTokens: number
  completionTokens: number
  cachedTokens: number
}

interface RunContext {
  db: DatabaseSync
  llm: LlmClient
  home: string
  state: CompactionRunState
  clock: () => Date
  runId: string
  charsIn: number
  rounds: number
  roundCap: number
  tokenBudget: number
  maxSteps: number
  tokensIn: number
  tokensOut: number
  stopped: CompactionStop
  error?: string
  sessionId?: string
  tools?: ToolSpec[]
  cwd?: string
  signal: AbortSignal
  timeout: AbortSignal
  callerSignal?: AbortSignal
}

export async function runCompaction(opts: CompactionRunOptions): Promise<CompactionRunSummary> {
  const clock = opts.now ?? (() => new Date())
  const startedAt = clock()
  const timeout = AbortSignal.timeout(clampCount(opts.timeoutMs, COMPACTION_RUN_TIMEOUT_MS, 1))
  const signal = opts.signal === undefined ? timeout : AbortSignal.any([opts.signal, timeout])
  pruneCompactionRuns(opts.db)
  recoverStaleCompactionRuns(opts.db, startedAt)
  const runId = newPrefixedId("run", startedAt)
  const batch = selectMemoryBatch(opts.db, opts.batchLimit)
  insertCompactionRun(opts.db, { id: runId, startedAt, batch })
  const state = createCompactionRunState(runId, batch)
  const ctx: RunContext = {
    db: opts.db,
    llm: opts.llm,
    home: opts.home,
    state,
    clock,
    runId,
    charsIn: batchChars(opts.db, batch),
    rounds: 0,
    roundCap: clampCount(opts.roundCap, COMPACTION_ROUND_CAP, 1),
    tokenBudget: clampCount(opts.tokenBudget, COMPACTION_TOKEN_BUDGET, 1),
    maxSteps: clampCount(opts.maxSteps, COMPACTION_MAX_STEPS, 1),
    tokensIn: 0,
    tokensOut: 0,
    stopped: "failed",
    signal,
    timeout,
    ...(opts.signal === undefined ? {} : { callerSignal: opts.signal }),
    ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
  }
  if (batch.length === 0) {
    ctx.stopped = "batch-empty"
    return finishRun(ctx)
  }
  const index = createMemoryIndex({ agentHome: opts.home, eventsFile: join(opts.home, COMPACTION_EVENTS_FILE) })
  try {
    ctx.tools = createCompactionTools({ db: opts.db, index, state, home: opts.home, now: clock })
    const session = createSession({
      sessionId: `${COMPACTION_SESSION_PREFIX}${runId}`,
      home: opts.home,
      cwd: opts.cwd ?? process.cwd(),
      ...(opts.model === undefined ? {} : { model: opts.model }),
    })
    ctx.sessionId = session.sessionId
    await runRounds(ctx, session)
  } catch (error) {
    failRun(ctx, errorMessage(error))
  } finally {
    closeIndex(index)
  }
  return finishRun(ctx)
}

async function runRounds(ctx: RunContext, session: Session): Promise<void> {
  while (true) {
    const pending = pendingBatchIds(ctx.db, ctx.state.batch)
    if (pending.length === 0) return stopRun(ctx, "batch-empty")
    if (ctx.rounds >= ctx.roundCap) return stopRun(ctx, "round-cap")
    if (ctx.tokensIn + ctx.tokensOut >= ctx.tokenBudget) return stopRun(ctx, "budget")
    const feedback = [...ctx.state.rejected]
    const omitted = ctx.state.rejectedOmitted
    startCompactionRound(ctx.state)
    const acceptedBefore = ctx.state.opsAccepted
    const ok = await runRound(ctx, session, pending, feedback, omitted)
    if (!ok) return
    const after = pendingBatchIds(ctx.db, ctx.state.batch).length
    ctx.state.digested += Math.max(0, pending.length - after)
    if (ctx.state.opsAccepted === acceptedBefore && after >= pending.length) return stopRun(ctx, "no-progress")
  }
}

async function runRound(
  ctx: RunContext,
  session: Session,
  pending: readonly string[],
  feedback: readonly RejectedCompactionOp[],
  omitted: number,
): Promise<boolean> {
  const startedAt = Date.now()
  const meter: RoundUsage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0 }
  ctx.rounds += 1
  let failure: string | undefined
  try {
    await runAgent({
      sessionId: ctx.sessionId ?? ctx.runId,
      input: renderRoundInput(ctx, pending, ctx.rounds, feedback, omitted),
      llm: meteredLlm(ctx.llm, meter),
      tools: ctx.tools ?? [],
      session,
      systemPrompt: COMPACTION_CONTRACT,
      maxSteps: ctx.maxSteps,
      memory: undefined,
      promptTail: undefined,
      signal: ctx.signal,
      ...(ctx.cwd === undefined ? {} : { cwd: ctx.cwd }),
    })
  } catch (error) {
    failure = errorMessage(error)
  } finally {
    recordUsage(ctx.db, {
      kind: COMPACTION_USAGE_KIND,
      model: ctx.llm.model,
      promptTokens: meter.promptTokens,
      completionTokens: meter.completionTokens,
      cachedTokens: meter.cachedTokens,
      ms: Date.now() - startedAt,
      ok: failure === undefined,
    })
    ctx.tokensIn += Math.max(0, meter.promptTokens)
    ctx.tokensOut += Math.max(0, meter.completionTokens)
  }
  if (failure === undefined) return true
  failRun(ctx, failure)
  return false
}

function meteredLlm(llm: LlmClient, meter: RoundUsage): LlmClient {
  return {
    model: llm.model,
    async complete(request: LlmCompleteRequest): Promise<LlmResponse> {
      const response = await llm.complete(request)
      meter.promptTokens += useCount(response.usage?.promptTokens)
      meter.completionTokens += useCount(response.usage?.completionTokens)
      meter.cachedTokens += useCount(response.usage?.cacheReadTokens)
      return response
    },
  }
}

function useCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0
}

function failRun(ctx: RunContext, message: string): void {
  ctx.error = message
  if (ctx.callerSignal?.aborted === true) {
    ctx.stopped = "aborted"
    ctx.error = `compaction aborted by the caller: ${message}`
    return
  }
  if (ctx.timeout.aborted) {
    ctx.stopped = "failed"
    ctx.error = `${COMPACTION_TIMEOUT_ERROR}: ${message}`
    recordCompactionFailure(ctx.db, ctx.clock())
    return
  }
  ctx.stopped = "failed"
  recordCompactionFailure(ctx.db, ctx.clock())
}

function renderRoundInput(
  ctx: RunContext,
  pending: readonly string[],
  round: number,
  feedback: readonly RejectedCompactionOp[],
  omitted: number,
): string {
  const state = ctx.state
  const lines = [
    `round ${round}: ${pending.length} unprocessed raw memories are left in this batch.`,
    profileBudgetLine(ctx.home),
    `unprocessed raw (${COMPACTION_PENDING_PREVIEW} at most):`,
  ]
  const rows = listBatchRows(ctx.db, pending)
  if (rows.length === 0) lines.push("(none)")
  lines.push(...rows)
  if (pending.length > rows.length) lines.push(`…(${pending.length - rows.length} more, read them with recall)`)
  if (state.createdIds.length > 0) lines.push(`created this run: ${state.createdIds.join(", ")}`)
  if (feedback.length > 0) {
    lines.push("", "rejected last round — fix the reason and try again:")
    for (const entry of feedback) lines.push(`- ${entry.op} [${entry.ids.join(", ")}]: ${entry.reason}`)
    if (omitted > 0) lines.push(`- …and ${omitted} more rejection${omitted === 1 ? "" : "s"} withheld to keep this prompt small`)
  }
  return lines.join("\n")
}

function listBatchRows(db: DatabaseSync, pending: readonly string[]): string[] {
  const rows: string[] = []
  for (const id of pending.slice(0, COMPACTION_PENDING_PREVIEW)) {
    const row = getMemory(db, id)
    if (row === undefined) continue
    const text = row.text.replace(/\s+/gu, " ").trim()
    const clipped = Array.from(text).length > COMPACTION_ROW_CHARS
      ? `${Array.from(text).slice(0, COMPACTION_ROW_CHARS).join("")}…`
      : text
    rows.push(`[${row.id} ${row.kind} imp ${row.importance.toFixed(2)}] ${clipped}`)
  }
  return rows
}

function stopRun(ctx: RunContext, stop: CompactionStop): void {
  ctx.stopped = stop
}

function finishRun(ctx: RunContext): CompactionRunSummary {
  const pending = pendingBatchIds(ctx.db, ctx.state.batch)
  const charsOut = activeChars(ctx.db, [...ctx.state.batch, ...ctx.state.createdIds])
  const summary: CompactionRunSummary = {
    runId: ctx.runId,
    batch: [...ctx.state.batch],
    pendingAtStart: ctx.state.batch.length,
    pending,
    rounds: ctx.rounds,
    opsAccepted: ctx.state.opsAccepted,
    opsRejected: ctx.state.opsRejected,
    hallucinated: ctx.state.hallucinated,
    digested: ctx.state.digested,
    charsIn: ctx.charsIn,
    charsOut,
    tokensIn: ctx.tokensIn,
    tokensOut: ctx.tokensOut,
    stopped: ctx.stopped,
    ...(ctx.error === undefined ? {} : { error: ctx.error }),
    rejected: [...ctx.state.rejected],
    createdIds: [...ctx.state.createdIds],
  }
  updateCompactionRun(ctx.db, summary, ctx.clock())
  if (ctx.state.opsAccepted > 0 || ctx.state.digested > 0) clearCompactionFailure(ctx.db)
  return summary
}

export function recoverStaleCompactionRuns(
  db: DatabaseSync,
  now: Date = new Date(),
  staleMs: number = COMPACTION_CLAIM_STALE_MS,
): number {
  const cutoff = new Date(now.getTime() - Math.max(0, staleMs)).toISOString()
  const result = db
    .prepare(
      "UPDATE compaction_runs SET stopped = 'failed', ended_at = COALESCE(ended_at, ?), error = COALESCE(error, ?) " +
        "WHERE stopped = ? AND ended_at IS NULL AND started_at < ?",
    )
    .run(now.toISOString(), COMPACTION_STALE_ERROR, COMPACTION_RUNNING, cutoff)
  const recovered = Number(result.changes ?? 0)
  for (let index = 0; index < recovered; index += 1) recordCompactionFailure(db, now)
  return recovered
}

function pruneCompactionRuns(db: DatabaseSync, keep: number = COMPACTION_RUN_HISTORY): void {
  db.prepare(
    "DELETE FROM compaction_runs WHERE rowid NOT IN (" +
      "SELECT rowid FROM compaction_runs ORDER BY started_at DESC, rowid DESC LIMIT ?)",
  ).run(Math.max(1, keep))
}

export function selectMemoryBatch(db: DatabaseSync, limit: unknown): string[] {
  const cap = clampCount(limit, COMPACTION_DEFAULT_BATCH, 1, COMPACTION_MAX_BATCH)
  const claimed = [...pendingProposalTargets(db)]
  const where = claimed.length === 0 ? "" : ` AND id NOT IN (${claimed.map(() => "?").join(", ")})`
  const rows = db
    .prepare(`SELECT id FROM memories WHERE state = 'raw'${where} ORDER BY created_at ASC, id ASC LIMIT ?`)
    .all(...claimed, cap)
  const ids: string[] = []
  for (const row of rows as Array<Record<string, unknown>>) {
    const id = row.id
    if (typeof id === "string" && id !== "") ids.push(id)
  }
  return ids
}

function insertCompactionRun(db: DatabaseSync, input: { id: string; startedAt: Date; batch: readonly string[] }): void {
  db.prepare(
    "INSERT INTO compaction_runs(id, started_at, ended_at, batch, rounds, ops_accepted, ops_rejected, digested, " +
      "hallucinated, chars_in, chars_out, tokens_in, tokens_out, pending_at_start, stopped, error) " +
      "VALUES (?, ?, NULL, ?, 0, 0, 0, 0, 0, 0, 0, 0, 0, ?, ?, NULL)",
  ).run(input.id, input.startedAt.toISOString(), JSON.stringify(input.batch), input.batch.length, COMPACTION_RUNNING)
}

function updateCompactionRun(db: DatabaseSync, summary: CompactionRunSummary, endedAt: Date): void {
  db.prepare(
    "UPDATE compaction_runs SET ended_at = ?, rounds = ?, ops_accepted = ?, ops_rejected = ?, digested = ?, " +
      "hallucinated = ?, chars_in = ?, chars_out = ?, tokens_in = ?, tokens_out = ?, pending_at_start = ?, stopped = ?, error = ? WHERE id = ?",
  ).run(
    endedAt.toISOString(),
    summary.rounds,
    summary.opsAccepted,
    summary.opsRejected,
    summary.digested,
    summary.hallucinated,
    summary.charsIn,
    summary.charsOut,
    summary.tokensIn,
    summary.tokensOut,
    summary.pendingAtStart,
    summary.stopped,
    summary.error ?? null,
    summary.runId,
  )
}

function batchChars(db: DatabaseSync, batch: readonly string[]): number {
  let total = 0
  for (const id of batch) {
    const row = db.prepare("SELECT text FROM memories WHERE id = ?").get(id)
    const text = row === undefined ? undefined : (row as Record<string, unknown>).text
    if (typeof text === "string") total += Array.from(text).length
  }
  return total
}

function activeChars(db: DatabaseSync, ids: readonly string[]): number {
  const unique = [...new Set(ids)]
  if (unique.length === 0) return 0
  const placeholders = unique.map(() => "?").join(", ")
  const rows = db
    .prepare(`SELECT text FROM memories WHERE state IN ('raw', 'live') AND id IN (${placeholders})`)
    .all(...unique)
  let total = 0
  for (const row of rows as Array<Record<string, unknown>>) {
    if (typeof row.text === "string") total += Array.from(row.text).length
  }
  return total
}

function clampCount(value: unknown, fallback: number, min: number, max: number = Number.MAX_SAFE_INTEGER): number {
  const parsed = asInteger(value)
  if (parsed === undefined) return fallback
  return Math.max(min, Math.min(parsed, max))
}

function closeIndex(index: MemoryIndex): void {
  try {
    index.close()
  } catch (error) {
    process.stderr.write(`ctrl: compaction index close failed: ${errorMessage(error)}\n`)
  }
}
