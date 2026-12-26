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
    "finishedAt",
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
    "finishedAt",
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
  root: FakeElement
  taskEl: FakeElement
  outTextEl: FakeElement
  outDoneEl: FakeElement
  pre: FakeElement
  truncatedEl: FakeElement
  stateEl: FakeElement
  idEl: FakeElement
  metaWrap: FakeElement
  metaEl: FakeElement
  footEl: FakeElement
  state: string
  toggle: unknown
  details: unknown
  badgeState: unknown
  [key: string]: any
}

const app = await loadApp()
const cards = (await import(new URL("../../src/web/public/cards.js", import.meta.url).href)) as Record<string, any>

function makeCard(name: string): JobCard {
  return app.createJobCard(name) as JobCard
}

function applyCard(card: JobCard, job: Record<string, unknown>): void {
  app.applyJobToCard(card, job)
}

test("a job card renders task, output, footer id and truncation badge in the fixed B card", () => {
  const card = makeCard("delegate")
  assert.equal(card.root.className, "tool job")
  assert.equal(card.root.dataset.state, "running")
  assert.ok(card.root.querySelector(".tool-head") !== null)
  assert.equal(card.root.querySelector(".tool-name")?.textContent, "delegate")
  assert.equal(card.root.querySelector(".tool-state"), card.stateEl)
  assert.equal(card.taskEl.className, "tool-args-value job-task")
  assert.equal(card.root.querySelector(".job-task"), card.taskEl)
  assert.equal(card.outTextEl.className, "tool-out-text job-output")
  assert.equal(card.root.querySelector(".tool-out-text"), card.outTextEl)
  assert.equal(card.pre, card.outTextEl)
  assert.equal(card.outDoneEl.className, "tool-out-done")
  assert.equal(card.truncatedEl.className, "job-truncated")
  assert.equal(card.truncatedEl.parentElement, card.outDoneEl)
  assert.equal(card.truncatedEl.textContent, "· 已截断")
  assert.equal(card.truncatedEl.hidden, true)
  assert.equal(card.truncatedEl.title, "只显示了输出的末尾，完整内容请查看 job 日志")
  assert.equal(card.idEl.className.includes("job-id"), true)
  assert.equal(card.idEl.parentElement, card.metaWrap)
  assert.equal(card.metaWrap.className, "tool-meta")
  assert.equal(card.footEl.querySelector(".tool-meta"), card.metaWrap)
  assert.equal(card.metaEl.className, "job-meta")
  assert.equal(card.metaEl.parentElement, card.metaWrap)
  assert.equal(card.root.querySelector(".job-toggle"), null)
  assert.equal(card.root.querySelector(".job-body"), null)
  assert.equal(card.root.querySelector(".tool-out"), null)
  assert.equal(card.root.querySelector("details"), null)
  assert.equal(card.toggle, null)
  assert.equal(card.details, undefined)
  assert.equal(card.badgeState, undefined)
})

test("applying a job updates output, truncation badge and footer id while empty output does not overwrite", () => {
  const card = makeCard("delegate")
  applyCard(card, { id: JOB_ID, state: "exited", output: "…last 15 lines", task: "long task" })
  assert.equal(card.truncatedEl.hidden, false)
  assert.equal(card.outTextEl.textContent, "…last 15 lines")
  assert.equal(card.pre.textContent, "…last 15 lines")
  assert.doesNotMatch(card.outTextEl.textContent, /截断/)
  assert.equal(card.taskEl.textContent, "long task")
  assert.equal(card.taskEl.title, "long task")
  assert.equal(card.idEl.textContent, JOB_ID)
  assert.equal(card.idEl.title, JOB_ID)
  assert.equal(card.idEl.dataset.jobId, JOB_ID)
  assert.equal(card.idEl.classList.contains("is-link"), true)
  assert.equal(card.root.dataset.state, "ok")
  assert.equal(card.stateEl.textContent, "已完成")

  applyCard(card, { id: JOB_ID, state: "exited", output: "full text" })
  assert.equal(card.truncatedEl.hidden, true)
  assert.equal(card.outTextEl.textContent, "full text")
  assert.doesNotMatch(card.outTextEl.textContent, /截断/)

  applyCard(card, { id: JOB_ID, state: "exited", output: "" })
  assert.equal(card.truncatedEl.hidden, true)
  assert.equal(card.outTextEl.textContent, "full text", "empty output leaves the last output in place")

  applyCard(card, { id: JOB_ID, state: "exited" })
  assert.equal(card.truncatedEl.hidden, true)
  assert.equal(card.outTextEl.textContent, "full text", "missing output leaves the last output in place")
})

test("job states show Chinese words while the root maps to running, ok or fail", () => {
  for (const [state, rootState, word] of [
    ["running", "running", "运行中"],
    ["queued", "running", "排队中"],
    ["exited", "ok", "已完成"],
    ["failed", "fail", "失败"],
    ["killed", "fail", "已停止"],
    ["lost", "fail", "已丢失"],
  ] as const) {
    const card = makeCard("delegate")
    applyCard(card, { id: JOB_ID, state, output: "ok" })
    assert.equal(card.root.dataset.state, rootState, `${state} maps to ${rootState}`)
    assert.equal(card.stateEl.textContent, word)
    assert.equal(card.root.querySelector(".tool-state")?.textContent, word)
    assert.equal(card.idEl.textContent, JOB_ID)
  }
})

test("measureJobTask has no side effects and the card keeps its fixed 120px box", () => {
  const card = makeCard("delegate")
  applyCard(card, { id: JOB_ID, state: "exited", task: "do work", output: "line", elapsedMs: 1000 })
  const classes = card.root.className
  const children = card.root.children.length
  assert.equal(cards.measureJobTask(card), undefined)
  assert.equal(cards.measureJobTask(card), undefined)
  assert.equal(card.root.className, classes)
  assert.equal(card.root.children.length, children)
  assert.equal(card.taskEl.textContent, "do work")
  assert.equal(card.taskEl.title, "do work")
  assert.equal(card.root.querySelector(".job-toggle"), null)
  assert.equal(card.truncatedEl.hidden, true)
  const css = readFileSync(path.join(repoRoot, "src/web/public/tool-stream.css"), "utf8")
  const tool = /\.tool \{([^}]*)\}/.exec(css)
  assert.ok(tool !== null)
  assert.match(String(tool[1]), /height:\s*var\(--space-tool-card-height\);/)
})
