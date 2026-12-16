import assert from "node:assert/strict"
import { test } from "node:test"
import { evaluateFocusBudget } from "../../src/kernel/focus/actor-state.ts"
import {
  ALL_BILLABLE_USAGE_KINDS,
  FocusGuardrails,
  SubagentScopeGuard,
  allScopeTodayTokens,
} from "../../src/focus/guardrails.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { recordUsage, todayBillableTokens, todayBillableTokensByKind, todayTokens } from "../../src/memory/usage.ts"
import { DEFAULT_FOCUS_MAX_CONCURRENT_SUBAGENTS, DEFAULT_FOCUS_MAX_PER_FOCUS_SUBAGENTS } from "../../src/settings/defaults.ts"
import { clearSettingsCache, getIntSetting, setSettings } from "../../src/settings/settings.ts"

test("ALL_BILLABLE_USAGE_KINDS covers every model-spending kind", () => {
  assert.deepEqual(
    [...ALL_BILLABLE_USAGE_KINDS],
    ["turn", "focus_actor", "subagent", "worker", "wake", "heartbeat", "compaction", "scheduler"],
  )
})

test("all-scope token accounting no longer queries an empty kind", () => {
  const db = openMemoryDb(":memory:")
  try {
    const kinds = [...ALL_BILLABLE_USAGE_KINDS] as const
    for (const [index, kind] of kinds.entries()) {
      recordUsage(db, { kind, promptTokens: 100 + index, completionTokens: 10 + index })
    }
    recordUsage(db, { kind: "dream", promptTokens: 9_999, completionTokens: 9_999 })
    const expected = kinds.reduce((sum, _kind, index) => sum + 110 + index * 2, 0)
    assert.equal(todayTokens(db), expected)
    assert.equal(todayBillableTokens(db), expected)
    assert.equal(todayBillableTokensByKind(db, ["scheduler"]), 110 + 7 * 2)
    const usage = allScopeTodayTokens(db)
    assert.deepEqual(usage, { total: expected, billable: expected })
    assert.ok(todayTokens(db) > 0, "old empty-kind query returned 0 forever")
    const guardrails = new FocusGuardrails({ db })
    assert.equal(guardrails.todayTokens(), expected)
    assert.equal(guardrails.todayBillableTokens(), expected)
    assert.deepEqual(guardrails.todayUsage(), { total: expected, billable: expected })
  } finally {
    db.close()
  }
})

test("FocusGuardrails.checkBudget reuses the kernel focus budget rules", () => {
  const guardrails = new FocusGuardrails()
  assert.deepEqual(
    guardrails.checkBudget({ focusId: "f1", usedTokens: 10, usedSteps: 1, maxTokens: 100, maxSteps: 5 }),
    evaluateFocusBudget({ usedTokens: 10, usedSteps: 1, maxTokens: 100, maxSteps: 5 }),
  )
  assert.deepEqual(
    guardrails.checkBudget({ focusId: "f1", usedTokens: 100, usedSteps: 1, maxTokens: 100, maxSteps: 5 }),
    { exceeded: true, scope: "focus_tokens", reason: "focus tokens 100 reached limit 100" },
  )
  assert.deepEqual(
    guardrails.checkBudget({ focusId: "f1", usedTokens: 1, usedSteps: 5, maxTokens: 100, maxSteps: 5 }),
    { exceeded: true, scope: "focus_steps", reason: "focus steps 5 reached limit 5" },
  )
  assert.deepEqual(
    guardrails.checkBudget({
      focusId: "f1",
      usedTokens: 1,
      usedSteps: 1,
      globalUsedTokens: 500,
      globalMaxTokens: 500,
    }),
    { exceeded: true, scope: "global_tokens", reason: "global tokens 500 reached limit 500" },
  )
  const configured = new FocusGuardrails({ maxTokens: 50, maxSteps: 2, globalMaxTokens: 80 })
  assert.deepEqual(
    configured.checkBudget({ focusId: "f1", usedTokens: 50, usedSteps: 0, globalUsedTokens: 0 }),
    { exceeded: true, scope: "focus_tokens", reason: "focus tokens 50 reached limit 50" },
  )
  assert.equal(
    configured.checkBudget({ focusId: "f1", usedTokens: 0, usedSteps: 0, globalUsedTokens: 80 }).scope,
    "global_tokens",
  )
})

test("SubagentScopeGuard enforces global concurrency slots and releases them", () => {
  const guard = new SubagentScopeGuard({ maxConcurrent: 2, maxPerFocus: 2 })
  assert.deepEqual(guard.acquire("focus-a", "job-a1"), { ok: true })
  assert.deepEqual(guard.acquire("focus-b", "job-b1"), { ok: true })
  const full = guard.acquire("focus-c", "job-c1")
  assert.equal(full.ok, false)
  assert.equal(full.ok === false ? full.code : "", "global_concurrency")
  assert.match(full.ok === false ? full.reason : "", /2\/2/u)
  assert.equal(guard.activeCount(), 2)
  assert.equal(guard.release("focus-a", "job-a1"), true)
  assert.equal(guard.activeCount(), 1)
  assert.deepEqual(guard.acquire("focus-c", "job-c1"), { ok: true })
  assert.deepEqual(guard.activeJobIds("focus-a"), [])
  assert.deepEqual(guard.activeJobIds("focus-c"), ["job-c1"])
  assert.equal(guard.releaseJob("job-b1"), true)
  assert.equal(guard.activeCount(), 1)
  guard.clear()
  assert.equal(guard.activeCount(), 0)
})

test("SubagentScopeGuard enforces per-focus concurrency", () => {
  const guard = new SubagentScopeGuard(4, 1)
  assert.equal(guard.maxConcurrent, 4)
  assert.equal(guard.maxPerFocus, 1)
  assert.deepEqual(guard.acquire("focus-a", "job-a1"), { ok: true })
  const refused = guard.acquire("focus-a", "job-a2")
  assert.equal(refused.ok, false)
  assert.equal(refused.ok === false ? refused.code : "", "focus_concurrency")
  assert.match(refused.ok === false ? refused.reason : "", /focus-a/u)
  assert.deepEqual(guard.acquire("focus-b", "job-b1"), { ok: true })
  assert.equal(guard.activeCount("focus-a"), 1)
  assert.equal(guard.activeCount(), 2)
})

test("SubagentScopeGuard isolates scopes across focuses", () => {
  const guard = new SubagentScopeGuard({ maxConcurrent: 4, maxPerFocus: 2 })
  assert.deepEqual(guard.acquire("focus-a", "job-a"), { ok: true })
  assert.deepEqual(guard.acquire("focus-b", "job-b"), { ok: true })
  assert.equal(guard.ownsSubagent("focus-a", "job-a"), true)
  assert.equal(guard.ownsSubagent("focus-a", "job-b"), false)
  assert.equal(guard.ownerOf("job-b"), "focus-b")
  assert.doesNotThrow(() => guard.assertOwnsSubagent("focus-a", "job-a"))
  assert.throws(() => guard.assertOwnsSubagent("focus-a", "job-b"), /belongs to focus focus-b, not focus focus-a/u)
  assert.throws(() => guard.assertOwnsSubagent("focus-a", "missing"), /not owned by focus focus-a/u)
  assert.equal(guard.release("focus-a", "job-b"), false)
  assert.equal(guard.ownerOf("job-b"), "focus-b")
  const moved = guard.acquire("focus-a", "job-b")
  assert.equal(moved.ok, false)
  assert.equal(moved.ok === false ? moved.code : "", "job_owned_elsewhere")
})

test("SubagentScopeGuard reads live limits from a provider and defaults to the widened settings defaults", () => {
  const plain = new SubagentScopeGuard()
  assert.equal(plain.maxConcurrent, DEFAULT_FOCUS_MAX_CONCURRENT_SUBAGENTS)
  assert.equal(plain.maxPerFocus, DEFAULT_FOCUS_MAX_PER_FOCUS_SUBAGENTS)
  assert.equal(DEFAULT_FOCUS_MAX_CONCURRENT_SUBAGENTS, 8)
  assert.equal(DEFAULT_FOCUS_MAX_PER_FOCUS_SUBAGENTS, 4)
  const db = openMemoryDb(":memory:")
  try {
    const guard = new SubagentScopeGuard({
      limits: () => ({
        maxConcurrent: getIntSetting("focusMaxConcurrent"),
        maxPerFocus: getIntSetting("focusMaxPerFocus"),
      }),
    })
    assert.equal(guard.maxConcurrent, 8)
    assert.equal(guard.maxPerFocus, 4)
    setSettings(db, { focusMaxConcurrent: 3, focusMaxPerFocus: 2 })
    assert.equal(guard.maxConcurrent, 3)
    assert.equal(guard.maxPerFocus, 2)
    assert.deepEqual(guard.acquire("focus-a", "job-1"), { ok: true })
    assert.deepEqual(guard.acquire("focus-a", "job-2"), { ok: true })
    const capped = guard.checkSlot("focus-a")
    assert.equal(capped.ok, false)
    assert.equal(capped.ok === false ? capped.code : "", "focus_concurrency")
    setSettings(db, { focusMaxConcurrent: 1, focusMaxPerFocus: 0 })
    const globalCap = guard.checkSlot("focus-b")
    assert.equal(globalCap.ok, false)
    assert.equal(globalCap.ok === false ? globalCap.code : "", "global_concurrency")
    setSettings(db, { focusMaxConcurrent: 0, focusMaxPerFocus: 0 })
    assert.equal(guard.maxConcurrent, 0, "0 means no cap")
    assert.deepEqual(guard.acquire("focus-a", "job-3"), { ok: true })
    const batch = guard.checkSlots("focus-a", 4)
    assert.equal(batch.ok, true)
  } finally {
    clearSettingsCache()
    db.close()
  }
})

test("SubagentScopeGuard.checkSlots is atomic for a batch and names the shortage", () => {
  const guard = new SubagentScopeGuard({ maxConcurrent: 4, maxPerFocus: 2 })
  assert.deepEqual(guard.checkSlots("focus-a", 2), { ok: true })
  assert.equal(guard.acquire("focus-a", "job-1").ok, true)
  const short = guard.checkSlots("focus-a", 2)
  assert.equal(short.ok, false)
  assert.equal(
    short.ok === false ? short.reason : "",
    "focus focus-a subagent limit reached: 1/2 slots busy, 2 requested — 先 subagent_wait 等已有 worker 释放槽位，或把 dispatch_workers 的批次拆小（少派几个）再试",
  )
  assert.deepEqual(guard.checkSlots("focus-b", 2), { ok: true })
  const globalShort = guard.checkSlots("focus-b", 4)
  assert.equal(globalShort.ok, false)
  assert.equal(
    globalShort.ok === false ? globalShort.reason : "",
    "global subagent concurrency limit reached: 1/4 slots busy, 4 requested — 先 subagent_wait 等已有 worker 释放槽位，或把批次拆小（少派几个）再试",
  )
  assert.equal(guard.acquire("focus-b", "job-2").ok, true)
  const focusShort = guard.checkSlots("focus-b", 2)
  assert.equal(focusShort.ok, false)
  assert.equal(focusShort.ok === false ? focusShort.code : "", "focus_concurrency")
  assert.deepEqual(guard.checkSlots("focus-b", 1), { ok: true })
  assert.equal(guard.release("focus-a", "job-1"), true)
  assert.deepEqual(guard.checkSlots("focus-a", 1), { ok: true })
})
