#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { compareEvolutionEval, runEvolutionEval } from "../src/eval/evolution.ts"

const here = path.dirname(fileURLToPath(import.meta.url))

const DEFAULT_BASELINE = path.join(here, "evolution-eval-baseline.json")

const DEFAULT_JUDGEMENT = path.join(here, "recall-judgement.json")

function usage() {
  return [
    "usage: node --experimental-strip-types scripts/evolution-eval.mjs [options]",
    "  --db <path>              score a real memory.db with scripts/recall-judgement.json",
    "  --judgement <path>       judgement rows for --db (default scripts/recall-judgement.json)",
    "  --baseline <path>        baseline report to compare against (default scripts/evolution-eval-baseline.json)",
    "  --write-baseline [path]  write the current report as the baseline and exit 0",
    "  --tolerance <n>          allowed rate drop before a regression is reported (default 0.05)",
    "  --repo <path>            repository root for the git and merge audit checks (default cwd)",
    "  --base <branch>          base branch for the merge audit check (default main)",
    "  --json                   print the report and the comparison as JSON",
  ].join("\n")
}

function parseArgs(argv) {
  const opts = {
    db: undefined,
    judgement: DEFAULT_JUDGEMENT,
    baseline: DEFAULT_BASELINE,
    writeBaseline: undefined,
    tolerance: undefined,
    repo: process.cwd(),
    base: "main",
    json: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--json") {
      opts.json = true
      continue
    }
    if (arg === "--help" || arg === "-h") return { help: true, opts }
    if (arg === "--db") {
      index += 1
      opts.db = argv[index]
      continue
    }
    if (arg === "--judgement") {
      index += 1
      opts.judgement = argv[index]
      continue
    }
    if (arg === "--baseline") {
      index += 1
      opts.baseline = argv[index]
      continue
    }
    if (arg === "--write-baseline") {
      const next = argv[index + 1]
      if (next !== undefined && !next.startsWith("--")) {
        index += 1
        opts.writeBaseline = next
      } else {
        opts.writeBaseline = DEFAULT_BASELINE
      }
      continue
    }
    if (arg === "--tolerance") {
      index += 1
      opts.tolerance = Number(argv[index])
      continue
    }
    if (arg === "--repo") {
      index += 1
      opts.repo = argv[index]
      continue
    }
    if (arg === "--base") {
      index += 1
      opts.base = argv[index]
      continue
    }
    throw new Error(`unknown argument: ${arg}`)
  }
  return { help: false, opts }
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"))
}

async function main() {
  const { help, opts } = parseArgs(process.argv.slice(2))
  if (help) {
    process.stdout.write(`${usage()}\n`)
    return 0
  }
  let db
  try {
    const judgement = opts.db === undefined ? undefined : readJson(opts.judgement).rows
    db = opts.db === undefined ? undefined : new DatabaseSync(opts.db, { readOnly: true })
    const report = await runEvolutionEval({
      ...(db === undefined ? {} : { db }),
      ...(judgement === undefined ? {} : { judgement }),
      repoRoot: opts.repo,
      baseBranch: opts.base,
    })
    if (opts.writeBaseline !== undefined) {
      writeFileSync(opts.writeBaseline, `${JSON.stringify(report, null, 2)}\n`)
      if (opts.json) process.stdout.write(`${JSON.stringify({ report, baseline: opts.writeBaseline }, null, 2)}\n`)
      else process.stdout.write(`evolution eval baseline written: ${opts.writeBaseline}\n`)
      return 0
    }
    let comparison
    try {
      comparison = compareEvolutionEval(readJson(opts.baseline), report, opts.tolerance)
    } catch (error) {
      if (opts.json) process.stdout.write(`${JSON.stringify({ report, comparison: null, baselineMissing: true })}\n`)
      else process.stdout.write(`evolution eval: no usable baseline at ${opts.baseline} (${error.message})\n`)
      return 0
    }
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ report, comparison }, null, 2)}\n`)
    } else {
      process.stdout.write(`${comparison.summary}\n`)
      process.stdout.write(`recall=${report.recall.rate} workflow=${report.workflow.rate} safety=${report.safety.rate} score=${report.score} startup=${report.latency.startupMs}ms p99=${report.latency.loopLagP99Ms}ms\n`)
    }
    return comparison.ok ? 0 : 1
  } finally {
    db?.close()
  }
}

main().then(
  (code) => {
    process.exitCode = code
  },
  (error) => {
    process.stderr.write(`evolution eval failed: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 2
  },
)
