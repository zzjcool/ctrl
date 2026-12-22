import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const stats = (await import(new URL("../../src/web/public/focus-stats.js", import.meta.url).href)) as Record<string, any>
const read = (await import(new URL("../../src/web/public/focus-read.js", import.meta.url).href)) as Record<string, any>

const { formatStatsDuration, formatStatsTokens, formatStatsRate, statsRows, statsMode, statsCopy } = stats

function focusItem(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "foc-stats",
    title: "统计提示",
    text: "hover 看统计",
    state: "doing",
    updatedAt: "2026-12-15T07:10:24.638Z",
    ...extra,
  }
}

test("token formatting keeps integers, k and M with one decimal", () => {
  assert.equal(formatStatsTokens(0), "0 tok")
  assert.equal(formatStatsTokens(950), "950 tok")
  assert.equal(formatStatsTokens(12345), "12.3k tok")
  assert.equal(formatStatsTokens(1200000), "1.2M tok")
  assert.equal(formatStatsTokens(-5), "0 tok")
  assert.equal(formatStatsTokens(Number.POSITIVE_INFINITY), "0 tok")
})

test("rate formatting follows the speed scale with the approximate mark", () => {
  assert.equal(formatStatsRate(141.4), "≈ 141 tok/s")
  assert.equal(formatStatsRate(0.4), "0 tok/s")
  assert.equal(formatStatsRate(0), "0 tok/s")
  assert.equal(formatStatsRate(null), "— tok/s")
  assert.equal(formatStatsRate(1500), "≈ 1.5k tok/s")
  assert.equal(formatStatsRate(12345), "≈ 12k tok/s")
  assert.equal(formatStatsRate(-1), "— tok/s")
})

test("duration formatting reads m:ss and hours with two digit minutes", () => {
  assert.equal(formatStatsDuration(0), "0:00")
  assert.equal(formatStatsDuration(374000), "6:14")
  assert.equal(formatStatsDuration(614000), "10:14")
  assert.equal(formatStatsDuration(59999), "0:59")
  assert.equal(formatStatsDuration(3600000), "1h 00m")
  assert.equal(formatStatsDuration(3722000), "1h 02m")
  assert.equal(formatStatsDuration(null), "—")
  assert.equal(formatStatsDuration(-1), "—")
})

test("statsMode separates running, finished and other states", () => {
  assert.equal(statsMode(focusItem()), "running")
  for (const state of ["done", "dropped", "failed"]) assert.equal(statsMode(focusItem({ state })), "finished")
  for (const state of ["open", "queued", "waiting", "blocked", "review"]) assert.equal(statsMode(focusItem({ state })), "other")
})

test("a running item shows rate, consumed tokens and elapsed time", () => {
  const rows = statsRows(
    focusItem({
      stats: { tokens: 12345, startedAt: "2026-12-15T07:00:00.000Z", endedAt: null, durationMs: 374000, tps: 141.4 },
    }),
  )
  assert.deepEqual(rows, [
    { label: "当前速率", value: "≈ 141 tok/s" },
    { label: "已消耗", value: "12.3k tok" },
    { label: "已执行", value: "6:14" },
  ])
})

test("a running item with null stats still shows three safe rows", () => {
  assert.deepEqual(
    statsRows(focusItem({ stats: null })),
    [
      { label: "当前速率", value: "— tok/s" },
      { label: "已消耗", value: "0 tok" },
      { label: "已执行", value: "—" },
    ],
  )
  const slow = statsRows(focusItem({ stats: { tokens: 900, durationMs: 3722000, tps: 0.4 } }))
  assert.equal(slow[0].value, "0 tok/s")
  assert.equal(slow[1].value, "900 tok")
  assert.equal(slow[2].value, "1h 02m")
  assert.equal(statsRows(focusItem({ stats: { tokens: 2000, durationMs: 10000, tps: 1500 } }))[0].value, "≈ 1.5k tok/s")
})

test("a finished item shows only total tokens and total duration", () => {
  for (const state of ["done", "dropped", "failed"]) {
    const rows = statsRows(
      focusItem({
        state,
        stats: { tokens: 1200000, startedAt: "2026-12-15T07:00:00.000Z", endedAt: "2026-12-15T07:10:00.000Z", durationMs: 600000, tps: 200 },
      }),
    )
    assert.deepEqual(rows, [
      { label: "总消耗", value: "1.2M tok" },
      { label: "总耗时", value: "10:00" },
    ])
    assert.equal(rows.some((row: { label: string }) => row.label.includes("速率")), false)
  }
})

test("other states pop only when there are tokens and never show a rate", () => {
  for (const state of ["open", "queued", "waiting", "blocked", "review"]) {
    assert.deepEqual(statsRows(focusItem({ state, stats: { tokens: 0, durationMs: 5000, tps: 100 } })), [])
    assert.deepEqual(statsRows(focusItem({ state, stats: null })), [])
    assert.deepEqual(statsRows(focusItem({ state, stats: { tokens: 2400, durationMs: 5000, tps: 100 } })), [
      { label: "已消耗", value: "2.4k tok" },
      { label: "已用时", value: "0:05" },
    ])
    assert.deepEqual(statsRows(focusItem({ state, stats: { tokens: 2400, durationMs: null, tps: 100 } })), [
      { label: "已消耗", value: "2.4k tok" },
    ])
  }
})

test("statsCopy carries the full title and summary for the split hover tooltips", () => {
  const longTitle = `一个很长很长的标题 ${"不截断".repeat(30)}`
  const longText = `## 背景\n\n用户原话：\n\n> ${"完整正文".repeat(40)}尾巴也必须可见`
  const plain = statsCopy(focusItem({ title: longTitle, text: longText }))
  assert.equal(plain.title, longTitle, "the tooltip title keeps every character")
  assert.equal(plain.body, `> ${"完整正文".repeat(40)}尾巴也必须可见`, "the tooltip body keeps the full summary without a js slice")
  const done = statsCopy(focusItem({ title: "已完成的交付", text: "原始目标", noticeSummary: "交付完成：把完整交付说明放进同一个提示里，不能截断。" }))
  assert.equal(done.title, "已完成的交付")
  assert.equal(done.body, "交付完成：把完整交付说明放进同一个提示里，不能截断。")
  const fallback = statsCopy(focusItem({ title: "", text: "第一行就是标题\n第二行正文\n第三行正文" }))
  assert.equal(fallback.title, "第一行就是标题")
  assert.equal(fallback.body, "第二行正文\n第三行正文")
  assert.deepEqual(statsCopy({ item: focusItem({ title: "记录里的标题", text: "记录里的正文" }) }), { title: "记录里的标题", body: "记录里的正文" })
  assert.deepEqual(statsCopy(null), { title: "", body: "" })
})

test("readFocus keeps and normalizes entry stats", () => {
  const items = read.readFocus({
    items: [
      focusItem({
        id: "foc-a",
        stats: {
          tokens: 12345,
          startedAt: "2026-12-15T07:00:00.000Z",
          endedAt: null,
          durationMs: 374000,
          tps: 141.4,
          extra: true,
        },
      }),
      focusItem({ id: "foc-b", stats: { tokens: -3, startedAt: 7, endedAt: "end", durationMs: "bad", tps: Number.POSITIVE_INFINITY } }),
      focusItem({ id: "foc-c", stats: {} }),
      focusItem({ id: "foc-d", stats: null }),
      focusItem({ id: "foc-e", stats: ["bad"] }),
      focusItem({ id: "foc-f" }),
    ],
  })
  assert.ok(Array.isArray(items))
  const byId = new Map<string, Record<string, any>>((items as Array<Record<string, any>>).map((item) => [String(item.id), item]))
  assert.deepEqual(byId.get("foc-a")?.stats, {
    tokens: 12345,
    startedAt: "2026-12-15T07:00:00.000Z",
    endedAt: null,
    durationMs: 374000,
    tps: 141.4,
  })
  assert.deepEqual(byId.get("foc-b")?.stats, { tokens: 0, startedAt: null, endedAt: "end", durationMs: null, tps: null })
  assert.deepEqual(byId.get("foc-c")?.stats, { tokens: 0, startedAt: null, endedAt: null, durationMs: null, tps: null })
  assert.equal("stats" in (byId.get("foc-d") ?? {}), false)
  assert.equal("stats" in (byId.get("foc-e") ?? {}), false)
  assert.equal("stats" in (byId.get("foc-f") ?? {}), false)
})

test("the stats module is safe without a document and keeps its exports callable", () => {
  assert.equal(typeof stats.rememberFocusStats, "function")
  assert.equal(typeof stats.closeFocusCardStats, "function")
  assert.equal(typeof stats.installFocusCardStats, "function")
  assert.doesNotThrow(() => stats.rememberFocusStats(null))
  assert.doesNotThrow(() => stats.rememberFocusStats({ id: "foc-x", state: "doing", stats: { tokens: 10, durationMs: 1000, tps: 2 } }))
  assert.doesNotThrow(() => stats.installFocusCardStats())
  assert.doesNotThrow(() => stats.closeFocusCardStats())
})

test("the focus stats and split hover stylesheets keep the overlay contract on design tokens", () => {
  const css = readFileSync(path.join(repoRoot, "src/web/public/focus-stats.css"), "utf8")
  assert.match(css, /\.focus-stats-tip\s*\{[^}]*position:\s*fixed/s)
  assert.match(css, /\.focus-stats-tip\s*\{[^}]*z-index:\s*55/s)
  assert.match(css, /\.focus-stats-tip\s*\{[^}]*pointer-events:\s*none/s)
  assert.match(css, /\.focus-stats-tip\s*\{[^}]*background:\s*var\(--panel\)/s)
  assert.match(css, /\.focus-stats-tip\s*\{[^}]*border:\s*1px solid var\(--line\)/s)
  assert.match(css, /\.focus-stats-tip\s*\{[^}]*border-radius:\s*var\(--radius-sm\)/s)
  assert.match(css, /\.focus-stats-tip\s*\{[^}]*box-shadow:\s*var\(--shadow-overlay\)/s)
  assert.match(css, /\.focus-stats-tip\s*\{[^}]*padding:\s*var\(--space-2\) var\(--space-3\)/s)
  assert.match(css, /\.focus-stats-tip\s*\{[^}]*max-width:\s*min\(360px, calc\(100vw - 16px\)\)/s)
  assert.match(css, /\.focus-stats-tip\s*\{[^}]*max-height:\s*var\(--clamp-mention\)/s)
  assert.match(css, /\.focus-stats-tip\s*\{[^}]*overflow-y:\s*auto/s)
  assert.match(css, /\.focus-stats-tip\[hidden\]\s*\{\s*display:\s*none;\s*\}/)
  assert.match(css, /\.focus-stats-key\s*\{[^}]*color:\s*var\(--fg-muted\)/s)
  assert.match(css, /\.focus-stats-value\s*\{[^}]*color:\s*var\(--fg\)/s)
  assert.match(css, /\.focus-stats-value\s*\{[^}]*font-family:\s*var\(--font-mono\)/s)
  assert.match(css, /\.focus-stats-value\s*\{[^}]*font-variant-numeric:\s*tabular-nums/s)
  assert.match(css, /\.focus-hover-tip\s*\{[^}]*position:\s*fixed/s)
  assert.match(css, /\.focus-hover-tip\s*\{[^}]*z-index:\s*55/s)
  assert.match(css, /\.focus-hover-tip\s*\{[^}]*pointer-events:\s*none/s)
  assert.match(css, /\.focus-hover-tip\s*\{[^}]*background:\s*var\(--panel\)/s)
  assert.match(css, /\.focus-hover-tip\s*\{[^}]*border-radius:\s*var\(--radius-sm\)/s)
  assert.match(css, /\.focus-hover-tip\s*\{[^}]*box-shadow:\s*var\(--shadow-overlay\)/s)
  assert.match(css, /\.focus-hover-tip\s*\{[^}]*max-width:\s*min\(360px, calc\(100vw - 16px\)\)/s)
  assert.match(css, /\.focus-hover-tip\s*\{[^}]*max-height:\s*var\(--clamp-mention\)/s)
  assert.match(css, /\.focus-hover-tip\[hidden\]\s*\{\s*display:\s*none;\s*\}/)
  assert.match(css, /\.focus-hover-title-tip\s*\{[^}]*font-size:\s*var\(--text-body\)/s)
  assert.match(css, /\.focus-hover-title-tip\s*\{[^}]*font-weight:\s*var\(--weight-bold\)/s)
  assert.match(css, /\.focus-hover-title-tip\s*\{[^}]*white-space:\s*pre-wrap/s)
  assert.match(css, /\.focus-hover-text-tip\s*\{[^}]*font-size:\s*var\(--text-micro\)/s)
  assert.match(css, /\.focus-hover-text-tip\s*\{[^}]*white-space:\s*pre-wrap/s)
  assert.match(css, /\.focus-item\[data-card="large"\]\s+\.focus-state\s*\{[^}]*cursor:\s*pointer/s)
  assert.doesNotMatch(css, /gradient\(/u, "the overlay adds no gradients")
})
