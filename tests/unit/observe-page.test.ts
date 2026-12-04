import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { element, loadApp, reply, requests, resetRequests, respondWith, tick } from "./app-module.ts"
import type { FakeElement } from "./app-module.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const webDir = path.join(repoRoot, "src/web/public")
const html = readFileSync(path.join(webDir, "index.html"), "utf8")
const observeJs = readFileSync(path.join(webDir, "observe.js"), "utf8")
const storeJs = readFileSync(path.join(webDir, "store.js"), "utf8")
const workCss = readFileSync(path.join(webDir, "work.css"), "utf8")
const icons = readFileSync(path.join(webDir, "icons.js"), "utf8")

const app = await loadApp()

function node(id: string): FakeElement {
  const found = element(id)
  assert.ok(found !== undefined, `index.html has no #${id}`)
  return found
}

function flat(value: unknown): string {
  if (value === null || typeof value !== "object") return ""
  const entry = value as FakeElement
  const parts = [typeof entry.textContent === "string" ? entry.textContent : ""]
  for (const child of Array.isArray(entry.children) ? entry.children : []) parts.push(flat(child))
  return parts
    .filter((part) => part !== "")
    .join(" ")
    .trim()
}

function textOf(id: string): string {
  return flat(node(id))
}

function rowsOf(id: string): FakeElement[] {
  return (node(id).children as unknown[]).filter((child): child is FakeElement => Boolean(child) && typeof child === "object")
}

function cellsOf(id: string): string[][] {
  return rowsOf(id).map((row) => (row.children as unknown[]).map((child) => flat(child)))
}

function rowWith(id: string, label: string): string[] {
  const found = cellsOf(id).find((cells) => cells[0] === label)
  assert.ok(found !== undefined, `#${id} has no row labelled ${label}`)
  return found
}

function stampOf(ms: number): string {
  const date = new Date(ms)
  const two = (value: number): string => String(value).padStart(2, "0")
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`
}

function usage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { calls: 12, promptTokens: 3_400_000, completionTokens: 900_000, cachedTokens: 1_200_000, ms: 45_000, ...overrides }
}

function check(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    metric: "cacheHitRate",
    label: "回忆缓存命中率",
    value: 0.42,
    threshold: 0.6,
    direction: "below",
    breached: true,
    detail: "命中率低于 60%",
    since: "2026-04-30T00:00:00.000Z",
    knownBad: null,
    ...overrides,
  }
}

function slowOp(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { op: "dream", count: 3, totalMs: 900, avgMs: 300, maxMs: 400, lastMs: 250, lastAt: "2026-05-01T06:00:00.000Z", ...overrides }
}

function dreamRun(index: number): Record<string, unknown> {
  return {
    id: `dream-${index}`,
    startedAt: `2026-04-30T0${index % 10}:00:00.000Z`,
    endedAt: null,
    ms: 1_000 + index,
    added: index,
    merged: 2,
    superseded: 1,
    lessons: 3,
    error: null,
  }
}

function costBlock(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    today: usage(),
    yesterday: null,
    avg7d: usage({ calls: 9, promptTokens: null }),
    days: [
      { date: "2026-04-29", calls: 4, promptTokens: 1_000, completionTokens: 500, cachedTokens: 100 },
      { date: "2026-04-30", calls: 8, promptTokens: 2_000, completionTokens: 700, cachedTokens: 200 },
    ],
    byKind: [
      { kind: "dream", calls: 5, promptTokens: 1_000, completionTokens: 200, cachedTokens: 300, ms: 800, cacheHitRate: 1 },
      { kind: "chat", calls: 7, promptTokens: 2_400, completionTokens: 700, cachedTokens: null, ms: 900, cacheHitRate: null },
    ],
    notes: ["cachedTokens 只在增量读取时上报", "avg7d 少了 2026-04-23 那天"],
    ...overrides,
  }
}

function pumpBlock(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    enabled: true,
    ready: 5,
    pumpable: 0,
    pumped: 1,
    workersStarted: 2,
    backoffFailures: 1,
    wakesToday: 4,
    wakeCap: 24,
    lastReason: "no focus",
    lastReasonAt: 1_775_000_000_000,
    ...overrides,
  }
}

function heartbeatBlock(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    blocked: true,
    lastError: "llm 429",
    lastCheckAt: "2026-05-01T06:29:00.000Z",
    lastDispatchAt: "2026-05-01T06:28:00.000Z",
    lastTickAt: "2026-05-01T06:27:00.000Z",
    lastSettleAt: null,
    lastSkipReason: "静默窗口",
    ...overrides,
  }
}

function schedulerBlock(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    paused: true,
    reason: "budget",
    budget: 6_000_000,
    todayTokens: 3_400_000,
    todayBillableTokens: 2_000_000,
    ticksBySource: { heartbeat: 12, wake: 7 },
    skipped: { budget: 3 },
    countersSince: 1_770_000_000_000,
    lastTickAt: 1_775_000_000_000,
    lastSkipReason: "今日预算用完",
    suppressed: 2,
    pump: pumpBlock(),
    heartbeat: heartbeatBlock(),
    ...overrides,
  }
}

function latencyBlock(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    loopLag: { enabled: true, samples: 90, p50Ms: 0, p95Ms: null, p99Ms: null, maxMs: 180, over200: 0, blockedCount: 1, lastBlockedAt: "2026-05-01T05:00:00.000Z" },
    slowOps: { enabled: true, thresholdMs: 200, total: 5, ops: [slowOp(), slowOp({ op: "dream@x" })] },
    eventReads: {
      uptimeMs: 7_200_000,
      incremental: true,
      hit: { reads: 20, rows: 40, ms: 40, sqlMs: 12 },
      full: { reads: 4, rows: 400, ms: 400, sqlMs: 300 },
      incr: { reads: 0, rows: null, ms: 0, sqlMs: 0 },
      window: { reads: 2, rows: 20, ms: 30, sqlMs: 10 },
    },
    ...overrides,
  }
}

function dreamsBlock(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { totalRuns: 40, failedRuns: 4, failureRate: 0.1, consecutiveFailures: 2, retryAfter: "2026-05-01T07:00:00.000Z", batchScale: 0.5, recent: [dreamRun(1), dreamRun(2), dreamRun(3)], ...overrides }
}

function memoryBlock(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    memories: 120,
    neverRecalled: 30,
    neverRecalledRatio: 0.25,
    edges: 44,
    embeddings: 120,
    summaries: 6,
    lastDreamAt: "2026-04-30T22:00:00.000Z",
    dreams: dreamsBlock(),
    ...overrides,
  }
}

function queueBlock(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    cachedAt: "2026-05-01T06:20:00.000Z",
    stale: true,
    workers: { total: 40, succeeded: 30, failed: 4, timedOut: 2, killed: 1, running: 1, queued: 2, successRate: 0.75, timeoutRate: 0.05 },
    jobsDirs: { total: 300, orphan: 1_176, totalBytes: 5_600_000_000, orphanBytes: 5_067_000_000 },
    git: { worktrees: 3, selfBranches: 2, workerBranches: 1, pendingEdits: 0 },
    disk: { memoryDbBytes: 1_000, storeSqliteBytes: 2_000, eventsJsonlBytes: 3_000, jobsBytes: 4_000, worktreesBytes: 5_000 },
    mergeAudit: { ok: false, totalMerges: 10, audited: 8, unaudited: 2, coverageRatio: 0.8 },
    error: null,
    ...overrides,
  }
}

function anomaliesBlock(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    window: { from: "2026-04-30T18:00:00.000Z", to: "2026-05-01T06:00:00.000Z" },
    truncated: true,
    counts: [{ key: "silent-catch", label: "吞掉的错误", count: 7, lastAt: "2026-05-01T05:30:00.000Z", sample: "catch {}" }],
    ...overrides,
  }
}

function payload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    generatedAt: "2026-05-01T06:30:00.000Z",
    days: 7,
    verdict: { level: "warn", items: [check(), check({ metric: "loopLag.p99Ms", label: "loopLag p99", value: 42, threshold: 200, direction: "above", breached: false, detail: "在阈值内", since: null })] },
    cost: costBlock(),
    scheduler: schedulerBlock(),
    latency: latencyBlock(),
    memory: memoryBlock(),
    queue: queueBlock(),
    anomalies: anomaliesBlock(),
    ...overrides,
  }
}

async function paint(overrides: Record<string, unknown> = {}): Promise<boolean> {
  respondWith(() => reply(payload(overrides)))
  resetRequests()
  return (await app.refreshObserve()) as boolean
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve()
}

function observeCalls(): string[] {
  return requests.map((call) => call.path).filter((path) => path.startsWith("/api/observe"))
}

test("the frozen reply paints all six blocks", async () => {
  assert.equal(await paint(), true, "the contract payload is a successful read")

  assert.equal(textOf("observe-stamp"), `生成 ${stampOf(Date.parse("2026-05-01T06:30:00.000Z"))} · 近 7 天`)
  assert.equal(node("observe-verdict").textContent, "注意", "the overall level is the one word a reader acts on")
  assert.equal(node("observe-verdict").dataset.level, "warn", "the raw level stays on the node for the stylesheet")
  assert.equal(rowsOf("observe-checks").length, 2)

  assert.equal(rowsOf("observe-cost").length, 3)
  assert.equal(rowsOf("observe-days").length, 2)
  assert.equal(rowsOf("observe-kinds").length, 2)
  assert.equal(rowsOf("observe-notes").length, 2)

  assert.ok(rowsOf("observe-scheduler").length >= 6, "the scheduler block keeps its own facts")
  assert.ok(rowsOf("observe-pump").length >= 5)
  assert.ok(rowsOf("observe-heartbeat").length >= 4)

  assert.ok(rowsOf("observe-lag").length >= 4)
  assert.ok(rowsOf("observe-slow").length >= 2)
  assert.equal(rowsOf("observe-reads").length, 5, "the header row plus the four buckets")

  assert.ok(rowsOf("observe-memory").length >= 3)
  assert.ok(rowsOf("observe-queue").length >= 3)
  assert.ok(rowsOf("observe-storage").length >= 5)
  assert.equal(rowsOf("observe-audit").length, 1)
  assert.equal(rowsOf("observe-anomalies").length, 1)

  assert.equal(node("observe-error").hidden, true, "a good reply hides the failure line")
  assert.equal(node("observe-queue-error").hidden, true, "a queue with no error shows no failure line")
  assert.equal(node("observe-empty").hidden, true, "a painted page is not an empty page")
})

test("a breached row is marked, and a row within its threshold is not", async () => {
  await paint()
  const rows = rowsOf("observe-checks")

  assert.equal(rows[0].dataset.level, "breached")
  assert.match(rows[0].className, /\bis-breached\b/)
  assert.deepEqual(cellsOf("observe-checks")[0].slice(0, 3), ["回忆缓存命中率", "0.42 / 阈值 0.6", "越低越差"], "label, value over threshold, then the direction")
  assert.match(textOf("observe-checks"), /命中率低于 60%/, "the backend detail is shown as it came")
  assert.match(textOf("observe-checks"), new RegExp(`自 ${stampOf(Date.parse("2026-04-30T00:00:00.000Z")).replace(/[/.]/g, "\\$&")}`), "the breach start is a formatted time, not a raw ISO string")

  assert.equal(rows[1].dataset.level, "within")
  assert.equal(rows[1].className, "observe-check", "a row inside its threshold stays unmarked")
  assert.match(cellsOf("observe-checks")[1].join(" "), /越高越差/, "the direction is spelled for the reader")
  assert.equal(cellsOf("observe-checks")[1][2], "越高越差")
  assert.match(workCss, /\.observe-check\.is-breached \{[\s\S]*?border-left-color: var\(--fail\);/, "the alarm row earns a fail-coloured mark")
  assert.match(workCss, /\.observe-check \{[\s\S]*?border-left: 2px solid transparent;/, "the mark is reserved on every row, so nothing shifts when one breaches")
})

test("a known-bad metric is named as such beside its own row", async () => {
  const bad = check({ metric: "workerTimeoutRate", label: "worker 超时率", value: null, threshold: 0.1, direction: "above", breached: false, detail: "样本不足", since: null, knownBad: "分母只统计今天的 job" })
  respondWith(() => reply(payload({ verdict: { level: "warn", items: [bad] } })))
  await app.refreshObserve()

  const row = rowsOf("observe-checks")[0]
  assert.equal(row.dataset.known, "bad")
  assert.match(textOf("observe-checks"), /指标本身有问题：分母只统计今天的 job/, "the caveat is rendered in full, next to the number it qualifies")
  assert.equal(cellsOf("observe-checks")[0][1], "— / 阈值 0.1", "a metric with no value is a dash, never a zero")
})

test("a null is a dash and a measured zero stays a zero", async () => {
  respondWith(() => reply(payload({ cost: { today: usage({ calls: 0, promptTokens: null }), yesterday: null, avg7d: null, days: [], byKind: [], notes: [] } })))
  await app.refreshObserve()

  const cost = cellsOf("observe-cost")
  assert.equal(cost[0][1], "0 次", "a measured zero calls is a number")
  assert.match(cost[0][2], /prompt —/, "a token count the reply could not compute is a dash")
  assert.deepEqual(cost[1], ["昨天", "—"], "a bucket that is not there is a dash, not a zero")
  assert.deepEqual(cost[2], ["近 7 天均值", "—"])

  respondWith(() => reply(payload({ cost: { today: null, yesterday: null, avg7d: null, days: [], byKind: [{ kind: "chat", calls: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, ms: 0, cacheHitRate: null }], notes: [] } })))
  await app.refreshObserve()
  assert.match(cellsOf("observe-kinds")[0][2], /^命中 — /, "a cache hit rate the backend could not measure is a dash")
  assert.equal(cellsOf("observe-kinds")[0][1], "0 次")

  respondWith(() => reply(payload({ cost: { today: null, yesterday: null, avg7d: null, days: [], byKind: [{ kind: "dream", calls: 1, promptTokens: 0, completionTokens: 0, cachedTokens: 0, ms: 0, cacheHitRate: 1 }], notes: [] } })))
  await app.refreshObserve()
  assert.match(cellsOf("observe-kinds")[0][2], /^命中 100% /, "a rate the backend clamped to 1 reads as 100%")
})

test("every counted field that did not arrive is a dash, not a zero", async () => {
  const empty = { enabled: false, samples: null, p50Ms: null, p95Ms: null, p99Ms: null, maxMs: null, over200: null, blockedCount: null, lastBlockedAt: null }
  respondWith(() =>
    reply(
      payload({
        cost: null,
        scheduler: { paused: false, reason: null, budget: null, todayTokens: null, todayBillableTokens: null, ticksBySource: null, skipped: null, countersSince: null, lastTickAt: null, lastSkipReason: null, suppressed: null, pump: null, heartbeat: null },
        latency: { loopLag: empty, slowOps: null, eventReads: null },
        memory: null,
        queue: {
          cachedAt: null,
          stale: false,
          workers: { total: null, succeeded: null, failed: null, timedOut: null, killed: null, running: null, queued: null, successRate: null, timeoutRate: null },
          jobsDirs: { total: null, orphan: null, totalBytes: null, orphanBytes: null },
          git: null,
          disk: null,
          mergeAudit: null,
          error: null,
        },
        anomalies: null,
      }),
    ),
  )
  await app.refreshObserve()

  assert.equal(rowWith("observe-scheduler", "已抑制")[1], "—")
  assert.equal(rowWith("observe-scheduler", "预算")[1], "今天 — / 上限 —")
  assert.equal(rowWith("observe-lag", "最大 / 样本")[1], "— / —")
  assert.equal(rowWith("observe-lag", "超 200ms")[1], "— 次", "a count the reply lacks is a dash even inside a sentence")
  assert.equal(rowWith("observe-queue", "worker 总数")[1], "—")
  assert.match(rowWith("observe-queue", "worker 总数")[2], /成功 — · 失败 —/)
  assert.equal(rowWith("observe-queue", "在跑 / 排队")[1], "— / —")
  assert.equal(rowWith("observe-queue", "成功率 / 超时率")[1], "— / —")
  assert.equal(rowWith("observe-storage", "job 目录")[1], "—")
  assert.match(rowWith("observe-storage", "job 目录")[2], /孤儿 — 个 · 孤儿 — \/ 共 —/)
  assert.deepEqual(rowsOf("observe-memory"), [], "a memory block that did not arrive renders nothing rather than zeros")
  assert.deepEqual(rowsOf("observe-cost"), [])
  assert.equal(textOf("observe-stamp"), `生成 ${stampOf(Date.parse("2026-05-01T06:30:00.000Z"))} · 近 7 天`)
  assert.equal(node("observe-window").hidden, true, "no anomalies reply means no window line to show")
})

test("the daily chart is drawn from calls with no chart library", async () => {
  await paint()
  const bars = rowsOf("observe-days")
  assert.equal(bars.length, 2)

  const track = (bars[0].children as FakeElement[])[0]
  const bar = (track.children as FakeElement[])[0]
  assert.match(track.className, /\bobserve-track\b/)
  assert.match(bar.className, /\bobserve-bar\b/)
  assert.equal(bar.style.height, "50%", "4 calls against a peak of 8 is half the track")
  const tallest = ((bars[1].children as FakeElement[])[0].children as FakeElement[])[0]
  assert.equal(tallest.style.height, "100%")
  assert.match(tallest.className, /\bis-peak\b/, "the peak day is the one mark the accent may carry")

  const labels = bars.map((row) => flat((row.children as FakeElement[])[1]))
  assert.deepEqual(labels, ["29", "30"], "each bar is dated by its day of the month")
  assert.match(bars[0].title, /2026-04-29 · 4 次 · prompt 1\.0k/, "the bar keeps its full numbers in the tooltip")
  assert.match(workCss, /\.observe-track \{[\s\S]*?height: var\(--space-6\);/, "the track is a fixed 32px box, so a percentage bar has a floor to stand on")
  assert.doesNotMatch(observeJs, /from "\.\/vendor/, "the chart is CSS, not a vendored charting library")
})

test("the data-quality notes are listed, never folded away", async () => {
  await paint()
  const notes = rowsOf("observe-notes").map(flat)
  assert.deepEqual(notes, ["cachedTokens 只在增量读取时上报", "avg7d 少了 2026-04-23 那天"], "every note the reply carries reaches the page")
})

test("the scheduler shows the tick and skip split, the budget and the suppressed count", async () => {
  await paint()
  assert.deepEqual(cellsOf("observe-ticks").map((cells) => cells.slice(0, 2)), [
    ["tick · heartbeat", "12"],
    ["tick · wake", "7"],
    ["跳过 · budget", "3"],
  ])
  assert.deepEqual(rowWith("observe-scheduler", "预算").slice(0, 2), ["预算", "今天 3.4M / 上限 6.0M"])
  assert.match(rowWith("observe-scheduler", "预算")[2], /计费 2\.0M/)
  assert.equal(rowWith("observe-scheduler", "暂停")[1], "是 · budget", "a paused scheduler names its reason")
  assert.equal(rowWith("observe-scheduler", "上次跳过")[1], "今日预算用完")
  assert.equal(rowWith("observe-scheduler", "已抑制")[1], "2")
})

test("epoch milliseconds and ISO strings are each formatted in their own way", async () => {
  await paint()
  assert.equal(rowWith("observe-scheduler", "上次 tick")[1], stampOf(1_775_000_000_000), "an epoch millisecond loses its leading 1970 and reads as a real time")
  assert.equal(rowWith("observe-scheduler", "计数起点")[1], stampOf(1_770_000_000_000))
  assert.equal(rowWith("observe-heartbeat", "检查 / 派单")[1], `${stampOf(Date.parse("2026-05-01T06:29:00.000Z"))} / ${stampOf(Date.parse("2026-05-01T06:28:00.000Z"))}`)
  assert.equal(rowWith("observe-heartbeat", "tick / 结算")[1], `${stampOf(Date.parse("2026-05-01T06:27:00.000Z"))} / —`, "a settlement that never happened is a dash")
  assert.equal(rowWith("observe-heartbeat", "心跳")[1], "卡住")
  assert.equal(rowWith("observe-heartbeat", "上次错误")[1], "llm 429")

  respondWith(() => reply(payload({ scheduler: { paused: false, reason: null, budget: null, todayTokens: 0, todayBillableTokens: 0, ticksBySource: {}, skipped: {}, countersSince: null, lastTickAt: null, lastSkipReason: null, suppressed: null, pump: null, heartbeat: null } })))
  await app.refreshObserve()
  assert.equal(rowWith("observe-scheduler", "上次 tick")[1], "—", "a tick that never happened is a dash")
  assert.doesNotMatch(textOf("observe-scheduler"), /1970/, "no null timestamp is ever printed as the epoch")
  assert.equal(rowWith("observe-scheduler", "预算")[1], "今天 0 / 上限 —", "a measured zero and a missing budget are told apart on one line")
})

test("ready work with nothing to pump is called out on its own line", async () => {
  await paint()
  assert.equal(node("observe-pump-flag").hidden, false)
  assert.match(node("observe-pump-flag").textContent, /ready 5 个可跑，pumpable 0/)
  assert.equal(rowWith("observe-pump", "ready / pumpable")[1], "5 / 0")

  const pumped = pumpBlock({ pumpable: 3, backoffFailures: 0, wakesToday: 1, lastReason: null, lastReasonAt: null })
  respondWith(() => reply(payload({ scheduler: schedulerBlock({ pump: pumped }) })))
  await app.refreshObserve()
  assert.equal(node("observe-pump-flag").hidden, true, "nothing is flagged while there is work to pump")

  respondWith(() => reply(payload({ scheduler: schedulerBlock({ pump: { ...pumped, ready: 0, pumpable: 0 } }) })))
  await app.refreshObserve()
  assert.equal(node("observe-pump-flag").hidden, true, "an idle pump is not the defect")

  assert.match(workCss, /\.observe-flag \{[\s\S]*?color: var\(--fail\);/, "the flag paints in the fail ink, not the note ink")
})

test("loop lag keeps its zero sample and dashes every percentile it lacks", async () => {
  await paint()
  assert.equal(rowWith("observe-lag", "p50 / p95 / p99")[1], "0ms / — / —", "a measured 0ms p50 is a number; the two percentiles that never arrived are dashes")
  assert.equal(rowWith("observe-lag", "最大 / 样本")[1], "180ms / 90")
  assert.equal(rowWith("observe-lag", "loopLag")[1], "采样中")
  assert.match(rowWith("observe-lag", "超 200ms")[1], /0 次/)
  assert.match(rowWith("observe-lag", "超 200ms")[2], /阻塞 1 次/)
})

test("the slow-op list is capped and says it carries no percentiles", async () => {
  const ops = Array.from({ length: 12 }, (_, index) => slowOp({ op: `op-${index}` }))
  respondWith(() => reply(payload({ latency: { loopLag: null, slowOps: { enabled: true, thresholdMs: 200, total: 12, ops }, eventReads: null } })))
  await app.refreshObserve()
  const rows = cellsOf("observe-slow")
  assert.equal(rows.length, 1 + 8, "eight operations, plus the summary row")
  assert.equal(rows[1][0], "op-0")
  assert.equal(rows[1][1], "均 300ms · 最大 400ms", "an op row carries the mean and the maximum, the two numbers the reply does have")
  assert.match(html, /只有均值与最大值，没有分位/, "the page states in markup that slow ops carry no percentiles")
  assert.equal(rows[0][1], "阈值 200ms · 共 12 次")
})

test("each event read bucket shows its average cost per read", async () => {
  await paint()
  const reads = cellsOf("observe-reads")
  assert.equal(reads.length, 5)
  assert.equal(reads[1][0], "hit")
  assert.match(reads[2][2], /均 100ms/, "400ms across 4 reads is 100ms a read: the full bucket is readable per read")
  assert.match(reads[2][2], /rows 400/)
  assert.equal(reads[3][1], "0 次", "an incr bucket with zero reads is a zero")
  assert.match(reads[3][2], /均 —/, "with no reads there is no average, and the cell says so instead of dividing by zero")
  assert.equal(reads[4][0], "window")
})

test("memory counts keep the never-recalled share visible", async () => {
  await paint()
  assert.equal(rowWith("observe-memory", "从未回忆")[1], "25%")
  assert.equal(rowWith("observe-memory", "从未回忆")[2], "30 条")
  assert.match(rowWith("observe-memory", "记忆")[1], /120 条/)
  assert.match(rowWith("observe-memory", "记忆")[2], /边 44 · embedding 120 · 摘要 6/)
  assert.equal(rowWith("observe-memory", "上次整理")[1], stampOf(Date.parse("2026-04-30T22:00:00.000Z")))

  respondWith(() => reply(payload({ memory: { memories: 10, neverRecalled: 0, neverRecalledRatio: 0, edges: 0, embeddings: null, summaries: null, lastDreamAt: null, dreams: null } })))
  await app.refreshObserve()
  assert.equal(rowWith("observe-memory", "从未回忆")[1], "0.0%", "a measured zero share is not a dash")
  assert.match(rowWith("observe-memory", "记忆")[2], /embedding —/, "a count the reply lacks is a dash")
})

test("dream failures, the streak and the last ten runs are all on the page", async () => {
  const recent = Array.from({ length: 12 }, (_, index) => dreamRun(index + 1))
  respondWith(() => reply(payload({ memory: memoryBlock({ dreams: dreamsBlock({ recent }) }) })))
  await app.refreshObserve()
  const cells = cellsOf("observe-memory")
  assert.equal(cells.length, 3 + 2 + 1 + 10, "three memory rows, two dream rows, the batch scale, then ten runs and not twelve")
  assert.match(rowWith("observe-memory", "做梦")[2], /失败 4 · 失败率 10%/)
  assert.equal(rowWith("observe-memory", "连续失败")[1], "2")
  assert.match(rowWith("observe-memory", "连续失败")[2], new RegExp(`重试 ${stampOf(Date.parse("2026-05-01T07:00:00.000Z"))}`))
  assert.equal(rowWith("observe-memory", "批次缩放")[1], "0.5")
  const firstRun = cells.find((row) => row[0] === stampOf(Date.parse("2026-04-30T01:00:00.000Z")))
  assert.ok(firstRun !== undefined, "each run is dated by its start")
  assert.equal(firstRun[1], "1.0s", "a run of 1001ms reads as a duration")
  assert.match(firstRun[2], /新增 1 · 合并 2 · 替代 1 · 教训 3/)
})

test("the queue block is the expensive one: it says how old its cache is and offers a recompute", async () => {
  await paint()
  assert.equal(textOf("observe-cache"), `缓存 ${stampOf(Date.parse("2026-05-01T06:20:00.000Z"))} · 过期`)
  assert.equal(node("observe-recalc").hidden, false, "a stale cache offers the one button that refreshes it")
  assert.match(html, /id="observe-recalc" type="button" hidden>立即重算</, "the button says what it does")
  assert.match(textOf("observe-storage"), /孤儿 1,176 个/, "the orphan count is the headline of this block")
  assert.match(textOf("observe-storage"), /孤儿 4\.7GB \/ 共 5\.2GB/, "and so is what those orphans weigh")
  assert.match(textOf("observe-queue"), /成功率 \/ 超时率 75% \/ 5\.0%/)
  assert.deepEqual(cellsOf("observe-storage").map((cells) => cells[0]), ["job 目录", "worktree", "记忆库", "store.sqlite", "events.jsonl", "jobs", "worktrees"])
  assert.equal(rowWith("observe-audit", "合并审计")[1], "有缺口")
  assert.match(rowWith("observe-audit", "合并审计")[2], /合并 10 · 已审 8 · 未审 2 · 覆盖 80%/)

  respondWith(() => reply(payload({ queue: queueBlock({ stale: false, cachedAt: null }) })))
  await app.refreshObserve()
  assert.equal(node("observe-recalc").hidden, true, "a fresh cache hides the button again")
  assert.equal(textOf("observe-cache"), "缓存 — · 新鲜", "a cache with no timestamp says so instead of inventing one")
})

test("a queue that could not be read shows the reason instead of a row of zeros", async () => {
  respondWith(() => reply(payload({ queue: { cachedAt: null, stale: false, workers: null, jobsDirs: null, git: null, disk: null, mergeAudit: null, error: "du probe timed out" } })))
  await app.refreshObserve()
  assert.equal(node("observe-queue-error").hidden, false)
  assert.match(node("observe-queue-error").textContent, /队列读不到：du probe timed out/)
  assert.deepEqual(rowsOf("observe-queue"), [], "nothing is rendered as a zero when the read itself failed")
  assert.deepEqual(rowsOf("observe-storage"), [])
  assert.equal(rowsOf("observe-audit").length, 0)
  assert.equal(node("observe-recalc").hidden, true)
})

test("a rotated log says how much it still covers", async () => {
  await paint()
  assert.equal(node("observe-window").hidden, false)
  assert.equal(
    node("observe-window").textContent,
    `日志只覆盖 12 小时，历史已被 rotate 掉 · 自 ${stampOf(Date.parse("2026-04-30T18:00:00.000Z"))} 至 ${stampOf(Date.parse("2026-05-01T06:00:00.000Z"))}`,
    "the reader is told the window is short and what the window is",
  )
  assert.deepEqual(cellsOf("observe-anomalies").map((cells) => cells.slice(0, 2)), [["吞掉的错误", "7"]])
  assert.match(cellsOf("observe-anomalies")[0][2], new RegExp(`${stampOf(Date.parse("2026-05-01T05:30:00.000Z"))} · catch \\{\\}`))

  respondWith(() => reply(payload({ anomalies: { window: { from: "2026-04-30T18:00:00.000Z", to: "2026-05-01T06:00:00.000Z" }, truncated: false, counts: [] } })))
  await app.refreshObserve()
  assert.match(node("observe-window").textContent, /^窗口 自 /, "a complete log says so instead of warning about rotate")
  assert.doesNotMatch(node("observe-window").textContent, /rotate/)
})

test("the immediate recompute asks the endpoint for a fresh read", async () => {
  await paint()
  app.startObserve()
  await settle()
  app.stopObserve()
  resetRequests()
  const button = node("observe-recalc")
  const handlers = button.handlers.get("click") ?? []
  assert.equal(handlers.length, 1, "the button is wired once")
  for (const handler of handlers) handler({})
  await settle()
  const calls = observeCalls()
  assert.equal(calls.length, 1, "one click is one read")
  assert.equal(calls[0], "/api/observe?fresh=1", "the recompute carries the fresh flag, the poll does not")
})

test("the page polls only while it is open, once every thirty seconds", async () => {
  await paint()
  const before = observeCalls().length
  assert.equal(app.OBSERVE_POLL_MS, 30_000)
  assert.equal(app.startObserve(), true)
  await settle()
  const opened = observeCalls().length
  assert.equal(opened, before + 1, "opening the page reads once immediately")
  tick(29_000)
  await settle()
  assert.equal(observeCalls().length, opened, "nothing is asked before the thirty seconds are up")
  tick(1_000)
  await settle()
  assert.equal(observeCalls().length, opened + 1, "the poll asks once the interval lands")
  assert.equal(app.stopObserve(), true)
  tick(300_000)
  await settle()
  assert.equal(observeCalls().length, opened + 1, "closing the page stops the poll")
  assert.equal(app.stopObserve(), false, "stopping an already stopped poll is a no-op")
})

test("a failed read keeps the last numbers on screen and adds the failure line", async () => {
  await paint()
  assert.equal(node("observe-error").hidden, true)
  respondWith(() => reply({ error: "observe is down" }, 500))
  assert.equal(await app.refreshObserve(), false)
  assert.equal(node("observe-error").hidden, false, "the failure is stated, not swallowed")
  assert.match(html, /观测拉不到/, "the markup names the usual cause")
  assert.equal(rowsOf("observe-cost").length, 3, "the last good numbers stay instead of turning into dashes")
  assert.equal(node("observe-empty").hidden, true, "a failure is not an empty state")
})

test("every id the page reads is declared in the markup and registered once", () => {
  const used = new Set<string>()
  for (const match of observeJs.matchAll(/els\.(observe[A-Z][A-Za-z]*)/g)) used.add(match[1] ?? "")
  assert.ok(used.size >= 20, `the module reaches ${used.size} nodes`)

  const kebab = (key: string): string => `observe${key.slice("observe".length).replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`
  for (const key of used) {
    const id = kebab(key)
    assert.equal((html.match(new RegExp(`id="${id}"`, "g")) ?? []).length, 1, `index.html declares #${id} exactly once`)
    assert.match(storeJs, new RegExp(`${key}: document\\.getElementById\\("${id}"\\)`), `store.js registers ${key} for #${id}`)
  }
  for (const id of ["observe-empty", "observe-error", "observe-queue-error"]) {
    assert.equal((html.match(new RegExp(`id="${id}"`, "g")) ?? []).length, 1, `#${id} is declared once`)
  }
})

test("the page is a work-column page like the other four, with no rail counter of its own", () => {
  const page = html.indexOf('data-work-page="observe"')
  assert.ok(page > 0, "the work column carries the observe page")
  assert.match(html.slice(page - 200, page + 80), /<section class="work-page" data-work-page="observe" aria-label="observe" hidden>/, "it starts hidden like every other page")

  const row = html.indexOf('data-work-open="observe"')
  assert.ok(row > 0, "the rail carries an observe row")
  const markup = html.slice(row - 120, row + 260)
  assert.match(markup, /class="side-title side-entry"/)
  assert.match(markup, /aria-current="false"/)
  assert.match(markup, /<span class="side-name">观测<\/span>/)
  assert.match(markup, /data-icon="refresh"/, "the row draws one of the icons the sheet registers")
  assert.match(icons, /"refresh":/, "and that name is a real icon, so boot keeps the span")
  assert.equal(markup.includes("side-count"), false, "观测 has no counter: its data is too expensive to poll with the rail")

  assert.match(html, /<p class="panel-empty" id="observe-empty" hidden>还没有观测数据<\/p>/, "the empty state is the faint one-line class, never the failure class")
  assert.match(html, /<p class="panel-note is-fail" id="observe-error" hidden>/, "the failure line keeps the failure class")
})
