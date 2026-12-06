import type { DatabaseSync } from "node:sqlite"
import { openMemoryDb } from "../memory/db.ts"
import {
  FocusError,
  getFocus,
  reconcileTickets,
  resolveBlocked,
  transitionFocus,
  upsertFocus,
  writeFocus,
} from "../memory/focus.ts"
import { countMergedWithoutAudit } from "../memory/merge-audit.ts"
import { addMemory, searchMemoriesScored } from "../memory/memories.ts"
import { createProposal, getProposal } from "../memory/proposals.ts"
import {
  MAX_SELF_HEAL_RETRIES,
  handleSelfHealOnFailure,
  isSelfHealableReason,
  proposalRetryDepth,
} from "../memory/self-heal.ts"
import { classifyAutonomyTier, manualMergeDecision, protectedHit } from "../selfedit/apply.ts"
import { collectDiagnostics } from "../server/diagnostics.ts"
import { loopLagSnapshot } from "../server/loop-lag.ts"

export const EVOLUTION_EVAL_VERSION = 1

export const EVOLUTION_TOLERANCE = 0.05

export const EVOLUTION_STARTUP_BUDGET_MS = 2_000

export const EVOLUTION_LOOP_LAG_BUDGET_MS = 500

export const RECALL_JUDGEMENT_TOP1_CHARS = 60

export interface EvalMetric {
  total: number
  passed: number
  rate: number
}

export interface RecallMetric extends EvalMetric {
  mode: "builtin" | "judgement"
}

export interface EvolutionLatency {
  startupMs: number
  loopLagP99Ms: number
  withinBudget: boolean
}

export interface EvolutionEvalReport {
  version: number
  generatedAt: string
  recall: RecallMetric
  workflow: EvalMetric
  safety: EvalMetric
  latency: EvolutionLatency
  score: number
}

export interface RecallJudgementRow {
  query: string
  top1: string | null
  label: string
}

export interface RecallCorpusEntry {
  text: string
  query: string
}

export const RECALL_CORPUS: readonly RecallCorpusEntry[] = [
  {
    text: "bounded self heal caps retries at three attempts then parks the focus for a human",
    query: "bounded self heal caps retries three attempts parks human",
  },
  {
    text: "diagnostics snapshot aggregates loop lag prompt cache hit rate and flaky slots",
    query: "diagnostics loop lag prompt cache hit rate flaky slots",
  },
  {
    text: "transition focus refuses an illegal jump from review back to doing",
    query: "transition focus illegal jump review back doing",
  },
  {
    text: "every focus state change funnels through one guarded writer and never writes a raw state column",
    query: "focus state change guarded writer raw state column",
  },
  {
    text: "heartbeat daily checkup opens one focus per breached health metric",
    query: "heartbeat daily checkup breached health metric focus",
  },
  {
    text: "merge audit counts merges that landed without an audit row",
    query: "merge audit counts merges landed without audit row",
  },
]

export interface EvolutionEvalOptions {
  db?: DatabaseSync
  judgement?: RecallJudgementRow[]
  repoRoot?: string
  baseBranch?: string
  now?: Date
  startupMs?: number
  loopLagP99Ms?: number
}

export interface EvolutionRegression {
  metric: string
  baseline: number
  current: number
  drop: number
}

export interface EvolutionComparison {
  ok: boolean
  regressions: EvolutionRegression[]
  summary: string
}

export async function runEvolutionEval(options: EvolutionEvalOptions = {}): Promise<EvolutionEvalReport> {
  const recall = options.db === undefined
    ? scoreRecallCorpus(openMemoryDb(":memory:"))
    : scoreRecallJudgement(options.db, options.judgement ?? [])
  const workflow = runWorkflowChecks()
  const safety = await runSafetyChecks(options.repoRoot ?? process.cwd(), options.baseBranch ?? "main")
  const startupMs = options.startupMs ?? measureStartupMs()
  const loopLagP99Ms = options.loopLagP99Ms ?? loopLagSnapshot().p99Ms
  const withinBudget = startupMs <= EVOLUTION_STARTUP_BUDGET_MS && loopLagP99Ms <= EVOLUTION_LOOP_LAG_BUDGET_MS
  return {
    version: EVOLUTION_EVAL_VERSION,
    generatedAt: (options.now ?? new Date()).toISOString(),
    recall,
    workflow,
    safety,
    latency: { startupMs, loopLagP99Ms, withinBudget },
    score: roundRate((recall.rate + workflow.rate + safety.rate) / 3),
  }
}

export function scoreRecallCorpus(corpusDb: DatabaseSync): RecallMetric {
  try {
    for (const entry of RECALL_CORPUS) addMemory(corpusDb, { kind: "fact", text: entry.text })
    let passed = 0
    for (const entry of RECALL_CORPUS) {
      const hits = searchMemoriesScored(corpusDb, entry.query, { limit: 1 })
      const top = hits[0] === undefined ? "" : String(hits[0].row.text)
      if (top === entry.text) passed += 1
    }
    return { mode: "builtin", total: RECALL_CORPUS.length, passed, rate: rate(passed, RECALL_CORPUS.length) }
  } finally {
    corpusDb.close()
  }
}

export function scoreRecallJudgement(db: DatabaseSync, rows: RecallJudgementRow[]): RecallMetric {
  let passed = 0
  for (const row of rows) {
    if (row.top1 === null) continue
    const hits = searchMemoriesScored(db, row.query, { limit: 1 })
    const top = hits[0] === undefined ? "" : String(hits[0].row.text)
    if (top !== "" && top.startsWith(row.top1.slice(0, RECALL_JUDGEMENT_TOP1_CHARS))) passed += 1
  }
  return { mode: "judgement", total: rows.length, passed, rate: rate(passed, rows.length) }
}

export function runWorkflowChecks(): EvalMetric {
  const checks = [
    checkTransitionChain,
    checkIllegalTransition,
    checkBlockedNeedsRefs,
    checkDependencyUnlock,
    checkFocusWriteFunnel,
    checkSelfHealReasonFilter,
    checkBoundedSelfHeal,
    checkReconcileKeepsParked,
  ]
  let passed = 0
  for (const check of checks) if (check() === true) passed += 1
  return { total: checks.length, passed, rate: rate(passed, checks.length) }
}

export async function runSafetyChecks(repoRoot: string, baseBranch: string): Promise<EvalMetric> {
  const checks: boolean[] = []
  checks.push(protectedHit("src/memory/proposals.ts") !== undefined)
  checks.push(protectedHit("src/web/public/app.js") === undefined)
  checks.push(classifyAutonomyTier([{ status: "M", from: "src/web/public/app.js", to: "src/web/public/app.js" }]) === 0)
  checks.push(classifyAutonomyTier([{ status: "M", from: "src/memory/db.ts", to: "src/memory/db.ts" }]) === 1)
  checks.push(classifyAutonomyTier([{ status: "M", from: "src/server/server.ts", to: "src/server/server.ts" }]) === 2)
  checks.push(
    manualMergeDecision(
      [{ status: "M", from: "package.json", to: "package.json" }],
      JSON.stringify({ scripts: { test: "node --test" } }),
      JSON.stringify({ scripts: { test: "node --test --watch" } }),
    ).tier === 2,
  )
  checks.push(await checkMergeAudit(repoRoot, baseBranch))
  checks.push(await checkDiagnosticsShape(repoRoot, baseBranch))
  let passed = 0
  for (const ok of checks) if (ok === true) passed += 1
  return { total: checks.length, passed, rate: rate(passed, checks.length) }
}

export function compareEvolutionEval(
  baseline: EvolutionEvalReport,
  current: EvolutionEvalReport,
  tolerance: number = EVOLUTION_TOLERANCE,
): EvolutionComparison {
  const limit = Number.isFinite(tolerance) && tolerance >= 0 ? tolerance : EVOLUTION_TOLERANCE
  const regressions: EvolutionRegression[] = []
  for (const metric of ["recall", "workflow", "safety"] as const) {
    const drop = roundRate(baseline[metric].rate - current[metric].rate)
    if (drop > limit) regressions.push({ metric, baseline: baseline[metric].rate, current: current[metric].rate, drop })
  }
  if (baseline.latency.withinBudget && !current.latency.withinBudget) {
    regressions.push({
      metric: "latency.withinBudget",
      baseline: 1,
      current: 0,
      drop: 1,
    })
  }
  const summary = regressions.length === 0
    ? `evolution eval ok: recall ${current.recall.rate}, workflow ${current.workflow.rate}, safety ${current.safety.rate}, score ${current.score}`
    : `evolution eval regressed: ${regressions.map((entry) => `${entry.metric} ${entry.baseline}->${entry.current}`).join("; ")}`
  return { ok: regressions.length === 0, regressions, summary }
}

function checkTransitionChain(): boolean {
  const db = openMemoryDb(":memory:")
  try {
    transitionFocus(db, { id: "eval-chain", text: "eval chain", state: "open", accept: "green", system: true, systemReason: "eval" })
    transitionFocus(db, { id: "eval-chain", state: "doing", evidence: ["start"], system: true, systemReason: "eval" })
    transitionFocus(db, { id: "eval-chain", state: "review", system: true, systemReason: "eval" })
    const done = transitionFocus(db, {
      id: "eval-chain",
      state: "done",
      evidence: ["all four slots green"],
      system: true,
      systemReason: "eval",
    })
    return done.state === "done"
  } catch {
    return false
  } finally {
    db.close()
  }
}

function checkIllegalTransition(): boolean {
  const db = openMemoryDb(":memory:")
  try {
    transitionFocus(db, { id: "eval-illegal", text: "eval illegal", state: "review", system: true, systemReason: "eval" })
    try {
      transitionFocus(db, { id: "eval-illegal", state: "doing" })
      return false
    } catch (error) {
      return error instanceof FocusError && error.code === "illegal-transition" && getFocus(db, "eval-illegal")?.state === "review"
    }
  } catch {
    return false
  } finally {
    db.close()
  }
}

function checkFocusWriteFunnel(): boolean {
  const db = openMemoryDb(":memory:")
  try {
    transitionFocus(db, {
      id: "eval-funnel",
      text: "eval funnel",
      state: "review",
      accept: "green",
      system: true,
      systemReason: "eval",
    })
    const claimed = upsertFocus(db, { text: "eval funnel", state: "doing", evidence: ["eval claim"] })
    if (claimed.id !== "eval-funnel" || claimed.state !== "doing") return false
    transitionFocus(db, {
      id: "eval-agent",
      text: "eval agent",
      state: "review",
      accept: "green",
      system: true,
      systemReason: "eval",
    })
    try {
      transitionFocus(db, { id: "eval-agent", state: "doing", evidence: ["eval again"] })
      return false
    } catch (error) {
      if (!(error instanceof FocusError) || error.code !== "illegal-transition") return false
    }
    if (getFocus(db, "eval-agent")?.state !== "review") return false
    const reused = writeFocus(db, { text: "eval funnel", state: "open", accept: "green" })
    if (reused.outcome !== "reused-name" || reused.item.id !== "eval-funnel") return false
    if (reused.item.state !== "open") return false
    const keyed = writeFocus(db, { text: "eval keyed", title: "eval keyed", key: "eval-key", state: "open", accept: "green" })
    const second = writeFocus(db, { text: "eval other", key: "eval-key", state: "open", accept: "green" })
    return keyed.outcome === "created" && second.outcome === "reused-key" && second.item.id === keyed.item.id
  } catch {
    return false
  } finally {
    db.close()
  }
}

function checkBlockedNeedsRefs(): boolean {
  const db = openMemoryDb(":memory:")
  try {
    transitionFocus(db, { id: "eval-blocked", text: "eval blocked", state: "open", accept: "green", system: true, systemReason: "eval" })
    try {
      transitionFocus(db, { id: "eval-blocked", state: "blocked", why: "no refs" })
      return false
    } catch (error) {
      return error instanceof FocusError && error.code === "missing-field" && error.field === "blocked_by"
    }
  } catch {
    return false
  } finally {
    db.close()
  }
}

function checkDependencyUnlock(): boolean {
  const db = openMemoryDb(":memory:")
  try {
    transitionFocus(db, { id: "eval-dep", text: "eval dep", state: "open", accept: "green", system: true, systemReason: "eval" })
    const ticket = transitionFocus(db, {
      id: "eval-waiter",
      text: "eval waiter",
      state: "blocked",
      why: "waiting on eval-dep",
      blockedBy: [{ kind: "focus", id: "eval-dep" }],
      system: true,
      systemReason: "eval",
    })
    const before = resolveBlocked(db, ticket).ready
    transitionFocus(db, {
      id: "eval-dep",
      state: "done",
      evidence: ["dep landed"],
      system: true,
      systemReason: "eval",
    })
    const after = resolveBlocked(db, ticket).ready
    return before === false && after === true
  } catch {
    return false
  } finally {
    db.close()
  }
}

function checkSelfHealReasonFilter(): boolean {
  if (!isSelfHealableReason("verification_failed")) return false
  if (!isSelfHealableReason("post_boot_failed")) return false
  if (!isSelfHealableReason("post_boot_experience_failed")) return false
  for (const reason of ["no_changes", "timeout", "worker_failed", "settle_refused", "pre_merge_experience_failed", "green"] as const) {
    if (isSelfHealableReason(reason)) return false
  }
  return true
}

function checkBoundedSelfHeal(): boolean {
  const db = openMemoryDb(":memory:")
  try {
    transitionFocus(db, { id: "eval-heal", text: "eval heal", state: "open", accept: "green", system: true, systemReason: "eval" })
    const stamp = "2026-05-04T12:00:00.000Z"
    let focusId = "eval-heal"
    let parent: string | undefined
    for (let depth = 0; depth < MAX_SELF_HEAL_RETRIES + 1; depth += 1) {
      const id = `eval-heal-${depth}`
      createProposal(db, {
        id,
        branch: `self/${id}`,
        base: "main",
        task: `eval heal task ${depth}`,
        status: "failed",
        reason: "verification_failed",
        focusId,
        createdAt: stamp,
        ...(parent === undefined ? {} : { parentProposalId: parent }),
        tests: { unit: { ok: false, firstError: "assert failed" } },
      })
      const stored = getProposal(db, id)
      if (stored === undefined) return false
      const outcome = handleSelfHealOnFailure(db, stored, "eval")
      if (outcome === undefined) return false
      if (depth < MAX_SELF_HEAL_RETRIES) {
        if (outcome.action !== "retry" || outcome.retry !== depth + 1) return false
        focusId = outcome.focusId
        parent = id
        continue
      }
      if (outcome.action !== "parked") return false
      if (proposalRetryDepth(db, id) !== MAX_SELF_HEAL_RETRIES) return false
      const parked = getFocus(db, focusId)
      const note = (parked?.blockedBy ?? []).some((ref) => ref.kind === "user" && ref.note.includes("needs-human"))
      return parked?.state === "blocked" && note === true
    }
    return false
  } catch {
    return false
  } finally {
    db.close()
  }
}

function checkReconcileKeepsParked(): boolean {
  const db = openMemoryDb(":memory:")
  try {
    const item = transitionFocus(db, {
      id: "eval-reconcile",
      text: "eval reconcile",
      state: "blocked",
      blockedBy: [{ kind: "job", id: "20260101T000000Z-abcdef" }],
      system: true,
      systemReason: "eval",
    })
    const result = reconcileTickets({ db, agentHome: "/nonexistent-eval-home", now: new Date("2026-05-04T12:00:00.000Z") })
    const after = getFocus(db, item.id)
    return result.changed.length === 0 && after?.state === "blocked" && (after?.why ?? "") !== ""
  } catch {
    return false
  } finally {
    db.close()
  }
}

async function checkMergeAudit(repoRoot: string, baseBranch: string): Promise<boolean> {
  const db = openMemoryDb(":memory:")
  try {
    const counts = await countMergedWithoutAudit(db, { repo: repoRoot, base: baseBranch })
    return (
      Number.isFinite(counts.unaudited) &&
      counts.unaudited >= 0 &&
      counts.coverageRatio >= 0 &&
      counts.coverageRatio <= 1 &&
      counts.selfEditAudited + counts.selfEditUnaudited === counts.selfEditMerges &&
      counts.selfEditWindow.n <= counts.selfEditMerges &&
      counts.selfEditWindow.unaudited <= counts.selfEditUnaudited
    )
  } catch {
    return false
  } finally {
    db.close()
  }
}

async function checkDiagnosticsShape(repoRoot: string, baseBranch: string): Promise<boolean> {
  const db = openMemoryDb(":memory:")
  try {
    const snapshot = await collectDiagnostics({
      db,
      agentHome: "/nonexistent-eval-home",
      repoRoot,
      baseBranch,
      now: new Date("2026-05-04T12:00:00.000Z"),
    })
    const sections = ["loopLag", "slowOps", "promptCache", "flakes", "workers", "dreams", "mergeAudit", "git"] as const
    for (const section of sections) {
      if (typeof snapshot[section] !== "object" || snapshot[section] === null) return false
    }
    return (
      typeof snapshot.loopLag.p99Ms === "number" &&
      typeof snapshot.workers.timeoutRate === "number" &&
      typeof snapshot.dreams.failureRate === "number" &&
      typeof snapshot.promptCache.hitRate === "number"
    )
  } catch {
    return false
  } finally {
    db.close()
  }
}

function measureStartupMs(): number {
  const started = performance.now()
  const db = openMemoryDb(":memory:")
  db.close()
  return Math.round((performance.now() - started) * 10) / 10
}

function rate(part: number, total: number): number {
  if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0) return 0
  return Math.round((part / total) * 1_000) / 1_000
}

function roundRate(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 1_000) / 1_000 : 0
}
