import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { element, flatText, loadApp, reply, requests, resetRequests, respondWith, type FakeElement } from "./app-module.ts"
import { moduleText } from "./app-source.ts"

const app = await loadApp()
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const read = (name: string): string => readFileSync(path.join(repoRoot, "src/web/public", name), "utf8")
const html = read("index.html")
const css = read("styles.css")
const workCss = read("work.css")
const storeUrl = new URL("../../src/web/public/store.js", import.meta.url).href
const store = (await import(storeUrl)) as Record<string, any>
const workers = (await import(new URL("../../src/web/public/workers.js", import.meta.url).href)) as Record<string, any>
const jobs = (await import(new URL("../../src/web/public/jobs.js", import.meta.url).href)) as Record<string, any>
const proposalDrawer = (await import(new URL("../../src/web/public/proposal-detail.js", import.meta.url).href)) as Record<string, any>
const settings = (await import(new URL("../../src/web/public/settings.js", import.meta.url).href)) as Record<string, any>

const state = store.state as Record<string, any>

function node(id: string): FakeElement {
  const found = element(id)
  assert.ok(found !== undefined, `index.html has no #${id}`)
  return found as FakeElement
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function retries(id: string): FakeElement[] {
  return node(id).querySelectorAll(".ui-retry") as FakeElement[]
}

function click(nodeToClick: FakeElement): void {
  for (const handler of nodeToClick.handlers.get("click") ?? []) handler({ target: nodeToClick, stopPropagation: () => undefined })
}

function resetWorkers(): void {
  state.workersLoaded = false
  state.jobsError = false
  state.workerJobs = []
  node("worker-list").replaceChildren()
}

test("the worker panel paints skeleton rows while the first jobs read is in flight", () => {
  resetWorkers()
  workers.renderWorkers([])
  assert.ok((node("worker-list").querySelectorAll(".skeleton-line") as FakeElement[]).length > 0, "a first read in flight is a wait, not an empty panel")
  assert.deepEqual(
    (node("worker-list").querySelectorAll(".skeleton-label") as FakeElement[]).map((label) => label.textContent),
    ["正在读 worker"],
  )
  assert.equal(node("worker-empty").hidden, true, "loading is not the empty state")
  assert.equal(node("worker-error").hidden, true)
})

test("the worker empty line only stands when a loaded list is empty, and a fault drops the skeleton", () => {
  resetWorkers()
  state.workersLoaded = true
  workers.renderWorkers([])
  assert.equal(node("worker-empty").hidden, false, "a loaded empty list says so")
  resetWorkers()
  state.jobsError = true
  workers.renderWorkers([])
  assert.deepEqual(node("worker-list").querySelectorAll(".skeleton-line"), [], "a fault is not a wait")
  assert.equal(node("worker-empty").hidden, true)
  assert.equal(node("worker-error").hidden, false)
  state.jobsError = false
  state.workersLoaded = true
  node("worker-list").replaceChildren()
})

test("the recent jobs head carries a chevron mark that turns with the disclosure state", () => {
  resetRequests()
  respondWith(null)
  jobs.applyJobs({
    jobs: [
      { id: "20261209T030231Z-8f2cc9", state: "exited", task: "收尾", startedAt: "2026-12-09T03:02:31Z", elapsedMs: 1000, code: 0, output: "" },
    ],
  })
  const head = node("recent-jobs-toggle")
  assert.equal((head.querySelectorAll(".disclosure-mark") as FakeElement[]).length, 1, "the folded head shows its chevron")
  assert.match(flatText(head), /最近结束 · 1/)
  assert.match(workCss, /\.recent-jobs-toggle\[aria-expanded="true"\] \.disclosure-mark|\.recent-jobs\[data-disclosure-open="true"\] \.disclosure-mark/, "the mark turns when the fold opens")
  assert.match(workCss, /\.recent-jobs\[data-disclosure-open="true"\] \.disclosure-mark[^}]*rotate\(180deg\)|\.recent-jobs-toggle\[aria-expanded="true"\] \.disclosure-mark[^}]*rotate\(180deg\)/)
})

test("the memory page of the work column holds the search form and the list, and opening it loads both", () => {
  const pageStart = html.indexOf('data-work-page="memory"')
  const pageEnd = html.indexOf('data-work-page="observe"', pageStart)
  const page = html.slice(pageStart, pageEnd)
  assert.match(page, /id="drawer-search"/, "the search form stands in the panel the sidebar opens")
  assert.match(page, /id="drawer-query"/, "the search input stands in that panel")
  assert.match(page, /id="memory-list"/, "the list stands in that panel")
  assert.match(page, /id="memory-empty"/)
  assert.match(page, /id="memory-error"/)
  const workJs = moduleText("work.js")
  const open = workJs.slice(workJs.indexOf("export function openWork("), workJs.indexOf("export function closeWork("))
  assert.match(open, /name === "memory"/, "the memory page is a page the column opens on purpose")
  assert.match(open, /refreshMemories\(\)/, "opening the page asks for the list through the one loader")
  assert.match(open, /refreshMemoryProposals\(\)/, "opening the page asks for its proposals through the one loader")
  assert.match(open, /renderMemories\(\)/, "opening the page paints the wait before the reply lands")
})

test("opening the memory page paints the skeleton before the first reply lands", async () => {
  state.memories = []
  state.memoriesLoaded = false
  state.memoriesError = ""
  resetRequests()
  respondWith(() => reply({ memories: [{ id: "m1", text: "面板里的一条", kind: "fact", createdAt: "", importance: 0.5, state: "raw", pinned: false }], count: 1 }))
  const pending = app.refreshMemories() as Promise<unknown>
  app.renderMemories()
  assert.ok((node("memory-list").querySelectorAll(".skeleton-line") as FakeElement[]).length > 0, "the wait is a skeleton, not a blank panel")
  await pending
  assert.ok((node("memory-list").querySelectorAll(".memory-item") as FakeElement[]).length === 1, "the reply replaces the skeleton with the row")
})

test("the proposal card dots carry their label on an img role and a missing diffstat renders no placeholder row", () => {
  const appJs = moduleText("app.js")
  const card = appJs.slice(appJs.indexOf("function proposalItemEl(proposal) {"), appJs.indexOf("function renderProposals"))
  assert.match(card, /dots\.setAttribute\("role", "img"\)/, "the container a screen reader can land on carries the label")
  assert.match(card, /dots\.setAttribute\("aria-label", labels\.join\(" · "\)\)/, "the spoken summary stays on the container")
  assert.equal(card.includes("没有 diffstat"), false, "no diffstat means no placeholder sentence stands in for one")
  assert.match(card, /if \(proposal\.diffstat\)/, "the diffstat row only exists when there is a diffstat")
})

test("the proposal task summary clamps to three lines in the stylesheet", () => {
  const rule = /\.proposal-task \{([^}]*)\}/.exec(css)?.[1] ?? ""
  assert.match(rule, /-webkit-line-clamp:\s*3/, "the card task summary stops at three lines")
  assert.match(rule, /line-clamp:\s*3/)
  assert.match(rule, /display:\s*-webkit-box/)
})

function resetProposalDrawer(): void {
  app.closeProposalDetail()
  state.proposalDetail = null
  state.proposalDetailError = ""
  state.proposalDetailId = ""
  state.proposalView = "detail"
  state.timeline = null
  state.timelineBusy = false
  state.timelineError = ""
  state.rollbackNote = ""
  state.rollbackArmed = ""
  resetRequests()
}

test("a failed proposal detail read carries a retry that reloads the detail and clears the line", async () => {
  resetProposalDrawer()
  let calls = 0
  respondWith(() => {
    calls += 1
    if (calls === 1) return reply({ error: "后端没接上" }, 500)
    return reply({ proposal: { id: "p-retry", task: "重试后读到的任务", branch: "deck", base: "main", status: "open", tests: {} }, diff: "diff\n" })
  })
  app.openProposalDetail("p-retry")
  await settle()
  const host = node("proposal-body")
  const retry = (host.querySelectorAll(".ui-retry") as FakeElement[])[0]
  assert.ok(retry !== undefined, "the failure line carries a way back")
  assert.match(flatText(host), /拉不到提案/)
  click(retry)
  await settle()
  assert.match(flatText(host), /重试后读到的任务/)
  assert.deepEqual(host.querySelectorAll(".ui-retry"), [], "a good read takes the retry line away")
})

test("a failed timeline read carries a retry that reloads the timeline and clears the line", async () => {
  resetProposalDrawer()
  let calls = 0
  respondWith((call: { path: string }) => {
    if (!String(call.path).includes("/timeline")) return reply({})
    calls += 1
    if (calls === 1) return reply({ error: "后端没接上" }, 500)
    return reply({ head: "aaaaaaaaaaaa", knownGood: "bbbbbbbbbbbb", knownGoodPrev: "cccccccccccc", entries: [{ sha: "dddddddddddd", subject: "重试后的检查点", checkpoint: true, at: "2026-12-08T10:00:00Z" }] })
  })
  proposalDrawer.openTimelineDetail()
  await settle()
  const host = node("proposal-timeline")
  const retry = (host.querySelectorAll(".ui-retry") as FakeElement[])[0]
  assert.ok(retry !== undefined, "the timeline failure line carries a way back")
  click(retry)
  await settle()
  assert.match(flatText(host), /重试后的检查点/)
  assert.deepEqual(host.querySelectorAll(".ui-retry"), [])
})

test("a failed memory proposals read carries a retry that reloads the area and clears the line", async () => {
  app.__resetMemoryDrawerForTests()
  let calls = 0
  resetRequests()
  respondWith(() => {
    calls += 1
    if (calls === 1) return reply({ error: "后端没接上" }, 500)
    return reply({ proposals: [], pending: 0 })
  })
  await app.refreshMemoryProposals()
  const host = node("memory-proposals")
  const retry = (host.querySelectorAll(".ui-retry") as FakeElement[])[0]
  assert.ok(retry !== undefined, "the proposals failure line carries a way back")
  assert.match(flatText(host), /拉不到提案/)
  click(retry)
  await settle()
  assert.deepEqual(host.querySelectorAll(".ui-retry"), [], "a good read takes the line away")
  assert.equal(host.hidden, true)
})

test("a failed settings read carries a retry that asks again", async () => {
  state.settings = []
  state.settingsLoaded = false
  state.settingsError = "设置拉不到：boom"
  settings.renderSettings()
  const retry = retries("settings-error")[0]
  assert.ok(retry !== undefined, "the settings failure line carries a way back")
  resetRequests()
  respondWith(() => reply({ settings: [], clamped: [] }))
  click(retry)
  await settle()
  assert.ok(requests.some((call) => String(call.path).includes("/api/v1/settings")), "the retry asks the settings API again")
  assert.equal(state.settingsError, "")
})
