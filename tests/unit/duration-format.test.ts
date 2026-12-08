import assert from "node:assert/strict"
import { test } from "node:test"

import { formatElapsed } from "../../src/jobs/tools.ts"
import { msText } from "../../src/server/observe-math.ts"
import { formatDuration } from "../../src/util/duration.ts"

test("the spaced style is the one the job tools print elapsed times with", () => {
  assert.equal(formatDuration(0), "0.0s")
  assert.equal(formatDuration(999), "1.0s")
  assert.equal(formatDuration(60_000), "1m 00s")
  assert.equal(formatDuration(65_000), "1m 05s")
  assert.equal(formatDuration(3_599_000), "59m 59s")
  assert.equal(formatDuration(3_600_000), "1h 00m")
  assert.equal(formatDuration(5_460_000), "1h 31m")
  assert.equal(formatDuration(93_600_000), "26h 00m")
  assert.equal(formatDuration(999, "spaced"), formatElapsed(999))
})

test("the spaced style floors a stamp below a minute instead of reporting a rounded minute", () => {
  assert.equal(formatDuration(59_999), "60.0s")
  assert.equal(formatDuration(59_000), "59.0s")
})

test("a spaced stamp that is zero, negative or not a number reads as an instant zero", () => {
  assert.equal(formatDuration(0, "spaced"), "0.0s")
  assert.equal(formatDuration(-5_000), "0.0s")
  assert.equal(formatDuration(Number.NaN), "0.0s")
  assert.equal(formatDuration(Number.POSITIVE_INFINITY), "0.0s")
})

test("the scaled style keeps one decimal and changes unit at a minute", () => {
  assert.equal(formatDuration(0, "scaled"), "0ms")
  assert.equal(formatDuration(450, "scaled"), "450ms")
  assert.equal(formatDuration(1_000, "scaled"), "1s")
  assert.equal(formatDuration(1_500, "scaled"), "1.5s")
  assert.equal(formatDuration(60_000, "scaled"), "1m")
  assert.equal(formatDuration(90_000, "scaled"), "1.5m")
  assert.equal(formatDuration(86_400_000, "scaled"), "1440m")
})

test("the scaled style reads the magnitude so a negative lag does not print a unit below zero", () => {
  assert.equal(formatDuration(-1_500, "scaled"), "-1.5s")
  assert.equal(formatDuration(-60_000, "scaled"), "-1m")
  assert.equal(formatDuration(-450, "scaled"), "-450ms")
})

test("both back end call sites go through the shared helper", () => {
  assert.equal(formatElapsed(5_460_000), "1h 31m")
  assert.equal(formatElapsed(65_000), "1m 05s")
  assert.equal(formatElapsed(1_200), "1.2s")
  assert.equal(msText(null), "—")
  assert.equal(msText(Number.NaN), "—")
  assert.equal(msText(760), "760ms")
  assert.equal(msText(1_500), "1.5s")
})
