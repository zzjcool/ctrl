import assert from "node:assert/strict"
import { test } from "node:test"
import type { ActorFocusState } from "../../src/kernel/focus/actor-state.ts"
import {
  FOCUS_DEPENDS_ON_MAX,
  evaluateFocusDependencies,
  hasDependencyCycle,
  waitingDependencySummary,
} from "../../src/kernel/focus/dependencies.ts"

function stateTable(entries: Record<string, ActorFocusState>): (id: string) => ActorFocusState | undefined {
  return (id) => entries[id]
}

test("dependency limit constant is exposed", () => {
  assert.equal(FOCUS_DEPENDS_ON_MAX, 16)
})

test("empty and blank dependency lists are ready immediately", () => {
  assert.deepEqual(evaluateFocusDependencies([], () => undefined), {
    status: "ready",
    total: 0,
    doneCount: 0,
  })
  assert.deepEqual(evaluateFocusDependencies(["", "   ", "\t"], () => undefined), {
    status: "ready",
    total: 0,
    doneCount: 0,
  })
})

test("dependencies are deduplicated in order and blanks are ignored", () => {
  const calls: string[] = []
  const lookup = (id: string): ActorFocusState | undefined => {
    calls.push(id)
    return "done"
  }
  const verdict = evaluateFocusDependencies(["a", "", "b", "a", "  b  ", "c"], lookup)
  assert.deepEqual(calls, ["a", "b", "c"])
  assert.deepEqual(verdict, { status: "ready", total: 3, doneCount: 3 })
})

test("all done dependencies are ready", () => {
  const lookup = stateTable({ a: "done", b: "done" })
  assert.deepEqual(evaluateFocusDependencies(["a", "b"], lookup), {
    status: "ready",
    total: 2,
    doneCount: 2,
  })
})

test("pending states wait and preserve order", () => {
  const lookup = stateTable({ a: "done", b: "active", c: "queued", d: "waiting_human" })
  assert.deepEqual(evaluateFocusDependencies(["a", "b", "c", "d"], lookup), {
    status: "waiting",
    total: 4,
    doneCount: 1,
    pendingIds: ["b", "c", "d"],
  })
})

test("dropped dependencies fail", () => {
  const lookup = stateTable({ a: "done", b: "dropped" })
  assert.deepEqual(evaluateFocusDependencies(["a", "b"], lookup), {
    status: "failed",
    total: 2,
    doneCount: 1,
    droppedIds: ["b"],
    missingIds: [],
  })
})

test("missing dependencies fail", () => {
  const lookup = stateTable({ a: "done" })
  assert.deepEqual(evaluateFocusDependencies(["a", "ghost"], lookup), {
    status: "failed",
    total: 2,
    doneCount: 1,
    droppedIds: [],
    missingIds: ["ghost"],
  })
})

test("dropped and missing dependencies are both reported", () => {
  const lookup = stateTable({ a: "dropped", b: "active" })
  assert.deepEqual(evaluateFocusDependencies(["a", "b", "ghost"], lookup), {
    status: "failed",
    total: 3,
    doneCount: 0,
    droppedIds: ["a"],
    missingIds: ["ghost"],
  })
})

test("failed verdict takes precedence over waiting", () => {
  const lookup = stateTable({ a: "active", b: "dropped" })
  const verdict = evaluateFocusDependencies(["a", "b"], lookup)
  assert.equal(verdict.status, "failed")
  assert.deepEqual(verdict, {
    status: "failed",
    total: 2,
    doneCount: 0,
    droppedIds: ["b"],
    missingIds: [],
  })
})

test("direct self dependency is a cycle", () => {
  assert.equal(hasDependencyCycle("a", ["a"], () => undefined), true)
  assert.equal(hasDependencyCycle("a", [], () => undefined), false)
})

test("transitive dependency cycles are detected", () => {
  const graph: Record<string, string[]> = { b: ["c"], c: ["d"], d: ["a"] }
  assert.equal(hasDependencyCycle("a", ["b"], (id) => graph[id]), true)
  assert.equal(hasDependencyCycle("a", ["b"], (id) => (id === "b" ? ["c"] : undefined)), false)
})

test("diamond dag has no cycle", () => {
  const graph: Record<string, string[]> = { b: ["d"], c: ["d"], d: [] }
  assert.equal(hasDependencyCycle("a", ["b", "c"], (id) => graph[id]), false)
})

test("pre-existing cycles unrelated to the focus terminate without false positives", () => {
  const graph: Record<string, string[]> = { b: ["c"], c: ["b"] }
  assert.equal(hasDependencyCycle("a", ["b"], (id) => graph[id]), false)
})

test("pre-existing cycles still report a reachable focus", () => {
  const graph: Record<string, string[]> = { b: ["c"], c: ["b", "a"] }
  assert.equal(hasDependencyCycle("a", ["b"], (id) => graph[id]), true)
})

test("unknown nodes stop traversal", () => {
  assert.equal(hasDependencyCycle("a", ["b"], () => undefined), false)
  assert.equal(hasDependencyCycle("a", ["b"], () => []), false)
})

test("waiting summary formats counts", () => {
  assert.equal(waitingDependencySummary(0, 0), "等待前置任务完成（0/0）")
  assert.equal(waitingDependencySummary(2, 5), "等待前置任务完成（2/5）")
})
