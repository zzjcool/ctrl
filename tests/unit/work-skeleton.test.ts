import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { element, ensureElement, fakeElement, loadApp, reply, resetTimers, respondWith } from "./app-module.ts"
import type { FakeElement } from "./app-module.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const read = (file: string): string => readFileSync(path.join(repoRoot, file), "utf8")
const html = read("src/web/public/index.html")
const workCss = read("src/web/public/work.css")
const skeletonCss = read("src/web/public/skeleton.css")

const app = await loadApp()

const moduleOf = (name: string): Promise<Record<string, any>> =>
  import(new URL(`../../src/web/public/${name}`, import.meta.url).href) as Promise<Record<string, any>>

const work = await moduleOf("work.js")
const pageSkeleton = await moduleOf("page-skeleton.js")
const skeleton = await moduleOf("skeleton.js")

function node(id: string): FakeElement {
  const found = element(id)
  assert.ok(found, `index.html lost #${id}`)
  return found as unknown as FakeElement
}

function all(root: FakeElement, selector: string): FakeElement[] {
  return root.querySelectorAll(selector) as FakeElement[]
}

function descendants(root: FakeElement, match: (item: FakeElement) => boolean): FakeElement[] {
  const found: FakeElement[] = []
  for (const child of root.children) {
    if (!child || typeof child !== "object") continue
    const item = child as FakeElement
    if (match(item)) found.push(item)
    found.push(...descendants(item, match))
  }
  return found
}

function texts(root: FakeElement, selector: string): string[] {
  return all(root, selector).map((item) => String(item.textContent))
}

test("index keeps one real work column and no route overlay skeleton", () => {
  assert.doesNotMatch(html, /id="work-skeleton"/, "the overlay skeleton is gone")
  assert.doesNotMatch(html, /class="work-skeleton"/, "no page-shaped template sits over the work column")
  assert.doesNotMatch(html, /正在展开/, "the old overlay label is gone")
  assert.doesNotMatch(workCss, /\.work-skeleton/, "work.css no longer frames a skeleton layer")
  assert.doesNotMatch(skeletonCss, /\.work-skeleton/, "skeleton.css no longer styles an overlay")
  assert.doesNotMatch(skeletonCss, /\.ws-/, "the old work-skeleton shapes are gone")
  assert.doesNotMatch(skeletonCss, /gradient/i)
  assert.ok(skeletonCss.includes(".is-skeleton"), "skeleton.css carries the shared state hook")
  assert.ok(skeletonCss.includes(".skeleton-line.sk-40"), "skeleton.css carries shared line widths")
  assert.ok(skeletonCss.includes(".ui-stat.is-skeleton"), "shared stat cards reuse the real ui component")
  assert.ok(skeletonCss.includes(".observe-chart-skeleton-ring"), "the ring shape keeps its shared skeleton rule")
  assert.doesNotMatch(skeletonCss, /border-radius:\s*50%/, "the ring uses the radius scale")
})

test("shared skeleton factories reuse the real component classes", () => {
  const card = skeleton.skelStatCard({ inline: true })
  assert.equal(card.classList.contains("ui-stat"), true)
  assert.equal(card.classList.contains("is-inline"), true)
  assert.equal(card.classList.contains("is-skeleton"), true)
  assert.equal(all(card, ".ui-stat-label").length, 1)
  assert.equal(all(card, ".ui-stat-value").length, 1)
  assert.equal(all(card, ".ui-stat-note").length, 0)

  const row = skeleton.skelDataRow({ labelSize: "long" })
  assert.equal(row.classList.contains("ui-row"), true)
  assert.equal(row.classList.contains("is-skeleton"), true)
  assert.equal(all(row, ".ui-track").length, 1)
  assert.equal(all(row, ".ui-fill").length, 1)
  assert.equal(all(row, ".ui-row-label")[0].dataset.size, "long")

  const line = skeleton.skelChart({ size: "flat", shape: "line" })
  assert.equal(line.dataset.size, "flat")
  assert.equal(line.dataset.shape, "line")
  assert.equal(all(line, ".observe-chart-plot")[0].classList.contains("is-skeleton"), true)
  assert.equal(all(line, ".host-chart-skeleton").length, 1)
  assert.equal(all(line, ".skeleton-line").length, 4)

  const ring = skeleton.skelChart({ size: "tall", shape: "doughnut" })
  assert.equal(ring.dataset.shape, "doughnut")
  assert.equal(all(ring, ".observe-chart-skeleton-ring").length, 1)
  assert.equal(all(ring, ".skeleton-line").length, 1)

  const grid = skeleton.skelTileGrid(11)
  assert.equal(grid.classList.contains("ui-tiles"), true)
  assert.equal(all(grid, ".ui-tile").length, 11)
  assert.equal(all(grid, ".is-skeleton").length, 11)
})

test("loading marks keep one readable label and one aria-busy owner", () => {
  const host = fakeElement("mark-test")
  skeleton.markLoading(host, "正在等待")
  skeleton.markLoading(host, "正在等待")
  assert.equal(host.getAttribute("aria-busy"), "true")
  assert.equal(host.dataset.loading, "true")
  assert.deepEqual(texts(host, ".skeleton-label"), ["正在等待"])
  skeleton.clearLoading(host)
  assert.equal(host.getAttribute("aria-busy"), null)
  assert.equal(host.dataset.loading, undefined)
  assert.equal(all(host, ".skeleton-label").length, 0)
})

test("settings preloading paints real group and row classes with one label", () => {
  assert.equal(pageSkeleton.renderPageSkeleton("settings"), true)
  const body = node("settings-body")
  const tools = node("settings-tools")
  assert.deepEqual(texts(body, ".skeleton-label"), ["正在读取设置"])
  assert.equal(body.getAttribute("aria-busy"), "true")
  assert.equal(all(body, ".settings-group").length, 6)
  assert.equal(all(body, ".settings-group-head").length, 6)
  assert.equal(all(body, ".settings-group-body").length, 6)
  assert.equal(all(body, ".setting-row").length, 44)
  assert.equal(all(body, ".setting-label-line").length, 44)
  assert.equal(all(body, ".setting-meta").length, 44)
  assert.equal(all(body, ".setting-control").length, 44)
  assert.equal(all(body, ".setting-input").length, 44)
  assert.equal(all(body, ".setting-input").every((input) => input.classList.contains("is-skeleton")), true)
  assert.equal(all(body, ".setting-desc").length, 0)
  assert.equal(all(body, ".setting-main").length, 0)
  assert.equal(all(tools, ".settings-advanced").length, 1)
  assert.equal(all(tools, ".settings-advanced")[0].classList.contains("is-skeleton"), true)
  pageSkeleton.clearSkeletonLoading("settings")
  assert.equal(body.getAttribute("aria-busy"), null)
  assert.equal(all(body, ".skeleton-label").length, 0)
})

test("roles and capabilities preloading paints real card shapes", () => {
  assert.equal(pageSkeleton.renderPageSkeleton("roles"), true)
  const rolesPanel = node("roles-panel")
  const roleCards = all(node("roles-list"), ".role-card")
  assert.equal(roleCards.length, 3)
  assert.equal(roleCards.every((card) => card.classList.contains("is-skeleton")), true)
  assert.equal(all(node("roles-list"), ".role-card-top").length, 3)
  assert.equal(all(node("roles-list"), ".role-desc").length, 3)
  assert.equal(all(node("roles-list"), ".role-prompt").length, 3)
  assert.equal(all(node("roles-list"), ".role-chip").length, 9)
  assert.deepEqual(texts(rolesPanel, ".skeleton-label"), ["正在读取角色"])
  assert.equal(rolesPanel.getAttribute("aria-busy"), "true")
  assert.equal(node("roles-empty").hidden, true)
  pageSkeleton.clearSkeletonLoading("roles")

  assert.equal(pageSkeleton.renderPageSkeleton("capabilities"), true)
  const capPanel = node("capabilities-panel")
  const capCards = all(node("capabilities-list"), ".cap-card")
  assert.equal(capCards.length, 3)
  assert.equal(capCards.every((card) => card.classList.contains("is-skeleton")), true)
  assert.equal(all(node("capabilities-list"), ".cap-card-top").length, 3)
  assert.equal(all(node("capabilities-list"), ".cap-dot").length, 3)
  assert.equal(all(node("capabilities-list"), ".cap-desc").length, 3)
  assert.equal(all(node("capabilities-list"), ".cap-meta").length, 3)
  assert.deepEqual(texts(capPanel, ".skeleton-label"), ["正在读取能力"])
  assert.equal(capPanel.getAttribute("aria-busy"), "true")
  pageSkeleton.clearSkeletonLoading("capabilities")
})

test("memory preloading paints the list and recent writes with working cards", () => {
  assert.equal(pageSkeleton.renderPageSkeleton("memory"), true)
  const panel = node("memory-panel")
  const list = node("memory-list")
  const writes = node("memory-writes")
  assert.equal(all(list, ".memory-skeleton").length, 4)
  assert.equal(all(list, ".memory-item").length, 4)
  assert.equal(all(list, ".memory-head").length, 4)
  assert.equal(all(list, ".memory-text").length > 4, true)
  assert.equal(all(writes, ".memory-write-skeleton").length, 3)
  assert.equal(writes.hidden, false)
  assert.deepEqual(texts(panel, ".skeleton-label"), ["正在读记忆"])
  assert.equal(panel.getAttribute("aria-busy"), "true")
  assert.equal(all(list, ".skeleton-label").length, 0)
  assert.equal(node("memory-empty").hidden, true)
  pageSkeleton.clearSkeletonLoading("memory")
})

test("observe preloading paints every real module block without duplicate labels", () => {
  node("observe-range").replaceChildren()
  node("observe-refresh").replaceChildren()
  assert.equal(pageSkeleton.renderPageSkeleton("observe"), true)
  const panel = node("observe-panel")
  assert.equal(panel.getAttribute("aria-busy"), "true")
  assert.deepEqual(texts(panel, ".skeleton-label"), ["正在读观测数据"])
  assert.equal(all(node("observe-range"), ".observe-skeleton-pill").length, 6)
  assert.equal(all(node("observe-refresh"), ".observe-skeleton-pill").length, 4)

  const hostMetrics = all(node("observe-host-machine"), ".observe-metric")
  assert.equal(hostMetrics.length, 3)
  for (const metric of hostMetrics) {
    assert.equal(metric.dataset.loading, "true")
    assert.equal(all(metric, ".observe-metric-head").length, 1)
    assert.equal(all(metric, ".observe-chart").length, 1)
    const plot = all(metric, ".observe-chart-plot")[0]
    assert.equal(plot.classList.contains("is-skeleton"), true)
    assert.equal(all(metric, ".host-chart-skeleton").length, 1)
    assert.equal(all(metric, ".skeleton-line").length > 0, true)
  }
  assert.deepEqual(
    hostMetrics.map((metric) => descendants(metric, (item) => item.dataset && item.dataset.part === "label").map((item) => item.textContent)),
    [["CPU"], ["内存"], ["网络"]],
  )
  const todayCards = all(node("observe-host-today"), ".ui-stat")
  assert.equal(todayCards.length, 4)
  assert.equal(todayCards.every((card) => card.classList.contains("is-skeleton")), true)
  assert.equal(node("observe-host-today").dataset.columns, "2")

  assert.equal(all(node("observe-checks"), ".observe-check").length, 4)
  assert.equal(all(node("observe-checks"), ".observe-check").every((row) => row.classList.contains("is-skeleton")), true)
  assert.equal(all(node("observe-tokens"), ".ui-stat").length, 2)
  assert.equal(all(node("observe-cost"), ".ui-stat").length, 3)
  assert.equal(all(node("observe-hit"), ".ui-row").length, 1)
  assert.equal(all(node("observe-hit"), ".ui-fold").length, 1)
  assert.equal(all(node("observe-trend"), ".observe-trend-table").length, 1)
  assert.equal(all(node("observe-trend"), ".observe-trend-row").length, 2)
  assert.equal(all(node("observe-chart"), ".observe-chart").length, 1)
  assert.equal(all(node("observe-chart"), ".observe-chart-bar").length, 7)
  assert.equal(all(node("observe-kinds"), ".observe-chart-bar").length, 5)
  assert.equal(all(node("observe-cost-chart"), ".observe-cost-chart").length, 1)
  assert.equal(all(node("observe-cost-chart"), ".observe-cost-tabs")[0].children.length, 6)
  assert.equal(all(node("observe-cost-chart"), ".observe-cost-shapes")[0].children.length, 2)
  assert.equal(all(node("observe-cost-chart"), ".observe-chart-plot")[0].classList.contains("is-skeleton"), true)

  assert.equal(all(node("observe-lag"), ".observe-chart")[0].dataset.shape, "line")
  assert.equal(all(node("observe-slow"), ".observe-op").length, 3)
  assert.equal(all(node("observe-reads"), ".ui-row").length, 4)
  assert.equal(all(node("observe-ring"), ".observe-chart").length, 0)
  assert.equal(all(node("observe-ring"), ".observe-say").length > 0, true)
  assert.equal(all(node("observe-queue"), ".ui-row").length, 1)
  assert.equal(all(node("observe-storage"), ".ui-row").length, 5)
  assert.equal(all(node("observe-workers"), ".ui-row").length, 1)
  assert.equal(all(node("observe-git"), ".ui-fold").length, 1)
  assert.equal(all(node("observe-anomalies"), ".ui-tile").length, 11)
  assert.equal(node("observe-window").hidden, true)
  assert.equal(node("observe-error").hidden, true)
  pageSkeleton.clearSkeletonLoading("observe")
})

test("focus list preloading keeps the real running and review groups", () => {
  const panel = node("focus-panel")
  assert.equal(pageSkeleton.renderPageSkeleton("focus"), true)
  assert.equal(all(node("focus-run"), ".focus-card-skeleton").length, 1)
  assert.equal(all(node("focus-review"), ".focus-card-skeleton").length, 1)
  assert.deepEqual(texts(panel, ".skeleton-label"), ["正在读取 Focus"])
  assert.equal(panel.getAttribute("aria-busy"), "true")
  pageSkeleton.clearSkeletonLoading("focus")
})

test("a card list skeleton fills the viewport and clears its fit watcher", () => {
  const list = fakeElement("fit-list")
  list.className = "role-list"
  list.getBoundingClientRect = () => {
    const height = 100 * list.childElementCount
    return { top: 100, bottom: 100 + height, height, width: 400, left: 0, right: 400 }
  }
  const build = () => {
    const row = fakeElement("fit-row", "li")
    row.className = "role-row"
    const card = fakeElement("fit-card")
    card.className = "role-card is-skeleton"
    const line = fakeElement("fit-line", "span")
    line.className = "skeleton-line"
    card.appendChild(line)
    row.appendChild(card)
    return row
  }
  skeleton.fitSkeletonList(list, build, { min: 3, max: 12 })
  assert.equal(list.childElementCount, 8, "the list adds cards until the viewport height is covered")
  skeleton.clearLoading(list)
  assert.equal(list.getAttribute("aria-busy"), null)
})

test("detail skeletons paint inside the real detail containers", () => {
  assert.equal(pageSkeleton.renderDetailSkeleton("focus-detail"), true)
  const detail = node("focus-detail")
  assert.equal(detail.getAttribute("aria-busy"), "true")
  assert.deepEqual(texts(detail, ".skeleton-label"), ["正在读取 Focus"])
  assert.equal(all(node("focus-deck-top"), ".focus-detail-skeleton-top").length, 1)
  assert.equal(all(node("focus-deck-headmeta"), ".focus-detail-skeleton-meta").length, 1)
  assert.equal(all(node("focus-deck-ribbon"), ".focus-detail-skeleton-ribbon").length, 1)
  assert.equal(all(node("focus-detail-body"), ".focus-detail-skeleton-deck").length, 1)
  assert.equal(all(node("focus-deck-bottom"), ".focus-detail-skeleton-bottom").length, 1)
  assert.equal(all(node("focus-detail-body"), ".focus-detail-section-skeleton").length, 3)
  assert.equal(node("focus-detail-badge").classList.contains("is-skeleton"), true)
  assert.equal(node("focus-detail-title").hidden, false)
  assert.equal(all(node("focus-detail-title"), ".skeleton-line").length > 0, true)
  pageSkeleton.clearSkeletonLoading("focus-detail")

  assert.equal(pageSkeleton.renderDetailSkeleton("focus-agent"), true)
  const agent = node("focus-agent")
  assert.equal(agent.getAttribute("aria-busy"), "true")
  assert.deepEqual(texts(agent, ".skeleton-label"), ["正在读取对话"])
  assert.equal(node("focus-agent-title").classList.contains("is-skeleton"), true)
  assert.equal(node("focus-agent-status").classList.contains("is-skeleton"), true)
  assert.equal(all(node("focus-agent-rows"), ".focus-agent-row").length, 5)
  assert.equal(all(node("focus-agent-rows"), ".row-tool").length, 2)
  assert.equal(all(node("focus-agent-rows"), ".row-agent").length, 3)
  assert.equal(all(node("focus-agent-rows"), ".tool").length, 2)
  pageSkeleton.clearSkeletonLoading("focus-agent")

  assert.equal(pageSkeleton.renderDetailSkeleton("job"), true)
  const job = node("job-detail")
  assert.equal(job.getAttribute("aria-busy"), "true")
  assert.deepEqual(texts(job, ".skeleton-label"), ["正在读取任务"])
  assert.equal(node("job-detail-badge").classList.contains("is-skeleton"), true)
  assert.equal(node("job-detail-task").classList.contains("is-skeleton"), true)
  assert.equal(all(node("job-detail-task"), ".skeleton-line").length, 3)
  assert.equal(all(node("job-detail-meta"), ".job-detail-key").length, 5)
  assert.equal(all(node("job-detail-meta"), ".job-detail-value").length, 5)
  assert.equal(all(node("job-detail-log"), ".tool").length, 1)
  assert.equal(all(node("job-detail-log"), ".row-agent").length, 2)
  assert.equal(all(node("job-detail-log"), ".ws-job-tool").length, 0)
  pageSkeleton.clearSkeletonLoading("job")

  assert.equal(pageSkeleton.renderDetailSkeleton("roles-detail"), true)
  const roleDetail = node("roles-detail")
  assert.equal(roleDetail.getAttribute("aria-busy"), "true")
  assert.deepEqual(texts(roleDetail, ".skeleton-label"), ["正在读取角色"])
  assert.equal(all(roleDetail, ".role-form-skeleton").length, 1)
  assert.equal(all(roleDetail, ".role-config").length, 1)
  assert.equal(all(roleDetail, ".role-config-title").length, 1)
  assert.equal(all(roleDetail, ".role-field").length, 4)
  assert.equal(all(roleDetail, ".roles-input").length, 4)
  assert.equal(all(roleDetail, ".role-group").length, 3)
  const roleBody = roleDetail.querySelector(".role-form-body") as any
  assert.deepEqual(roleBody.children.map((node: any) => node.className), ["role-config", "role-recent"])
  pageSkeleton.clearSkeletonLoading("roles-detail")

  assert.equal(pageSkeleton.renderDetailSkeleton("capabilities-detail"), true)
  const capDetail = node("capabilities-detail")
  assert.equal(capDetail.getAttribute("aria-busy"), "true")
  assert.deepEqual(texts(capDetail, ".skeleton-label"), ["正在读取能力"])
  assert.equal(all(capDetail, ".cap-form-skeleton").length, 1)
  assert.equal(all(capDetail, ".cap-field").length, 4)
  assert.equal(all(capDetail, ".cap-input").length, 4)
  pageSkeleton.clearSkeletonLoading("capabilities-detail")
})

test("showWorkLoading paints the target page or detail and hideWorkLoading clears only its mark", () => {
  work.closeWork()
  assert.equal(work.showWorkLoading("settings"), true)
  assert.equal(work.isWorkLoading("settings"), true)
  const settingsBody = node("settings-body")
  assert.equal(settingsBody.getAttribute("aria-busy"), "true")
  assert.equal(all(settingsBody, ".settings-group").length, 6)
  assert.equal(work.hideWorkLoading("observe"), false, "another view cannot dismiss it")
  assert.equal(work.hideWorkLoading("settings"), true)
  assert.equal(settingsBody.getAttribute("aria-busy"), null)
  assert.equal(all(settingsBody, ".skeleton-label").length, 0)

  assert.equal(work.showWorkLoading("roles"), true)
  assert.equal(node("roles-panel").getAttribute("aria-busy"), "true")
  assert.equal(work.showWorkLoading("observe"), true)
  assert.equal(node("roles-panel").getAttribute("aria-busy"), null, "switching clears the previous loading mark")
  assert.equal(node("observe-panel").getAttribute("aria-busy"), "true")
  assert.equal(work.hideWorkLoading("observe"), true)
  assert.equal(node("observe-panel").getAttribute("aria-busy"), null)
  assert.equal(element("work-skeleton"), undefined, "no overlay element is created or needed")

  respondWith((call) => {
    if (call.path.includes("/questions")) return reply({ answered: [] })
    return reply({ items: [], unreadCount: 0 })
  })
  resetTimers()
  work.closeWork()
  node("job-detail").hidden = true
  assert.equal(work.openWork("job", { root: true }), true)
  assert.equal(node("job-detail").hidden, true)
  assert.equal(work.showWorkLoading("job"), true)
  assert.equal(node("job-detail").hidden, false, "the job skeleton opens inside the real detail container")
  assert.equal(node("job-detail").getAttribute("aria-busy"), "true")
  assert.deepEqual(texts(node("job-detail"), ".skeleton-label"), ["正在读取任务"])
  assert.equal(work.hideWorkLoading("job"), true)
  assert.equal(node("job-detail").getAttribute("aria-busy"), null)
  assert.equal(all(node("job-detail"), ".skeleton-label").length, 0)
  work.closeWork()
})

test("page preloading keeps the route feedback path free of the removed overlay", () => {
  const pageSource = read("src/web/public/page-skeleton.js")
  const workSource = read("src/web/public/work.js")
  assert.doesNotMatch(pageSource, /work-skeleton/)
  assert.doesNotMatch(workSource, /work-skeleton|renderWorkSkeleton/)
  assert.match(pageSource, /renderPageSkeleton/)
  assert.match(pageSource, /renderDetailSkeleton/)
  assert.match(skeletonCss, /\.is-skeleton\s*\{[^}]*pointer-events:\s*none;/)
})
