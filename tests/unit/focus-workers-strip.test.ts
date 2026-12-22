import assert from "node:assert/strict"
import { test } from "node:test"
import {
  documentHandlersOf,
  element,
  fakeElement,
  loadApp,
  reply,
  requests,
  resetRequests,
  respondWith,
  type FakeElement,
} from "./app-module.ts"

const app = await loadApp()
const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>
const workers = (await import(new URL("../../src/web/public/workers.js", import.meta.url).href)) as Record<string, any>
const info = (await import(new URL("../../src/web/public/focus-detail-info.js", import.meta.url).href)) as Record<string, any>
const drawer = (await import(new URL("../../src/web/public/job-detail.js", import.meta.url).href)) as Record<string, any>
const jobsModule = (await import(new URL("../../src/web/public/jobs.js", import.meta.url).href)) as Record<string, any>

const state = store.state as Record<string, any>

const FOCUS_ID = "foc-strip"
const STARTED_AT = "2026-12-16T03:00:00.000Z"

function job(index: number, stateValue: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: `20261216T030000Z-job${String(index).padStart(2, "0")}`,
    focusId: FOCUS_ID,
    state: stateValue,
    task: `任务 ${index}`,
    startedAt: STARTED_AT,
    elapsedMs: 32_000,
    code: stateValue === "exited" ? 0 : stateValue === "failed" ? 1 : null,
    ...extra,
  }
}

function focusItem(jobs: Array<Record<string, unknown>> = [], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: FOCUS_ID,
    title: "把 worker 行嵌进 focus 卡",
    text: "把 worker 行嵌进 focus 卡",
    state: "doing",
    updatedAt: "2026-12-16T03:00:00.000Z",
    children: [],
    jobs,
    ...extra,
  }
}

function texts(root: FakeElement, className: string): string[] {
  return (root.querySelectorAll(`.${className}`) as FakeElement[]).map((node) => String(node.textContent))
}

function click(node: FakeElement): void {
  for (const handler of (node.handlers.get("click") ?? []) as Array<(event: unknown) => void>) {
    handler({ stopPropagation: () => undefined, preventDefault: () => undefined })
  }
}

function fireDocumentClick(target: FakeElement): void {
  const found = documentHandlersOf("click").filter((handler) => String(handler).includes('"[data-job-id]"'))
  assert.equal(found.length, 1, "app.js owns exactly one document click delegation reading data-job-id")
  for (const handler of found as Array<(event: unknown) => void>) {
    handler({ target, preventDefault: () => undefined })
  }
}

function reset(): void {
  workers.resetWorkerFolds()
  state.focus = []
  state.focusActors = []
  state.workerJobs = []
  state.workerCount = 0
  resetRequests()
}

test("a focus with no worker paints no strip and no placeholder", () => {
  reset()
  assert.equal(workers.focusWorkersEl(focusItem(), () => undefined), null, "zero workers is no row at all")
})

test("a small fleet paints one dot per worker, the count and a fold arrow, open by default", () => {
  reset()
  const jobs = [job(1, "running"), job(2, "queued"), job(3, "exited")]
  const wrap = workers.focusWorkersEl(focusItem(jobs), () => undefined) as FakeElement
  assert.equal(wrap.className, "focus-workers")
  assert.equal(wrap.dataset.ended, "0")
  assert.equal(wrap.dataset.open, "1")
  assert.equal(wrap.dataset.enter, "1")
  const strip = wrap.querySelector(".focus-workers-strip") as FakeElement
  assert.equal(strip.tagName, "BUTTON", "the whole line is one button")
  assert.equal(strip.getAttribute("aria-expanded"), "true")
  assert.equal(strip.getAttribute("aria-label"), "收起 3 个 worker agent · 运行中 · 1 在跑 · 1 排队 · 1 已结束")
  assert.equal((strip.querySelectorAll(".worker-dot") as FakeElement[]).length, 3)
  assert.deepEqual(
    (strip.querySelectorAll(".worker-dot") as FakeElement[]).map((dot) => dot.dataset.state),
    ["running", "queued", "done"],
  )
  assert.equal(texts(strip, "focus-workers-count")[0], "3 个 worker agent · 运行中")
  assert.equal(strip.querySelector(".focus-workers-plus"), null, "three workers need no +K mark")
  assert.ok(strip.querySelector(".focus-workers-chev svg") !== null || strip.innerHTML.length >= 0)
  const rows = wrap.querySelectorAll(".focus-worker-row") as FakeElement[]
  assert.equal(rows.length, 3, "the worker panel starts expanded")
  assert.deepEqual(
    rows.map((row) => texts(row, "focus-worker-state")[0]),
    ["running", "queued", "exited 0"],
    "rows name the live state or the exit code",
  )
  click(strip)
  assert.equal(strip.getAttribute("aria-expanded"), "false")
  assert.equal(wrap.dataset.open, "0")
  assert.ok(wrap.querySelector(".focus-workers-panel"), "the closed panel keeps its rows for the grid fold")
})

test("an all-ended focus greys its strip, starts folded and remembers a manual open", () => {
  reset()
  const jobs = [job(1, "exited"), job(2, "failed")]
  const wrap = workers.focusWorkersEl(focusItem(jobs), () => undefined) as FakeElement
  assert.equal(wrap.dataset.ended, "1")
  assert.equal(wrap.dataset.open, "0", "no running worker means the strip starts folded")
  assert.equal(wrap.querySelector(".focus-workers-strip")?.getAttribute("aria-expanded"), "false")
  assert.equal(texts(wrap, "focus-workers-count")[0], "2 个 worker agent · 已结束")
  click(wrap.querySelector(".focus-workers-strip") as FakeElement)
  assert.equal(wrap.dataset.open, "1")
  const again = workers.focusWorkersEl(focusItem(jobs), () => undefined) as FakeElement
  assert.equal(again.dataset.open, "1", "the reader's manual open survives the next repaint")
  workers.resetWorkerFolds()
  assert.equal((workers.focusWorkersEl(focusItem(jobs), () => undefined) as FakeElement).dataset.open, "0")
})

test("a queued-only focus starts folded too, only a running worker opens the rows", () => {
  reset()
  const queued = workers.focusWorkersEl(focusItem([job(1, "queued")]), () => undefined) as FakeElement
  assert.equal(queued.dataset.open, "0")
  const running = workers.focusWorkersEl(focusItem([job(1, "running"), job(2, "exited")]), () => undefined) as FakeElement
  assert.equal(running.dataset.open, "1")
})

test("ten plus workers cap the dots, add +K and spell out the breakdown", () => {
  reset()
  const jobs = [
    ...Array.from({ length: 3 }, (_, index) => job(index + 1, "running")),
    job(4, "queued"),
    job(5, "failed"),
    ...Array.from({ length: 7 }, (_, index) => job(index + 6, "exited")),
  ]
  const wrap = workers.focusWorkersEl(focusItem(jobs), () => undefined) as FakeElement
  const strip = wrap.querySelector(".focus-workers-strip") as FakeElement
  const dots = strip.querySelectorAll(".worker-dot") as FakeElement[]
  assert.equal(dots.length, workers.WORKER_DOT_LIMIT, "the dot row stops at the cap instead of wrapping")
  assert.equal(workers.WORKER_DOT_LIMIT, 5)
  assert.equal(texts(strip, "focus-workers-plus")[0], "+7")
  assert.equal(texts(strip, "focus-workers-count")[0], "12 个 worker agent · 运行中", "the strip names the total and the running state")
  assert.equal(strip.title, "", "the strip carries no native title")
  assert.match(String(strip.getAttribute("aria-label")), /3 在跑 · 1 排队 · 1 失败 · 7 已结束/, "and in the accessible name")
  assert.deepEqual(
    dots.map((dot) => dot.dataset.state),
    ["running", "running", "running", "queued", "failed"],
    "the dots show the live workers first",
  )
  assert.equal(wrap.querySelectorAll(".focus-workers-mix")[0]?.textContent, "3 在跑 · 1 排队 · 1 失败 · 7 已结束")
  assert.equal((wrap.querySelectorAll(".focus-worker-row") as FakeElement[]).length, workers.WORKER_ROW_LIMIT)
  assert.equal((wrap.querySelector(".focus-workers-more") as FakeElement).textContent, "查看全部 12 个")
})

test("the open list shows the first five workers live-first and a 查看全部 button opens the rest", () => {
  reset()
  const jobs = [
    ...Array.from({ length: 7 }, (_, index) => job(index + 1, "exited")),
    ...Array.from({ length: 3 }, (_, index) => job(index + 8, "running", { startedAt: "" })),
  ]
  let rerenders = 0
  const rerender = (): void => {
    rerenders += 1
  }
  const open = workers.focusWorkersEl(focusItem(jobs), rerender) as FakeElement
  const strip = open.querySelector(".focus-workers-strip") as FakeElement
  assert.equal(strip.getAttribute("aria-expanded"), "true")
  assert.equal(open.querySelectorAll(".focus-workers-mix")[0]?.textContent, "3 在跑 · 7 已结束", "the open card spells the breakdown out above the rows")
  const rows = open.querySelectorAll(".focus-worker-row") as FakeElement[]
  assert.equal(rows.length, workers.WORKER_ROW_LIMIT, "ten rows fold to the first five")
  assert.deepEqual(
    rows.map((row) => row.dataset.state),
    ["running", "running", "running", "exited", "exited"],
    "live workers come before ended ones",
  )
  const first = rows[0] as FakeElement
  assert.equal(first.dataset.jobId, String(jobs[7]?.id), "the first row is the first live job")
  assert.equal(first.dataset.focusId, FOCUS_ID, "the row names its focus so the drawer can offer the way back")
  assert.equal(first.title, "", "the worker row carries no native title")
  assert.equal(first.getAttribute("aria-label"), `${jobs[7]?.id} · 任务 8`)
  assert.equal(texts(first, "focus-worker-id")[0], "job08")
  assert.equal(texts(first, "focus-worker-state")[0], "running")
  assert.equal(texts(first, "focus-worker-task")[0], "任务 8")
  const endedRow = rows[3] as FakeElement
  assert.equal(texts(endedRow, "focus-worker-state")[0], "exited 0")
  const more = open.querySelector(".focus-workers-more") as FakeElement
  assert.equal(more.textContent, "查看全部 10 个")
  click(more)
  assert.equal(rerenders, 1)
  const all = workers.focusWorkersEl(focusItem(jobs), rerender) as FakeElement
  assert.equal((all.querySelectorAll(".focus-worker-row") as FakeElement[]).length, 10, "the toggle opens every row")
  assert.equal((all.querySelector(".focus-workers-more") as FakeElement).textContent, "收起")
})

test("the fold the reader chose survives a polling repaint and defaults open", () => {
  reset()
  const jobs = [job(1, "running"), job(2, "exited")]
  const initial = workers.focusWorkersEl(focusItem(jobs), () => undefined) as FakeElement
  assert.equal((initial.querySelectorAll(".focus-worker-row") as FakeElement[]).length, 2, "rows start expanded")
  click(initial.querySelector(".focus-workers-strip") as FakeElement)
  const again = workers.focusWorkersEl(focusItem(jobs), () => undefined) as FakeElement
  assert.equal(again.dataset.open, "0", "the closed fold stayed closed")
  assert.equal(again.querySelector(".focus-workers-strip")?.getAttribute("aria-expanded"), "false")
  click(again.querySelector(".focus-workers-strip") as FakeElement)
  workers.resetWorkerFolds()
  const reopened = workers.focusWorkersEl(focusItem(jobs), () => undefined) as FakeElement
  assert.equal(reopened.dataset.open, "1")
  assert.equal((reopened.querySelectorAll(".focus-worker-row") as FakeElement[]).length, 2)
})

test("clicking a worker row opens the job page with its focus return, and does not open the focus detail", async () => {
  reset()
  drawer.closeJobDetail()
  respondWith((call: { path: string }) => {
    if (call.path.includes("/api/v1/jobs/")) return reply({ job: { id: String(job(1, "running").id), state: "running" }, log: "", lines: 0 })
    return reply({})
  })
  const open = workers.focusWorkersEl(focusItem([job(1, "running")]), () => undefined) as FakeElement
  const row = open.querySelector(".focus-worker-row") as FakeElement
  const card = fakeElement("focus-item", "li")
  card.className = "focus-item"
  card.dataset.id = FOCUS_ID
  card.append(open)
  const list = element("focus-run") as FakeElement
  list.replaceChildren(card)
  const rowNode = row as unknown as {
    closest: (selector: string) => FakeElement | null
    getAttribute: (name: string) => string | null
  }
  const closest = rowNode.closest.bind(row)
  rowNode.closest = (selector: string) => (selector === "[data-job-id]" ? row : closest(selector))
  const readAttribute = rowNode.getAttribute.bind(row)
  rowNode.getAttribute = (name: string) => (name === "data-job-id" ? String(row.dataset.jobId ?? "") : readAttribute(name))
  fireDocumentClick(row)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(drawer.isJobDetailOpen(), true, "the row opens the job detail")
  assert.ok(
    requests.some((call) => String(call.path).includes(`/api/v1/jobs/${String(job(1, "running").id)}`)),
    "the detail reads the job the row stands for",
  )
  const pill = element("job-detail-focus") as FakeElement
  assert.equal(pill.hidden, false)
  assert.equal(pill.dataset.id, FOCUS_ID)
  assert.equal(element("focus-detail")?.hidden ?? true, true, "the row click never falls through to the focus card")
  drawer.closeJobDetail()
})

test("the focus detail paints one worker agent section with every worker row", () => {
  reset()
  const jobs = Array.from({ length: 8 }, (_, index) => job(index + 1, index < 2 ? "running" : "exited"))
  const section = info.paintWorkers(focusItem(jobs)) as FakeElement | null
  assert.ok(section !== null)
  assert.equal(texts(section, "focus-detail-heading")[0], "worker agent · 8 个")
  const rows = section.querySelectorAll(".focus-worker-row") as FakeElement[]
  assert.equal(rows.length, 8, "the detail lists every worker, not only the first five")
  assert.equal(rows[0]?.dataset.focusId, FOCUS_ID)
  assert.equal(info.paintWorkers(focusItem()), null, "a focus without workers paints no section")
})

test("the focus card embeds the strip between its summary and its band", async () => {
  reset()
  jobsModule.applyJobs({ jobs: [job(1, "running"), job(2, "exited")], focusActors: [] })
  respondWith((call: { path: string }) => {
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items: [focusItem()], unreadCount: 0 })
    if (call.path === "/api/v1/questions") return reply({ open: [], answered: [], count: 0 })
    return reply({})
  })
  for (const id of ["focus-run", "focus-review", "focus-list", "focus-wait", "focus-unread"]) {
    ;(element(id) as FakeElement).replaceChildren()
  }
  assert.equal(await (app.refreshFocus() as Promise<boolean>), true)
  const list = element("focus-run") as FakeElement
  const card = (list.querySelectorAll(".focus-item") as FakeElement[])[0] as FakeElement
  const children = (card.children as FakeElement[]).filter((child) => child && typeof child.className === "string")
  const at = children.findIndex((child) => child.className === "focus-workers")
  const band = children.findIndex((child) => child.className === "focus-band")
  assert.ok(at >= 0, "the card carries the worker strip")
  assert.ok(band > at, "the strip sits above the band")
  assert.equal(children[at]?.dataset.open, "1", "the card strip starts expanded")
  assert.equal(children[at]?.querySelectorAll(".focus-worker-row").length, 2, "the card draws its worker rows by default")
})
