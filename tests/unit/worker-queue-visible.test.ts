import assert from "node:assert/strict"
import { test } from "node:test"
import { element, loadApp, resetTimers, type FakeElement } from "./app-module.ts"

await loadApp()

const jobsUrl = new URL("../../src/web/public/jobs.js", import.meta.url).href
const jobs = (await import(jobsUrl)) as Record<string, any>
const workersUrl = new URL("../../src/web/public/workers.js", import.meta.url).href
const workers = (await import(workersUrl)) as Record<string, any>
const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>
const state = store.state as Record<string, any>

const RUNNING_ID = "20261214T031816Z-b0448d"
const QUEUED_ID = "20261214T033001Z-7c1a04"
const EXITED_ID = "20261214T030222Z-51be7c"
const STARTED_AT = "2026-12-14T03:18:16.000Z"

function node(id: string): FakeElement {
  const found = element(id)
  assert.ok(found !== undefined, `index.html has no #${id}`)
  return found as FakeElement
}

function rows(): FakeElement[] {
  return (node("worker-list").querySelectorAll(".worker-item") as FakeElement[]).filter(
    (row) => !String(row.className).includes("worker-skeleton"),
  )
}

function rowOf(id: string): FakeElement | undefined {
  return rows().find((row) => row.dataset.id === id)
}

function cellOf(id: string, className: string): FakeElement | undefined {
  const row = rowOf(id)
  assert.ok(row !== undefined, `the worker list has no row for ${id}`)
  return (row.querySelector(`.${className}`) as FakeElement | null) ?? undefined
}

function paint(list: Array<Record<string, unknown>>): void {
  resetTimers()
  node("worker-list").replaceChildren()
  jobs.applyJobs({ jobs: list })
}

function running(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: RUNNING_ID, state: "running", task: "修登录", startedAt: STARTED_AT, elapsedMs: 61_000, ...extra }
}

function queued(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: QUEUED_ID, state: "queued", task: "排队等着", startedAt: STARTED_AT, elapsedMs: 12_000, ...extra }
}

test("the jobs reply carries the server's last line all the way to the worker row", () => {
  paint([running({ lastLine: "→ bash: npm run typecheck", output: "→ bash: npm run typecheck" })])
  const out = cellOf(RUNNING_ID, "worker-out")
  assert.ok(out !== undefined, "the row says what the worker is doing, so lastLine is no longer dropped on the way in")
  assert.equal(out?.textContent, "→ bash: npm run typecheck")
})

test("a last line that is not a string leaves the row bare", () => {
  paint([running({ lastLine: 42 })])
  assert.equal(cellOf(RUNNING_ID, "worker-out"), undefined, "only the server's string reaches the row")
})

test("a queued job stands in the worker list instead of waiting invisibly", () => {
  paint([queued({ lastLine: "queued job — it starts by itself when one exits" })])
  assert.deepEqual(rows().map((row) => row.dataset.id), [QUEUED_ID], "the list holds the job that has no slot yet")
  assert.equal(node("worker-empty").hidden, true, "a queued job is not an empty panel")
  assert.match(String(cellOf(QUEUED_ID, "worker-dur")?.textContent ?? ""), /^排队 /, "the row names the wait it is in")
  assert.ok(cellOf(QUEUED_ID, "worker-stop") !== undefined, "a queued job is cancellable from its own row")
})

test("the one-second repaint keeps the queued word", () => {
  paint([queued()])
  workers.tickWorkerDurations()
  assert.match(String(cellOf(QUEUED_ID, "worker-dur")?.textContent ?? ""), /^排队 /, "the ticker rewrites the clock, never the state word")
})

test("a queued duration says 排队 on the same clock a running one uses", () => {
  const started = Date.parse(STARTED_AT)
  const at = started + 125_000
  assert.equal(
    workers.jobElapsed({ state: "queued", startedAt: STARTED_AT, elapsedMs: 5000, elapsedDrift: 60_000 }, at),
    "排队 1m05s",
    "the wait ticks from the stamp the server sent, with the same drift correction as a run",
  )
  assert.equal(workers.jobElapsed({ state: "running", startedAt: STARTED_AT, elapsedMs: 5000, elapsedDrift: 60_000 }, at), "1m05s")
  assert.equal(workers.jobElapsed({ state: "queued", elapsedMs: 4_200 }, at), "排队 4.2s", "a queue with no start stamp still shows its wait")
  assert.equal(workers.jobElapsed({ state: "queued" }, at), "排队中", "a queue with no measurement still names the state")
})

test("a queued job is not filed under 最近结束", () => {
  paint([queued()])
  assert.equal(node("recent-jobs-toggle").textContent, "最近结束 · 0", "the block counts ended jobs only")
  assert.equal(node("recent-jobs").hidden, true, "a job that has not run is not history")
})

test("an ended job renders as an ended worker agent card and stays in 最近结束", () => {
  state.focus = [{ id: "foc-keep", state: "doing", title: "收尾" }]
  paint([{ id: EXITED_ID, focusId: "foc-keep", state: "exited", task: "收尾", startedAt: STARTED_AT, elapsedMs: 61_000, code: 0 }])
  const branch = node("worker-list").children[0] as FakeElement
  assert.equal(branch.dataset.open, "1", "a live focus group starts open")
  assert.deepEqual(rows().map((row) => row.dataset.id), [EXITED_ID], "the tree keeps the finished worker agent card")
  assert.equal(node("worker-empty").hidden, true, "the tree shows the finished card instead of the empty line")
  assert.equal(node("recent-jobs-toggle").textContent, "最近结束 · 1")
  assert.equal(rowOf(EXITED_ID)?.querySelector(".worker-stop"), null, "an ended card carries no stop button")
  assert.equal(cellOf(EXITED_ID, "worker-state-value")?.textContent, "exited 0")
})
