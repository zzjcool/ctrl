import assert from "node:assert/strict"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { readCompactionStatus } from "../../src/memory/compaction-status.ts"
import { element, loadApp, reply, requests, resetRequests, respondWith, tick } from "./app-module.ts"
import type { FakeElement } from "./app-module.ts"
import { rmTreeSync } from "../support/scratch.ts"

process.env.TZ = "Asia/Shanghai"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const webDir = path.join(repoRoot, "src/web/public")
const html = readFileSync(path.join(webDir, "index.html"), "utf8")
const observeJs = readFileSync(path.join(webDir, "observe.js"), "utf8")
const chartsJs = readFileSync(path.join(webDir, "charts.js"), "utf8")
const uiJs = readFileSync(path.join(webDir, "ui.js"), "utf8")
const formatJs = readFileSync(path.join(webDir, "format.js"), "utf8")
const storeJs = readFileSync(path.join(webDir, "store.js"), "utf8")
const workCss = readFileSync(path.join(webDir, "work.css"), "utf8")
const uiCss = readFileSync(path.join(webDir, "ui.css"), "utf8")
const icons = readFileSync(path.join(webDir, "icons.js"), "utf8")

const app = await loadApp()

function node(id: string): FakeElement {
  const found = element(id)
  assert.ok(found !== undefined, `index.html has no #${id}`)
  return found
}

function isElement(value: unknown): value is FakeElement {
  return Boolean(value) && typeof value === "object" && typeof (value as FakeElement).className === "string"
}

function flat(value: unknown): string {
  if (!isElement(value)) return ""
  const parts = [typeof value.textContent === "string" ? value.textContent : ""]
  for (const child of Array.isArray(value.children) ? value.children : []) parts.push(flat(child))
  return parts
    .filter((part) => part !== "")
    .join(" ")
    .trim()
}

function textOf(id: string): string {
  return flat(node(id))
}

function kidsOf(id: string): FakeElement[] {
  return ((node(id).children ?? []) as unknown[]).filter(isElement)
}

function within(id: string, selector: string): FakeElement[] {
  return node(id).querySelectorAll(selector) as FakeElement[]
}

function textsOf(id: string, selector: string): string[] {
  return within(id, selector).map((child) => String(child.textContent ?? ""))
}

function cellTexts(row: FakeElement): string[] {
  return ((row.children ?? []) as unknown[]).filter(isElement).map(flat).filter((text) => text !== "")
}

function segmentsOf(bar: FakeElement): FakeElement[] {
  return ((bar.children ?? []) as unknown[]).filter(isElement)
}

function widthsOf(bar: FakeElement): string[] {
  return segmentsOf(bar).map((segment) => String(segment.style.width))
}

function trendCells(row: FakeElement): string[] {
  return ((row.children ?? []) as unknown[]).filter(isElement).map((cell) => flat(cell))
}

function trendWidths(): string[] {
  const found: string[] = []
  const walk = (parent: FakeElement): void => {
    for (const child of ((parent.children ?? []) as unknown[]).filter(isElement)) {
      const width = String(child.style.width ?? "")
      if (width !== "") found.push(width)
      walk(child)
    }
  }
  walk(node("observe-trend"))
  return found
}

function findClass(root: FakeElement, name: string): FakeElement | undefined {
  for (const child of ((root.children ?? []) as unknown[]).filter(isElement)) {
    if (child.className.split(/\s+/).includes(name)) return child
    const deeper = findClass(child, name)
    if (deeper !== undefined) return deeper
  }
  return undefined
}

function widthOf(row: FakeElement, name: string): string {
  const found = findClass(row, name)
  assert.ok(found !== undefined, `the row carries a .${name}`)
  return String(found.style.width)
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
  return { op: "turn.total", count: 3, totalMs: 900, avgMs: 300, maxMs: 400, lastMs: 250, lastAt: "2026-05-01T06:00:00.000Z", ...overrides }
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
      { kind: "wake", calls: 5, promptTokens: 1_000, completionTokens: 200, cachedTokens: 300, ms: 800, cacheHitRate: 1 },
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
    ticksBySource: { ticker: 12, turn: 7 },
    skipped: { overBudget: 3 },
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
    slowOps: { enabled: true, thresholdMs: 200, total: 5, ops: [slowOp(), slowOp({ op: "focus.list" })] },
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

const COMPACTION_NOW = new Date("2026-05-01T06:30:00.000Z")

let compactionFixture: Record<string, unknown> | null = null
function compactionStatus(): Record<string, unknown> {
  if (compactionFixture !== null) return JSON.parse(JSON.stringify(compactionFixture)) as Record<string, unknown>
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-observe-page-"))
  const db = openMemoryDb(memoryDbPath(home))
  try {
    db.prepare(
      "INSERT INTO compaction_runs(id, started_at, ended_at, batch, rounds, ops_accepted, ops_rejected, digested, " +
        "chars_in, chars_out, tokens_in, tokens_out, pending_at_start, stopped, error) " +
        "VALUES ('run-7', '2026-05-01T06:00:00.000Z', '2026-05-01T06:01:00.000Z', '[]', 2, 3, 1, 2, 400, 310, 700, 90, 20, 'no-progress', NULL)",
    ).run()
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('compaction_failures', '2')").run()
    compactionFixture = JSON.parse(JSON.stringify(readCompactionStatus(db, COMPACTION_NOW))) as Record<string, unknown>
    return JSON.parse(JSON.stringify(compactionFixture)) as Record<string, unknown>
  } finally {
    db.close()
    rmTreeSync(home)
  }
}

function memoryBlock(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    memories: 120,
    raw: 30,
    edges: 44,
    summaries: 6,
    compaction: compactionStatus(),
    ...overrides,
  }
}

function queueBlock(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    cachedAt: "2026-05-01T06:20:00.000Z",
    stale: true,
    workers: { total: 40, succeeded: 30, failed: 4, timedOut: 2, killed: 1, running: 1, queued: 2, successRate: 0.75, timeoutRate: 0.05 },
    jobsDirs: {
      total: 1_677,
      orphan: 0,
      totalBytes: 6_150_000_000,
      orphanBytes: 0,
      unrecorded: 0,
      unrecordedBytes: 0,
      preLedger: 1_175,
      preLedgerBytes: 5_040_000_000,
      ledgerStart: "2026-11-30T03:24:58.000Z",
    },
    git: { worktrees: 3, selfBranches: 2, workerBranches: 1, pendingEdits: 0 },
    disk: { memoryDbBytes: 1_000, storeSqliteBytes: 2_000, eventsJsonlBytes: 3_000, jobsBytes: 4_000, worktreesBytes: 5_000 },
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
  return requests.map((call) => call.path).filter((path) => path.startsWith("/api/v1/observe"))
}

const TEXT_IDS = [
  "observe-verdict",
  "observe-checks",
  "observe-tokens",
  "observe-trend",
  "observe-cost",
  "observe-chart",
  "observe-kinds",
  "observe-notes",
  "observe-funnel",
  "observe-pump-flag",
  "observe-budget",
  "observe-ticks",
  "observe-skipped",
  "observe-pump",
  "observe-heartbeat",
  "observe-clock",
  "observe-lag",
  "observe-slow",
  "observe-reads",
  "observe-ring",
  "observe-queue",
  "observe-storage",
  "observe-workers",
  "observe-git",
  "observe-window",
  "observe-anomalies",
]

function viewText(): string {
  return TEXT_IDS.map((id) => textOf(id)).join(" ")
}

test("the frozen reply paints one badge, the check rows and a shape for every block", async () => {
  assert.equal(await paint(), true, "the contract payload is a successful read")

  assert.equal(textOf("observe-stamp"), `生成 ${stampOf(Date.parse("2026-05-01T06:30:00.000Z"))} · 近 7 天`)
  assert.equal(textOf("observe-verdict"), "注意 · 1 项越界", "the badge is one sentence a reader acts on")
  assert.equal(node("observe-verdict").dataset.level, "warn", "the raw level stays on the node for the stylesheet")
  assert.equal(within("observe-verdict", ".ui-dot").length, 1, "the badge carries one status dot")
  assert.equal(kidsOf("observe-checks").length, 2)

  assert.equal(kidsOf("observe-cost").length, 3, "today, yesterday and the seven day average are three cards")
  assert.equal(within("observe-tokens", ".ui-stat").length, 2, "today's input and output tokens are two cells, because cached tokens are a share of the input")
  assert.equal(within("observe-tokens", ".ui-stat-note").length, 0, "and neither cell carries a standing sentence")
  assert.equal(within("observe-chart", ".observe-chart-canvas").length, 1, "the two days are one chart, drawn by the library")
  assert.equal(within("observe-hit", ".ui-row").length, 1, "the cache hit rate is one row with its own meter, not a third component")
  assert.equal(within("observe-hit", ".ui-track").length, 1, "the hit rate is measured against 100%, so it carries a bar")
  assert.equal(within("observe-kinds", ".observe-chart-canvas").length, 1, "the kind split is one chart")
  assert.equal(kidsOf("observe-notes").length, 2, "the data-quality notes are all there, inside the fold")

  assert.equal(kidsOf("observe-funnel").length, 1, "the whole funnel is one labelled line, not four bars")
  assert.equal(within("observe-budget", ".ui-track").length, 1, "the budget is one progress bar")
  assert.equal(kidsOf("observe-ticks").length, 1, "the tick sources are one segmented bar")
  assert.equal(kidsOf("observe-skipped").length, 1, "the skip reasons are one segmented bar")
  assert.equal(within("observe-pump", ".observe-say").length, 2, "two labelled lines: the switch with the scheduler, then the two counters")
  assert.equal(within("observe-heartbeat", ".observe-heart").length, 1)
  assert.equal(within("observe-clock", ".ui-stat").length, 5, "five stamped instants, the duplicate of the dispatch stamp dropped")

  assert.equal(within("observe-lag", ".observe-chart-canvas").length, 1, "the percentiles ride one chart")
  assert.equal(within("observe-slow", ".observe-op").length, 2)
  assert.equal(within("observe-reads", ".ui-row").length, 4, "one row per bucket")

  assert.equal(within("observe-ring", ".observe-say").length, 2, "the memory block is one labelled line plus the compaction line")
  assert.equal(within("observe-ring", ".observe-chart-canvas").length, 0, "the never-recalled ring is gone with its metric")

  assert.equal(within("observe-queue", ".ui-row").length, 1, "the job directory is one stacked bar")
  assert.equal(kidsOf("observe-storage").length, 5, "one bar per volume")
  assert.equal(within("observe-workers", ".ui-row").length, 1, "the worker outcomes are one segmented bar")
  assert.equal(within("observe-git", ".ui-track").length, 1, "worktrees ride a threshold scale")

  assert.equal(kidsOf("observe-anomalies").length, 1, "one tile per counted anomaly")

  assert.equal(node("observe-error").hidden, true, "a good reply hides the failure line")
  assert.equal(node("observe-queue-error").hidden, true, "a queue with no error shows no failure line")
  assert.equal(node("observe-empty").hidden, true, "a painted page is not an empty page")
})

test("the token bill opens the page, and the verdict still lands above the fold", async () => {
  const page = html.indexOf('data-work-page="observe"')
  const cost = html.indexOf('<h2 class="ui-card-title">成本与吞吐</h2>')
  const tokens = html.indexOf('id="observe-tokens"')
  const hit = html.indexOf('id="observe-hit"')
  const stats = html.indexOf('id="observe-cost"')
  const rows = html.indexOf('id="observe-trend"')
  const budget = html.indexOf('id="observe-budget"')
  const verdict = html.indexOf('id="observe-verdict"')
  const checks = html.indexOf('id="observe-checks"')
  const trend = html.indexOf('<h2 class="ui-card-title">成本趋势</h2>')
  const rest = html.indexOf('<h2 class="ui-card-title">调度与泵</h2>')
  assert.ok(cost > page && tokens > cost, "the first card is the token bill and it opens on today's tokens")
  assert.ok(hit > tokens, "then the share of that input that came from the provider's cache")
  assert.ok(stats > hit, "then today, yesterday and the seven day average")
  assert.ok(rows > stats, "then one row per token, under the cards")
  assert.ok(budget > rows, "then what the budget has left")
  assert.ok(verdict > budget && checks > verdict, "and the verdict follows the bill, with nothing between them")
  assert.ok(trend > checks, "the history sits under the verdict: it is the one block that may scroll")
  assert.ok(rest > trend, "the rest of the cards still come after the bill")

  await paint()
  assert.equal(textOf("observe-tokens").startsWith("输入 prompt 3.4M 输出 completion 900k 说明 "), true, "two numbers a reader opens the page for, with nothing standing under them")
  assert.deepEqual(within("observe-tokens", ".ui-fold-line").map(flat), ["输入 prompt：发给模型的内容，含对话历史、指令、工具定义", "输出 completion：模型生成的内容"], "and the words that say what each one is behind one disclosure")
  const cells = within("observe-tokens", ".ui-stat")
  assert.equal(cells.length, 2)
  assert.deepEqual(cells.map((cell) => cell.dataset.tone), ["a", "b"], "each cell is keyed to the series colour its table row uses")
  assert.match(String(cells[0]?.title), /缓存命中 35\.3%/, "the whole bill of today rides the cell's title")
  assert.match(textOf("observe-budget"), /预算 今天已用 2,000,000，还剩 4,000,000/, "and the bill ends on the budget the scheduler holds")
  assert.match(textOf("observe-cost"), /^今天调用 12 昨天调用 — 近 7 天日均 9/, "the three cards are still calls, not tokens")
  assert.equal(within("observe-cost", ".ui-stack").length, 0, "and none of them carries the stacked bar that hid a small token")
  assert.equal(within("observe-trend", ".observe-trend-row").length, 2, "the token rows below them answer today against yesterday against the week")
})

test("each token row reads across four columns, and the last one is today against the week", async () => {
  await paint()
  const rows = within("observe-trend", ".observe-trend-row")
  assert.equal(rows.length, 2, "输入 and 输出 are two rows, because cached is not a third thing spent")
  assert.deepEqual(rows.map(trendCells), [
    ["输入 prompt", "3.4M", "—", "—", "—"],
    ["输出 completion", "900k", "—", "900k", "100.0%"],
  ], "today, yesterday, the seven day average and the ratio between today and that average: a bucket that never arrived leaves the ratio without a denominator")
  assert.deepEqual(rows.map((row) => row.dataset.tone), ["a", "b"], "and each row hangs on the series colour its dot uses")
  assert.deepEqual(trendWidths(), [], "no cell of the trend carries a width: nothing here is normalized to a maximum")
  assert.equal((node("observe-trend").children[0] as FakeElement).tagName, "TABLE", "the block is a table, not a stack of drawn rows")
  assert.match(String((node("observe-trend").children[0] as FakeElement).getAttribute("aria-label")), /近 7 天均值/, "and the table names itself once for a reader landing on it")

  const head = within("observe-trend", ".observe-trend-head")[0]
  assert.equal(head.tagName, "TR")
  assert.equal((head.parentElement as FakeElement).tagName, "THEAD", "the column labels are a header row, not a div")
  assert.deepEqual(((head.children ?? []) as FakeElement[]).map(flat), ["词元 token", "今天", "昨天", "近 7 天均值", "今天 vs 7 日均值"], "the header names the row dimension, in Chinese with the term kept, and one label per column")
  assert.deepEqual(((head.children ?? []) as FakeElement[]).map((cell) => cell.getAttribute("scope")), ["col", "col", "col", "col", "col"], "every one of them is scoped to its column")
  assert.equal((rows[0].parentElement as FakeElement).tagName, "TBODY")
  assert.equal((rows[0].children[0] as FakeElement).getAttribute("scope"), "row", "the token name is scoped to its row, so a reader hears 输入 prompt today 3.4M")
  assert.equal(rows.every((row) => row.getAttribute("role") === null), true, "the row is a table row now, not an image standing in for a sentence")
  assert.equal(within("observe-trend", ".observe-trend-dot").length, 2, "the two rows keep two identity dots")
  assert.equal(within("observe-trend", ".observe-trend-note").length, 0, "a row is one line: what 输入 and 输出 mean is said once, in the fold above")
  assert.equal(within("observe-tokens", ".ui-fold-line").length, 2, "the one place the two names are explained")
  assert.equal(within("observe-trend", ".observe-caption").length, 0, "and the caption that explained the scaling is gone with the scaling")
  assert.doesNotMatch(observeJs, /归一化/, "the module no longer says a bar is measured against a maximum")
  assert.equal(within("observe-trend", ".observe-trend-row").length, 2, "cached is not a third row: it is a share of the input, measured on its own line")
  assert.doesNotMatch(textOf("observe-trend"), /缓存/, "and no cache row sneaks into the component table")
})

test("the cache hit rate is a rate against 100%, read beside yesterday and the week", async () => {
  respondWith(() =>
    reply(
      payload({
        cost: costBlock({
          today: usage({ promptTokens: 10_000_000, cachedTokens: 9_630_000 }),
          yesterday: usage({ calls: 7, promptTokens: 1_000_000, cachedTokens: 500_000 }),
          avg7d: usage({ calls: 9, promptTokens: 2_000_000, cachedTokens: 800_000 }),
        }),
      }),
    ),
  )
  await app.refreshObserve()
  const row = kidsOf("observe-hit")[0]
  assert.deepEqual(cellTexts(row), ["今日缓存命中率", "96.3%"], "9.63M of the 10M input came from the provider's cache, and the row says which day it means")
  assert.equal(widthOf(row, "ui-fill"), "96.3%", "a rate is a length against 100%, not a slice of a pie")
  assert.equal(textOf("observe-hit").includes("输入中从服务商缓存读到的部分：不用重算，通常便宜得多"), true, "and the words that say what a hit is reachable by tapping the row's own disclosure")
  assert.deepEqual(within("observe-hit", ".ui-fold-line").map(flat), ["输入中从服务商缓存读到的部分：不用重算，通常便宜得多", "昨天 50.0% · 近 7 天均值 40.0%"], "what a hit is, and the two numbers beside today, inside one fold")
  assert.equal(within("observe-hit", ".observe-caption").length, 0, "and nothing explains the rate in the open")
  assert.equal(within("observe-hit", ".ui-fold-label")[0]?.textContent, "说明", "the entry is one short label, not a question mark a reader has to hover")
  assert.match(textOf("observe-hit"), /昨天 50\.0% · 近 7 天均值 40\.0%/, "with yesterday and the week beside it")
  assert.equal(within("observe-trend", ".observe-trend-row").length, 2, "the hit rate is not a third component row")
})

test("the ratio column divides today by the week, with no ceiling and no division by zero", async () => {  respondWith(() =>
    reply(
      payload({
        cost: costBlock({
          today: usage({ promptTokens: 3_400_000, completionTokens: 900_000, cachedTokens: 1_200_000 }),
          avg7d: usage({ calls: 9, promptTokens: 6_800_000, completionTokens: 450_000, cachedTokens: 2_400_000 }),
        }),
      }),
    ),
  )
  await app.refreshObserve()
  const ratios = (): string[] => within("observe-trend", ".observe-trend-row").map((row) => trendCells(row)[4])
  assert.deepEqual(ratios(), ["50.0%", "200.0%"], "3.4M of 6.8M and 900k of 450k — a day above the week is not clipped at 100")
  assert.equal(trendCells(within("observe-trend", ".observe-trend-row")[0])[3], "6.8M", "the column the ratio divides by is printed beside it")

  respondWith(() => reply(payload({ cost: costBlock({ avg7d: usage({ calls: 9, promptTokens: 0, completionTokens: 0, cachedTokens: 0 }) }) })))
  await app.refreshObserve()
  assert.deepEqual(ratios(), ["—", "—"], "a seven day average of nothing has no ratio to state, and a dash is not an invented infinity")

  respondWith(() => reply(payload({ cost: costBlock({ today: usage({ promptTokens: 0, completionTokens: 0, cachedTokens: 0 }) }) })))
  await app.refreshObserve()
  assert.deepEqual(ratios(), ["—", "0.0%"], "a measured zero today is nought percent of the week, while a week that never arrived stays a dash")
})

test("a token the reply never carried is a dash, never a zero", async () => {
  respondWith(() => reply(payload({ cost: costBlock({ today: usage({ promptTokens: null, completionTokens: null, cachedTokens: null }) }) })))
  await app.refreshObserve()
  assert.equal(textOf("observe-tokens").startsWith("输入 prompt — 输出 completion — 说明 "), true)
  assert.equal(textOf("observe-hit"), "", "no input tokens means no hit rate to claim, and no invented zero")
  assert.deepEqual(trendCells(within("observe-trend", ".observe-trend-row")[0]), ["输入 prompt", "—", "—", "—", "—"], "today with no prompt tokens is a dash in its own row too, and so is the ratio over it")

  respondWith(() => reply(payload({ cost: costBlock({ today: null }) })))
  await app.refreshObserve()
  assert.deepEqual(kidsOf("observe-tokens"), [], "a bill that did not arrive draws no cells at all")
  assert.deepEqual(trendCells(within("observe-trend", ".observe-trend-row")[1]), ["输出 completion", "—", "—", "900k", "—"], "a bucket that is not there is a dash beside the one that is, and an absent today leaves the ratio a dash")
  assert.deepEqual(trendWidths(), [], "and no column draws a length to make up for it")
  assert.deepEqual(kidsOf("observe-hit"), [], "no bucket carries prompt tokens here, so there is no hit rate to state")
  assert.equal(node("observe-hit").hidden, true, "an empty row folds its slot away instead of leaving a gap in the card")

  const weekBucket = { calls: 9, promptTokens: 1_000_000, completionTokens: 400_000, cachedTokens: 500_000, ms: null }
  respondWith(() => reply(payload({ cost: costBlock({ today: null, yesterday: null, avg7d: weekBucket }) })))
  await app.refreshObserve()
  assert.equal(node("observe-hit").hidden, false, "a rate that arrives again unhides the row")
  assert.equal(within("observe-hit", ".ui-row").length, 1, "a hit rate survives a missing today, because the week still has one")
  assert.equal(within("observe-hit", ".ui-row-value")[0]?.textContent, "—", "today's hit rate is a dash, never a zero it did not measure")
  assert.match(textOf("observe-hit"), /昨天 — · 近 7 天均值 50\.0%/, "and the week's own rate is printed beside it")

  respondWith(() => reply(payload({ cost: { today: null, yesterday: null, avg7d: null, days: [], byKind: [], notes: [] } })))
  await app.refreshObserve()
  assert.deepEqual(kidsOf("observe-trend"), [], "three empty buckets draw no table at all")
  assert.deepEqual(kidsOf("observe-hit"), [], "and no hit rate for buckets that were not drawn")
  assert.equal(node("observe-hit").hidden, true, "and its slot is folded away again")
})

test("a judge row is a dot, the whole metric name, value over threshold and the margin only when it is close", async () => {
  await paint()
  const rows = kidsOf("observe-checks")

  assert.equal(rows[0].dataset.level, "breached")
  assert.match(rows[0].className, /\bis-breached\b/)
  assert.deepEqual(cellTexts(rows[0]).slice(0, 3), ["回忆缓存命中率", "42.0% / 60.0%", "超出 18.0 个百分点"], "a breach states the overshoot itself, not a second conversion of the same two numbers")
  assert.equal(textsOf("observe-checks", ".ui-fold-label")[0], "展开", "the fold is the only way into the detail")
  assert.equal(within("observe-checks", ".ui-dot")[0]?.dataset.level, "fail", "a breach paints the fail dot")
  assert.equal(within("observe-checks", ".ui-track").length, 0, "no bar: two metrics do not share a scale, so the tick it carried said nothing")
  assert.match(textOf("observe-checks"), /命中率低于 60%/, "the backend detail is still in the DOM")
  assert.match(textOf("observe-checks"), new RegExp(`自 ${stampOf(Date.parse("2026-04-30T00:00:00.000Z")).replace(/[/.]/g, "\\$&")}`), "the breach start is a formatted time, not a raw ISO string")

  const more = within("observe-checks", ".observe-more")
  assert.equal(more.length, 1, "only the breached row can be opened")
  assert.equal(more[0]?.tagName, "DETAILS")
  assert.notEqual(more[0]?.open, true, "the detail starts folded")

  assert.equal(rows[1].dataset.level, "within")
  assert.equal(rows[1].className, "observe-check", "a row inside its threshold stays unmarked")
  assert.deepEqual(cellTexts(rows[1]), ["loopLag p99", "42ms / 200ms"], "a healthy row with room to spare keeps the two numbers and drops the restatement: 158ms of room is what 42 over 200 already says")
  assert.equal(viewText().includes("在阈值内"), false, "an explanation for a healthy row is not on the page at all")
  assert.equal(viewText().includes("越低越差"), false, "the direction is the backend's to state, not a standing sentence")
  assert.equal(viewText().includes("越高越差"), false)

  assert.match(workCss, /\.observe-check \{[\s\S]*?grid-template-columns: 8px minmax\(0, 1fr\) auto;/, "the row is a dot column, a name and a value")
  assert.match(workCss, /\.observe-check\.is-breached,[\s\S]*?background: var\(--surface-soft\);/, "the alarm row is marked without changing layout")
  assert.equal(findClass(rows[0], "ui-fill"), undefined, "a breach paints no bar: one scale cannot serve two different metrics")
  assert.equal(findClass(rows[0], "ui-track"), undefined)
  assert.match(uiCss, /\.ui-dot \{[\s\S]*?background: var\(--ok\);[\s\S]*?opacity: 0\.45;/, "a healthy dot is the same ink, quieter")
  assert.match(uiCss, /\.ui-dot\[data-level="fail"\] \{[\s\S]*?background: var\(--fail\);[\s\S]*?opacity: 1;/, "the breach dot is the fail token at full weight, which is black in the light palette")
  assert.match(workCss, /\.observe-check-name \{[^}]*overflow-wrap: anywhere;/, "the metric name wraps instead of being cut")
  assert.doesNotMatch(workCss, /\.observe-check-name \{[^}]*text-overflow: ellipsis;/, "no judge row may end in an ellipsis")
  assert.match(workCss, /\.observe-check-margin \{[\s\S]*?grid-column: 2 \/ -1;/, "the margin is the row's second line, under the name")
})

test("the token table paints no bar and no cell is sized as a share of a maximum", () => {
  assert.match(workCss, /\.observe-trend-table \{[\s\S]*?width: 100%;[\s\S]*?border-collapse: collapse;/, "the trend is a table that fills the card instead of a stack of drawn rows")
  assert.match(workCss, /\.observe-trend-head th \{[\s\S]*?overflow-wrap: anywhere;/, "a column label wraps instead of setting a floor under the phone column")
  assert.match(workCss, /\.observe-trend-table th:first-child,[\s\S]*?white-space: nowrap;/, "the row name is one unbreakable line, so its dot never leaves it alone on a second line")
  assert.match(workCss, /\.observe-trend-table td \{[\s\S]*?white-space: nowrap;/, "a four character number stays on one line, which is the one place a floor is cheap")
  assert.equal(/\.observe-trend-(?:bar|slot|slots|body|figures)\b/.test(workCss), false, "the slot and bar geometry is gone from the sheet")
  assert.doesNotMatch(workCss, /\.observe-trend[a-z-]* \{[^}]*width: (?!100%;)\d+%/, "no rule sizes a trend cell as a percentage of anything; the table fills the card and that is the only 100% there is")
  assert.match(workCss, /\.observe-trend-row\[data-tone="b"\] \.observe-trend-dot \{[^}]*background: var\(--series-2\);/, "输出 paints its dot in the second series hue")
  assert.equal(/\.[a-z-]*trend-note\b/.test(workCss), false, "the second line under a row name is gone from the sheet, so nothing can wrap it there")
  assert.doesNotMatch(workCss, /\.observe-trend-row\[data-tone="c"\]/, "no third component row survives, so no third dot colour either")
  assert.doesNotMatch(workCss, /\.observe-trend[a-z-]* \{[^}]*text-overflow: ellipsis;/, "no token number may end in an ellipsis")
})

test("the deck wraps and the stamp shrinks instead of widening the phone sheet", () => {
  assert.match(
    workCss,
    /\.observe-deck \{[^}]*?flex-wrap: wrap;/,
    "a badge and a stamp that cannot share 296px stack, so the pair never sets a floor under the sheet's width",
  )
  assert.match(
    workCss,
    /\.observe-stamp \{[^}]*?min-width: 0;/,
    "the stamp is a flex child sized by its own text, so it has to be allowed below that text",
  )
  assert.doesNotMatch(
    workCss,
    /\.observe-stamp \{[^}]*?white-space: nowrap;/,
    "nowrap on the stamp is a floor on the deck's width, which is the 11px the phone sheet could not hold",
  )
})

test("a known-bad metric carries a mark and its caveat inside the fold", async () => {
  const bad = check({ metric: "workerTimeoutRate", label: "worker 超时率", value: null, threshold: 0.1, direction: "above", breached: false, detail: "样本不足", since: null, knownBad: "分母只统计今天的 job" })
  respondWith(() => reply(payload({ verdict: { level: "warn", items: [bad] } })))
  await app.refreshObserve()

  const row = kidsOf("observe-checks")[0]
  assert.equal(row?.dataset.known, "bad")
  assert.equal(within("observe-checks", ".ui-dot")[0]?.dataset.level, "warn", "a caveat reads as attention, not as a breach")
  assert.match(textOf("observe-checks"), /指标本身有问题：分母只统计今天的 job/, "the caveat is rendered in full, next to the number it qualifies")
  assert.equal(within("observe-checks", ".observe-more").length, 1, "and it is reachable from the row")
  assert.deepEqual(cellTexts(row).slice(0, 2), ["worker 超时率", "— / 10.0%"], "a metric with no value is a dash, never a zero")
})

test("a null is a dash and a measured zero stays a zero", async () => {
  respondWith(() => reply(payload({ cost: { today: usage({ calls: 0, promptTokens: null, completionTokens: null, cachedTokens: null }), yesterday: null, avg7d: null, days: [], byKind: [], notes: [] } })))
  await app.refreshObserve()

  const cards = kidsOf("observe-cost")
  assert.deepEqual(cellTexts(cards[0]), ["今天调用", "0"], "a measured zero calls is a number")
  assert.deepEqual(cellTexts(cards[1]), ["昨天调用", "—"], "a bucket that is not there is a dash, not a zero")
  assert.deepEqual(cellTexts(cards[2]), ["近 7 天日均", "—"])
  assert.equal((cards[0].children as FakeElement[]).length, 2, "a card is a label and a number: the stacked bar that mixed three tokens is gone")
  assert.equal(within("observe-cost", ".ui-stack").length, 0, "no card draws a bar any more")
  const trend = within("observe-trend", ".observe-trend-row")
  assert.equal(trend.length, 2, "the token table is the one place a token trend is read")
  assert.deepEqual(
    trend.map(trendCells),
    [
      ["输入 prompt", "—", "—", "—", "—"],
      ["输出 completion", "—", "—", "—", "—"],
    ],
    "a bucket with no tokens is a dash in every column, and the ratio over a dash is a dash",
  )
  assert.deepEqual(trendWidths(), [], "and not a bar of no length either")

  respondWith(() => reply(payload({ cost: { today: null, yesterday: null, avg7d: null, days: [], byKind: [{ kind: "chat", calls: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, ms: 0, cacheHitRate: null }], notes: [] } })))
  await app.refreshObserve()
  assert.deepEqual(within("observe-kinds", ".observe-legend-item").map(flat), ["chat 0 次 · 命中 —"], "a kind with no calls is still a zero, and its hit rate is a dash")

  respondWith(() => reply(payload({ cost: { today: null, yesterday: null, avg7d: null, days: [], byKind: [{ kind: "turn", calls: 1, promptTokens: 0, completionTokens: 0, cachedTokens: 0, ms: 0, cacheHitRate: 1 }], notes: [] } })))
  await app.refreshObserve()
  assert.deepEqual(within("observe-kinds", ".observe-legend-item").map(flat), ["回合 turn 1 次 · 100% · 命中 100.0%"])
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
          jobsDirs: {
            total: null,
            orphan: null,
            totalBytes: null,
            orphanBytes: null,
            unrecorded: null,
            unrecordedBytes: null,
            preLedger: null,
            preLedgerBytes: null,
            ledgerStart: null,
          },
          git: null,
          disk: null,
          error: null,
        },
        anomalies: null,
      }),
    ),
  )
  await app.refreshObserve()

  assert.equal(textOf("observe-funnel"), "", "a pump that did not arrive draws no funnel")
  assert.equal(textOf("observe-pump"), "", "and no mini row of zeros")
  assert.match(textOf("observe-budget"), /^预算 未设上限/, "a scheduler with no cap says so in words, never a dash standing where a sentence goes")
  assert.match(textOf("observe-lag"), /p50 — p95 — p99 — 最大 — 阈值 200ms/, "each percentile names itself and carries its own number or dash")
  assert.match(textOf("observe-lag"), /采样数 — · 200ms 以上 — 条 · 阻塞 — 次/)
  assert.match(textOf("observe-queue"), /^任务目录 — \/ — 表之前 — 没记录 — 有记录 — 历史 — · 可疑 — · 共 — 个$/, "a directory whose weights did not arrive is all dashes")
  assert.match(textOf("observe-workers"), /^子任务 worker — 成功 — 失败 — 超时 — 杀掉 — 在跑 — · 排队 — · 成功率 — · 超时率 —$/, "every worker outcome is named, even when its count did not arrive")
  assert.equal(textOf("observe-git"), "", "a git block that did not arrive draws no scale")
  assert.deepEqual(kidsOf("observe-storage"), [])
  assert.deepEqual(kidsOf("observe-ring"), [], "a memory block that did not arrive renders nothing rather than zeros")
  assert.deepEqual(kidsOf("observe-cost"), [])
  assert.equal(textOf("observe-stamp"), `生成 ${stampOf(Date.parse("2026-05-01T06:30:00.000Z"))} · 近 7 天`)
  assert.equal(node("observe-window").hidden, true, "no anomalies reply means no window mark to show")
  assert.equal(within("observe-clock", ".ui-stat").length, 5, "five stamp cells, each a dash")
  assert.match(textOf("observe-clock"), /上次调度轮 — 计数起点 —/)
})

test("the daily chart is a library bar chart with a unit, a legend and today in the accent", async () => {
  await paint()
  const canvas = within("observe-chart", ".observe-chart-canvas")[0]
  assert.ok(canvas !== undefined, "the daily calls are drawn by the charting library, not by hand")
  assert.equal(canvas.getAttribute("role"), "img", "one canvas is one image for a screen reader")
  assert.match(String(canvas.getAttribute("aria-label")), /近 2 天/, "the label states what the chart is")
  assert.match(String(canvas.getAttribute("aria-label")), /最高 8 次/, "and the number a reader would otherwise have to measure")
  assert.match(String(canvas.getAttribute("aria-label")), /最近一天 8 次/)

  const legend = within("observe-chart", ".observe-legend-item").map(flat)
  assert.deepEqual(legend, ["2026-04-30 8 次", "其他天"], "the legend names the accent bar and the rest")
  assert.equal(within("observe-chart", ".observe-chart-title")[0]?.textContent, "每日调用次数 · 近 2 天", "the chart carries its own title")

  assert.match(observeJs, /from "\.\/charts\.js"/, "the page builds through one chart module")
  assert.match(chartsJs, /const CHART_SRC = "\/vendor\/chartjs\/chart\.umd\.min\.js"/, "and that module loads the vendored library on demand")
  assert.doesNotMatch(observeJs, /from "\.\/vendor/, "the page never imports the library into the first paint")
  assert.doesNotMatch(html, /chart\.umd\.min\.js/, "index.html carries no script tag for it")
  assert.match(chartsJs, /chartLoad \?\?= chartScript\(\)/, "the library is fetched once, on the first chart that is built")
  assert.match(chartsJs, /CHART_ADAPTER_SRC = "\/vendor\/chartjs-adapter-date-fns\/chartjs-adapter-date-fns\.bundle\.min\.js"/, "and the vendored date-fns adapter loads beside chart.js")
  assert.match(chartsJs, /resolve\(globalThis\.Chart/, "only a real script load hands the page the global it draws with")
})
test("the data-quality notes are folded away by default, never dropped", async () => {
  await paint()
  const notes = kidsOf("observe-notes").map(flat)
  assert.deepEqual(notes, ["cachedTokens 只在增量读取时上报", "avg7d 少了 2026-04-23 那天"], "every note the reply carries reaches the page")
  assert.match(html, /<details class="ui-fold">\s*<summary class="ui-fold-label">数据说明<\/summary>/, "a closed disclosure holds them")
})

test("the scheduler shows the funnel, the tick and skip split, the budget and the heartbeat", async () => {
  await paint()
  const funnel = kidsOf("observe-funnel")[0]
  assert.equal(funnel.className, "observe-dist", "the funnel is the same labelled line the tick and skip splits use")
  assert.deepEqual(within("observe-funnel", ".observe-dist-item").map(flat), ["就绪 5", "可泵 0", "已泵 1", "已起 worker 2"], "every step is named in Chinese with the term kept beside it in the fold")
  assert.equal(within("observe-funnel", ".ui-track").length, 0, "no bar: the steps do not share a scale worth measuring")
  assert.equal(within("observe-funnel", ".ui-fill").length, 0, "and no empty slot standing in for a zero")
  assert.equal(within("observe-funnel", ".observe-dist-total").length, 0, "a funnel has no total to print")

  const ticks = kidsOf("observe-ticks")[0]
  assert.deepEqual(cellTexts(ticks).slice(0, 2), ["调度轮次", "19"], "the line names a schedule pass and how many of them there were")
  assert.deepEqual(within("observe-ticks", ".observe-dist-item").map(flat), ["定时轮 12", "回合 7"], "and names every trigger with its count: the timer and the turn signal are now different words")
  const skipped = kidsOf("observe-skipped")[0]
  assert.deepEqual(cellTexts(skipped).slice(0, 2), ["跳过", "3"])
  assert.deepEqual(within("observe-skipped", ".observe-dist-item").map(flat), ["超预算 3"], "a skip reason is named, not a colour nobody can name")
  assert.equal(within("observe-skipped", ".ui-stack").length, 0, "no unlabelled stacked bar survives")

  const budget = kidsOf("observe-budget")[0]
  assert.equal(flat(budget), "预算 今天已用 2,000,000，还剩 4,000,000", "the billable spend against the cap, as a sentence with no bare A / B fraction")
  assert.equal(widthOf(node("observe-budget"), "ui-fill"), "33.3%", "2.0M of a 6M budget, and those are the tokens the scheduler pauses on")
  assert.doesNotMatch(textOf("observe-budget"), /3\.4M|1,253/, "the non-billable count is never the numerator")
  assert.match(textOf("observe-budget"), /口径：只统计调度器（kind=scheduler）这一类的计费 token，缓存部分按服务商折算。/, "what the number is made of")
  assert.match(textOf("observe-budget"), /后果：超过上限后调度器暂停派单，直到重置。/, "what happens when it runs out")
  assert.match(textOf("observe-budget"), /重置：每天按本地日期零点重新计数。/, "and when it comes back")
  assert.match(textOf("observe-budget"), /不计费口径的今天 3,400,000（含缓存命中，比计费口径多）；已抑制日志 2 条/, "the raw count still reaches the page, labelled as the other scale")
  assert.equal(within("observe-budget", ".observe-caption").length, 0, "and none of it stands in the open")
  assert.deepEqual(within("observe-budget", ".ui-fold-label").map(flat), ["怎么算的"], "one short entry holds the whole how-it-is-counted block")
  assert.deepEqual(within("observe-budget", ".ui-fold-line").map(flat), [
    "口径：只统计调度器（kind=scheduler）这一类的计费 token，缓存部分按服务商折算。",
    "后果：超过上限后调度器暂停派单，直到重置。",
    "重置：每天按本地日期零点重新计数。",
    "不计费口径的今天 3,400,000（含缓存命中，比计费口径多）；已抑制日志 2 条",
  ], "in that order, and nothing is lost on the way in")

  respondWith(() => reply(payload({ scheduler: schedulerBlock({ budget: 1_000_000, todayBillableTokens: 1_200_000 }) })))
  await app.refreshObserve()
  assert.equal(flat(kidsOf("observe-budget")[0]), "预算 今天已用 1,200,000，超出 200,000", "a spent cap is an overrun in words, not a fraction above one")
  assert.equal(widthOf(node("observe-budget"), "ui-fill"), "100%", "the bar cannot grow past its track, so it fills it")
  assert.equal(kidsOf("observe-budget")[0].dataset.level, "over", "and the sentence takes the fail ink the stylesheet keys on")

  assert.match(textOf("observe-pump"), /开关 已开/, "a switch says what it is, not a bare 开")
  assert.match(textOf("observe-pump"), /调度 已暂停/, "a paused scheduler names its state in a phrase")
  assert.match(textOf("observe-pump"), /连续失败 1/)
  assert.match(textOf("observe-pump"), /今日唤醒 4 \/ 24/)
  assert.equal(textsOf("observe-pump", ".ui-fold-label")[0], "原因", "the last reason is folded, not a row of prose")
  assert.match(textOf("observe-pump"), /暂停原因：当天计费预算用完/, "a pause states why, in words, inside the same fold")
})

test("epoch milliseconds and ISO strings are each formatted in their own way", async () => {
  await paint()
  assert.match(textOf("observe-clock"), new RegExp(`上次调度轮 ${stampOf(1_775_000_000_000)}`), "an epoch millisecond loses its leading 1970 and reads as a real time")
  assert.match(textOf("observe-clock"), new RegExp(`计数起点 ${stampOf(1_770_000_000_000)}`))
  assert.match(textOf("observe-clock"), new RegExp(`心跳检查 ${stampOf(Date.parse("2026-05-01T06:29:00.000Z"))}`))
  assert.match(textOf("observe-clock"), /心跳结算 —/, "a settlement that never happened is a dash")
  assert.match(textOf("observe-heartbeat"), /心跳 卡住/)
  assert.equal(within("observe-heartbeat", ".ui-dot")[0]?.dataset.level, "fail", "a blocked heartbeat is the fail dot")
  assert.match(textOf("observe-heartbeat"), /上次错误：llm 429/, "the error is reachable from the status dot")
  assert.doesNotMatch(textOf("observe-clock"), /1970/, "no null timestamp is ever printed as the epoch")
  assert.doesNotMatch(textOf("observe-clock"), /1[0-9]{12}/, "no raw epoch digits survive")

  respondWith(() => reply(payload({ scheduler: { paused: false, reason: null, budget: null, todayTokens: 0, todayBillableTokens: 0, ticksBySource: {}, skipped: {}, countersSince: null, lastTickAt: null, lastSkipReason: null, suppressed: null, pump: null, heartbeat: null } })))
  await app.refreshObserve()
  assert.match(textOf("observe-clock"), /上次调度轮 —/)
  assert.match(textOf("observe-budget"), /^预算 未设上限/, "a measured zero under no cap is still no cap, and the sentence says it")
})

test("ready work with nothing to pump is called out on its own mark", async () => {
  await paint()
  assert.equal(node("observe-pump-flag").hidden, false)
  assert.equal(node("observe-pump-flag").textContent, "断流")
  const marked = within("observe-funnel", ".observe-dist-item").filter((item) => item.dataset.level === "fail")
  assert.deepEqual(marked.map(flat), ["可泵 0"], "the empty pumpable step is the mark, and the only one")
  assert.match(workCss, /\.observe-dist-item\[data-level="fail"\] \.observe-dist-count \{[\s\S]*?color: var\(--fail\);/, "and it paints in the fail ink")

  const pumped = pumpBlock({ pumpable: 3, backoffFailures: 0, wakesToday: 1, lastReason: null, lastReasonAt: null })
  respondWith(() => reply(payload({ scheduler: schedulerBlock({ pump: pumped }) })))
  await app.refreshObserve()
  assert.equal(node("observe-pump-flag").hidden, true, "nothing is flagged while there is work to pump")

  respondWith(() => reply(payload({ scheduler: schedulerBlock({ pump: { ...pumped, ready: 0, pumpable: 0 } }) })))
  await app.refreshObserve()
  assert.equal(node("observe-pump-flag").hidden, true, "an idle pump is not the defect")

  assert.match(workCss, /\.observe-flag \{[\s\S]*?color: var\(--fail\);/, "the flag paints in the fail ink, not the note ink")
})

test("loop lag names every percentile with its number and draws the threshold as a line", async () => {
  await paint()
  assert.deepEqual(
    within("observe-lag", ".observe-legend-item").map(flat),
    ["p50 0ms", "p95 —", "p99 —", "最大 180ms", "阈值 200ms"],
    "a measured 0ms p50 is a number; the two percentiles that never arrived are dashes; the threshold sits on the same axis",
  )
  assert.match(textOf("observe-lag"), /采样数 90 · 200ms 以上 0 条 · 阻塞 1 次/, "three self-contained counts with their units, so no number reads as part of the next label")
  const rule = within("observe-lag", ".observe-legend-item").filter((item) => (item.children as FakeElement[])[0]?.dataset.shape === "rule")
  assert.deepEqual(rule.map(flat), ["阈值 200ms"], "the threshold carries a rule, not a filled box, in the legend")

  respondWith(() => reply(payload({ latency: latencyBlock({ loopLag: { enabled: true, samples: 500, p50Ms: 2.2313339710235596, p95Ms: 368.4221251010895, p99Ms: 760.4868330955505, maxMs: 980.618084192276, over200: 61, blockedCount: 808, lastBlockedAt: null } }) })))
  await app.refreshObserve()
  assert.match(textOf("observe-lag"), /p99 760ms/, "a percentile is rounded to a whole millisecond")
  assert.doesNotMatch(textOf("observe-lag"), /760\.48/, "raw machine precision never reaches the page")
  assert.deepEqual(within("observe-lag", ".observe-legend-item").map(flat), ["p50 2ms", "p95 368ms", "p99 760ms", "最大 981ms", "阈值 200ms"])
})

test("the slow-op list is capped, sorted by the mean, and prints the mean and the maximum", async () => {
  const ops = Array.from({ length: 12 }, (_, index) => slowOp({ op: `op-${index}`, avgMs: 100 + index, maxMs: 200 + index }))
  respondWith(() => reply(payload({ latency: { loopLag: null, slowOps: { enabled: true, thresholdMs: 200, total: 12, ops }, eventReads: null } })))
  await app.refreshObserve()
  const rows = within("observe-slow", ".observe-op")
  assert.equal(rows.length, 8, "eight operations and not twelve")
  assert.deepEqual(cellTexts(rows[0]), ["op-11", "均 111ms · 最大 211ms · 3 次"], "the slowest mean leads, and both numbers are printed")
  assert.deepEqual(within("observe-slow", ".ui-fold-label").map(flat), ["每项最近一次"], "each operation's last run is one tap away instead of a hover")
  assert.match(textOf("observe-slow"), /op-11：最近 250ms · 2026-05-01 14:00:00/, "and the last run of each operation is in that fold, in full")
  assert.match(textOf("observe-slow"), /慢操作阈值 200ms · 超阈值 12 次/, "the threshold and the count are each named: the count is not a tail of the threshold")
  assert.doesNotMatch(workCss, /\.observe-op \{[^}]*text-overflow: ellipsis;/, "an operation name is never cut")
  assert.match(workCss, /\.observe-op-name \{[^}]*overflow-wrap: anywhere;/, "a long operation name wraps")
})

test("a count row says what its margin is counted in, and only when someone has to act", async () => {
  const items = [
    check({ metric: "git.worktrees", label: "滞留 worktree", value: 2, threshold: 6, direction: "above", breached: false, detail: "滞留 worktree 2 个，阈值 6 个", since: null }),
    check({ metric: "git.worktrees", label: "滞留 worktree", value: 8, threshold: 6, direction: "above", breached: true, detail: "滞留 worktree 8 个，阈值 6 个", since: null }),
    check({ metric: "git.worktrees", label: "滞留 worktree", value: 0, threshold: 0, direction: "above", breached: false, detail: "滞留 worktree 0 个，阈值 0 个", since: null }),
    check({ metric: "git.worktrees", label: "滞留 worktree", value: 5, threshold: 6, direction: "above", breached: false, detail: "滞留 worktree 5 个，阈值 6 个", since: null }),
  ]
  respondWith(() => reply(payload({ verdict: { level: "warn", items } })))
  await app.refreshObserve()
  const rows = kidsOf("observe-checks")

  assert.deepEqual(cellTexts(rows[0]), ["滞留 worktree", "2 / 6"], "and a room of four worktrees is the restatement the pair already carries, so it is gone")
  assert.deepEqual(cellTexts(rows[1]).slice(0, 3), ["滞留 worktree", "8 / 6", "超出 2 个"], "an overshoot stays, and carries its unit")
  assert.deepEqual(cellTexts(rows[2]).slice(0, 3), ["滞留 worktree", "0 / 0", "阈值就是 0，当前 0"], "a threshold that is zero has no room to report, so it states the rule instead of claiming the row is on the line")
  assert.equal(rows[2].dataset.level, "within", "the healthiest value a zero tolerance allows is not marked")
  assert.deepEqual(cellTexts(rows[3]).slice(0, 3), ["滞留 worktree", "5 / 6", "余量 1 个"], "one of six left is within a fifth of the threshold, so the room is worth saying out loud")
  assert.equal(viewText().includes("正好在阈值上"), false, "the sentence that read as an alarm is gone")
})

test("the note about the slow ops is folded into the block's one glossary", async () => {
  await paint()
  assert.equal(kidsOf("observe-slow").some((child) => child.className === "observe-caption"), false, "nothing captions the list from below any more")
  assert.equal(kidsOf("observe-lag").some((child) => child.className === "observe-caption"), false, "nothing captions the percentile chart either")
  assert.match(html, /只有均值与最大值，没有分位/, "the sentence that qualifies the numbers lives in the card's 说明 fold")
  assert.doesNotMatch(observeJs, /慢操作只有均值与最大值/, "and it is not standing in the list any more")
})

test("each event read bucket shows its average cost per read, and the full bucket stands out", async () => {
  await paint()
  const rows = within("observe-reads", ".ui-row")
  assert.equal(rows.length, 4)
  assert.deepEqual(rows.map((row) => cellTexts(row)[0]), ["缓存命中", "全量重读", "增量补读", "按窗口读"])
  assert.deepEqual(cellTexts(rows[1]), ["全量重读", "100ms/次 · 4 次"], "400ms across 4 reads is 100ms a read, and the count that made it stays")
  assert.equal(rows[1].title, "", "the row states its average and keeps nothing back for a hover")
  assert.deepEqual(within("observe-reads", ".ui-fold-label").map(flat), ["原始计数"], "the raw counters are one tap away")
  assert.match(textOf("observe-reads"), /全量重读：4 次 · 400 行 · 400ms · SQL 300ms/, "and they are stated in full inside that fold")
  assert.deepEqual(cellTexts(rows[2]), ["增量补读", "—"], "with no reads there is no average, and the cell says so instead of dividing by zero")
  assert.match(rows[1].className, /\bis-focus\b/, "the full bucket is the one that hurts, so it is the one marked")
  assert.equal(within("observe-reads", ".ui-row").filter((row) => row.className.includes("is-focus")).length, 1)
  assert.match(uiCss, /\.ui-row\.is-focus \.ui-fill,[\s\S]*?background: var\(--fail\);/, "the marked bucket paints its bars in the fail ink")
})

test("memory states the active rows and how many of them are still raw", async () => {
  await paint()
  assert.match(textOf("observe-ring"), /记忆 120/)
  assert.match(textOf("observe-ring"), /未整理 30/)
  assert.match(textOf("observe-ring"), /关联边 44/)
  assert.match(textOf("observe-ring"), /摘要 6/)
  assert.equal(within("observe-ring", ".observe-chart").length, 0, "the never-recalled ring left with its metric")
  assert.doesNotMatch(textOf("observe-ring"), /从未进入上下文/)
  assert.doesNotMatch(textOf("observe-ring"), /向量|上次整理/, "the vector count and the last consolidation stamp are gone with the consolidator")
  assert.match(textOf("observe-ring"), /上次压缩 无进展/, "the compaction line names how the last run stopped")
  assert.match(textOf("observe-ring"), /连续失败 2/)
  assert.match(textOf("observe-ring"), /需要处理 否/)
  assert.doesNotMatch(textOf("observe-ring"), /退避到/, "a run that never backed off has no retry stamp to show")

  await paint({
    memory: memoryBlock({
      compaction: {
        ...(memoryBlock().compaction as Record<string, unknown>),
        failures: 5,
        needsAttention: true,
        retryAfter: "2026-05-01T08:00:00.000Z",
        last: null,
      },
    }),
  })
  assert.match(textOf("observe-ring"), /需要处理 是/, "five failures in a row are visible on the panel")
  assert.match(textOf("observe-ring"), /退避到/)
  assert.match(textOf("observe-ring"), /上次压缩 —/, "a library that never ran a pass says so instead of inventing one")

  await paint({
    memory: memoryBlock({
      compaction: { ...(memoryBlock().compaction as Record<string, unknown>), running: true, claim: { pid: 4242, startedAt: "2026-05-01T06:30:00.000Z" } },
    }),
  })
  assert.match(textOf("observe-ring"), /进行中 pid 4242/, "a pass that is running shows the process that claimed it")

  respondWith(() => reply(payload({ memory: { memories: 10, raw: 0, edges: 0, summaries: null } })))
  await app.refreshObserve()
  assert.match(textOf("observe-ring"), /未整理 0/, "a measured zero is not a dash")
  assert.match(textOf("observe-ring"), /摘要 —/, "a count the reply lacks is a dash")
  assert.doesNotMatch(textOf("observe-ring"), /上次压缩/, "a reply without a compaction block adds no compaction line")
})

test("the queue block says how old its cache is, what the history weighs and offers a recompute", async () => {
  await paint()
  assert.match(textOf("observe-cache"), /^缓存过期 · \d+ 天前$/, "the state is a visible word, not a title only a mouse can reach")
  assert.equal(within("observe-cache", ".ui-dot")[0]?.dataset.level, "warn", "a stale cache is a state dot, not a sentence")
  assert.equal(within("observe-cache", ".ui-dot")[0]?.title, "", "and nothing about it is left in a hover")
  assert.equal(node("observe-recalc").hidden, false, "a stale cache offers the one button that refreshes it")

  const dir = within("observe-queue", ".ui-row")[0]
  assert.deepEqual(cellTexts(dir), ["任务目录", "4.7 GB / 5.7 GB"], "what the pre-ledger history weighs against the whole directory")
  assert.deepEqual(
    widthsOf((dir.children as FakeElement[])[1]),
    ["82%", "0%", "18%"],
    "history, then the unrecorded, then the recorded dirs",
  )
  assert.match(textOf("observe-queue"), /历史 1,175 · 可疑 0 · 共 1,677 个/)
  assert.match(textOf("observe-queue"), /表始于 2026-11-30 11:24:58/, "the provenance of the pre-ledger rows is a visible line, not a hover")
  assert.deepEqual(within("observe-git", ".ui-fold-label").map(flat), ["分支"], "the branch counts behind two worktrees are one tap away")
  assert.match(textOf("observe-git"), /自己的 2 个 · worker 的 1 个 · 未提交 0 处/)

  const disks = kidsOf("observe-storage")
  assert.deepEqual(disks.map((row) => cellTexts(row)[0]), ["工作树占用", "任务占用", "events.jsonl", "store.sqlite", "memory.db"], "the volumes are listed biggest first, and the three real file names stay untranslated")
  assert.deepEqual(cellTexts(disks[0]), ["工作树占用", "4.9 KB"])
  assert.deepEqual(cellTexts(disks[4]), ["memory.db", "1000 B"], "a volume under a kilobyte is bytes, not a rounded nothing")
  assert.equal(widthOf(disks[0], "ui-fill"), "100%")

  assert.deepEqual(cellTexts(within("observe-workers", ".ui-row")[0]), ["子任务 worker", "40"])
  assert.match(textOf("observe-workers"), /在跑 1 · 排队 2/)
  assert.match(textOf("observe-workers"), /成功率 75\.0% · 超时率 5\.0%/)
  assert.deepEqual(cellTexts(within("observe-git", ".ui-row")[0]), ["工作树", "3 / 6"], "worktrees ride a threshold scale")

  respondWith(() => reply(payload({ queue: queueBlock({ stale: false, cachedAt: null }) })))
  await app.refreshObserve()
  assert.equal(node("observe-recalc").hidden, true, "a fresh cache hides the button again")
  assert.equal(textOf("observe-cache"), "缓存新鲜", "a cache with no timestamp states its freshness and invents no age")
  assert.equal(within("observe-cache", ".ui-dot")[0]?.dataset.level, "ok")
})

test("a queue that could not be read shows the reason instead of a row of zeros", async () => {
  respondWith(() => reply(payload({ queue: { cachedAt: null, stale: false, workers: null, jobsDirs: null, git: null, disk: null, error: "du probe timed out" } })))
  await app.refreshObserve()
  assert.equal(node("observe-queue-error").hidden, false)
  assert.match(node("observe-queue-error").textContent, /队列读不到：du probe timed out/)
  assert.deepEqual(kidsOf("observe-queue"), [], "nothing is rendered as a zero when the read itself failed")
  assert.deepEqual(kidsOf("observe-storage"), [])
  assert.deepEqual(kidsOf("observe-workers"), [])
  assert.equal(node("observe-recalc").hidden, true)
})

test("a rotated log is a mark with its window folded behind it", async () => {
  await paint()
  assert.equal(node("observe-window").hidden, false)
  assert.equal(textsOf("observe-window", ".ui-fold-label")[0], "窗口被截断")
  assert.match(textOf("observe-window"), new RegExp(`自 ${stampOf(Date.parse("2026-04-30T18:00:00.000Z"))}`))
  assert.match(textOf("observe-window"), new RegExp(`至 ${stampOf(Date.parse("2026-05-01T06:00:00.000Z"))}`))
  assert.equal(within("observe-anomalies", ".ui-tile").length, 1)
  assert.equal(within("observe-anomalies", ".ui-tile-value")[0]?.textContent, "7")
  assert.equal(within("observe-anomalies", ".ui-tile-detail").length, 1, "the sample is there to unfold")
  assert.match(String(within("observe-anomalies", ".ui-tile-detail")[0]?.parentElement?.tagName), /DETAILS/i)

  respondWith(() => reply(payload({ anomalies: { window: { from: "2026-04-30T18:00:00.000Z", to: "2026-05-01T06:00:00.000Z" }, truncated: false, counts: [] } })))
  await app.refreshObserve()
  assert.equal(node("observe-window").hidden, true, "a complete window needs no mark")
})

test("an anomaly that never happened keeps its tile a rung lower, not behind a fade", async () => {
  respondWith(() =>
    reply(
      payload({
        anomalies: {
          window: { from: "2026-04-30T18:00:00.000Z", to: "2026-05-01T06:00:00.000Z" },
          truncated: false,
          counts: [
            { key: "a", label: "吞掉的错误", count: 0, lastAt: null, sample: null },
            { key: "b", label: "LLM 重试", count: 31, lastAt: "2026-05-01T05:30:00.000Z", sample: null },
          ],
        },
      }),
    ),
  )
  await app.refreshObserve()
  const tiles = within("observe-anomalies", ".ui-tile")
  assert.equal(tiles.length, 2, "a zero tile is faded, not hidden")
  assert.equal(tiles[0]?.dataset.muted, "true")
  assert.notEqual(tiles[1]?.dataset.muted, "true")
  assert.equal(within("observe-anomalies", ".ui-tile-value")[0]?.textContent, "0")
  assert.equal(within("observe-anomalies", ".ui-tile-detail").length, 0, "no sample, no fold")
  assert.match(
    uiCss,
    /\.ui-tile\[data-muted="true"\] \.ui-tile-value \{[^}]*color: var\(--fg-dim\);[^}]*\}/,
    "the zero tile steps its value down a rung instead of fading the whole tile, so the word 0 is still read at 13.90:1",
  )
  assert.match(
    uiCss,
    /\.ui-tile\[data-muted="true"\] \.ui-tile-label \{[^}]*color: var\(--fg-faint\);[^}]*\}/,
    "and its label takes the faint rung, which is the last rung the palette has",
  )
  assert.doesNotMatch(uiCss, /\.ui-tile\[data-muted="true"\] \{[^}]*opacity:/, "no opacity: it is not a quantity the palette can measure")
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
  assert.equal(calls.length, 7, "one click asks every module section once")
  assert.equal(calls.every((call) => call.includes("fresh=1")), true, "the recompute carries the fresh flag on every section")
  assert.ok(calls.includes("/api/v1/observe?sections=verdict&fresh=1"), "the verdict section is one of the independent reads")
})

test("the page polls only while it is open, once every thirty seconds", async () => {
  await paint()
  const before = observeCalls().length
  assert.equal(app.OBSERVE_POLL_MS, 30_000)
  assert.equal(app.startObserve(), true)
  await settle()
  const opened = observeCalls().length
  assert.equal(opened, before + 7, "opening the page reads all seven module sections once immediately")
  tick(29_000)
  await settle()
  assert.equal(observeCalls().length, opened, "nothing is asked before the thirty seconds are up")
  tick(1_000)
  await settle()
  assert.equal(observeCalls().length, opened + 7, "the poll asks every section once the interval lands")
  assert.equal(app.stopObserve(), true)
  tick(300_000)
  await settle()
  assert.equal(observeCalls().length, opened + 7, "closing the page stops the poll")
  assert.equal(app.stopObserve(), false, "stopping an already stopped poll is a no-op")
})

test("a failed read keeps the last numbers on screen and adds the failure line", async () => {
  await paint()
  assert.equal(node("observe-error").hidden, true)
  respondWith(() => reply({ error: "observe is down" }, 500))
  assert.equal(await app.refreshObserve(), false)
  assert.equal(node("observe-error").hidden, false, "the failure is stated, not swallowed")
  assert.match(html, /观测拉不到/, "the markup names the usual cause")
  assert.equal(kidsOf("observe-cost").length, 3, "the last good numbers stay instead of turning into dashes")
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

test("the page is a card stack inside the same work-column page, with no rail counter of its own", () => {
  const page = html.indexOf('data-work-page="observe"')
  assert.ok(page > 0, "the work column carries the observe page")
  assert.match(html.slice(page - 200, page + 80), /<section class="work-page" data-work-page="observe" aria-label="observe" hidden>/, "it starts hidden like every other page")

  const row = html.indexOf('data-work-open="observe"')
  assert.ok(row > 0, "the rail carries an observe row")
  const markup = html.slice(row - 120, row + 260)
  assert.match(markup, /class="side-title side-entry"/)
  assert.match(markup, /aria-current="false"/)
  assert.match(markup, /<span class="side-name">观测<\/span>/)
  assert.match(markup, /data-icon="pulse"/, "the row draws a pulse, not the refresh glyph the preview reload wears")
  assert.match(icons, /"pulse":/, "and that name is a real icon, so boot keeps the span")
  assert.equal(markup.includes("side-count"), false, "观测 has no counter: its data is too expensive to poll with the rail")

  assert.match(
    html,
    /<p class="panel-empty" id="observe-empty" hidden>还没有观测数据，在对话里发一条消息<\/p>/,
    "the empty state is the faint one-line class, never the failure class",
  )
  assert.match(html, /<p class="panel-note is-fail" id="observe-error" role="alert" hidden>/, "the failure line keeps the failure class and is announced when it paints")

  const cards = html.slice(page).match(/<section class="ui-card/g) ?? []
  assert.equal(cards.length, 8, "eight cards share the one component")
  assert.equal((html.slice(page).match(/class="ui-card-title"/g) ?? []).length, 8, "and every one of them takes its title from the component")
  assert.match(html, /<details class="ui-fold">/, "the notes card is a disclosure")
})

test("the default view is names, numbers and shapes, never a paragraph", async () => {
  await paint()
  const text = viewText()
  for (const sentence of ["越低越差", "越高越差", "已知问题", "样本不足", "在阈值内"]) {
    assert.equal(text.includes(sentence), false, `${sentence} has no place in the default view`)
  }
  assert.doesNotMatch(text, /760\.48|1303289166/, "no raw machine precision")
  assert.match(html, /只有均值与最大值，没有分位/, "the one sentence the block keeps is the one that qualifies its numbers, and it sits in the card's 说明 fold")
  assert.doesNotMatch(observeJs, /OBSERVE_SLOW_NOTE/, "nothing restates it in the open any more")
  assert.match(chartsJs, /const CHART_CALLS = "次"/, "the call axes carry their unit in the tick label instead of a title beside it")
  assert.match(chartsJs, /const CHART_LAG_TITLE = "事件循环卡顿分位 vs 阈值 · 对数刻度"/, "and the log scale is still said out loud, in the chart title the axis title used to repeat")
  assert.doesNotMatch(chartsJs, /title: (?:axisTitle|\{ display: true)/, "no axis carries a title anywhere: the chart title already names the block")
  for (const id of ["observe-checks", "observe-pump", "observe-heartbeat", "observe-window", "observe-tokens", "observe-hit", "observe-budget"]) {
    for (const fold of within(id, ".ui-fold")) assert.notEqual(fold.open, true, `an explanation in #${id} starts folded`)
    for (const fold of within(id, ".observe-more")) assert.notEqual(fold.open, true, `an explanation in #${id} starts folded`)
  }
  assert.match(formatJs, /function formatMetric\(value, kind\)/, "one formatting family is the only way a number reaches the page")
  assert.match(observeJs, /metricPairText\(item\.value, item\.threshold, metricKindOf\(item\.metric\)\)/, "a check row formats its value and its threshold through that family")
})

test("a chart that cannot load leaves a sentence, never an empty box", async () => {
  await paint()
  tick(8000)
  await settle()
  const notes = within("observe-chart", ".observe-chart-note").map(flat)
  assert.deepEqual(notes, ["图表库没加载出来，数字在图例里"], "a missing library says so, and the legend already holds the numbers")
  assert.equal(within("observe-chart", ".observe-chart")[0]?.dataset.state, "missing", "the block carries the state the sheet keys on")
  assert.match(
    workCss,
    /\.observe-chart\[data-state="missing"\] \.observe-chart-plot \{[^}]*display: none;/,
    "a missing chart gives its two hundred pixels back, so the sentence is not pushed below an empty frame",
  )
})

test("the today and yesterday cards name the configured zone, and stay bare without one", async () => {
  const storeModule = "../../src/web/public/store.js"
  const store = (await import(storeModule)) as { state: { settings: Array<Record<string, unknown>> } }
  try {
    store.state.settings = [{ key: "timezone", value: "Asia/Shanghai" }]
    await paint()
    assert.match(textOf("observe-cost"), /^今天调用 12 UTC\+8 昨天调用 — UTC\+8 近 7 天日均 9/, "a configured zone is named on the two day cards")
    store.state.settings = [{ key: "timezone", value: "Not/AZone" }]
    await paint()
    assert.match(textOf("observe-cost"), /^今天调用 12 昨天调用 — 近 7 天日均 9/, "a zone Intl cannot resolve falls back to the bare labels the server also uses")
    store.state.settings = [{ key: "timezone", value: "+08:00" }]
    await paint()
    assert.match(
      textOf("observe-cost"),
      /^今天调用 12 昨天调用 — 近 7 天日均 9/,
      "an offset zone is refused, so the page does not name a date the server did not bucket by",
    )
    store.state.settings = [{ key: "timezone", value: "" }]
    await paint()
    assert.match(textOf("observe-cost"), /^今天调用 12 昨天调用 — 近 7 天日均 9/, "the empty default keeps the machine zone and the label clean")
  } finally {
    store.state.settings = []
  }
})

test("the loop counters come from the report, and a report without them shows a dash instead of a zero", async () => {
  const loops = (): string => flat(node("observe-loops"))
  const loopsBlock = {
    inbox: { pending: 2, limit: 8, consumedSeq: 5, rejected429: 1, coalescedBatches: 3 },
    steer: { steered: 4, fallback: 2, failed: 0 },
    focusEngine: { ready: 1, oldestReadyWaitMs: 12_000, relays: 5, leaseReclaimed: 1, guardrailTrips: 0 },
  }
  respondWith(() => reply(payload({ loops: loopsBlock })))
  await app.refreshObserve()
  assert.match(loops(), /收件箱 2 \/ 8/u, "the inbox shows what waits and what it may hold")
  assert.match(loops(), /429 1/u)
  assert.match(loops(), /合并批 3/u)
  assert.match(loops(), /注入 4 · 兜底 2 · 失败 0/u)
  assert.match(loops(), /就绪 1/u)
  assert.match(loops(), /最老等待 12s/u, "the oldest wait is a duration, not a raw millisecond count")
  assert.match(loops(), /接力 5 · 回收 1 · 护栏 0/u)

  respondWith(() => reply(payload({ loops: undefined })))
  await app.refreshObserve()
  assert.match(loops(), /收件箱 — \/ —/u, "an unread report prints dashes")
  assert.match(loops(), /注入 — · 兜底 — · 失败 —/u)
  assert.match(loops(), /就绪 —/u, "a missing scheduler read is a dash, never a zero")
})
