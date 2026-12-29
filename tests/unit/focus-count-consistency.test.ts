import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import { markFocusDelivered, unreadFocusCount, upsertFocus } from "../../src/memory/focus.ts"
import { createActorFocus, updateActorFocusState, updateActorFocusStatus } from "../../src/memory/focus-actor-ledger.ts"
import { readCounts } from "../../src/server/counts-routes.ts"
import { handleMemoryRoutes } from "../../src/server/memory-routes.ts"
import type { AppContext } from "../../src/server/routes.ts"

interface Harness {
  db: DatabaseSync
  home: string
  close(): void
}

function harness(): Harness {
  const home = mkdtempSync(path.join(tmpdir(), "focus-count-consistency-"))
  return {
    db: openMemoryDb(":memory:"),
    home,
    close() {
      this.db.close()
      rmSync(home, { recursive: true, force: true })
    },
  }
}

function ctxOf(h: Harness): AppContext {
  return { agentHome: h.home, memory: { handle: () => h.db }, jobs: { liveJobIds: () => new Set<string>() } } as unknown as AppContext
}

async function panel(h: Harness): Promise<Array<Record<string, any>>> {
  let status = 0
  let payload = ""
  const raw = {
    writableEnded: false,
    writeHead(code: number) {
      status = code
      return raw
    },
    end(chunk?: string) {
      payload = typeof chunk === "string" ? chunk : ""
      raw.writableEnded = true
      return raw
    },
  }
  const response = raw as unknown as ServerResponse
  const request = { async *[Symbol.asyncIterator]() {} } as unknown as IncomingMessage
  const url = new URL("http://127.0.0.1/api/focus?view=panel&finished=0")
  await handleMemoryRoutes(request, response, ctxOf(h), url, "GET", ["", "focus"])
  assert.equal(status, 200, payload)
  return (JSON.parse(payload).items as Array<Record<string, any>>)
}

function actor(db: DatabaseSync, id: string, status?: "running" | "idle" | "hibernated" | "dead"): void {
  createActorFocus(db, {
    id,
    title: id,
    goal: `${id} goal`,
    cwd: "/tmp",
    sessionDir: `/tmp/${id}`,
    now: "2026-12-22T04:00:00.000Z",
  })
  if (status !== undefined) updateActorFocusStatus(db, id, status)
}

test("the header focus count equals the panel's doing rows across lifecycle states", async () => {
  const h = harness()
  try {
    actor(h.db, "foc-run", "running")
    actor(h.db, "foc-idle")
    actor(h.db, "foc-queued")
    updateActorFocusState(h.db, "foc-queued", "queued", { queuedAt: "2026-12-22T04:01:00.000Z" })
    actor(h.db, "foc-wait")
    updateActorFocusState(h.db, "foc-wait", "waiting_human", {
      reason: "need input",
      why: "need input",
      blockedBy: [{ kind: "user", id: "q-need-input", note: "need input" }],
    })
    actor(h.db, "foc-done", "running")
    updateActorFocusState(h.db, "foc-done", "done")
    actor(h.db, "foc-dropped")
    updateActorFocusState(h.db, "foc-dropped", "dropped", { reason: "no longer needed" })
    upsertFocus(h.db, { id: "foc-legacy-open", text: "legacy open", state: "open" })
    upsertFocus(h.db, { id: "foc-legacy-done", text: "legacy done", state: "done" })

    const items = await panel(h)
    const states = Object.fromEntries(items.map((item) => [item.id, item.state]))
    assert.equal(states["foc-run"], "doing")
    assert.equal(states["foc-idle"], "waiting")
    assert.equal(states["foc-queued"], "queued")
    assert.equal(states["foc-wait"], "blocked")
    assert.equal(states["foc-legacy-open"], "open")
    assert.equal(states["foc-done"], undefined)
    assert.equal(states["foc-dropped"], undefined)
    assert.equal(states["foc-legacy-done"], undefined)

    const counts = readCounts(ctxOf(h))
    const doing = items.filter((item) => item.state === "doing").length
    const queued = items.filter((item) => item.state === "queued").length
    assert.equal(doing, 1)
    assert.equal(counts.focusRunning.count, doing, "the header count follows the panel's doing rows, not idle active slots")
    assert.equal(counts.focusQueued.count, queued, "queued focuses stay in 排队中")
    assert.equal(counts.focus.count, items.length, "the rail focus count matches every live panel row")
    assert.equal(counts.workers.count, doing, "workers count the same running focus actor")

    updateActorFocusStatus(h.db, "foc-run", "hibernated")
    const idleItems = await panel(h)
    const idleCounts = readCounts(ctxOf(h))
    assert.equal(idleItems.find((item) => item.id === "foc-run")?.state, "waiting")
    assert.equal(idleItems.filter((item) => item.state === "doing").length, 0)
    assert.equal(idleCounts.focusRunning.count, 0, "a hibernated active focus is not 在跑")
    assert.equal(idleCounts.focusQueued.count, 1)
    assert.equal(idleCounts.workers.count, 0)

    updateActorFocusStatus(h.db, "foc-run", "running")
    updateActorFocusState(h.db, "foc-queued", "active")
    updateActorFocusStatus(h.db, "foc-queued", "idle")
    const swappedItems = await panel(h)
    const swappedCounts = readCounts(ctxOf(h))
    assert.equal(swappedItems.filter((item) => item.state === "doing").length, 1)
    assert.equal(swappedCounts.focusRunning.count, 1)
    assert.equal(swappedCounts.focusQueued.count, 0)

    updateActorFocusState(h.db, "foc-run", "done")
    const settledItems = await panel(h)
    const settledCounts = readCounts(ctxOf(h))
    assert.equal(settledItems.filter((item) => item.state === "doing").length, 0)
    assert.equal(settledCounts.focusRunning.count, 0, "settled focuses leave the running count")
    assert.equal(settledCounts.focus.count, settledItems.length)
  } finally {
    h.close()
  }
})
test("focusUnread counts only unread terminal deliveries and ignores running rows", async () => {
  const h = harness()
  try {
    actor(h.db, "foc-run", "running")
    markFocusDelivered(h.db, { focusId: "foc-run", deliveredAt: "2026-12-22T06:00:00.000Z", noticeSeq: 1, noticeSummary: "旧交付" })
    let items = await panel(h)
    assert.equal(items.find((item) => item.id === "foc-run")?.unread, false)
    assert.equal(unreadFocusCount(h.db), 0)
    assert.equal(readCounts(ctxOf(h)).focusUnread.count, 0, "a running focus never enters the menu number")

    actor(h.db, "foc-done", "running")
    updateActorFocusState(h.db, "foc-done", "done")
    markFocusDelivered(h.db, { focusId: "foc-done", deliveredAt: "2026-12-22T06:01:00.000Z", noticeSeq: 2, noticeSummary: "新交付" })
    items = await panel(h)
    assert.equal(items.find((item) => item.id === "foc-done")?.unread, true)
    assert.equal(unreadFocusCount(h.db), 1)
    assert.equal(readCounts(ctxOf(h)).focusUnread.count, 1)

    updateActorFocusState(h.db, "foc-done", "active")
    updateActorFocusStatus(h.db, "foc-done", "running")
    items = await panel(h)
    assert.equal(items.find((item) => item.id === "foc-done")?.unread, false)
    assert.equal(unreadFocusCount(h.db), 0, "reopening clears the old delivery from the count")
    assert.equal(readCounts(ctxOf(h)).focusUnread.count, 0)

    updateActorFocusState(h.db, "foc-done", "done")
    markFocusDelivered(h.db, { focusId: "foc-done", deliveredAt: "2026-12-22T06:02:00.000Z", noticeSeq: 3, noticeSummary: "再次交付" })
    assert.equal(unreadFocusCount(h.db), 1, "the next terminal delivery is unread again")
    assert.equal(readCounts(ctxOf(h)).focusUnread.count, 1)
  } finally {
    h.close()
  }
})

test("legacy doing rows count in focusRunning exactly like the panel", async () => {
  const h = harness()
  try {
    upsertFocus(h.db, { id: "foc-legacy-doing", text: "legacy doing", state: "doing" })
    const items = await panel(h)
    assert.equal(items.find((item) => item.id === "foc-legacy-doing")?.state, "doing")
    const counts = readCounts(ctxOf(h))
    assert.equal(counts.focusRunning.count, items.filter((item) => item.state === "doing").length)
    assert.equal(counts.focusRunning.count, 1)
    assert.equal(counts.focus.count, items.length)
  } finally {
    h.close()
  }
})
