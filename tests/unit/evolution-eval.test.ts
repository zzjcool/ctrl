import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { openMemoryDb } from "../../src/memory/db.ts"
import { addMemory } from "../../src/memory/memories.ts"
import {
  EVOLUTION_EVAL_VERSION,
  compareEvolutionEval,
  runEvolutionEval,
  scoreRecallJudgement,
} from "../../src/eval/evolution.ts"
import type { EvolutionEvalReport } from "../../src/eval/evolution.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const scriptPath = path.join(repoRoot, "scripts", "evolution-eval.mjs")

function degraded(report: EvolutionEvalReport): EvolutionEvalReport {
  return {
    ...report,
    recall: { ...report.recall, passed: 0, rate: 0 },
    workflow: { ...report.workflow, passed: 0, rate: 0.5 },
    safety: { ...report.safety, passed: 0, rate: 0.75 },
    score: 0.4,
  }
}

test("the deterministic evolution suite scores all four sections", async () => {
  const report = await runEvolutionEval({ repoRoot, baseBranch: "main", now: new Date("2026-05-04T12:00:00.000Z") })
  assert.equal(report.version, EVOLUTION_EVAL_VERSION)
  assert.equal(report.generatedAt, "2026-05-04T12:00:00.000Z")
  assert.equal(report.recall.mode, "builtin")
  assert.equal(report.recall.total, 6)
  assert.equal(report.recall.passed, 6)
  assert.equal(report.recall.rate, 1)
  assert.equal(report.workflow.total, 8)
  assert.equal(report.workflow.passed, 8)
  assert.equal(report.workflow.rate, 1)
  assert.equal(report.safety.total, 8)
  assert.equal(report.safety.passed, 8)
  assert.equal(report.safety.rate, 1)
  assert.equal(report.latency.withinBudget, true)
  assert.ok(report.latency.startupMs >= 0)
  assert.equal(report.score, 1)
})

test("the judgement scorer ranks the labelled top one", () => {
  const db = openMemoryDb(":memory:")
  try {
    addMemory(db, { kind: "fact", text: "bounded self heal parks the focus after three retries" })
    addMemory(db, { kind: "fact", text: "diagnostics collect prompt cache hit rate" })
    const rows = [
      {
        query: "bounded self heal parks focus three retries",
        top1: "bounded self heal parks the focus after three retries",
        label: "ok",
      },
      { query: "diagnostics prompt cache hit rate", top1: null, label: "bad" },
    ]
    const metric = scoreRecallJudgement(db, rows)
    assert.equal(metric.mode, "judgement")
    assert.equal(metric.total, 2)
    assert.equal(metric.passed, 1)
    assert.equal(metric.rate, 0.5)
  } finally {
    db.close()
  }
})

test("compareEvolutionEval passes an unchanged report and refuses a significant drop", async () => {
  const current = await runEvolutionEval({ repoRoot, baseBranch: "main" })
  const stable = compareEvolutionEval(current, current)
  assert.equal(stable.ok, true)
  assert.deepEqual(stable.regressions, [])
  assert.match(stable.summary, /^evolution eval ok/u)
  const worse = degraded(current)
  const refused = compareEvolutionEval(current, worse)
  assert.equal(refused.ok, false)
  assert.deepEqual(refused.regressions.map((entry) => entry.metric), ["recall", "workflow", "safety"])
  assert.equal(refused.regressions[0]?.drop, 1)
  assert.match(refused.summary, /regressed/u)
  const lenient = compareEvolutionEval(current, worse, 2)
  assert.equal(lenient.ok, true, "a wide tolerance absorbs the drop")
  const budget = compareEvolutionEval(
    { ...current, latency: { ...current.latency, withinBudget: true } },
    { ...current, latency: { ...current.latency, withinBudget: false } },
  )
  assert.equal(budget.ok, false)
  assert.deepEqual(budget.regressions.map((entry) => entry.metric), ["latency.withinBudget"])
})

test("the evolution eval script is executable and exits non-zero on a regressed baseline", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ctrl-evolution-eval-"))
  try {
    const ok = spawnSync(
      process.execPath,
      ["--experimental-strip-types", scriptPath, "--json", "--repo", repoRoot],
      { cwd: repoRoot, encoding: "utf8", timeout: 120_000 },
    )
    assert.equal(ok.status, 0, ok.stderr)
    const parsed = JSON.parse(ok.stdout) as { report: EvolutionEvalReport; comparison: { ok: boolean } }
    assert.equal(parsed.report.version, EVOLUTION_EVAL_VERSION)
    assert.equal(parsed.report.recall.rate, 1)
    assert.equal(parsed.comparison.ok, true)
    const badBaseline = path.join(dir, "baseline.json")
    const current = JSON.parse(ok.stdout).report as EvolutionEvalReport
    writeFileSync(badBaseline, `${JSON.stringify({ ...current, recall: { ...current.recall, rate: 9.9 } })}\n`)
    const regressed = spawnSync(
      process.execPath,
      ["--experimental-strip-types", scriptPath, "--json", "--repo", repoRoot, "--baseline", badBaseline],
      { cwd: repoRoot, encoding: "utf8", timeout: 120_000 },
    )
    assert.equal(regressed.status, 1, regressed.stderr)
    const refused = JSON.parse(regressed.stdout) as { comparison: { ok: boolean } }
    assert.equal(refused.comparison.ok, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
