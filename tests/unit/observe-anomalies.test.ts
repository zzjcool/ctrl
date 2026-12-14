import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  ANOMALY_MIN_COVERAGE_MS,
  ANOMALY_SPECS,
  parseAnomalyLines,
  readAnomalies,
  resolveObserveLogPath,
} from "../../src/server/observe-anomalies.ts"
import { rmTreeSync } from "../support/scratch.ts"

const FALLBACK = "2026-12-04T00:00:00.000Z"

function localAt(hour: number, minute: number, second: number): string {
  return new Date(2026, 11, 4, hour, minute, second).toISOString()
}

function countOf(counts: ReturnType<typeof parseAnomalyLines>["counts"], key: string): number {
  const found = counts.find((entry) => entry.key === key)
  assert.notEqual(found, undefined, `${key} must be reported even at zero`)
  return found?.count ?? -1
}

test("every anomaly prefix is counted and the loop-lag lines never take a slot", () => {
  const lines = [
    "2026-12-04 08:00:00 verify-boot: PASS",
    "loop-lag: SUMMARY n=4168 p50=2.5ms p95=395.2ms max=1310.8ms over200=752 window=600s",
    "loop-lag: BLOCKED 250.9ms (lag 200.9ms) at 2026-12-04T08:10:00.000Z tasks=none cpu=230.2ms",
    "ctrl: could not link proposal p-1 — no focus row",
    "ctrl: llm.retry attempt=1 status=network waitMs=330 retryAfter=no",
    "ctrl: turn interrupted by shutdown (wake) — queued for retry",
    "ctrl: retrying a failed turn (attempt 2/3)",
    "ctrl: could not reconcile focus f-1",
    "ctrl: could not archive focus f-2",
    "ctrl: archived focus f-3",
    "2026-12-04 20:10:29 WARNING direct commit on main abc123 (single parent: the gate was bypassed)",
    "2026-12-04 20:10:30 known-good <- ad2a478 (promoted)",
    "verify-boot: FAIL",
    "loop-lag: SUMMARY n=1 p50=1ms p95=1ms max=1ms over200=0 window=600s",
  ]
  const anomalies = parseAnomalyLines(lines, FALLBACK)
  assert.equal(countOf(anomalies.counts, "verifyBoot.pass"), 1)
  assert.equal(countOf(anomalies.counts, "verifyBoot.fail"), 1)
  assert.equal(countOf(anomalies.counts, "proposal.linkFailed"), 1)
  assert.equal(countOf(anomalies.counts, "llm.retry"), 1)
  assert.equal(countOf(anomalies.counts, "turn.interrupted"), 1)
  assert.equal(countOf(anomalies.counts, "turn.retried"), 1)
  assert.equal(countOf(anomalies.counts, "focus.reconcileFailed"), 1)
  assert.equal(countOf(anomalies.counts, "focus.archiveFailed"), 1)
  assert.equal(countOf(anomalies.counts, "focus.archived"), 1)
  assert.equal(countOf(anomalies.counts, "gate.directCommit"), 1)
  assert.equal(countOf(anomalies.counts, "knownGood.switched"), 1)
  const counted = anomalies.counts.reduce((total, entry) => total + entry.count, 0)
  assert.equal(counted, 11, "the two loop-lag SUMMARY lines and the BLOCKED line are not anomalies")
  assert.equal(anomalies.counts.length, ANOMALY_SPECS.length, "the board keeps every prefix, including the zero ones")
  assert.equal(anomalies.window.from, localAt(8, 0, 0), "the first timestamped line opens the window")
  assert.equal(anomalies.window.to, localAt(20, 10, 30), "the last timestamped line closes it")
  assert.equal(anomalies.truncated, false, "twelve hours of coverage is enough")
})

test("a line without its own timestamp borrows the last one seen before it", () => {
  const lines = [
    "loop-lag: BLOCKED 250.9ms (lag 200.9ms) at 2026-12-04T10:00:00.000Z tasks=none cpu=1ms",
    "ctrl: llm.retry attempt=1 status=network waitMs=330 retryAfter=no",
    "loop-lag: SUMMARY n=1 p50=1ms p95=1ms max=1ms over200=0 window=600s",
    "ctrl: retrying a failed turn (attempt 2/3)",
  ]
  const anomalies = parseAnomalyLines(lines, FALLBACK)
  const retry = anomalies.counts.find((entry) => entry.key === "llm.retry")
  const retried = anomalies.counts.find((entry) => entry.key === "turn.retried")
  assert.equal(retry?.lastAt, "2026-12-04T10:00:00.000Z")
  assert.equal(retried?.lastAt, "2026-12-04T10:00:00.000Z", "the SUMMARY line carries no timestamp, so the cursor holds")
  assert.equal(anomalies.truncated, true, "zero coverage is less than an hour")
})

test("a line that never saw a timestamp gets a null lastAt instead of an invented one", () => {
  const anomalies = parseAnomalyLines(["ctrl: llm.retry attempt=1 status=network"], FALLBACK)
  const retry = anomalies.counts.find((entry) => entry.key === "llm.retry")
  assert.equal(retry?.count, 1)
  assert.equal(retry?.lastAt, null, "there was nothing to date it with, so it stays unknown")
  assert.equal(anomalies.window.from, FALLBACK)
  assert.equal(anomalies.window.to, FALLBACK)
})

test("a recent rotation marks the window as truncated even with a long span", () => {
  const lines = [
    "2026-12-04 09:00:00 log rotated: 8388608 bytes -> ctrl-serve.log.x; max=8388608 keep=3",
    "2026-12-04 09:30:00 verify-boot: PASS",
  ]
  const anomalies = parseAnomalyLines(lines, FALLBACK)
  assert.equal(anomalies.truncated, true, "the history before the rotation is gone")
  assert.equal(Date.parse(anomalies.window.to) - Date.parse(anomalies.window.from), 30 * 60 * 1000)
  assert.equal(anomalies.window.from, localAt(9, 0, 0))
  assert.ok(Date.parse(anomalies.window.to) - Date.parse(anomalies.window.from) < ANOMALY_MIN_COVERAGE_MS)
})

test("an old rotation with an hour of coverage afterwards is not truncated", () => {
  const lines = [
    "2026-12-04 06:00:00 log rotated: 8388608 bytes -> ctrl-serve.log.x; max=8388608 keep=3",
    "2026-12-04 12:00:00 verify-boot: PASS",
  ]
  const anomalies = parseAnomalyLines(lines, FALLBACK)
  assert.equal(anomalies.truncated, false)
})

test("readAnomalies tails a real file and reports a missing one as truncated", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctrl-observe-log-"))
  try {
    const file = join(dir, "ctrl-serve.log")
    const lines = [
      "2026-12-04 08:00:00 unknown line we do not track",
      "2026-12-04 08:00:01 ctrl: could not link proposal p-7",
      "2026-12-04 20:00:00 ctrl: llm.retry attempt=2 status=timeout waitMs=1000 retryAfter=yes",
    ]
    writeFileSync(file, `${lines.join("\n")}\n`, "utf8")
    const found = readAnomalies(file, new Date("2026-12-04T21:00:00.000Z"))
    assert.equal(countOf(found.counts, "proposal.linkFailed"), 1)
    assert.equal(countOf(found.counts, "llm.retry"), 1)
    assert.equal(found.truncated, false)
    assert.equal(found.window.from, localAt(8, 0, 0))

    const missing = readAnomalies(join(dir, "nope.log"), new Date("2026-12-04T21:00:00.000Z"))
    assert.equal(missing.truncated, true, "no log means no coverage")
    assert.equal(missing.window.from, "2026-12-04T21:00:00.000Z")
    assert.equal(missing.counts.every((entry) => entry.count === 0), true)
  } finally {
    rmTreeSync(dir)
  }
})

test("inline timestamps carrying a zone offset are read as UTC instead of being dropped", () => {
  const cases: Array<[string, string]> = [
    ["2026-12-04T10:00:00Z", "2026-12-04T10:00:00.000Z"],
    ["2026-12-04T10:00:00+0000", "2026-12-04T10:00:00.000Z"],
    ["2026-12-04T10:00:00.250+0000", "2026-12-04T10:00:00.250Z"],
    ["2026-12-04T18:00:00+08:00", "2026-12-04T10:00:00.000Z"],
    ["2026-12-04T05:00:00-0500", "2026-12-04T10:00:00.000Z"],
  ]
  for (const [stamp, expected] of cases) {
    const head = parseAnomalyLines([`${stamp} ctrl: llm.retry attempt=1`], FALLBACK)
    const retry = head.counts.find((entry) => entry.key === "llm.retry")
    assert.equal(head.window.from, expected, `${stamp} at the head of a line opens the window`)
    assert.equal(head.window.to, expected, `${stamp} at the head of a line closes the window`)
    assert.equal(retry?.lastAt, expected, `${stamp} dates the hit it belongs to`)
    const inline = parseAnomalyLines([`ctrl: llm.retry attempt=2 at ${stamp}`], FALLBACK)
    assert.equal(inline.window.to, expected, `${stamp} mid-line is found too`)
    assert.equal(inline.counts.find((entry) => entry.key === "llm.retry")?.lastAt, expected)
  }
})

test("a log whose every stamp carries a numeric offset still closes the window at its newest line", () => {
  const lines = [
    "2026-12-12T07:27:00+0000 verify-boot: PASS",
    "2026-12-13T07:27:00+0000 ctrl: llm.retry attempt=1 status=network",
    "2026-12-14T15:27:00+0800 verify-boot: FAIL",
  ]
  const anomalies = parseAnomalyLines(lines, FALLBACK)
  assert.equal(anomalies.window.from, "2026-12-12T07:27:00.000Z")
  assert.equal(anomalies.window.to, "2026-12-14T07:27:00.000Z", "the newest line dates the window, not the fallback mtime")
  assert.equal(anomalies.truncated, false, "two days of coverage is enough")
  assert.equal(anomalies.counts.find((entry) => entry.key === "verifyBoot.fail")?.lastAt, "2026-12-14T07:27:00.000Z")
  assert.equal(anomalies.counts.find((entry) => entry.key === "llm.retry")?.lastAt, "2026-12-13T07:27:00.000Z")
})

test("a bare local timestamp keeps its local meaning while an offset one is absolute", () => {
  const local = parseAnomalyLines(["2026-12-04 10:00:00 verify-boot: PASS"], FALLBACK)
  assert.equal(local.window.to, localAt(10, 0, 0), "the zoneless ctrl log stamp is still local time")
  const zoned = parseAnomalyLines(["2026-12-04T10:00:00 verify-boot: PASS at 2026-12-04T10:00:00+0000"], FALLBACK)
  assert.equal(zoned.window.to, localAt(10, 0, 0), "the head stamp still wins over an inline one")
})

test("the log path comes from the environment and never from a hardcoded home", () => {
  assert.equal(resolveObserveLogPath({ CTRL_LOG: "/var/log/ctrl-serve.log" }), "/var/log/ctrl-serve.log")
  assert.equal(resolveObserveLogPath({ CTRL_LOG: "  " }).includes("ctrl-serve.log"), true)
  const state = resolveObserveLogPath({ CTRL_LOG: "", XDG_STATE_HOME: "/tmp/state" })
  assert.equal(state.endsWith(join("/tmp/state", "ctrl-serve.log")) || state.includes("Library/Logs"), true)
})
