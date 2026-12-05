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
  return { totalRuns: 40, failedRuns: 4, failureRate: 0.1, consecutiveFailures: 2, retryAfter: "2026-05-01T07:00:00.000Z", batchScale: 25, recent: [dreamRun(1), dreamRun(2), dreamRun(3)], ...overrides }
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

const TEXT_IDS = [
  "observe-verdict",
  "observe-checks",
  "observe-tokens",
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
  "observe-dreams",
  "observe-queue",
  "observe-storage",
  "observe-workers",
  "observe-git",
  "observe-audit",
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
  assert.equal(kidsOf("observe-tokens").length, 3, "today's prompt, completion and cached tokens are three cells")
  assert.equal(within("observe-chart", ".ui-bar-item").length, 2, "one bar a day")
  assert.equal(within("observe-chart", ".ui-axis-value").length, 2, "and one value under each bar")
  assert.equal(kidsOf("observe-kinds").length, 2, "one row a kind")
  assert.equal(kidsOf("observe-notes").length, 2, "the data-quality notes are all there, inside the fold")

  assert.equal(kidsOf("observe-funnel").length, 4, "ready, pumpable, pumped, workersStarted")
  assert.equal(within("observe-budget", ".ui-track").length, 1, "the budget is one progress bar")
  assert.equal(kidsOf("observe-ticks").length, 1, "the tick sources are one segmented bar")
  assert.equal(kidsOf("observe-skipped").length, 1, "the skip reasons are one segmented bar")
  assert.equal(within("observe-pump", ".ui-stat").length, 4)
  assert.equal(within("observe-heartbeat", ".observe-heart").length, 1)
  assert.equal(within("observe-clock", ".ui-stat").length, 6, "six stamped instants")

  assert.equal(within("observe-lag", ".ui-scale").length, 1, "the percentiles ride one scale")
  assert.equal(within("observe-slow", ".ui-row").length, 2)
  assert.equal(within("observe-reads", ".ui-row").length, 4, "one row per bucket")

  assert.equal(within("observe-ring", ".ui-ring-value").length, 1, "the never-recalled share is a ring")
  assert.equal(within("observe-dreams", ".ui-bar-item").length, 3)

  assert.equal(within("observe-queue", ".ui-row").length, 1, "the job directory is one stacked bar")
  assert.equal(kidsOf("observe-storage").length, 5, "one bar per volume")
  assert.equal(within("observe-workers", ".ui-row").length, 1, "the worker outcomes are one segmented bar")
  assert.equal(within("observe-git", ".ui-track").length, 1, "worktrees ride a threshold scale")
  assert.equal(within("observe-audit", ".ui-row").length, 1)

  assert.equal(kidsOf("observe-anomalies").length, 1, "one tile per counted anomaly")

  assert.equal(node("observe-error").hidden, true, "a good reply hides the failure line")
  assert.equal(node("observe-queue-error").hidden, true, "a queue with no error shows no failure line")
  assert.equal(node("observe-empty").hidden, true, "a painted page is not an empty page")
})

test("the token bill opens the page, and the verdict still lands above the fold", async () => {
  const page = html.indexOf('data-work-page="observe"')
  const cost = html.indexOf('<h2 class="ui-card-title">成本与吞吐</h2>')
  const tokens = html.indexOf('id="observe-tokens"')
  const stats = html.indexOf('id="observe-cost"')
  const budget = html.indexOf('id="observe-budget"')
  const verdict = html.indexOf('id="observe-verdict"')
  const checks = html.indexOf('id="observe-checks"')
  const trend = html.indexOf('<h2 class="ui-card-title">成本趋势</h2>')
  const rest = html.indexOf('<h2 class="ui-card-title">调度与泵</h2>')
  assert.ok(cost > page && tokens > cost, "the first card is the token bill and it opens on today's tokens")
  assert.ok(stats > tokens, "then today, yesterday and the seven day average")
  assert.ok(budget > stats, "then what the budget has left")
  assert.ok(verdict > budget && checks > verdict, "and the verdict follows the bill, with nothing between them")
  assert.ok(trend > checks, "the history sits under the verdict: it is the one block that may scroll")
  assert.ok(rest > trend, "the rest of the cards still come after the bill")

  await paint()
  assert.equal(textOf("observe-tokens"), "prompt 3.4M completion 900k cached 1.2M", "the three numbers a reader opens the page for")
  const cells = kidsOf("observe-tokens")
  assert.equal(cells.length, 3)
  assert.deepEqual(cells.map((cell) => cell.dataset.tone), ["a", "b", "c"], "each cell is keyed to the stack segment it names")
  assert.match(String(cells[0]?.title), /prompt 3\.4M · 今日 61\.8%/, "the share of today's tokens rides the cell")
  assert.match(textOf("observe-budget"), /预算 3\.4M \/ 6\.0M/, "and the bill ends on the budget the scheduler holds")
  assert.match(textOf("observe-cost"), /^今天 12 昨天 — 近 7 天均值 9/, "the three cards are still calls, not tokens")
})

test("a token the reply never carried is a dash, never a zero", async () => {
  respondWith(() => reply(payload({ cost: costBlock({ today: usage({ promptTokens: null, completionTokens: null, cachedTokens: null }) }) })))
  await app.refreshObserve()
  assert.equal(textOf("observe-tokens"), "prompt — completion — cached —")
  assert.doesNotMatch(textOf("observe-tokens"), /今日/, "no share is claimed over a total the reply did not give")

  respondWith(() => reply(payload({ cost: costBlock({ today: null }) })))
  await app.refreshObserve()
  assert.deepEqual(kidsOf("observe-tokens"), [], "a bill that did not arrive draws no cells at all")
})

test("a breached row is a dot, a name, a threshold scale and a value over the threshold", async () => {
  await paint()
  const rows = kidsOf("observe-checks")

  assert.equal(rows[0].dataset.level, "breached")
  assert.match(rows[0].className, /\bis-breached\b/)
  assert.deepEqual(cellTexts(rows[0]).slice(0, 2), ["回忆缓存命中率", "42.0% / 60.0%"], "the name, then the value over its threshold")
  assert.equal(textsOf("observe-checks", ".ui-fold-label")[0], "展开", "the fold is the only way into the detail")
  assert.equal(within("observe-checks", ".ui-dot")[0]?.dataset.level, "fail", "a breach paints the fail dot")
  assert.equal(within("observe-checks", ".ui-track").length, 2, "every row carries its own scale")
  assert.equal(within("observe-checks", ".ui-tick").length, 2, "and the threshold sits on that scale as a tick")
  assert.equal(widthOf(rows[0], "ui-fill"), "43.4%", "42% of a 60% floor fills past the tick")
  assert.match(textOf("observe-checks"), /命中率低于 60%/, "the backend detail is still in the DOM")
  assert.match(textOf("observe-checks"), new RegExp(`自 ${stampOf(Date.parse("2026-04-30T00:00:00.000Z")).replace(/[/.]/g, "\\$&")}`), "the breach start is a formatted time, not a raw ISO string")

  const more = within("observe-checks", ".observe-more")
  assert.equal(more.length, 1, "only the breached row can be opened")
  assert.equal(more[0]?.tagName, "DETAILS")
  assert.notEqual(more[0]?.open, true, "the detail starts folded")

  assert.equal(rows[1].dataset.level, "within")
  assert.equal(rows[1].className, "observe-check", "a row inside its threshold stays unmarked")
  assert.deepEqual(cellTexts(rows[1]), ["loopLag p99", "42ms / 200ms"], "a row within its threshold is one line and nothing else")
  assert.equal(viewText().includes("在阈值内"), false, "an explanation for a healthy row is not on the page at all")
  assert.equal(viewText().includes("越低越差"), false, "the scale says the direction, so the words are gone")
  assert.equal(viewText().includes("越高越差"), false)

  assert.match(workCss, /\.observe-check \{[\s\S]*?grid-template-columns: 8px minmax\(0, 1fr\) 96px auto;/, "the row is a dot column, a name, a scale and a value")
  assert.match(workCss, /\.observe-check\.is-breached,[\s\S]*?background: var\(--surface-soft\);/, "the alarm row is marked without changing layout")
  assert.equal(findClass(rows[0], "ui-fill")?.dataset.tone, "fail", "a breach paints the scale in the fail ink")
  assert.match(uiCss, /\.ui-fill\[data-tone="fail"\] \{[\s\S]*?background: var\(--fail\);/, "and that ink is the component's own token")
  assert.match(uiCss, /\.ui-dot \{[\s\S]*?background: var\(--ok\);[\s\S]*?opacity: 0\.45;/, "a healthy dot is the same ink, quieter")
  assert.match(uiCss, /\.ui-dot\[data-level="fail"\] \{[\s\S]*?background: var\(--fail\);[\s\S]*?opacity: 1;/, "the breach dot is the fail token at full weight, which is black in the light palette")
  assert.match(uiCss, /\.ui-track\[data-direction="below"\] \{[\s\S]*?flex-direction: row-reverse;/, "a floor metric fills from the other end")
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
  assert.deepEqual(cellTexts(cards[0]), ["今天", "0"], "a measured zero calls is a number")
  assert.deepEqual(cellTexts(cards[1]), ["昨天", "—"], "a bucket that is not there is a dash, not a zero")
  assert.deepEqual(cellTexts(cards[2]), ["近 7 天均值", "—"])
  assert.equal(segmentsOf((cards[1].children as FakeElement[])[2]).length, 0, "a bucket that is not there draws no bar")
  assert.deepEqual(widthsOf((cards[0].children as FakeElement[])[2]), ["0%", "0%", "0%"], "a bucket with no tokens draws an empty three part bar")

  respondWith(() => reply(payload({ cost: { today: null, yesterday: null, avg7d: null, days: [], byKind: [{ kind: "chat", calls: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, ms: 0, cacheHitRate: null }], notes: [] } })))
  await app.refreshObserve()
  const kind = kidsOf("observe-kinds")[0]
  assert.deepEqual(cellTexts(kind), ["chat", "0"], "a kind with no calls is still a zero")
  assert.match(String((kind.children as FakeElement[])[1].title), /命中 — /, "a cache hit rate the backend could not measure is a dash")

  respondWith(() => reply(payload({ cost: { today: null, yesterday: null, avg7d: null, days: [], byKind: [{ kind: "dream", calls: 1, promptTokens: 0, completionTokens: 0, cachedTokens: 0, ms: 0, cacheHitRate: 1 }], notes: [] } })))
  await app.refreshObserve()
  assert.match(String((kidsOf("observe-kinds")[0].children as FakeElement[])[1].title), /命中 100\.0%/)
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
          mergeAudit: null,
          error: null,
        },
        anomalies: null,
      }),
    ),
  )
  await app.refreshObserve()

  assert.equal(textOf("observe-funnel"), "", "a pump that did not arrive draws no funnel")
  assert.equal(textOf("observe-pump"), "", "and no mini row of zeros")
  assert.equal(textOf("observe-budget"), "预算 — / —", "a missing budget is two dashes on one bar")
  assert.match(textOf("observe-lag"), /p50 — p95 — p99 — max — 阈值 200ms/)
  assert.match(textOf("observe-lag"), /采样 — 超 200ms — 阻塞 —/)
  assert.match(textOf("observe-queue"), /^job 目录 — \/ — 历史 — 可疑 — 共 —$/, "a directory whose weights did not arrive is all dashes")
  assert.match(textOf("observe-workers"), /^worker — 在跑 — 排队 — 成功率 — 超时率 —$/)
  assert.equal(textOf("observe-git"), "", "a git block that did not arrive draws no scale")
  assert.deepEqual(kidsOf("observe-storage"), [])
  assert.deepEqual(kidsOf("observe-ring"), [], "a memory block that did not arrive renders nothing rather than zeros")
  assert.deepEqual(kidsOf("observe-dreams"), [])
  assert.deepEqual(kidsOf("observe-cost"), [])
  assert.equal(textOf("observe-stamp"), `生成 ${stampOf(Date.parse("2026-05-01T06:30:00.000Z"))} · 近 7 天`)
  assert.equal(node("observe-window").hidden, true, "no anomalies reply means no window mark to show")
  assert.equal(within("observe-clock", ".ui-stat").length, 6, "six stamp cells, each a dash")
  assert.match(textOf("observe-clock"), /上次 tick — 计数起点 —/)
})

test("the daily chart is bars over a baseline, a labelled axis and today in the accent", async () => {
  await paint()
  const bars = within("observe-chart", ".ui-bar-item")
  assert.equal(bars.length, 2)

  const first = (bars[0].children as FakeElement[])[0]
  assert.match(first.className, /\bui-bar\b/)
  assert.equal(first.style.height, "50%", "4 calls against a peak of 8 is half the track")
  assert.equal(bars[0].title, "2026-04-29 · 4 次 · prompt 1.0k · completion 500 · cached 100", "the bar keeps its full numbers in the tooltip")

  const tallest = (bars[1].children as FakeElement[])[0]
  assert.equal(tallest.style.height, "100%")
  assert.match(bars[1].className, /\bis-highlight\b/, "the last day of the window is the one mark the accent carries")

  const axis = within("observe-chart", ".ui-axis-value")
  assert.deepEqual(axis.map((tick) => tick.textContent), ["4", "8"], "each bar is labelled with the count it drew")
  assert.match(axis[1]?.className ?? "", /\bis-highlight\b/, "and today's label is the accent one")

  assert.match(uiCss, /\.ui-bars \{[\s\S]*?border-bottom: 1px solid var\(--line-strong\);/, "the chart stands on a baseline")
  assert.match(uiCss, /\.ui-grid \{[\s\S]*?border-top: 1px dashed var\(--line\);/, "two hairlines turn the box into a scale without a gradient")
  assert.match(uiCss, /\.ui-bar-item\.is-highlight \{[\s\S]*?background: var\(--accent-soft\);/, "today stands in a soft accent column")
  assert.match(uiCss, /\.ui-bar-item\.is-highlight \.ui-bar \{[\s\S]*?min-height: 4px;[\s\S]*?background: var\(--accent\);/, "and the bar itself is the accent, with a floor so a quiet day still shows")
  assert.match(html, /高度 = 调用次数/, "one legend line says what the height means")
  assert.doesNotMatch(observeJs, /from "\.\/vendor/, "the chart is CSS, not a vendored charting library")
  assert.doesNotMatch(uiJs, /from "\.\/vendor/)
})

test("the data-quality notes are folded away by default, never dropped", async () => {
  await paint()
  const notes = kidsOf("observe-notes").map(flat)
  assert.deepEqual(notes, ["cachedTokens 只在增量读取时上报", "avg7d 少了 2026-04-23 那天"], "every note the reply carries reaches the page")
  assert.match(html, /<details class="ui-fold">\s*<summary class="ui-fold-label">数据说明<\/summary>/, "a closed disclosure holds them")
})

test("the scheduler shows the funnel, the tick and skip split, the budget and the heartbeat", async () => {
  await paint()
  assert.deepEqual(kidsOf("observe-funnel").map((row) => cellTexts(row)[0]), ["ready", "pumpable", "pumped", "workersStarted"])
  assert.deepEqual(kidsOf("observe-funnel").map((row) => cellTexts(row)[1]), ["5", "0", "1", "2"])
  assert.equal(widthOf(kidsOf("observe-funnel")[0], "ui-fill"), "100%", "ready is the whole funnel")
  assert.equal(widthOf(kidsOf("observe-funnel")[1], "ui-fill"), "0%", "nothing to pump is an empty bar")

  const ticks = kidsOf("observe-ticks")[0]
  assert.deepEqual(cellTexts(ticks), ["tick", "19"], "the bar carries how many ticks there were")
  assert.deepEqual(widthsOf((ticks.children as FakeElement[])[1]), ["63.2%", "36.8%"], "heartbeat 12 of 19, wake 7 of 19")
  assert.match(String((ticks.children as FakeElement[])[1].title), /heartbeat 12/)
  const skipped = kidsOf("observe-skipped")[0]
  assert.deepEqual(cellTexts(skipped), ["跳过", "3"])
  assert.match(String((skipped.children as FakeElement[])[1].title), /budget 3/)

  const budget = kidsOf("observe-budget")[0]
  assert.deepEqual(cellTexts(budget), ["预算", "3.4M / 6.0M"])
  assert.equal(widthOf(budget, "ui-fill"), "56.7%", "3.4M of a 6M budget")
  assert.match(String(budget.title), /计费 2\.0M/)
  assert.match(String(budget.title), /已抑制 2/)

  assert.match(textOf("observe-pump"), /泵 开/)
  assert.match(textOf("observe-pump"), /暂停 是/, "a paused scheduler names its state")
  assert.match(textOf("observe-pump"), /连续失败 1/)
  assert.match(textOf("observe-pump"), /今日唤醒 4 \/ 24/)
  assert.equal(textsOf("observe-pump", ".ui-fold-label")[0], "上次原因", "the last reason is folded, not a row of prose")
})

test("epoch milliseconds and ISO strings are each formatted in their own way", async () => {
  await paint()
  assert.match(textOf("observe-clock"), new RegExp(`上次 tick ${stampOf(1_775_000_000_000)}`), "an epoch millisecond loses its leading 1970 and reads as a real time")
  assert.match(textOf("observe-clock"), new RegExp(`计数起点 ${stampOf(1_770_000_000_000)}`))
  assert.match(textOf("observe-clock"), new RegExp(`检查 ${stampOf(Date.parse("2026-05-01T06:29:00.000Z"))}`))
  assert.match(textOf("observe-clock"), /结算 —/, "a settlement that never happened is a dash")
  assert.match(textOf("observe-heartbeat"), /心跳 卡住/)
  assert.equal(within("observe-heartbeat", ".ui-dot")[0]?.dataset.level, "fail", "a blocked heartbeat is the fail dot")
  assert.match(textOf("observe-heartbeat"), /上次错误：llm 429/, "the error is reachable from the status dot")
  assert.doesNotMatch(textOf("observe-clock"), /1970/, "no null timestamp is ever printed as the epoch")
  assert.doesNotMatch(textOf("observe-clock"), /1[0-9]{12}/, "no raw epoch digits survive")

  respondWith(() => reply(payload({ scheduler: { paused: false, reason: null, budget: null, todayTokens: 0, todayBillableTokens: 0, ticksBySource: {}, skipped: {}, countersSince: null, lastTickAt: null, lastSkipReason: null, suppressed: null, pump: null, heartbeat: null } })))
  await app.refreshObserve()
  assert.match(textOf("observe-clock"), /上次 tick —/)
  assert.equal(textOf("observe-budget"), "预算 0 / —", "a measured zero and a missing budget are told apart on one bar")
})

test("ready work with nothing to pump is called out on its own mark", async () => {
  await paint()
  assert.equal(node("observe-pump-flag").hidden, false)
  assert.equal(node("observe-pump-flag").textContent, "断流")
  assert.equal(kidsOf("observe-funnel")[1].dataset.level, "fail", "the empty pumpable bar is the mark")

  const pumped = pumpBlock({ pumpable: 3, backoffFailures: 0, wakesToday: 1, lastReason: null, lastReasonAt: null })
  respondWith(() => reply(payload({ scheduler: schedulerBlock({ pump: pumped }) })))
  await app.refreshObserve()
  assert.equal(node("observe-pump-flag").hidden, true, "nothing is flagged while there is work to pump")

  respondWith(() => reply(payload({ scheduler: schedulerBlock({ pump: { ...pumped, ready: 0, pumpable: 0 } }) })))
  await app.refreshObserve()
  assert.equal(node("observe-pump-flag").hidden, true, "an idle pump is not the defect")

  assert.match(workCss, /\.observe-flag \{[\s\S]*?color: var\(--fail\);/, "the flag paints in the fail ink, not the note ink")
})

test("loop lag rides one ruler with a zero kept and every percentile it lacks dashed", async () => {
  await paint()
  assert.match(textOf("observe-lag"), /p50 0ms p95 — p99 — max 180ms 阈值 200ms/, "a measured 0ms p50 is a number; the two percentiles that never arrived are dashes")
  assert.match(textOf("observe-lag"), /采样 90 超 200ms 0 阻塞 1/)
  const marks = within("observe-lag", ".ui-scale-mark")
  assert.equal(marks.length, 3, "two measured percentiles plus the threshold line")
  assert.equal(within("observe-lag", ".ui-scale-mark").filter((mark) => mark.dataset.limit === "true").length, 1)
  assert.equal(marks[2]?.style.left, "96.2%", "the threshold sits on the same axis as the percentiles")
  assert.equal(marks[1]?.style.left, "86.5%", "the maximum sits left of the threshold it stays under")

  respondWith(() => reply(payload({ latency: latencyBlock({ loopLag: { enabled: true, samples: 500, p50Ms: 2.2313339710235596, p95Ms: 368.4221251010895, p99Ms: 760.4868330955505, maxMs: 980.618084192276, over200: 61, blockedCount: 808, lastBlockedAt: null } }) })))
  await app.refreshObserve()
  assert.match(textOf("observe-lag"), /p99 760ms/, "a percentile is rounded to a whole millisecond")
  assert.doesNotMatch(textOf("observe-lag"), /760\.48/, "raw machine precision never reaches the page")
  assert.equal(within("observe-lag", ".ui-scale-mark").length, 5, "four percentiles and the threshold")
})

test("the slow-op list is capped, sorted by the mean, and says it carries no percentiles", async () => {
  const ops = Array.from({ length: 12 }, (_, index) => slowOp({ op: `op-${index}`, avgMs: 100 + index, maxMs: 200 + index }))
  respondWith(() => reply(payload({ latency: { loopLag: null, slowOps: { enabled: true, thresholdMs: 200, total: 12, ops }, eventReads: null } })))
  await app.refreshObserve()
  const rows = within("observe-slow", ".ui-row")
  assert.equal(rows.length, 8, "eight operations and not twelve")
  assert.deepEqual(cellTexts(rows[0]), ["op-11", "111ms"], "the slowest mean leads")
  const track = (rows[0].children as FakeElement[])[1]
  const whisker = (track.children as FakeElement[])[0]
  const bar = (track.children as FakeElement[])[1]
  assert.ok(Number.parseFloat(String(bar.style.width)) <= Number.parseFloat(String(whisker.style.width)), "the whisker reaches past the bar to the maximum")
  assert.match(String(rows[0].title), /均 111ms · 最大 211ms · 最近 250ms/)
  assert.match(textOf("observe-slow"), /阈值 200ms 共 12/)
  assert.match(html, /只有均值与最大值，没有分位/, "the page states in markup that slow ops carry no percentiles")
  assert.match(uiCss, /\.ui-whisker \{[\s\S]*?background: var\(--line-strong\);/, "the maximum is the paler whisker under it")
  assert.match(uiCss, /\.ui-whisker \+ \.ui-fill \{[\s\S]*?background: var\(--fg-muted\);/, "the mean is the solid bar over it")
})

test("each event read bucket shows its average cost per read, and the full bucket stands out", async () => {
  await paint()
  const rows = within("observe-reads", ".ui-row")
  assert.equal(rows.length, 4)
  assert.deepEqual(rows.map((row) => cellTexts(row)[0]), ["hit", "full", "incr", "window"])
  assert.deepEqual(cellTexts(rows[1]), ["full", "100ms/次"], "400ms across 4 reads is 100ms a read")
  assert.match(String((rows[1].children as FakeElement[])[1].title), /rows 400/)
  assert.match(String((rows[1].children as FakeElement[])[1].title), /sql 300ms/)
  assert.deepEqual(cellTexts(rows[2]), ["incr", "—"], "with no reads there is no average, and the cell says so instead of dividing by zero")
  assert.match(rows[1].className, /\bis-focus\b/, "the full bucket is the one that hurts, so it is the one marked")
  assert.equal(within("observe-reads", ".ui-row").filter((row) => row.className.includes("is-focus")).length, 1)
  assert.match(uiCss, /\.ui-row\.is-focus \.ui-fill,[\s\S]*?background: var\(--fail\);/, "the marked bucket paints its bars in the fail ink")
})

test("memory puts the never-recalled share in a ring and keeps the three counts beside it", async () => {
  await paint()
  assert.equal(within("observe-ring", ".ui-ring-value")[0]?.textContent, "25.0%")
  assert.equal(
    within("observe-ring", ".ui-ring-label")[0]?.textContent,
    "从未进入上下文",
    "the caption names what the column measures now: a memory that reached the prompt, not one the ranking picked and the budget then dropped",
  )
  assert.equal(within("observe-ring", ".observe-ring-count")[0]?.textContent, "30 / 120")
  assert.match(uiJs, /stroke: "currentColor"/, "the ring is painted by the stylesheet, not by the renderer")
  assert.match(uiJs, /"stroke-dasharray":/, "the share is a dash array, not a gradient")
  assert.match(uiCss, /\.ui-ring-arc\[data-level="fail"\] \{[\s\S]*?color: var\(--fail\);/, "a share past half takes the fail ink")
  assert.match(textOf("observe-ring"), /edges 44/)
  assert.match(textOf("observe-ring"), /embeddings 120/)
  assert.match(textOf("observe-ring"), /summaries 6/)
  assert.match(textOf("observe-ring"), new RegExp(`上次整理 ${stampOf(Date.parse("2026-04-30T22:00:00.000Z"))}`))

  respondWith(() => reply(payload({ memory: { memories: 10, neverRecalled: 0, neverRecalledRatio: 0, edges: 0, embeddings: null, summaries: null, lastDreamAt: null, dreams: null } })))
  await app.refreshObserve()
  assert.equal(within("observe-ring", ".ui-ring-value")[0]?.textContent, "0.0%", "a measured zero share is not a dash")
  assert.match(textOf("observe-ring"), /embeddings —/, "a count the reply lacks is a dash")
  assert.deepEqual(kidsOf("observe-dreams"), [], "no dream block, no grid")
})

test("dream runs are a status grid of the last ten, colour for failure and height for the clock", async () => {
  const recent = Array.from({ length: 12 }, (_, index) => dreamRun(index + 1))
  respondWith(() => reply(payload({ memory: memoryBlock({ dreams: dreamsBlock({ recent }) }) })))
  await app.refreshObserve()
  const cells = within("observe-dreams", ".ui-bar-item")
  assert.equal(cells.length, 10, "ten runs and not twelve")
  assert.equal(cells.filter((cell) => cell.dataset.level === "fail").length, 0, "a run without an error carries no fail ink")
  assert.equal((cells[9]?.children as FakeElement[])[0]?.style.height, "100%", "the longest run fills the grid")
  assert.match(String(cells[0]?.title), /1\.0s · 新增 1 · 合并 2 · 替代 1 · 教训 3/)
  assert.match(textOf("observe-dreams"), /失败率 10\.0%/)
  assert.match(textOf("observe-dreams"), /连续失败 2/)
  assert.match(textOf("observe-dreams"), /批次 25%/)

  const failed = recent.map((run, index) => (index === 1 ? { ...run, error: "llm 429" } : run))
  respondWith(() => reply(payload({ memory: memoryBlock({ dreams: dreamsBlock({ recent: failed }) }) })))
  await app.refreshObserve()
  const marked = within("observe-dreams", ".ui-bar-item")
  assert.equal(marked.filter((cell) => cell.dataset.level === "fail").length, 1, "one failed run, one fail coloured cell")
  assert.match(String(marked[1]?.title), /llm 429/, "the error rides the cell rather than a table row")
})

test("the queue block says how old its cache is, what the history weighs and offers a recompute", async () => {
  await paint()
  assert.equal(textOf("observe-cache"), `缓存 ${stampOf(Date.parse("2026-05-01T06:20:00.000Z"))}`)
  assert.equal(within("observe-cache", ".ui-dot")[0]?.dataset.level, "warn", "a stale cache is a state dot, not a sentence")
  assert.equal(node("observe-recalc").hidden, false, "a stale cache offers the one button that refreshes it")

  const dir = within("observe-queue", ".ui-row")[0]
  assert.deepEqual(cellTexts(dir), ["job 目录", "4.7GB / 5.7GB"], "what the pre-ledger history weighs against the whole directory")
  assert.deepEqual(
    widthsOf((dir.children as FakeElement[])[1]),
    ["82%", "0%", "18%"],
    "history, then the unrecorded, then the recorded dirs",
  )
  assert.match(textOf("observe-queue"), /历史 1,175 可疑 0 共 1,677/)

  const disks = kidsOf("observe-storage")
  assert.deepEqual(disks.map((row) => cellTexts(row)[0]), ["worktrees", "jobs", "events.jsonl", "store.sqlite", "memory.db"], "the volumes are listed biggest first")
  assert.deepEqual(cellTexts(disks[0]), ["worktrees", "4.9KB"])
  assert.deepEqual(cellTexts(disks[4]), ["memory.db", "1000B"], "a volume under a kilobyte is bytes, not a rounded nothing")
  assert.equal(widthOf(disks[0], "ui-fill"), "100%")

  assert.deepEqual(cellTexts(within("observe-workers", ".ui-row")[0]), ["worker", "40"])
  assert.match(textOf("observe-workers"), /在跑 1 排队 2/)
  assert.match(textOf("observe-workers"), /成功率 75\.0% 超时率 5\.0%/)
  assert.deepEqual(cellTexts(within("observe-git", ".ui-row")[0]), ["worktree", "3 / 6"], "worktrees ride a threshold scale")
  assert.equal(within("observe-audit", ".ui-dot")[0]?.dataset.level, "warn", "an audit with a gap is a state dot")
  assert.match(textOf("observe-audit"), /合并审计 80\.0%/)

  respondWith(() => reply(payload({ queue: queueBlock({ stale: false, cachedAt: null }) })))
  await app.refreshObserve()
  assert.equal(node("observe-recalc").hidden, true, "a fresh cache hides the button again")
  assert.equal(textOf("observe-cache"), "缓存 —", "a cache with no timestamp says so instead of inventing one")
  assert.equal(within("observe-cache", ".ui-dot")[0]?.dataset.level, "ok")
})

test("a queue that could not be read shows the reason instead of a row of zeros", async () => {
  respondWith(() => reply(payload({ queue: { cachedAt: null, stale: false, workers: null, jobsDirs: null, git: null, disk: null, mergeAudit: null, error: "du probe timed out" } })))
  await app.refreshObserve()
  assert.equal(node("observe-queue-error").hidden, false)
  assert.match(node("observe-queue-error").textContent, /队列读不到：du probe timed out/)
  assert.deepEqual(kidsOf("observe-queue"), [], "nothing is rendered as a zero when the read itself failed")
  assert.deepEqual(kidsOf("observe-storage"), [])
  assert.deepEqual(kidsOf("observe-workers"), [])
  assert.deepEqual(kidsOf("observe-audit"), [])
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

test("an anomaly that never happened keeps its tile at a lower opacity", async () => {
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
  assert.match(uiCss, /\.ui-tile\[data-muted="true"\] \{[\s\S]*?opacity: 0\.4;/, "the zero tile is dimmed by the stylesheet")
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
  assert.match(markup, /data-icon="refresh"/, "the row draws one of the icons the sheet registers")
  assert.match(icons, /"refresh":/, "and that name is a real icon, so boot keeps the span")
  assert.equal(markup.includes("side-count"), false, "观测 has no counter: its data is too expensive to poll with the rail")

  assert.match(html, /<p class="panel-empty" id="observe-empty" hidden>还没有观测数据<\/p>/, "the empty state is the faint one-line class, never the failure class")
  assert.match(html, /<p class="panel-note is-fail" id="observe-error" hidden>/, "the failure line keeps the failure class")

  const cards = html.slice(page).match(/<section class="ui-card/g) ?? []
  assert.equal(cards.length, 7, "seven cards share the one component")
  assert.equal((html.slice(page).match(/class="ui-card-title"/g) ?? []).length, 7, "and every one of them takes its title from the component")
  assert.match(html, /<details class="ui-fold">/, "the notes card is a disclosure")
})

test("the default view is names, numbers and shapes, never a paragraph", async () => {
  await paint()
  const text = viewText()
  for (const sentence of ["越低越差", "越高越差", "已知问题", "样本不足", "在阈值内"]) {
    assert.equal(text.includes(sentence), false, `${sentence} has no place in the default view`)
  }
  assert.doesNotMatch(text, /760\.48|1303289166/, "no raw machine precision")
  assert.match(html, /只有均值与最大值，没有分位/, "the one sentence the block keeps is the one that qualifies its numbers")
  assert.match(html, /高度 = 调用次数/, "and the legend that explains the height")
  for (const id of ["observe-checks", "observe-pump", "observe-heartbeat", "observe-window"]) {
    for (const fold of within(id, ".ui-fold")) assert.notEqual(fold.open, true, `an explanation in #${id} starts folded`)
    for (const fold of within(id, ".observe-more")) assert.notEqual(fold.open, true, `an explanation in #${id} starts folded`)
  }
  assert.match(formatJs, /function formatMetric\(value, kind\)/, "one formatting family is the only way a number reaches the page")
  assert.match(observeJs, /metricPairText\(item\.value, item\.threshold, metricKindOf\(item\.metric\)\)/, "a check row formats its value and its threshold through that family")
})
