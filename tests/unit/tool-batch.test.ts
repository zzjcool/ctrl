import assert from "node:assert/strict"
import { test } from "node:test"
import {
  formatBatchSummary,
  parseStringBatch,
  runBoundedBatch,
} from "../../src/shared/tool-batch.ts"
import type { StringBatchOptions } from "../../src/shared/tool-batch.ts"

function baseOptions(overrides: Partial<StringBatchOptions> = {}): StringBatchOptions {
  return { singleKey: "query", batchKey: "queries", maxItems: 10, ...overrides }
}

test("parseStringBatch accepts a single string and trims it", () => {
  const result = parseStringBatch({ query: "  alpha  " }, baseOptions())
  assert.deepEqual(result, { ok: true, values: ["alpha"], truncated: 0, totalRequested: 1, usedBatch: false })
})

test("parseStringBatch accepts a batch only and marks usedBatch", () => {
  const result = parseStringBatch({ queries: [" a ", "b", "c "] }, baseOptions())
  assert.deepEqual(result, { ok: true, values: ["a", "b", "c"], truncated: 0, totalRequested: 3, usedBatch: true })
})

test("parseStringBatch combines single then batch in order", () => {
  const result = parseStringBatch({ query: "first", queries: ["second", "third"] }, baseOptions())
  assert.deepEqual(result, { ok: true, values: ["first", "second", "third"], truncated: 0, totalRequested: 3, usedBatch: true })
})

test("parseStringBatch dedupes by default preserving first occurrence", () => {
  const result = parseStringBatch({ query: "b", queries: ["a", "b", "a", "c"] }, baseOptions())
  assert.deepEqual(result, { ok: true, values: ["b", "a", "c"], truncated: 0, totalRequested: 3, usedBatch: true })
})

test("parseStringBatch keeps duplicates when dedupe is false", () => {
  const result = parseStringBatch({ query: "a", queries: ["a", "a"] }, baseOptions({ dedupe: false }))
  assert.deepEqual(result, { ok: true, values: ["a", "a", "a"], truncated: 0, totalRequested: 3, usedBatch: true })
})

test("parseStringBatch truncates overflow by default", () => {
  const result = parseStringBatch({ queries: ["a", "b", "c", "d"] }, baseOptions({ maxItems: 2 }))
  assert.deepEqual(result, { ok: true, values: ["a", "b"], truncated: 2, totalRequested: 4, usedBatch: true })
})

test("parseStringBatch rejects overflow when configured", () => {
  const result = parseStringBatch(
    { queries: ["a", "b", "c"] },
    baseOptions({ maxItems: 2, rejectOverflow: true }),
  )
  assert.deepEqual(result, {
    ok: false,
    error: "queries accepts at most 2 items (got 3); 当前 3 项，上限 2 项；请减少到 ≤2 项或拆成多次调用",
  })
})

test("parseStringBatch clamps maxItems to at least one whole item", () => {
  const zero = parseStringBatch({ queries: ["a", "b"] }, baseOptions({ maxItems: 0 }))
  assert.deepEqual(zero, { ok: true, values: ["a"], truncated: 1, totalRequested: 2, usedBatch: true })
  const fractional = parseStringBatch({ queries: ["a", "b"] }, baseOptions({ maxItems: 1.9 }))
  assert.deepEqual(fractional, { ok: true, values: ["a"], truncated: 1, totalRequested: 2, usedBatch: true })
})

test("parseStringBatch rejects non-string single values", () => {
  for (const query of [42, true, {}, ["a"]]) {
    const result = parseStringBatch({ query }, baseOptions())
    assert.deepEqual(result, { ok: false, error: "query must be a string" })
  }
})

test("parseStringBatch rejects non-array batch values", () => {
  for (const queries of ["a", 7, { a: 1 }, true]) {
    const result = parseStringBatch({ queries }, baseOptions())
    assert.deepEqual(result, { ok: false, error: "queries must be an array of strings" })
  }
})

test("parseStringBatch rejects non-string batch elements with index", () => {
  const result = parseStringBatch({ queries: ["ok", 3, "later"] }, baseOptions())
  assert.deepEqual(result, { ok: false, error: "queries[1] must be a string" })
})

test("parseStringBatch rejects empty batch elements after trim with index", () => {
  const result = parseStringBatch({ queries: ["ok", "   "] }, baseOptions())
  assert.deepEqual(result, { ok: false, error: "queries[1] must be a non-empty string" })
  const first = parseStringBatch({ queries: [""] }, baseOptions())
  assert.deepEqual(first, { ok: false, error: "queries[0] must be a non-empty string" })
})

test("parseStringBatch treats null and undefined as absent", () => {
  const result = parseStringBatch({ query: null, queries: undefined }, baseOptions({ allowEmpty: true }))
  assert.deepEqual(result, { ok: true, values: [], truncated: 0, totalRequested: 0, usedBatch: false })
})

test("parseStringBatch reports empty input with default error", () => {
  const result = parseStringBatch({}, baseOptions())
  assert.deepEqual(result, { ok: false, error: "query or queries is required" })
  const blank = parseStringBatch({ query: "   " }, baseOptions())
  assert.deepEqual(blank, { ok: false, error: "query or queries is required" })
})

test("parseStringBatch accepts empty arrays when allowEmpty is set", () => {
  const result = parseStringBatch({ queries: [] }, baseOptions({ allowEmpty: true }))
  assert.deepEqual(result, { ok: true, values: [], truncated: 0, totalRequested: 0, usedBatch: true })
})

test("parseStringBatch uses custom emptyError", () => {
  const result = parseStringBatch({}, baseOptions({ emptyError: "need something" }))
  assert.deepEqual(result, { ok: false, error: "need something" })
})

test("parseStringBatch ignores blank single when batch is present", () => {
  const result = parseStringBatch({ query: "", queries: ["x", "y"] }, baseOptions())
  assert.deepEqual(result, { ok: true, values: ["x", "y"], truncated: 0, totalRequested: 2, usedBatch: true })
})

test("parseStringBatch allows empty single with empty batch when allowEmpty", () => {
  const result = parseStringBatch({ query: "", queries: [] }, baseOptions({ allowEmpty: true }))
  assert.deepEqual(result, { ok: true, values: [], truncated: 0, totalRequested: 0, usedBatch: true })
})

test("parseStringBatch dedupe happens before overflow counting", () => {
  const result = parseStringBatch(
    { queries: ["a", "a", "b", "b", "c"] },
    baseOptions({ maxItems: 2 }),
  )
  assert.deepEqual(result, { ok: true, values: ["a", "b"], truncated: 1, totalRequested: 3, usedBatch: true })
})

test("runBoundedBatch returns an empty array for empty input", async () => {
  const result = await runBoundedBatch([], 4, async (item: number) => item)
  assert.deepEqual(result, [])
})

test("runBoundedBatch preserves order and passes indices", async () => {
  const items = [10, 20, 30, 40, 50]
  const delays = [40, 10, 30, 5, 20]
  const seen: number[] = []
  const result = await runBoundedBatch(items, 2, async (item, index) => {
    seen.push(index)
    await new Promise((resolve) => setTimeout(resolve, delays[index]))
    return `${index}:${item}`
  })
  assert.deepEqual(result, [
    { ok: true, value: "0:10" },
    { ok: true, value: "1:20" },
    { ok: true, value: "2:30" },
    { ok: true, value: "3:40" },
    { ok: true, value: "4:50" },
  ])
  assert.equal(seen.length, 5)
})

test("runBoundedBatch never exceeds the concurrency limit", async () => {
  let active = 0
  let peak = 0
  const items = Array.from({ length: 12 }, (_, index) => index)
  const result = await runBoundedBatch(items, 3, async (item) => {
    active += 1
    peak = Math.max(peak, active)
    await new Promise((resolve) => setTimeout(resolve, 10))
    active -= 1
    return item * 2
  })
  assert.equal(peak, 3)
  assert.deepEqual(result.map((entry) => (entry.ok ? entry.value : -1)), items.map((item) => item * 2))
})

test("runBoundedBatch uses at most one worker when limit is below one", async () => {
  let active = 0
  let peak = 0
  await runBoundedBatch([1, 2, 3], 0, async (item) => {
    active += 1
    peak = Math.max(peak, active)
    await new Promise((resolve) => setTimeout(resolve, 5))
    active -= 1
    return item
  })
  assert.equal(peak, 1)
})

test("runBoundedBatch isolates rejected and thrown errors per item", async () => {
  const failure = new Error("boom")
  const items = ["ok1", "reject1", "throw1", "ok2"]
  const result = await runBoundedBatch(items, 2, async (item) => {
    if (item === "reject1") return Promise.reject(failure)
    if (item === "throw1") throw "sync-failure"
    return `done:${item}`
  })
  assert.deepEqual(result[0], { ok: true, value: "done:ok1" })
  assert.deepEqual(result[1], { ok: false, error: failure })
  assert.deepEqual(result[2], { ok: false, error: "sync-failure" })
  assert.deepEqual(result[3], { ok: true, value: "done:ok2" })
})

test("runBoundedBatch keeps processing after every item fails", async () => {
  const calls: number[] = []
  const items = [0, 1, 2, 3]
  const result = await runBoundedBatch(items, 2, async (item, index) => {
    calls.push(index)
    throw new Error(`fail-${item}`)
  })
  assert.equal(calls.length, 4)
  assert.ok(result.every((entry) => !entry.ok))
  assert.match(String((result[2] as { error: Error }).error.message), /fail-2/)
})

test("runBoundedBatch handles a limit larger than the item count", async () => {
  const items = [1, 2]
  const result = await runBoundedBatch(items, 50, async (item) => item + 1)
  assert.deepEqual(result, [{ ok: true, value: 2 }, { ok: true, value: 3 }])
})

test("formatBatchSummary formats header and lines without a note", () => {
  const summary = formatBatchSummary("queries", 3, 2, ["ok a", "fail b", "ok c"])
  assert.equal(summary, "batch 3 queries: 2 ok, 1 failed\nok a\nfail b\nok c")
})

test("formatBatchSummary appends a non-empty note to the header", () => {
  const summary = formatBatchSummary("queries", 2, 2, ["ok a", "ok b"], "vendor x")
  assert.equal(summary, "batch 2 queries: 2 ok, 0 failed; vendor x\nok a\nok b")
})

test("formatBatchSummary ignores an empty or missing note", () => {
  assert.equal(formatBatchSummary("items", 1, 1, [], ""), "batch 1 items: 1 ok, 0 failed")
  assert.equal(formatBatchSummary("items", 1, 1, [], undefined), "batch 1 items: 1 ok, 0 failed")
})

test("formatBatchSummary clamps failed count at zero", () => {
  const summary = formatBatchSummary("items", 1, 3, ["line"])
  assert.equal(summary, "batch 1 items: 3 ok, 0 failed\nline")
})

test("formatBatchSummary returns just the header when there are no lines", () => {
  assert.equal(formatBatchSummary("jobs", 0, 0, []), "batch 0 jobs: 0 ok, 0 failed")
})
