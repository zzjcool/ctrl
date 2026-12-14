import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import type { JobView } from "../../src/jobs/store.ts"
import { jobSummary } from "../../src/server/job-routes.ts"
import { loadApp, type FakeElement } from "./app-module.ts"
import { rmTreeSync } from "../support/scratch.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const routesTs = readFileSync(path.join(repoRoot, "src/server/job-routes.ts"), "utf8")

const JOB_ID = "20260101T000000Z-trunc1"

function fakeJob(): JobView {
  return {
    id: JOB_ID,
    state: "exited",
    task: "t",
    cwd: "/w",
    model: "m",
    thinking: "low",
    startedAt: "2026-01-01T00:00:00.000Z",
    pid: 1,
    code: 0,
    elapsedMs: 1000,
  }
}

function withLog<T>(lines: string[], run: (home: string) => T): T {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-trunc-"))
  try {
    const dir = path.join(home, "jobs", JOB_ID)
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, "out.log"), `${lines.join("\n")}\n`)
    return run(home)
  } finally {
    rmTreeSync(home)
  }
}

function summaryOutput(lines: string[]): string {
  return withLog(lines, (home) => String(jobSummary(fakeJob(), home).output ?? ""))
}

test("the detail summary keeps the whole task", () => {
  const long = `task-${"y".repeat(5000)}`
  assert.equal(jobSummary({ ...fakeJob(), task: long }, undefined, undefined, true).task, long, "the drawer reads the task from the detail summary, so the cap must not follow it there")
})

test("a long task is capped in the summary list payload", () => {
  const long = `task-${"x".repeat(5000)}`
  const summary = jobSummary({ ...fakeJob(), task: long })
  const task = String(summary.task)
  assert.equal(task.length, 2001, "the list carries at most a preview of the task text")
  assert.ok(task.endsWith("…"), "the cap is marked, not silent")
  assert.equal(jobSummary({ ...fakeJob(), task: "short" }).task, "short", "a short task passes through untouched")
})

test("a log with more lines than the summary keeps is marked as truncated", () => {
  const lines = Array.from({ length: 20 }, (_, index) => `line ${index}`)
  const output = summaryOutput(lines)
  assert.ok(output.startsWith("…"), `expected a truncation mark, got ${JSON.stringify(output)}`)
  assert.ok(!output.startsWith("……"), "the mark is only added once")
  assert.match(output, /line 19$/)
  assert.doesNotMatch(output, /line 0\b/, "the first lines are dropped")
  assert.equal(output.split("\n").length, 15)
})

test("a single long line that exceeds the character budget is marked as truncated", () => {
  const output = summaryOutput([`head-${"x".repeat(4_000)}-tail`])
  assert.ok(output.startsWith("…"), `expected a truncation mark, got ${JSON.stringify(output.slice(0, 20))}`)
  assert.equal(output.length, 3_001)
  assert.match(output, /-tail$/)
})

test("a short log is left exactly as rendered", () => {
  const output = summaryOutput(["→ bash: echo hi", "← hi", "assistant: done"])
  assert.equal(output, "→ bash: echo hi\n← hi\nassistant: done")
  assert.ok(!output.startsWith("…"))
})

test("a job with nothing to render still carries an empty output key", () => {
  const jobKeys = [
    "branch",
    "code",
    "elapsedMs",
    "focusId",
    "id",
    "lastLine",
    "model",
    "output",
    "queuedMs",
    "role",
    "startedAt",
    "state",
    "task",
    "tokens",
  ]
  const empty = withLog([], (home) => jobSummary(fakeJob(), home))
  assert.deepEqual(Object.keys(empty).sort(), jobKeys)
  assert.equal(empty.output, "")
  const blank = withLog(["   ", "\t"], (home) => jobSummary(fakeJob(), home))
  assert.deepEqual(Object.keys(blank).sort(), jobKeys)
  assert.equal(blank.output, "")
})

test("the job summary keeps the documented key set and nothing more", () => {
  const summary = withLog(["assistant: hello"], (home) => jobSummary(fakeJob(), home))
  assert.deepEqual(Object.keys(summary).sort(), [
    "branch",
    "code",
    "elapsedMs",
    "focusId",
    "id",
    "lastLine",
    "model",
    "output",
    "queuedMs",
    "role",
    "startedAt",
    "state",
    "task",
    "tokens",
  ])
  assert.equal(typeof summary.output, "string")
  const suspicious = Object.keys(summary).filter((key) => /truncat|clip|hidden/i.test(key))
  assert.deepEqual(suspicious, [])
  const assigned = [...routesTs.matchAll(/summary\.(\w+)\s*=/g)].map((match) => match[1])
  assert.deepEqual([...new Set(assigned)].sort(), ["lastLine", "output"])
})

interface JobCard {
  details: FakeElement
  truncatedEl: FakeElement
  pre: FakeElement
}

const app = await loadApp()

function makeCard(name: string): JobCard {
  return app.createJobCard(name) as JobCard
}

function truncatedBadge(card: JobCard): FakeElement | undefined {
  const summary = card.details.children[0] as FakeElement | undefined
  const children = summary?.children ?? []
  return children.find(
    (child) => typeof child === "object" && child !== null && (child as FakeElement).className === "job-truncated",
  ) as FakeElement | undefined
}

function applyCard(card: JobCard, job: Record<string, unknown>): void {
  app.applyJobToCard(card, job)
}

test("the truncation badge lives on the summary and starts hidden", () => {
  const card = makeCard("delegate")
  const summary = card.details.children[0] as FakeElement
  assert.equal(summary.tagName, "SUMMARY")
  assert.equal(summary.children[0], "输出")
  const badge = truncatedBadge(card)
  assert.ok(badge, "the badge is a child of the summary")
  assert.equal(badge.textContent, "· 已截断")
  assert.equal(badge.hidden, true)
  assert.equal(badge.title, "只显示了输出的末尾，完整内容请查看 job 日志")
})

test("applying a job shows the badge only when output starts with the mark", () => {
  const card = makeCard("delegate")
  const badge = truncatedBadge(card) as FakeElement

  applyCard(card, { id: JOB_ID, state: "exited", output: "…last 15 lines" })
  assert.equal(badge.hidden, false)
  assert.equal(card.pre.textContent, "…last 15 lines")
  assert.doesNotMatch(card.pre.textContent, /截断/)

  applyCard(card, { id: JOB_ID, state: "exited", output: "full text" })
  assert.equal(badge.hidden, true)
  assert.doesNotMatch(card.pre.textContent, /截断/)

  applyCard(card, { id: JOB_ID, state: "exited", output: "" })
  assert.equal(badge.hidden, true)

  applyCard(card, { id: JOB_ID, state: "exited" })
  assert.equal(badge.hidden, true)
  assert.equal(card.pre.textContent, "full text")
})
