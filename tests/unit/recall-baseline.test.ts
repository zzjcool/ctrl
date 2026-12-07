import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

interface BaselineRow {
  query: string
  label: string
  top1: string
  patterns?: string[]
  points?: string[]
}

interface Baseline {
  rubric: string
  rankWindow: number
  source: string
  corpus: string
  rows: BaselineRow[]
}

function readBaseline(): Baseline {
  return JSON.parse(readFileSync(path.join(repoRoot, "scripts", "recall-baseline.json"), "utf8")) as Baseline
}

function graded(baseline: Baseline): BaselineRow[] {
  return baseline.rows.filter((row) => row.label === "ok")
}

function flat(text: string): string {
  return text.replace(/\s+/gu, " ").trim().toLowerCase()
}

test("the mechanics baseline puts every graded row at rank one inside its window", () => {
  const stdout = execFileSync(process.execPath, ["--experimental-strip-types", "scripts/recall-baseline-check.mjs"], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 120_000,
  })
  const baseline = readBaseline()
  const ranks = stdout
    .split("\n")
    .map((line) => /^\[ok\] row (\d+) mode (?:fts|like) rank (\d+) — /.exec(line))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => ({ row: Number(match[1]), rank: Number(match[2]) }))
  assert.deepEqual(
    stdout.split("\n").filter((line) => line.startsWith("[FAIL]")),
    [],
    `the script reports failures:\n${stdout}`,
  )
  assert.equal(ranks.length, graded(baseline).length, stdout)
  assert.deepEqual(
    ranks.map((entry) => entry.row),
    graded(baseline).map((_, index) => index),
    "every graded row is reported once, in file order",
  )
  for (const entry of ranks) {
    assert.ok(
      entry.rank >= 1 && entry.rank <= baseline.rankWindow,
      `row ${entry.row}: rank ${entry.rank} is outside 1..${baseline.rankWindow}`,
    )
  }
  const count = graded(baseline).length
  assert.match(stdout, new RegExp(`eval:recall mechanics baseline ok ${count}/${count} in \\d+ms`))
  assert.match(stdout, /not evidence that recall answers a real question/, "the script says what it does not prove")
})

test("the baseline is one file with its provenance in it, and no row is matched by array position", () => {
  const baseline = readBaseline()
  assert.equal(existsSync(path.join(repoRoot, "scripts", "recall-judgement.json")), false, "the old judgement file is gone")
  assert.match(baseline.rubric, /mechanics baseline/)
  assert.match(baseline.source, /19 real queries/)
  assert.match(baseline.corpus, /synthetic distractor/)
  assert.ok(Number.isInteger(baseline.rankWindow) && baseline.rankWindow >= 1, String(baseline.rankWindow))
  assert.equal(baseline.rows.length, 19, "the judgement set is the nineteen rows it was sampled as")
  assert.equal(graded(baseline).length, 14)
  for (const [index, row] of baseline.rows.entries()) {
    assert.equal(typeof row.query, "string", `row ${index} carries the query it was sampled from`)
    assert.equal(typeof row.top1, "string", `row ${index} carries the memory that answered it`)
    assert.ok(row.top1.length > 0, `row ${index}`)
  }
})

test("every graded row greps with a word taken from its own query, not from the answer", () => {
  const baseline = readBaseline()
  for (const [index, row] of graded(baseline).entries()) {
    const source = flat(row.top1)
    const patterns = row.patterns ?? []
    const points = row.points ?? []
    assert.ok(patterns.length >= 1 && patterns.length <= 3, `row ${index}: 1-3 grep words`)
    assert.ok(points.length >= 2 && points.length <= 4, `row ${index}: 2-4 points`)
    for (const word of patterns) {
      assert.ok(source.includes(flat(word)), `row ${index}: ${word} is not in the source memory`)
    }
    assert.ok(
      patterns.some((word) => flat(row.query).includes(flat(word))),
      `row ${index}: no grep word appears in the query, so the row grades words picked out of the answer`,
    )
    for (const point of points) {
      assert.ok(source.includes(flat(point)), `row ${index}: ${point} is not in the source memory`)
    }
  }
})
