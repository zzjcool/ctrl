import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const appJs = readFileSync(path.join(repoRoot, "src/web/public/app.js"), "utf8")

function sliceFrom(marker: string, until: string): string {
  const start = appJs.indexOf(marker)
  assert.ok(start >= 0, `app.js is missing ${marker}`)
  const end = appJs.indexOf(until, start)
  assert.ok(end > start, `app.js is missing ${until} after ${marker}`)
  return appJs.slice(start, end)
}

const clock = sliceFrom("const pad2 = (n) =>", "async function request")

const api = new Function(
  `${clock}\nreturn { pad2, toDate, dayLabel, timeLabel, timeAgo, absoluteTime, formatDuration }`,
)() as {
  pad2: (n: number) => string
  toDate: (value: unknown) => Date | null
  dayLabel: (date: Date) => string
  timeLabel: (date: Date) => string
  timeAgo: (value: unknown) => string
  absoluteTime: (value: unknown) => string
  formatDuration: (ms: number) => string
}

type Unit = "分钟前" | "小时前" | "天前"

const UNIT_RANK: Record<Unit, number> = { 分钟前: 1, 小时前: 2, 天前: 3 }

function parseAge(label: string): { unit: Unit | "刚刚"; value: number; rank: number } {
  if (label === "刚刚") return { unit: "刚刚", value: 0, rank: 0 }
  const match = /^(\d+) (分钟前|小时前|天前)$/.exec(label)
  assert.ok(match, `unexpected timeAgo label: ${JSON.stringify(label)}`)
  const value = Number(match[1])
  const unit = match[2] as Unit
  return { unit, value, rank: UNIT_RANK[unit] * 100_000 + value }
}

test("a stamp just under an hour old never renders as 60 分钟前", () => {
  const label = api.timeAgo(Date.now() - 3_585_000)
  assert.equal(label, "59 分钟前")
  assert.ok(!label.includes("60 分钟前"), `59m45s produced ${label}`)
})

test("the last minute before the hour branch keeps a two digit value that is not 60", () => {
  const label = api.timeAgo(Date.now() - 3_599_000)
  assert.ok(!label.includes("60"), `59m59s produced ${label}`)
  assert.equal(parseAge(label).unit, "分钟前")
})

test("a stamp just under a day old never renders as 24 小时前", () => {
  const label = api.timeAgo(Date.now() - 86_300_000)
  assert.equal(label, "23 小时前")
  assert.ok(!label.includes("24 小时前"), `23h58m20s produced ${label}`)
})

test("a stamp older than a day renders the day branch instead of an absolute clock label", () => {
  const label = api.timeAgo(Date.now() - 90_000_000)
  assert.ok(label.includes("天前"), `25h produced ${label}`)
  assert.equal(label, "1 天前")
})

test("formatDuration never emits a 60 second tail", () => {
  const label = api.formatDuration(119_600)
  assert.notEqual(label, "1m60s")
  assert.ok(!label.includes("60s"), `119600ms produced ${label}`)
  assert.equal(label, "2m00s")
})

test("formatDuration rounds 3599999ms into the hour branch instead of a 60s tail", () => {
  const label = api.formatDuration(3_599_999)
  assert.ok(!label.includes("60s"), `3599999ms produced ${label}`)
  assert.equal(label, "1h00m")
})

test("formatDuration carries whole hours", () => {
  assert.ok(api.formatDuration(3_600_000).includes("h"), `3600000ms produced ${api.formatDuration(3_600_000)}`)
  assert.equal(api.formatDuration(3_600_000), "1h00m")
  assert.equal(api.formatDuration(5_460_000), "1h31m")
})

test("formatDuration keeps two hours as hours and not as 120 minutes", () => {
  const label = api.formatDuration(7_200_000)
  assert.ok(label.includes("h"), `7200000ms produced ${label}`)
  assert.notEqual(label, "120m00s")
  assert.equal(label, "2h00m")
})

test("formatDuration keeps the sub minute outputs it already shipped", () => {
  assert.equal(api.formatDuration(30_000), "30s")
  assert.equal(api.formatDuration(999), "999ms")
  assert.equal(api.formatDuration(1_500), "1.5s")
  assert.equal(api.formatDuration(60_000), "1m00s")
  assert.equal(api.formatDuration(90_000), "1m30s")
  assert.equal(api.formatDuration(-1), "")
  assert.equal(api.formatDuration(Number.NaN), "")
})

test("timeAgo stays monotonic across the minute, hour and day boundaries", () => {
  const minuteEdge = parseAge(api.timeAgo(Date.now() - 3_599_000))
  const hourEdge = parseAge(api.timeAgo(Date.now() - 3_600_000))
  const dayEdge = parseAge(api.timeAgo(Date.now() - 86_400_000))

  assert.equal(minuteEdge.unit, "分钟前")
  assert.equal(minuteEdge.value, 59)
  assert.equal(hourEdge.unit, "小时前")
  assert.equal(hourEdge.value, 1)
  assert.equal(dayEdge.unit, "天前")
  assert.equal(dayEdge.value, 1)

  const labels = ["59 分钟前", "1 小时前", "1 天前"]
  assert.equal(new Set(labels).size, 3)
  assert.ok(minuteEdge.rank < hourEdge.rank, "minute edge must sort before the hour edge")
  assert.ok(hourEdge.rank < dayEdge.rank, "hour edge must sort before the day edge")
  assert.ok(hourEdge.rank - minuteEdge.rank <= 100_000, "crossing into hours must not skip a unit")
  assert.ok(dayEdge.rank - hourEdge.rank <= 100_000, "crossing into days must not skip a unit")
  assert.ok(minuteEdge.rank > parseAge("58 分钟前").rank, "the minute value must keep climbing")
})
