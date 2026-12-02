import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { appSources } from "./app-source.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const appJs = appSources()
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")

function bodyOf(name: string, source = appJs): string {
  const start = source.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `app.js is missing ${name}()`)
  const open = source.indexOf("{", start)
  assert.ok(open > start, `${name}() has no body`)
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1
    else if (source[index] === "}") {
      depth -= 1
      if (depth === 0) return appJs.slice(open + 1, index)
    }
  }
  assert.fail(`${name}() has unbalanced braces`)
  return ""
}

const counters = [
  ["status-workers", "the jobs reply"],
  ["focus-count", "the focus reply"],
  ["worker-count", "the jobs reply"],
  ["proposal-count", "the proposal reply"],
] as const

test("a counter ships as a dash, so the first frame measures nothing", () => {
  for (const [id, source] of counters) {
    const tag = new RegExp(`id="${id}"[^>]*>([^<]*)<`).exec(html)
    assert.ok(tag, `index.html lost #${id}`)
    assert.equal(
      tag[1],
      "—",
      `#${id} ships "${tag[1]}" while ${source} is still in flight; 0 is a measurement and the client has not taken one`,
    )
  }
})

test("every rail counter paints through the guard that can say it does not know", () => {
  const guard = /^const countText = \(ready, value\) => \(ready \? String\(value\) : "—"\)$/m.exec(appJs)
  assert.ok(guard, "the head counters share one guard, so an unknown value cannot be spelled as a number")
  const railGuard = /value === null \? "—" : String\(value\)/.exec(appJs)
  assert.ok(railGuard, "the rail counters share one guard, so a count the server could not read cannot be spelled as one")
  assert.match(
    bodyOf("updateHead"),
    /els\.workers\.textContent = countText\(state\.workersLoaded,/,
    "the head counter still paints only behind its own loaded flag",
  )
  const body = bodyOf("renderCounts")
  const sites: [string, RegExp][] = [
    ["inbox", /els\.inboxCount\.textContent = countLabel\(view\.inbox\)/],
    ["focus", /els\.focusCount\.textContent = countLabel\(view\.focus\)/],
    ["workers", /els\.workerCount\.textContent = countLabel\(view\.workers\)/],
    ["changes", /els\.proposalCount\.textContent = countLabel\(view\.changes\)/],
  ]
  for (const [name, shape] of sites) {
    assert.match(body, shape, `${name} must paint through countLabel, so a count nobody measured is a dash`)
  }
  assert.match(
    body,
    /els\.memoryBtnCount\.textContent = view\.memories === 0 \? "" : countLabel\(view\.memories\)/,
    "记忆 goes blank at a measured zero and a dash when unknown; it never spells one as the other",
  )
  assert.doesNotMatch(
    body,
    /textContent = String\(Math\.max\(0,/,
    "a counter formatted straight into the DOM paints 0 for a source that has not arrived",
  )
})

test("each rail counter has one paint site, so the five numbers cannot arrive apart", () => {
  const names = ["inboxCount", "focusCount", "workerCount", "proposalCount", "memoryBtnCount"]
  const painter = bodyOf("renderCounts")
  for (const name of names) {
    const target = `els.${name}.textContent =`
    const sites = appJs.split("\n").filter((line) => line.includes(target))
    assert.equal(
      sites.length,
      1,
      `els.${name} is painted in ${sites.length} places; a second paint site is how one number lands before the others`,
    )
    assert.ok(painter.includes(target), `els.${name} is painted outside renderCounts(), so it can contradict the other four`)
  }
  assert.match(
    bodyOf("refreshCounts"),
    /renderCounts\(els, await request\(COUNTS_API\)\)/,
    "one reply fills all five; asking per counter is how the rail used to disagree with itself",
  )
})

test("each list still marks its own reply as arrived", () => {
  assert.match(bodyOf("applyJobs"), /state\.workersLoaded = true/, "the worker counter learns that the jobs reply arrived")
  assert.match(bodyOf("renderWorkers"), /state\.workerJobs = list/, "the ticker's source is the jobs reply, not the timeline")
  assert.match(appJs, /state\.proposalsLoaded = true/, "the proposal counter learns that its own list arrived")
  assert.doesNotMatch(
    appJs,
    /dataLoaded|allLoaded/,
    "one shared flag would hold a counter that arrived behind a count that has not, so the fast source would wait on the slow one",
  )
})

const pad2Line = (/^const pad2 = .*$/m.exec(appJs) ?? [""])[0]

assert.ok(pad2Line.startsWith("const pad2"), "app.js is missing pad2")

const elapsedSource = [
  pad2Line,
  `function toDate(value) {${bodyOf("toDate")}}`,
  `function formatDuration(ms) {${bodyOf("formatDuration")}}`,
  `function startedAtOf(job) {${bodyOf("startedAtOf")}}`,
  `function jobElapsed(job, now = Date.now()) {${bodyOf("jobElapsed")}}`,
  "return jobElapsed",
].join("\n")

const elapsed = new Function(elapsedSource)() as (job: unknown, now?: number) => string

test("a running duration ticks from the timestamp the server already sent", () => {
  const started = Date.parse("2026-01-01T00:00:00.000Z")
  const job = { startedAt: new Date(started).toISOString(), elapsedMs: 565_000, elapsedDrift: 0 }
  assert.equal(elapsed(job, started + 565_000), "9m25s", "the frame after the snapshot repeats the server's measurement")
  assert.equal(
    elapsed(job, started + 566_000),
    "9m26s",
    "one second later the text must move one second; a frozen snapshot reads as a stalled job for 15s at a time",
  )
  assert.equal(elapsed(job, started + 600_000), "10m00s", "the minutes roll over on the same local clock")
})

test("the server's elapsedMs corrects the local clock rather than replacing it", () => {
  const started = Date.parse("2026-01-01T00:00:00.000Z")
  const job = { startedAt: new Date(started).toISOString(), elapsedMs: 5000, elapsedDrift: 60_000 }
  assert.equal(
    elapsed(job, started + 125_000),
    "1m05s",
    "a client clock a minute behind the server must show the server's five seconds plus the two minutes since; dropping the drift prints 2m05s and dropping the local clock freezes at 5.0s",
  )
  assert.equal(elapsed({ elapsedMs: 4200 }, started), "4.2s", "a job without a start stamp still shows the server's measurement")
  assert.equal(elapsed({}, started), "", "no start stamp and no measurement is an empty duration, never a zero")
})

test("a running duration refreshes on a one-second local ticker", () => {
  const arm = bodyOf("syncWorkerTicker")
  assert.match(appJs, /^const WORKER_TICK_MS = 1000$/m, "the display ticker is one second, not the poll interval")
  assert.match(arm, /window\.setInterval\(tickWorkerDurations, WORKER_TICK_MS\)/, "the ticker repaints the durations")
  assert.match(arm, /state\.workerJobs\.length === 0/, "the ticker arms only while a worker is running")
  assert.match(arm, /stopWorkerTicker\(\)/, "no running worker means no interval left spinning")
  assert.match(bodyOf("renderWorkers"), /syncWorkerTicker\(\)/, "the list arms and disarms the ticker as it changes")
})

test("the ticker rewrites only the duration text", () => {
  const tick = bodyOf("tickWorkerDurations")
  assert.match(tick, /querySelector\("\.worker-dur"\)/, "the ticker targets the duration node")
  assert.match(tick, /dur\.textContent !== text/, "an unchanged value is not written back")
  assert.match(tick, /dur\.textContent = text/, "the ticker writes the text it computed")
  for (const forbidden of ["appendChild", "innerHTML", 'textContent = ""', "renderWorkers", "workerItemEl"]) {
    assert.equal(
      tick.includes(forbidden),
      false,
      `the ticker must not rebuild the list (${forbidden}): a per-second rebuild is the jitter this ticker exists to remove`,
    )
  }
})

test("the reconcile poll keeps its own floor, so the ticker never buys a shorter interval", () => {
  assert.match(appJs, /^const STREAM_SAFETY_MS = 15_000$/m, "the live-stream poll stays at 15s")
  const schedule = bodyOf("schedulePoll")
  assert.match(schedule, /STREAM_SAFETY_MS/, "the poll's floor is the safety constant")
  assert.equal(
    schedule.includes("WORKER_TICK_MS"),
    false,
    "the display ticker must never set the poll interval: four /api/jobs calls a minute is a cost decision, not the display's precision",
  )
})
