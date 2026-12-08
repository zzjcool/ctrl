import assert from "node:assert/strict"
import { test } from "node:test"
import { clampLimit, clip, clipChars, localStamp, oneLine, utcStamp } from "../../src/shared/strings.ts"
import { mediaStamp } from "../../src/media/images.ts"
import { jobTimestamp } from "../../src/jobs/store.ts"

test("clipChars counts code points and clamps the limit", () => {
  assert.equal(clipChars("abcdef", 3), "abc")
  assert.equal(clipChars("abc", 3), "abc")
  assert.equal(clipChars("abc", 10), "abc")
  assert.equal(clipChars("😀😀😀", 2), "😀😀")
  assert.equal(clipChars("😀😀😀", 2).length, 4)
  assert.equal(clipChars("abc", 0), "")
  assert.equal(clipChars("abc", -1), "")
  assert.equal(clipChars("abcdef", 2.9), "ab")
})

test("clip trims and truncates with a default of 500", () => {
  assert.equal(clip("  ab  "), "ab")
  assert.equal(clip("abcdef", 3), "abc")
  assert.equal(clip("abc", 3), "abc")
  assert.equal(clip("x".repeat(600)).length, 500)
})

test("oneLine collapses whitespace before truncating", () => {
  assert.equal(oneLine(" a \n b\tc ", 20), "a b c")
  assert.equal(oneLine("aaaa bbbb", 3), "aaa")
  assert.equal(oneLine("   ", 5), "")
})

test("clampLimit falls back, floors at 1 and caps at max", () => {
  assert.equal(clampLimit(undefined, 8, 20), 8)
  assert.equal(clampLimit("abc", 8, 20), 8)
  assert.equal(clampLimit(null, 8, 20), 8)
  assert.equal(clampLimit("3", 8, 20), 3)
  assert.equal(clampLimit("0", 8, 20), 1)
  assert.equal(clampLimit(-5, 8, 20), 1)
  assert.equal(clampLimit("99", 8, 20), 20)
  assert.equal(clampLimit(4.7, 8, 20), 4)
  assert.equal(clampLimit(Number.NaN, 8, 20), 8)
})

test("utcStamp is the job and media stamp format", () => {
  const now = new Date(Date.UTC(2026, 10, 20, 17, 49, 30))
  assert.equal(utcStamp(now), "20261120T174930Z")
  assert.equal(jobTimestamp(now), utcStamp(now))
  assert.equal(mediaStamp(now), utcStamp(now))
})

test("localStamp keeps the self-edit branch stamp format", () => {
  assert.equal(localStamp(new Date(2026, 10, 20, 17, 49, 30)), "20261120-174930")
  assert.equal(localStamp(new Date(2026, 0, 2, 3, 4, 5)), "20260102-030405")
})
