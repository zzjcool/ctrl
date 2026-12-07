import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

interface BaselineRow {
  query: string
  label: string
  patterns: string[]
  points: string[]
}

interface Baseline {
  rows: BaselineRow[]
}

interface JudgementRow {
  query: string
  top1: string | null
  label: string
}

function readJson<T>(name: string): T {
  return JSON.parse(readFileSync(path.join(repoRoot, "scripts", name), "utf8")) as T
}

test("the baseline script recalls every ok row inside the top five", () => {
  const stdout = execFileSync(process.execPath, ["--experimental-strip-types", "scripts/recall-baseline-check.mjs"], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 120_000,
  })
  const ok = stdout.split("\n").filter((line) => line.startsWith("[ok] row "))
  const failed = stdout.split("\n").filter((line) => line.startsWith("[FAIL]"))
  assert.deepEqual(failed, [], `the script reports failures:\n${stdout}`)
  assert.equal(ok.length, 15, stdout)
  assert.match(stdout, /eval:recall ok 15\/15 in \d+ms/)
})

test("the baseline keeps one row per ok judgement and stays inside its point budget", () => {
  const baseline = readJson<Baseline>("recall-baseline.json")
  const judgement = readJson<{ rows: JudgementRow[] }>("recall-judgement.json")
  const ok = judgement.rows.filter((row) => row.label === "ok")
  assert.equal(judgement.rows.length, 19, "the judgement set is the nineteen rows it was sampled as")
  assert.equal(ok.length, 15)
  assert.equal(baseline.rows.length, ok.length)
  assert.deepEqual(
    baseline.rows.map((row) => row.query),
    ok.map((row) => row.query),
    "the baseline follows the judgement order",
  )
  for (const [index, row] of baseline.rows.entries()) {
    assert.equal(row.label, "ok", `row ${index}`)
    assert.ok(row.patterns.length >= 1 && row.patterns.length <= 3, `row ${index}: 1-3 grep words`)
    assert.ok(row.points.length >= 2 && row.points.length <= 4, `row ${index}: 2-4 points`)
    const source = (ok[index]?.top1 ?? "").replace(/\s+/gu, " ")
    assert.notEqual(source, "", `row ${index} has no source memory`)
    for (const point of row.points) {
      assert.ok(source.includes(point.replace(/\s+/gu, " ")), `row ${index}: ${point} is not in the source memory`)
    }
  }
})
