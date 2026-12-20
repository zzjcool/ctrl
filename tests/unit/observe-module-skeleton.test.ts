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

test("observe declares module blocks and paints one shaped skeleton per block while loading", () => {
  for (const name of ["host", "cost", "cost-chart", "verdict", "cost-trend", "scheduler", "latency", "memory", "queue", "anomalies"]) {
    assert.ok(html.includes(`data-observe-module="${name}"`), `index.html marks the ${name} module`)
  }
  assert.match(html, /data-observe-module="host"[\s\S]*?<h2 class="ui-card-title">本机与今日<\/h2>/, "本机与今日 is its own observed module block")
  resetModules()
  app.renderObserve()
  for (const id of ["observe-checks", "observe-tokens", "observe-hit", "observe-cost", "observe-trend", "observe-notes", "observe-chart", "observe-kinds", "observe-funnel", "observe-budget", "observe-ticks", "observe-pump", "observe-lag", "observe-slow", "observe-reads", "observe-ring", "observe-queue", "observe-storage", "observe-workers", "observe-git", "observe-anomalies"]) {
    assert.ok(lines(id).length > 0, `#${id} waits with its own skeleton`)
  }
  assert.equal(node("observe-host-today").querySelectorAll(".ws-observe-stat").length, 4, "host today waits with four stat cards")
  assert.equal(node("observe-tokens").querySelectorAll(".ws-observe-stat").length, 2, "cost tokens keep their two cells")
  assert.equal(node("observe-cost").querySelectorAll(".ws-observe-stat").length, 3, "cost summary keeps its three cards")
  assert.equal(node("observe-checks").querySelectorAll(".ws-observe-row").length, 4, "checks keep four rows")
  assert.equal(node("observe-chart").querySelectorAll(".ws-observe-bar").length, 7, "cost trend keeps its bars")
  assert.equal(node("observe-ring").querySelectorAll(".ws-observe-bar").length, 7, "memory keeps its frame")
  const chartPlots = node("observe-cost-chart").querySelectorAll(".observe-chart-plot") as FakeElement[]
  assert.equal(chartPlots.length, 1, "cost chart has its own plot skeleton")
  assert.equal(chartPlots[0].className.includes("is-skeleton"), true)
  assert.equal(node("observe-cost-chart").dataset.state, "loading")
  for (const id of ["observe-checks", "observe-ring", "observe-budget", "observe-anomalies"]) {
    assert.equal(node(id).dataset.state, "loading", `#${id} marks its loading state`)
  }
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
  for (const metric of metrics) {
    assert.equal(metric.dataset.loading, "true")
    const plots = metric.querySelectorAll(".observe-chart-plot") as FakeElement[]
    assert.equal(plots.length, 1)
    assert.equal(plots[0].className.includes("is-skeleton"), true)
  }
  assert.equal(node("observe-host-today").querySelectorAll(".ws-observe-stat").length, 4, "today counts have their own four placeholders")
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
  assert.match(textOf("observe-host-machine"), /CPU 12\.5% 8 核/, "host readings arrive on their own request")
  assert.match(textOf("observe-host-today"), /近 15 分钟 Focus 解决 7/, "today counts arrive on their own request")
  assert.equal(node("observe-host-machine").dataset.state, "ready")
  assert.equal(node("observe-host-today").dataset.state, "ready")
  assert.equal(node("observe-host-today").querySelectorAll(".ws-observe-stat").length, 0, "host today skeleton leaves when host data lands")
  app.stopObserve()
  resetTimers()
  assert.ok(requests.some((call) => call.path === "/api/v1/host"))
})
