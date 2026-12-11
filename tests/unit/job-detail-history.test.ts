import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { documentHandlersOf, element, loadApp, reply, requests, resetRequests, resetTimers, respondWith, type FakeElement } from "./app-module.ts"
import { moduleText, webDir } from "./app-source.ts"

await loadApp()

const jobsUrl = new URL("../../src/web/public/jobs.js", import.meta.url).href
const jobs = (await import(jobsUrl)) as Record<string, any>
const drawerUrl = new URL("../../src/web/public/job-detail.js", import.meta.url).href
const drawer = (await import(drawerUrl)) as Record<string, any>
const historyUrl = new URL("../../src/web/public/job-history.js", import.meta.url).href
const history = (await import(historyUrl)) as Record<string, any>

const RUNNING_ID = "20261209T030231Z-8f2cc9"
const EXITED_ID = "20261209T024502Z-11aa0b"
const FAILED_ID = "20261208T221500Z-77bd3e"
const LOST_ID = "20261208T190002Z-3c7d10"

function indexHtml(): string {
  return readFileSync(path.join(webDir, "index.html"), "utf8")
}

function job(id: string, state: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    state,
    task: `任务 ${id}`,
    startedAt: "2026-12-09T03:02:31Z",
    elapsedMs: 61_000,
    code: state === "exited" ? 0 : 1,
    output: "",
    ...extra,
  }
}

function recentRoot(): FakeElement {
  const root = element("recent-jobs")
  assert.ok(root !== undefined, "index.html owns the recent-jobs block")
  return root
}

function recentHead(): FakeElement {
  const head = element("recent-jobs-toggle")
  assert.ok(head !== undefined, "the recent-jobs block owns its toggle")
  return head
}

function recentList(): FakeElement {
  const list = element("recent-jobs-list")
  assert.ok(list !== undefined, "the recent-jobs block owns its list")
  return list
}

function rows(): FakeElement[] {
  return recentList().children.filter((child) => typeof child === "object" && child !== null) as FakeElement[]
}

function toggle(): void {
  const handlers = (recentHead().handlers.get("click") ?? []) as Array<(event: unknown) => void>
  assert.ok(handlers.length > 0, "the toggle is a disclosure head")
  for (const handler of handlers) handler({ stopPropagation: () => undefined })
}

function prepare(): void {
  drawer.closeJobDetail()
  resetTimers()
  resetRequests()
  respondWith(() => reply({ job: { id: EXITED_ID, state: "exited" }, log: "", lines: 0 }))
  jobs.applyJobs({ jobs: [] })
}

function render(list: Array<Record<string, unknown>>): void {
  jobs.applyJobs({ jobs: list })
}

function armRow(row: FakeElement): FakeElement {
  const base = row.closest as (selector: string) => FakeElement | null
  row.closest = (selector: string) => (selector === "[data-job-id]" ? row : base(selector))
  return row
}

function jobClickHandlers(): Array<(event: unknown) => void> {
  const found = documentHandlersOf("click").filter((handler) => String(handler).includes('"[data-job-id]"'))
  assert.equal(found.length, 1, "app.js owns exactly one document click delegation reading data-job-id")
  return found as Array<(event: unknown) => void>
}

function fire(target: FakeElement): number {
  let prevented = 0
  for (const handler of jobClickHandlers()) {
    handler({
      target,
      preventDefault: () => {
        prevented += 1
      },
    })
  }
  return prevented
}

test("index.html keeps the recent-jobs block folded by default under the worker list", () => {
  const html = indexHtml()
  const panel = html.slice(html.indexOf('id="worker-panel"'), html.indexOf('data-work-page="changes"'))
  assert.match(panel, /<section class="recent-jobs" id="recent-jobs" hidden aria-label="最近结束">/)
  assert.match(panel, /<button class="recent-jobs-toggle" id="recent-jobs-toggle" type="button" aria-expanded="false">/)
  assert.match(panel, /<ul class="recent-jobs-list" id="recent-jobs-list" hidden><\/ul>/)
  assert.ok(panel.indexOf('id="recent-jobs"') > panel.indexOf('id="worker-error"'), "the block sits under the worker rows")
})

test("the recent-jobs block starts folded", () => {
  prepare()
  render([job(EXITED_ID, "exited")])
  const root = recentRoot()
  assert.equal(root.hidden, false, "a block with an ended job shows up")
  assert.equal(recentHead().getAttribute("aria-expanded"), "false", "the toggle reports the folded state")
  assert.equal(recentList().hidden, true, "the rows stay hidden until the toggle is pressed")
  assert.notEqual(root.getAttribute("data-disclosure-open"), "true", "a folded block is never marked open")
})

test("pressing the toggle reveals one row per ended job, each carrying its job id", () => {
  prepare()
  render([job(EXITED_ID, "exited"), job(FAILED_ID, "failed"), job(LOST_ID, "lost"), job(RUNNING_ID, "running")])
  assert.equal(recentHead().textContent, "最近结束 · 3", "the title counts the ended jobs only")
  toggle()
  assert.equal(recentHead().getAttribute("aria-expanded"), "true")
  assert.equal(recentList().hidden, false)
  const found = rows()
  assert.deepEqual(
    found.map((row) => row.getAttribute("data-job-id")),
    [EXITED_ID, FAILED_ID, LOST_ID],
  )
  for (const row of found) {
    assert.equal(row.dataset.jobId, row.getAttribute("data-job-id"), "the row keeps the id in both places the delegation reads")
    assert.match(String(row.getAttribute("data-job-id")), /^\d{8}T\d{6}Z-[a-z0-9]{6}$/)
  }
  const failed = found[1]
  const cells = failed.children as FakeElement[]
  assert.deepEqual(
    cells.map((cell) => cell.className),
    ["recent-job-id", "recent-job-state", "recent-job-task", "recent-job-time"],
  )
  assert.equal(cells[0]?.tagName, "BUTTON", "the id segment is a real button, reachable by keyboard")
  assert.equal((cells[0] as unknown as { type?: string }).type, "button")
  assert.equal(cells[1].textContent, "failed 1", "the state cell names the failure")
  assert.match(String(cells[2].textContent), /任务/)
  assert.equal(String(cells[3].textContent).length > 0, true, "the row says when the job ended")
})

test("the row time is the start plus the elapsed span the job reported", () => {
  prepare()
  const ended = job(EXITED_ID, "exited")
  render([ended])
  toggle()
  const at = history.endedAtOf(ended) as Date
  assert.equal(at.toISOString(), "2026-12-09T03:03:32.000Z")
  const timeCell = (rows()[0].children as FakeElement[])[3]
  assert.equal(timeCell.title, at.toISOString(), "the row titles the exact end stamp")
})

test("clicking an ended job row opens its drawer, without new click code", () => {
  prepare()
  render([job(FAILED_ID, "failed")])
  toggle()
  const row = armRow(rows()[0])
  const prevented = fire(row)
  assert.equal(prevented, 1, "the app-wide delegation claims the row click")
  assert.equal(drawer.isJobDetailOpen(), true, "the row opens the job drawer")
  assert.ok(
    requests.some((call) => String(call.path).includes(`/api/v1/jobs/${FAILED_ID}`)),
    "the drawer reads the job the row stands for",
  )
})

test("an empty history hides the block instead of leaving a husk", () => {
  prepare()
  render([job(RUNNING_ID, "running")])
  assert.equal(recentRoot().hidden, true, "no ended job means no block")
  assert.equal(recentHead().textContent, "最近结束 · 0")
  assert.deepEqual(rows(), [], "the block carries no rows")
})

test("a running job never shows up among the ended ones", () => {
  prepare()
  render([job(RUNNING_ID, "running"), job(EXITED_ID, "exited")])
  toggle()
  const ids = rows().map((row) => String(row.getAttribute("data-job-id")))
  assert.deepEqual(ids, [EXITED_ID], "the running worker is listed once, above, not here")
  assert.equal(recentHead().textContent, "最近结束 · 1")
})

test("the block lists at most six ended jobs, newest end first", () => {
  prepare()
  const many = []
  for (let index = 0; index < 9; index += 1) {
    many.push(job(`2026120${index}T030231Z-8f2cc9`, "exited", { elapsedMs: index * 60_000 }))
  }
  render(many)
  toggle()
  const found = rows()
  assert.equal(found.length, history.RECENT_JOBS_LIMIT)
  assert.equal(history.RECENT_JOBS_LIMIT, 6)
  assert.equal(found[0].getAttribute("data-job-id"), "20261208T030231Z-8f2cc9", "the latest end comes first")
})

test("jobs.js hands the whole list to the block, so exited jobs reach it", () => {
  assert.match(moduleText("jobs.js"), /import \{ renderRecentJobs \} from "\.\/job-history\.js"/)
  assert.match(moduleText("jobs.js"), /renderRecentJobs\(jobs\)/, "the block reads the full payload, not the running slice")
  assert.doesNotMatch(moduleText("jobs.js"), /renderRecentJobs\(alive\)/)
})
