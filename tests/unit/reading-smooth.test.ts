import assert from "node:assert/strict"
import { test } from "node:test"

const smooth = (await import(new URL("../../src/web/public/reading-smooth.js", import.meta.url).href)) as Record<string, any>

test("smooth follow duration grows with distance and stays inside the bounded window", () => {
  assert.equal(smooth.smoothFollowDuration(0, 844), 0)
  const tiny = smooth.smoothFollowDuration(6, 844)
  const small = smooth.smoothFollowDuration(80, 844)
  const medium = smooth.smoothFollowDuration(1400, 844)
  const large = smooth.smoothFollowDuration(4200, 844)
  const huge = smooth.smoothFollowDuration(80000, 900)
  assert.ok(tiny >= 180 && tiny <= 260, `tiny duration ${tiny}`)
  assert.ok(small > tiny && small < 400, `small duration ${small}`)
  assert.ok(medium > small && medium < 800, `medium duration ${medium}`)
  assert.ok(large > medium && large <= 1100 && large >= 700, `large duration ${large}`)
  assert.equal(huge, 1100)
  assert.equal(smooth.SMOOTH_FOLLOW_MAX_MS, 1100)
  assert.equal(smooth.SMOOTH_FOLLOW_MIN_MS, 180)
})

test("smooth follow easing is monotonic ease-in-out without overshoot", () => {
  assert.equal(smooth.smoothFollowEase(0), 0)
  assert.equal(smooth.smoothFollowEase(1), 1)
  assert.ok(Math.abs(smooth.smoothFollowEase(0.5) - 0.5) < 1e-9)
  assert.equal(smooth.smoothFollowEase(-1), 0)
  assert.equal(smooth.smoothFollowEase(2), 1)
  let previous = 0
  for (let step = 1; step <= 50; step += 1) {
    const value = smooth.smoothFollowEase(step / 50)
    assert.ok(value >= previous, `easing decreased at ${step}`)
    assert.ok(value >= 0 && value <= 1)
    previous = value
  }
  assert.ok(smooth.smoothFollowEase(0.25) < 0.25)
  assert.ok(smooth.smoothFollowEase(0.75) > 0.75)
})

test("smooth follow per-frame step limit scales with viewport and stays capped", () => {
  const mobile = smooth.smoothFollowMaxStep(844)
  const desktop = smooth.smoothFollowMaxStep(900)
  const tall = smooth.smoothFollowMaxStep(4000)
  const tiny = smooth.smoothFollowMaxStep(100)
  assert.ok(mobile >= 100 && mobile <= 150, `mobile max step ${mobile}`)
  assert.ok(desktop >= mobile)
  assert.equal(tall, 150)
  assert.ok(tiny >= 18)
})
