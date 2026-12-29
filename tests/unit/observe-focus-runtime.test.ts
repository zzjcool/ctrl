import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { ALL_BILLABLE_USAGE_KINDS } from "../../src/memory/usage.ts"
import { createActorFocus, updateActorFocusState } from "../../src/memory/focus-actor-ledger.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { upsertFocus } from "../../src/memory/focus.ts"
import { focusRuntimeSocketPath } from "../../src/runtime/focus-protocol.ts"
import { startFocusDaemon } from "../../src/runtime/focus-daemon.ts"
import { createEchoFocusSessionFactory } from "../../src/runtime/focus-session.ts"
import { resolveFocusPiConfig } from "../../src/runtime/pi-config.ts"
import { buildFocusRuntimeSection, probeFocusDaemon, readFocusRuntimeStates } from "../../src/server/observe-runtime.ts"
import { buildCost } from "../../src/server/observe-cost.ts"
import { rmTreeSync } from "../support/scratch.ts"

const NOW = new Date("2026-05-04T12:00:00.000Z")

const USAGE_INSERT =
  "INSERT INTO usage(id, ts, kind, model, prompt_tokens, completion_tokens, ms, ok, cached_tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"

function seedActor(db: ReturnType<typeof openMemoryDb>, id: string, state: "active" | "waiting_human" | "done" | "dropped"): void {
  createActorFocus(db, { id, title: id, goal: `goal ${id}`, cwd: "/tmp", sessionDir: `/tmp/focus/${id}`, now: NOW.toISOString() })
  if (state !== "active") {
    updateActorFocusState(db, id, state, {
      reason: `set ${state}`,
      now: NOW.toISOString(),
      ...(state === "waiting_human"
        ? { blockedBy: [{ kind: "user", id: "q-f-waiting", note: "waiting" }] }
        : {}),
    })
  }
}

test("focus runtime counts all four actor states and maps legacy rows", () => {
  const db = openMemoryDb(":memory:")
  try {
    seedActor(db, "f-active", "active")
    seedActor(db, "f-waiting", "waiting_human")
    seedActor(db, "f-done", "done")
    seedActor(db, "f-dropped", "dropped")
    upsertFocus(db, { text: "legacy blocked", state: "blocked", now: NOW })
    upsertFocus(db, { text: "legacy review", state: "review", now: NOW })
    upsertFocus(db, { text: "legacy doing", state: "doing", now: NOW })
    assert.deepEqual(readFocusRuntimeStates(db), {
      active: 2,
      waitingHuman: 1,
      done: 1,
      dropped: 3,
    })
    const home = mkdtempSync(path.join(tmpdir(), "ctrl-observe-focus-runtime-"))
    try {
      const section = buildFocusRuntimeSection(db, home)
      assert.equal(section.active, 2)
      assert.equal(section.waitingHuman, 1)
      assert.equal(section.done, 1)
      assert.equal(section.dropped, 3)
      assert.equal(section.daemon.alive, false)
    } finally {
      rmTreeSync(home)
    }
  } finally {
    db.close()
  }
})

test("focus daemon liveness reads the pid file and socket without blocking", () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-observe-focus-probe-"))
  try {
    const socketPath = focusRuntimeSocketPath(home)
    assert.equal(probeFocusDaemon(home).alive, false)
    writeFileSync(path.join(home, "focus-runtime.pid"), `${process.pid}\n`)
    const livePid = probeFocusDaemon(home)
    assert.equal(livePid.alive, true)
    assert.equal(livePid.pid, process.pid)
    assert.equal(livePid.pidFilePresent, true)
    assert.equal(livePid.socketPresent, false)
    writeFileSync(socketPath, "socket")
    assert.equal(probeFocusDaemon(home).alive, true)
    assert.equal(probeFocusDaemon(home).socketPresent, true)
    writeFileSync(path.join(home, "focus-runtime.pid"), "2147483647\n")
    const stale = probeFocusDaemon(home)
    assert.equal(stale.alive, false, "a dead pid wins over a stale socket")
    assert.equal(stale.pidFilePresent, true)
    assert.equal(stale.socketPresent, true)
    writeFileSync(path.join(home, "focus-runtime.pid"), `${JSON.stringify({ pid: process.pid })}\n`)
    assert.equal(probeFocusDaemon(home).alive, true)
  } finally {
    rmTreeSync(home)
  }
})

test("a running focus daemon writes its pid file and reports alive until it closes", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-observe-focus-daemon-"))
  const agentHome = path.join(root, "agent")
  const socketPath = focusRuntimeSocketPath(agentHome)
  const server = await startFocusDaemon({
    socketPath,
    agentHome,
    sessionFactory: createEchoFocusSessionFactory(),
    piConfig: resolveFocusPiConfig({ homeDir: root, env: {} }),
  })
  try {
    const daemon = probeFocusDaemon(agentHome)
    assert.equal(daemon.alive, true)
    assert.equal(daemon.pid, process.pid)
    assert.equal(daemon.pidFilePresent, true)
    assert.equal(daemon.socketPresent, true)
  } finally {
    await server.close()
  }
  try {
    const after = probeFocusDaemon(agentHome)
    assert.equal(after.alive, false)
    assert.equal(after.pidFilePresent, false)
    assert.equal(after.socketPresent, false)
  } finally {
    rmTreeSync(root)
  }
})

test("cost buckets focus_actor and subagent and sums every billable usage kind", () => {
  const db = openMemoryDb(":memory:")
  try {
    const insert = db.prepare(USAGE_INSERT)
    let expectedBillable = 0
    for (const [index, kind] of ALL_BILLABLE_USAGE_KINDS.entries()) {
      const prompt = 100 + index * 10
      const completion = 10 + index
      const cached = 40
      insert.run(`bill-${kind}`, NOW.toISOString(), kind, "m", prompt, completion, index, 1, cached)
      expectedBillable += Math.max(0, prompt - cached) + completion
    }
    insert.run("bill-dream", NOW.toISOString(), "dream", "m", 9_999, 999, 5, 1, 0)
    const cost = buildCost(db, 7, NOW, "UTC")
    const kinds = cost.byKind.map((entry) => entry.kind)
    assert.ok(kinds.includes("focus_actor"))
    assert.ok(kinds.includes("subagent"))
    assert.ok(kinds.includes("dream"))
    assert.equal(kinds.length, ALL_BILLABLE_USAGE_KINDS.length + 1)
    const focus = cost.byKind.find((entry) => entry.kind === "focus_actor")
    const focusedIndex = ALL_BILLABLE_USAGE_KINDS.indexOf("focus_actor")
    assert.equal(focus?.calls, 1)
    assert.equal(focus?.promptTokens, 100 + focusedIndex * 10)
    assert.equal(focus?.completionTokens, 10 + focusedIndex)
    assert.equal(focus?.cachedTokens, 40)
    const subagentIndex = ALL_BILLABLE_USAGE_KINDS.indexOf("subagent")
    const subagent = cost.byKind.find((entry) => entry.kind === "subagent")
    assert.equal(subagent?.promptTokens, 100 + subagentIndex * 10)
    assert.equal(cost.today.calls, ALL_BILLABLE_USAGE_KINDS.length + 1)
    assert.equal(cost.todayBillableTokens, expectedBillable, "dream rows are excluded from the billable total")
    const dry = focus ? 100 + focusedIndex * 10 + 10 + focusedIndex + 100 + subagentIndex * 10 + 10 + subagentIndex : 0
    assert.ok(cost.todayBillableTokens > dry)
  } finally {
    db.close()
  }
})
