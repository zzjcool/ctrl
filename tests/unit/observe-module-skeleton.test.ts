import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { element, flatText, loadApp, reply, requests, resetRequests, resetTimers, respondWith } from "./app-module.ts"
import type { FakeElement } from "./app-module.ts"

process.env.TZ = "Asia/Shanghai"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")
const app = await loadApp()
const observeSkeleton = (await import(new URL("../../src/web/public/observe-skeleton.js", import.meta.url).href)) as Record<string, any>
const skeletonModule = (await import(new URL("../../src/web/public/skeleton.js", import.meta.url).href)) as Record<string, any>
const rangeModule = (await import(new URL("../../src/web/public/observe-range.js", import.meta.url).href)) as Record<string, any>

interface ModuleState {
  status: string
  hasValue: boolean
  value: unknown
  error: boolean
}

function node(id: string): FakeElement {
  const found = element(id)
  assert.ok(found !== undefined, `index.html has no #${id}`)
  return found
}

function textOf(id: string): string {
  return flatText(node(id))
}

function lines(id: string): FakeElement[] {
  return node(id).querySelectorAll(".skeleton-line") as FakeElement[]
}

function isElement(value: unknown): value is FakeElement {
  return Boolean(value) && typeof value === "object" && typeof (value as FakeElement).className === "string"
}

function descendants(root: FakeElement, match: (item: FakeElement) => boolean): FakeElement[] {
  const found: FakeElement[] = []
  const visit = (parent: FakeElement): void => {
    for (const child of parent.children) {
      if (!isElement(child)) continue
      if (match(child)) found.push(child)
      visit(child)
    }
  }
  visit(root)
  return found
}

function byClass(root: FakeElement, name: string): FakeElement[] {
  return descendants(root, (item) => item.classList.contains(name))
}

function skeletonIn(item: FakeElement): FakeElement[] {
  return byClass(item, "skeleton-line")
}

function hasSkeleton(item: FakeElement): boolean {
  return skeletonIn(item).length > 0
}

function allSkeletons(items: FakeElement[]): boolean {
  return items.length > 0 && items.every((item) => item.classList.contains("is-skeleton"))
}

function modules(): Record<string, ModuleState> {
  return app.observeModules as Record<string, ModuleState>
}

function resetModules(): void {
  for (const key of Object.keys(modules())) {
    const mod = modules()[key]
    mod.status = "idle"
    mod.hasValue = false
    mod.value = null
    mod.error = false
  }
  const view = app.observeView as { data: unknown; loaded: boolean; error: boolean }
  view.data = null
  view.loaded = false
  view.error = false
  const host = app.hostView as { sample: unknown; loaded: boolean; error: boolean }
  host.sample = null
  host.loaded = false
  host.error = false
  const panel = element("observe-panel")
  if (panel) skeletonModule.clearLoading(panel)
  resetRequests()
  resetTimers()
  respondWith(null)
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 600; turn += 1) await Promise.resolve()
}

function deferred(): { promise: Promise<unknown>; resolve: (value: unknown) => void } {
  let resolve: (value: unknown) => void = () => undefined
  const promise = new Promise<unknown>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function fullPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    generatedAt: "2026-05-01T06:30:00.000Z",
    days: 7,
    verdict: { level: "ok", items: [] },
    cost: {
      today: { calls: 2, promptTokens: 1000, completionTokens: 500, cachedTokens: 100, ms: 100 },
      yesterday: null,
      avg7d: null,
      days: [],
      byKind: [],
      notes: ["note"],
    },
    scheduler: {
      paused: false,
      reason: null,
      budget: null,
      todayTokens: 0,
      todayBillableTokens: 0,
      ticksBySource: {},
      skipped: {},
      countersSince: null,
      lastTickAt: null,
      lastSkipReason: null,
      suppressed: null,
      pump: null,
      heartbeat: null,
    },
    latency: { loopLag: null, slowOps: null, eventReads: null },
    memory: {
      memories: 10,
      raw: 2,
      edges: 3,
      summaries: 4,
      compaction: { running: false, claim: null, failures: 0, needsAttention: false, retryAfter: null, last: null },
    },
    queue: { cachedAt: null, stale: false, error: null, workers: null, jobsDirs: null, git: null, disk: null },
    loops: null,
    anomalies: {
      window: { from: null, to: null },
      truncated: false,
      counts: [{ key: "err", label: "吞掉的错误", count: 2, lastAt: null, sample: null }],
    },
    ...overrides,
  }
}

function hostPayload(): Record<string, unknown> {
  return {
    generatedAt: "2026-05-01T06:30:00.000Z",
    sample: {
      at: "2026-05-01T06:30:00.000Z",
      cpu: { percent: 12.5, cores: 8 },
      memory: { usedBytes: 2_147_483_648, totalBytes: 8_589_934_592, percent: 25 },
      network: { rxBytesPerSec: 2_048, txBytesPerSec: 1_024 },
    },
    today: {
      focus: { done: 7, dropped: 2, active: 3 },
      workers: { total: 12, running: 2, succeeded: 9, failed: 1, timeout: 0, killed: 0 },
    },
  }
}

function costSeriesPayload(): Record<string, unknown> {
  return { generatedAt: "2026-05-01T06:30:00.000Z", range: "today", buckets: [], byKind: [] }
}

function drawObserveSkeletons(): void {
  resetModules()
  app.renderObserve()
}

test("observe declares real module blocks and paints one labelled skeleton per page region", () => {
  for (const name of ["host", "cost", "cost-chart", "verdict", "cost-trend", "scheduler", "latency", "memory", "queue", "anomalies"]) {
    assert.ok(html.includes(`data-observe-module="${name}"`), `index.html marks the ${name} module`)
  }
  assert.match(html, /data-observe-module="host"[\s\S]*?<h2 class="ui-card-title">本机与今日<\/h2>/, "本机与今日 is its own observed module block")
  drawObserveSkeletons()
  for (const id of ["observe-checks", "observe-tokens", "observe-hit", "observe-cost", "observe-trend", "observe-notes", "observe-chart", "observe-kinds", "observe-funnel", "observe-budget", "observe-ticks", "observe-skipped", "observe-pump", "observe-heartbeat", "observe-loops", "observe-clock", "observe-lag", "observe-slow", "observe-reads", "observe-ring", "observe-queue", "observe-storage", "observe-workers", "observe-git", "observe-anomalies"]) {
    assert.ok(lines(id).length > 0, `#${id} waits with its own skeleton`)
    assert.equal(node(id).querySelectorAll(".skeleton-label").length, 0, `#${id} carries no duplicate loading label`)
  }
  assert.equal(node("observe-panel").querySelectorAll(".skeleton-label").length, 1, "the whole observe panel carries one loading label")
  assert.equal((node("observe-panel").querySelectorAll(".skeleton-label")[0] as FakeElement).textContent, "正在读观测数据")
  assert.equal(node("observe-panel").getAttribute("aria-busy"), "true")
})

test("host machine and today skeletons reuse real metric and stat slots", () => {
  drawObserveSkeletons()
  const hostMetrics = node("observe-host-machine").querySelectorAll(".observe-metric") as FakeElement[]
  assert.equal(hostMetrics.length, 3, "host machine waits with three real metric cards")
  const labelTexts = hostMetrics.map((metric) => {
    const head = metric.querySelector(".observe-metric-head") as FakeElement
    const label = descendants(head, (item) => item.dataset.part === "label")[0]
    return label?.textContent
  })
  assert.deepEqual(labelTexts, ["CPU", "内存", "网络"], "the host skeleton names the real readings")
  for (const metric of hostMetrics) {
    const head = metric.querySelector(".observe-metric-head") as FakeElement
    for (const part of ["value", "unit", "sub"]) {
      const slot = descendants(head, (item) => item.dataset.part === part)[0] as FakeElement
      assert.ok(slot && hasSkeleton(slot), `${part} waits as skeleton lines`)
    }
    const charts = metric.querySelectorAll(".observe-chart") as FakeElement[]
    assert.equal(charts.length, 1)
    assert.equal(charts[0].dataset.size, "flat")
    assert.equal(charts[0].dataset.shape, "line")
    const plots = metric.querySelectorAll(".observe-chart-plot") as FakeElement[]
    assert.equal(plots[0].classList.contains("is-skeleton"), true)
    const boxes = metric.querySelectorAll(".host-chart-skeleton") as FakeElement[]
    assert.equal(boxes.length, 1)
    assert.equal(boxes[0].querySelectorAll(".skeleton-line").length, 4)
  }
  const notes = hostMetrics[1].querySelectorAll(".observe-metric-note") as FakeElement[]
  assert.equal(notes.length, 1, "memory keeps its ctrl self note slot")
  assert.ok(hasSkeleton(notes[0]))
  const hostToday = node("observe-host-today")
  assert.equal(hostToday.dataset.columns, "2")
  const todayCards = hostToday.querySelectorAll(".ui-stat") as FakeElement[]
  assert.equal(todayCards.length, 4, "host today waits with four stat cards")
  assert.equal(allSkeletons(todayCards), true, "each today card is a skeleton")
  for (const card of todayCards) {
    assert.equal(card.querySelectorAll(".ui-stat-label").length, 1)
    assert.equal(card.querySelectorAll(".ui-stat-value").length, 1)
    assert.equal(card.querySelectorAll(".ui-stat-note").length, 1)
    assert.ok(hasSkeleton(card))
  }
})

test("verdict and cost skeletons keep their real row, table and card shapes", () => {
  drawObserveSkeletons()
  assert.equal(node("observe-verdict").dataset.state, "loading")
  assert.ok(hasSkeleton(node("observe-verdict")), "the verdict badge waits")
  const checks = node("observe-checks").querySelectorAll(".observe-check") as FakeElement[]
  assert.equal(checks.length, 4, "checks keep four rows")
  assert.equal(allSkeletons(checks), true)
  for (const row of checks) {
    assert.equal(row.querySelectorAll(".ui-dot").length, 1, "the check keeps its dot slot")
    assert.ok(hasSkeleton(row.querySelector(".observe-check-name") as FakeElement))
    assert.ok(hasSkeleton(row.querySelector(".observe-check-value") as FakeElement))
  }
  const tokens = node("observe-tokens").querySelectorAll(".ui-stat") as FakeElement[]
  assert.equal(tokens.length, 2, "cost tokens keep their two cells")
  assert.equal(allSkeletons(tokens), true)
  assert.equal(node("observe-hit").querySelectorAll(".ui-row").length, 1, "cache hit waits as a real data row")
  assert.equal((node("observe-hit").querySelector(".ui-row") as FakeElement).classList.contains("is-skeleton"), true)
  assert.equal(node("observe-hit").querySelectorAll(".ui-fold").length, 1, "cache hit keeps its help fold")
  const costCards = node("observe-cost").querySelectorAll(".ui-stat") as FakeElement[]
  assert.equal(costCards.length, 3, "cost summary keeps its three cards")
  assert.equal(allSkeletons(costCards), true)
  const table = node("observe-trend").querySelector(".observe-trend-table") as FakeElement
  assert.ok(table, "cost trend uses a real table")
  const rows = descendants(table, (item) => item.tagName.toLowerCase() === "tr")
  assert.equal(rows.length, 3, "one head row and two body rows")
  for (const row of rows) {
    const cells = descendants(row, (item) => item.tagName.toLowerCase() === "th" || item.tagName.toLowerCase() === "td")
    assert.equal(cells.length, 5, "each trend row keeps five cells")
    for (const cell of cells) assert.equal(skeletonIn(cell).length, 1, "every trend cell carries its own skeleton line")
  }
  assert.equal(node("observe-trend").querySelectorAll(".observe-trend-head").length, 1)
  assert.equal(node("observe-trend").querySelectorAll(".observe-trend-row").length, 2)
  const noteRows = node("observe-notes").querySelectorAll(".observe-note") as FakeElement[]
  assert.equal(noteRows.length, 2, "cost notes wait as note lines")
  assert.ok(noteRows.every((row) => hasSkeleton(row)))
})

test("charts, scheduler and clock skeletons match their real blocks", () => {
  drawObserveSkeletons()
  const costChart = node("observe-cost-chart")
  assert.equal(costChart.dataset.state, "loading")
  assert.ok(costChart.querySelector(".observe-cost-chart"), "the cost chart keeps its real shell")
  assert.equal(costChart.querySelectorAll(".observe-cost-controls").length, 1)
  assert.equal((costChart.querySelector(".observe-cost-tabs") as FakeElement).children.length, 6)
  assert.equal((costChart.querySelector(".observe-cost-shapes") as FakeElement).children.length, 2)
  assert.equal(costChart.querySelectorAll(".observe-cost-split").length, 1)
  assert.equal(costChart.querySelectorAll(".observe-cost-body").length, 1)
  const costPlot = costChart.querySelector(".observe-chart-plot") as FakeElement
  assert.ok(costPlot && costPlot.classList.contains("is-skeleton"), "the cost chart body waits with a plot skeleton")
  for (const id of ["observe-chart", "observe-kinds"]) {
    const charts = node(id).querySelectorAll(".observe-chart") as FakeElement[]
    assert.equal(charts.length, 1, `#${id} holds one observe chart`)
    assert.equal(charts[0].dataset.size, "tall")
    assert.equal(charts[0].dataset.shape, "bars", `${id} is a bar chart in charts.js`)
    const plots = node(id).querySelectorAll(".observe-chart-plot") as FakeElement[]
    assert.equal(plots[0].classList.contains("is-skeleton"), true)
    assert.ok(node(id).querySelectorAll(".observe-chart-bar").length > 0, `#${id} waits with bars`)
  }
  assert.equal(node("observe-chart").querySelectorAll(".observe-chart-bar").length, 7)
  assert.equal(node("observe-chart").querySelectorAll(".observe-chart-title").length, 1)
  assert.equal(node("observe-chart").querySelectorAll(".observe-legend").length, 1)
  assert.equal(node("observe-kinds").querySelectorAll(".observe-chart-title").length, 1)
  for (const id of ["observe-funnel", "observe-ticks", "observe-skipped"]) {
    const dists = node(id).querySelectorAll(".observe-dist") as FakeElement[]
    assert.equal(dists.length, 1, `#${id} waits as an observe-dist`)
    assert.equal(dists[0].classList.contains("is-skeleton"), true)
    assert.ok(dists[0].querySelectorAll(".observe-dist-item").length > 0)
  }
  const budget = node("observe-budget")
  assert.equal(budget.querySelectorAll(".observe-budget-say").length, 1)
  assert.equal(budget.querySelectorAll(".ui-track").length, 1)
  assert.equal(budget.querySelectorAll(".ui-fill").length, 1)
  assert.equal(budget.querySelectorAll(".ui-fold").length, 1)
  assert.match(flatText(budget), /怎么算的/)
  assert.equal(node("observe-pump").querySelectorAll(".observe-say").length, 2)
  const heart = node("observe-heartbeat").querySelectorAll(".observe-heart") as FakeElement[]
  assert.equal(heart.length, 1)
  assert.equal(heart[0].classList.contains("is-skeleton"), true)
  assert.equal(node("observe-loops").querySelectorAll(".observe-say").length, 3)
  const metricRows = node("observe-clock").querySelectorAll(".ui-metric-row") as FakeElement[]
  assert.equal(metricRows.length, 1)
  assert.equal(metricRows[0].dataset.columns, "2")
  const clockCards = node("observe-clock").querySelectorAll(".ui-stat") as FakeElement[]
  assert.equal(clockCards.length, 5, "clock waits with five inline metrics")
  assert.equal(allSkeletons(clockCards), true)
  assert.equal(clockCards.every((card) => card.classList.contains("is-inline")), true)
})

test("latency, memory, queue and anomalies skeletons reuse their real shapes", () => {
  drawObserveSkeletons()
  const lagChart = node("observe-lag").querySelectorAll(".observe-chart") as FakeElement[]
  assert.equal(lagChart.length, 1)
  assert.equal(lagChart[0].dataset.shape, "line")
  assert.equal(node("observe-lag").querySelectorAll(".host-chart-skeleton").length, 1)
  assert.equal(node("observe-lag").querySelectorAll(".observe-say").length, 1)
  assert.equal(node("observe-slow").querySelectorAll(".observe-say").length, 1)
  const opRows = node("observe-slow").querySelectorAll(".observe-op") as FakeElement[]
  assert.equal(opRows.length, 3)
  assert.equal(allSkeletons(opRows), true)
  assert.equal(node("observe-reads").querySelectorAll(".observe-say").length, 1)
  const readRows = node("observe-reads").querySelectorAll(".ui-row") as FakeElement[]
  assert.equal(readRows.length, 4)
  assert.equal(allSkeletons(readRows), true)
  const memorySays = node("observe-ring").querySelectorAll(".observe-say") as FakeElement[]
  assert.ok(memorySays.length > 0, "memory waits as real say lines")
  assert.equal(memorySays.every((line) => line.classList.contains("is-skeleton")), true)
  assert.equal(node("observe-ring").querySelectorAll(".observe-chart").length, 0, "memory is not a ring chart")
  assert.equal(node("observe-cache").querySelectorAll(".skeleton-line").length, 1, "queue cache waits as a text line")
  assert.equal(node("observe-recalc").hidden, true)
  const queue = node("observe-queue")
  assert.equal(queue.querySelectorAll(".ui-row").length, 1)
  assert.equal((queue.querySelector(".ui-row") as FakeElement).classList.contains("is-skeleton"), true)
  assert.equal(queue.querySelectorAll(".observe-legend").length, 1)
  assert.equal(queue.querySelectorAll(".observe-say").length, 1)
  const storageRows = node("observe-storage").querySelectorAll(".ui-row") as FakeElement[]
  assert.equal(storageRows.length, 5)
  assert.equal(allSkeletons(storageRows), true)
  const workers = node("observe-workers")
  assert.equal(workers.querySelectorAll(".ui-row").length, 1)
  assert.equal(workers.querySelectorAll(".observe-legend").length, 1)
  assert.equal(workers.querySelectorAll(".observe-say").length, 1)
  const git = node("observe-git")
  assert.equal(git.querySelectorAll(".ui-row").length, 1)
  assert.equal(git.querySelectorAll(".ui-fold").length, 1)
  const tiles = node("observe-anomalies").querySelectorAll(".ui-tile") as FakeElement[]
  assert.equal(node("observe-anomalies").querySelectorAll(".ui-tiles").length, 1)
  assert.equal(tiles.length, 11, "anomalies wait with eleven real tiles")
  assert.equal(allSkeletons(tiles), true)
  assert.equal(node("observe-window").hidden, true)
  assert.equal(node("observe-window").children.length, 0)
  assert.equal(node("observe-error").hidden, true, "loading never shows the failure line")
})

test("host machine and today paint their own skeletons before the first sample", async () => {
  resetModules()
  const host = deferred()
  const series = deferred()
  respondWith((call) => (call.path === "/api/v1/host" ? host.promise : series.promise))
  app.startHostLive()
  const metrics = node("observe-host-machine").querySelectorAll(".observe-metric") as FakeElement[]
  assert.equal(metrics.length, 3, "CPU, memory and network each stand while loading")
  assert.deepEqual(
    metrics.map((metric) => {
      const head = metric.querySelector(".observe-metric-head") as FakeElement
      const label = descendants(head, (item) => item.dataset.part === "label")[0]
      return label?.textContent
    }),
    ["CPU", "内存", "网络"],
  )
  for (const metric of metrics) {
    assert.equal(metric.dataset.loading, "true")
    assert.equal(metric.querySelectorAll(".observe-metric-head").length, 1)
    for (const part of ["value", "unit", "sub"]) {
      const head = metric.querySelector(".observe-metric-head") as FakeElement
      const slot = descendants(head, (item) => item.dataset.part === part)[0] as FakeElement
      assert.ok(slot && hasSkeleton(slot), `${part} has skeleton lines`)
    }
    const charts = metric.querySelectorAll(".observe-chart") as FakeElement[]
    assert.equal(charts[0].dataset.size, "flat")
    assert.equal(charts[0].dataset.shape, "line")
    const plots = metric.querySelectorAll(".observe-chart-plot") as FakeElement[]
    assert.equal(plots.length, 1)
    assert.equal(plots[0].classList.contains("is-skeleton"), true)
    const boxes = metric.querySelectorAll(".host-chart-skeleton") as FakeElement[]
    assert.equal(boxes.length, 1)
    assert.equal(boxes[0].querySelectorAll(".skeleton-line").length, 4)
  }
  const todayCards = node("observe-host-today").querySelectorAll(".ui-stat") as FakeElement[]
  assert.equal(todayCards.length, 4, "today counts have their own four placeholders")
  assert.equal(allSkeletons(todayCards), true)
  assert.equal(node("observe-host-machine").dataset.state, "loading")
  assert.equal(node("observe-host-today").dataset.state, "loading")
  host.resolve(reply({ generatedAt: "x", sample: null, today: null }))
  series.resolve(reply({ series: [], buckets: [] }))
  await settle()
  app.stopHostLive()
})

test("a delayed module keeps its skeleton while other modules land and render", async () => {
  resetModules()
  const verdict = deferred()
  respondWith((call) => {
    if (call.path.startsWith("/api/v1/observe?sections=verdict")) return verdict.promise
    if (call.path.startsWith("/api/v1/observe?")) return reply(fullPayload())
    if (call.path.startsWith("/api/v1/observe/cost")) return reply(costSeriesPayload())
    if (call.path === "/api/v1/host") return reply(hostPayload())
    if (call.path.startsWith("/api/v1/metrics/series")) return reply({ series: [], buckets: [] })
    return reply({}, 500)
  })
  const refresh = app.refreshObserve()
  await settle()
  assert.equal(modules().verdict.status, "loading", "the delayed module is still waiting")
  assert.ok(lines("observe-checks").length > 0, "the delayed verdict block keeps its skeleton")
  assert.equal(allSkeletons(node("observe-checks").querySelectorAll(".observe-check") as FakeElement[]), true)
  assert.equal(modules().memory.status, "ready", "memory does not wait for verdict")
  assert.match(textOf("observe-ring"), /记忆 10/, "memory shows its numbers while verdict is pending")
  assert.deepEqual(lines("observe-ring"), [], "memory drops its skeleton when its own data lands")
  assert.equal(modules().scheduler.status, "ready")
  assert.match(textOf("observe-budget"), /预算 未设上限/)
  assert.deepEqual(lines("observe-budget"), [], "scheduler drops only its own skeleton")
  assert.equal(modules().queue.status, "ready")
  assert.match(textOf("observe-cache"), /缓存新鲜/)
  assert.equal(modules().anomalies.status, "ready")
  assert.match(textOf("observe-anomalies"), /吞掉的错误/)
  assert.equal(modules().cost.status, "ready")
  assert.match(textOf("observe-cost"), /今天调用/)
  assert.equal(modules().latency.status, "ready")
  verdict.resolve(reply({ generatedAt: "2026-05-01T06:30:00.000Z", days: 7, verdict: { level: "ok", items: [] } }))
  assert.equal(await refresh, true, "the full set resolves after the delayed module lands")
  assert.equal(modules().verdict.status, "ready")
  assert.deepEqual(lines("observe-checks"), [], "the verdict skeleton leaves on its own response")
  assert.match(textOf("observe-verdict"), /正常/)
  assert.match(textOf("observe-ring"), /记忆 10/, "the other modules keep their content")
})

test("one failed module shows its own error without blanking the rest", async () => {
  resetModules()
  respondWith((call) => {
    if (call.path.startsWith("/api/v1/observe?sections=verdict")) return reply({ error: "verdict is down" }, 500)
    if (call.path.startsWith("/api/v1/observe?")) return reply(fullPayload())
    if (call.path.startsWith("/api/v1/observe/cost")) return reply(costSeriesPayload())
    if (call.path === "/api/v1/host") return reply(hostPayload())
    if (call.path.startsWith("/api/v1/metrics/series")) return reply({ series: [], buckets: [] })
    return reply({}, 500)
  })
  assert.equal(await app.refreshObserve(), false, "a failed section makes the refresh report failure")
  assert.equal(modules().verdict.status, "error")
  assert.equal(node("observe-checks").dataset.state, "error")
  assert.deepEqual(lines("observe-checks"), [], "a fault is not a wait")
  assert.match(textOf("observe-checks"), /判据加载失败/, "the failed block states its own failure")
  assert.equal(node("observe-error").hidden, true, "a partial failure is not the whole page failure line")
  assert.equal(modules().memory.status, "ready")
  assert.match(textOf("observe-ring"), /记忆 10/, "memory still renders its data")
  assert.equal(modules().scheduler.status, "ready")
  assert.match(textOf("observe-budget"), /预算 未设上限/, "scheduler still renders its data")
  assert.equal(modules().anomalies.status, "ready")
  assert.match(textOf("observe-anomalies"), /吞掉的错误/, "anomalies still render their tiles")
  assert.equal(modules().queue.status, "ready")
  assert.match(textOf("observe-cache"), /缓存新鲜/, "queue still renders its state")
  respondWith(() => reply({ error: "everything is down" }, 500))
  assert.equal(await app.refreshObserve(), false)
  assert.equal(node("observe-error").hidden, false, "all sections failing raises the shared failure line")
  assert.match(textOf("observe-ring"), /记忆 10/, "the last good module content stays on screen")
})

test("the host card shows its readings even while every observe section is still pending", async () => {
  resetModules()
  respondWith((call) => {
    if (call.path === "/api/v1/host") return reply(hostPayload())
    if (call.path.startsWith("/api/v1/metrics/series")) return new Promise(() => undefined)
    if (call.path.startsWith("/api/v1/observe/cost")) return new Promise(() => undefined)
    if (call.path.startsWith("/api/v1/observe?")) return new Promise(() => undefined)
    return reply({}, 500)
  })
  app.startObserve()
  await settle()
  assert.equal(modules().verdict.status, "loading", "observe sections are still waiting")
  assert.ok(lines("observe-checks").length > 0, "observe sections keep their skeletons")
  assert.equal(node("observe-panel").querySelectorAll(".skeleton-label").length, 1, "the panel keeps its single loading label while a section waits")
  assert.equal(node("observe-panel").getAttribute("aria-busy"), "true")
  assert.match(textOf("observe-host-machine"), /CPU 12\.5% 8 核/, "host readings arrive on their own request")
  assert.match(textOf("observe-host-today"), /近 15 分钟 Focus 解决 7/, "today counts arrive on their own request")
  assert.equal(node("observe-host-machine").dataset.state, "ready")
  assert.equal(node("observe-host-today").dataset.state, "ready")
  assert.equal((node("observe-host-today").querySelectorAll(".ui-stat") as FakeElement[]).filter((card) => card.classList.contains("is-skeleton")).length, 0, "host today skeleton leaves when host data lands")
  assert.deepEqual(lines("observe-host-today"), [], "the host today skeleton leaves no lines behind")
  app.stopObserve()
  resetTimers()
  assert.ok(requests.some((call) => call.path === "/api/v1/host"))
})

test("observe clears the single loading mark once every module settles or all fail", async () => {
  resetModules()
  respondWith((call) => {
    if (call.path === "/api/v1/observe" || call.path.startsWith("/api/v1/observe?")) return reply(fullPayload())
    if (call.path.startsWith("/api/v1/observe/cost")) return reply(costSeriesPayload())
    if (call.path === "/api/v1/host") return reply(hostPayload())
    if (call.path.startsWith("/api/v1/metrics/series")) return reply({ series: [], buckets: [] })
    return reply({}, 500)
  })
  app.renderObserve()
  assert.equal(node("observe-panel").getAttribute("aria-busy"), "true")
  assert.equal(node("observe-panel").querySelectorAll(".skeleton-label").length, 1)
  await app.refreshObserve()
  assert.equal(node("observe-panel").getAttribute("aria-busy"), null, "settled modules clear the panel busy mark")
  assert.equal(node("observe-panel").querySelectorAll(".skeleton-label").length, 0, "settled modules clear the single label")
  resetModules()
  respondWith((call) => {
    if (call.path.startsWith("/api/v1/observe/cost")) return new Promise(() => undefined)
    if (call.path.startsWith("/api/v1/host")) return new Promise(() => undefined)
    if (call.path.startsWith("/api/v1/metrics/series")) return new Promise(() => undefined)
    return reply({ error: "down" }, 500)
  })
  app.renderObserve()
  assert.equal(node("observe-panel").getAttribute("aria-busy"), "true")
  await app.refreshObserve()
  assert.equal(modules().verdict.status, "error")
  assert.equal(node("observe-panel").getAttribute("aria-busy"), null, "all failed modules clear the panel busy mark")
  assert.equal(node("observe-panel").querySelectorAll(".skeleton-label").length, 0)
})

test("fillObserveSkeleton paints the top range and refresh control skeletons when their modules have not rendered", () => {
  const rangeHost = node("observe-range")
  const refreshHost = node("observe-refresh")
  rangeHost.replaceChildren()
  refreshHost.replaceChildren()
  observeSkeleton.fillObserveSkeleton()
  const rangePills = rangeHost.querySelectorAll(".observe-skeleton-pill") as FakeElement[]
  const refreshPills = refreshHost.querySelectorAll(".observe-skeleton-pill") as FakeElement[]
  assert.equal(rangePills.length, 6, "range waits with six pills")
  assert.equal(refreshPills.length, 4, "refresh waits with four pills")
  assert.equal(rangePills.every((pill) => pill.querySelectorAll(".skeleton-line").length === 1), true)
  assert.equal(refreshPills.every((pill) => pill.querySelectorAll(".skeleton-line").length === 1), true)
  rangeHost.replaceChildren()
  rangeModule.renderObserveRange()
  assert.deepEqual(
    (rangeHost.querySelectorAll(".observe-range-btn") as FakeElement[]).map((button) => button.textContent),
    rangeModule.OBSERVE_RANGES.map((entry: { label: string }) => entry.label),
    "the real range buttons replace the skeleton once the module renders",
  )
})
