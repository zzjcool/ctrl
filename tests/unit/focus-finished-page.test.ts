import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import { ackFocus, markFocusDelivered, upsertFocus } from "../../src/memory/focus.ts"
import { HttpError } from "../../src/server/http.ts"
import { handleMemoryRoutes } from "../../src/server/memory-routes.ts"
import { focusPanel, focusPanelFinishedLimit } from "../../src/server/ui-projection.ts"
import type { AppContext } from "../../src/server/routes.ts"
import { rmTreeSync } from "../support/scratch.ts"

interface Harness {
  db: DatabaseSync
  home: string
  close(): void
}

interface Reply {
  status: number
  json: Record<string, any>
}

function harness(): Harness {
  const home = mkdtempSync(path.join(tmpdir(), "focus-finished-page-"))
  return {
    db: openMemoryDb(":memory:"),
    home,
    close() {
      this.db.close()
      rmTreeSync(home)
    },
  }
}

function fakeRequest(): IncomingMessage {
  return {
    async *[Symbol.asyncIterator]() {},
  } as unknown as IncomingMessage
}

async function call(h: Harness, query = ""): Promise<Reply> {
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
  const ctx = { agentHome: h.home, memory: { handle: () => h.db } } as unknown as AppContext
  const url = new URL(`http://127.0.0.1/api/focus${query}`)
  await handleMemoryRoutes(fakeRequest(), response, ctx, url, "GET", ["", "focus"])
  return { status, json: payload === "" ? {} : (JSON.parse(payload) as Record<string, any>) }
}

function stamp(minute: number): string {
  return new Date(Date.UTC(2026, 0, 1, 0, minute, 0)).toISOString()
}

function finish(h: Harness, id: string, at: string, state = "done"): void {
  upsertFocus(h.db, { id, text: id, state, now: new Date(at) })
}

function finishRead(h: Harness, id: string, updatedAt: string, deliveredAt: string, ackedAt: string): void {
  finish(h, id, updatedAt)
  markFocusDelivered(h.db, { focusId: id, deliveredAt })
  ackFocus(h.db, id, new Date(ackedAt))
}

function idsOf(reply: Reply): string[] {
  return (reply.json.items as Array<Record<string, any>>).map((item) => String(item.id))
}

test("finished pages use the default and clamped limits and walk every row without gaps or repeats", async () => {
  const h = harness()
  try {
    const expected: string[] = []
    for (let index = 0; index < 25; index += 1) {
      const id = `foc-fin-${String(index).padStart(2, "0")}`
      finish(h, id, stamp(index))
      expected.push(id)
    }
    expected.reverse()
    const first = await call(h, "?view=finished")
    assert.equal(first.status, 200)
    assert.equal(first.json.total, 25)
    assert.deepEqual(idsOf(first), expected.slice(0, 20))
    assert.equal(typeof first.json.nextCursor, "string")
    const clamped = await call(h, "?view=finished&limit=0")
    assert.equal(clamped.json.items.length, 1)
    assert.equal(idsOf(clamped)[0], expected[0])
    assert.equal(typeof clamped.json.nextCursor, "string")
    const seen: string[] = []
    let cursor: string | null = null
    let pages = 0
    do {
      const query = `?view=finished&limit=7${cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`}`
      const reply = await call(h, query)
      assert.equal(reply.status, 200)
      assert.equal(reply.json.total, 25)
      seen.push(...idsOf(reply))
      cursor = reply.json.nextCursor
      pages += 1
      assert.ok(pages <= 10)
    } while (cursor !== null)
    assert.equal(pages, 4)
    assert.deepEqual(seen, expected)
    assert.equal(new Set(seen).size, seen.length)
  } finally {
    h.close()
  }
})

test("finished pages break same timestamps by ascending id", async () => {
  const h = harness()
  try {
    const tied = ["foc-tie-d", "foc-tie-a", "foc-tie-f", "foc-tie-b", "foc-tie-e", "foc-tie-c"]
    for (const id of tied) finish(h, id, stamp(10))
    const expected = [...tied].sort((a, b) => a.localeCompare(b))
    const seen: string[] = []
    let cursor: string | null = null
    do {
      const query = `?view=finished&limit=2${cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`}`
      const reply = await call(h, query)
      seen.push(...idsOf(reply))
      cursor = reply.json.nextCursor
    } while (cursor !== null)
    assert.deepEqual(seen, expected)
  } finally {
    h.close()
  }
})

test("finished ordering prefers deliveredAt over updatedAt for read rows", async () => {
  const h = harness()
  try {
    finishRead(h, "foc-run-old", stamp(50), stamp(60), stamp(61))
    finishRead(h, "foc-run-new", stamp(10), stamp(40), stamp(41))
    finish(h, "foc-undelivered", stamp(45))
    const first = await call(h, "?view=finished&limit=1")
    assert.equal(idsOf(first)[0], "foc-run-old")
    const second = await call(h, `?view=finished&limit=1&cursor=${encodeURIComponent(String(first.json.nextCursor))}`)
    assert.equal(idsOf(second)[0], "foc-undelivered")
    const third = await call(h, `?view=finished&limit=1&cursor=${encodeURIComponent(String(second.json.nextCursor))}`)
    assert.equal(idsOf(third)[0], "foc-run-new")
    assert.equal(third.json.nextCursor, null)
  } finally {
    h.close()
  }
})

test("finished pagination stays stable when newer rows are inserted or updated between pages", async () => {
  const h = harness()
  try {
    const expected: string[] = []
    for (let index = 1; index <= 10; index += 1) {
      const id = `foc-ins-${String(index).padStart(2, "0")}`
      finish(h, id, stamp(index))
      expected.push(id)
    }
    expected.reverse()
    const first = await call(h, "?view=finished&limit=3")
    assert.deepEqual(idsOf(first), expected.slice(0, 3))
    finish(h, "foc-ins-new", stamp(20))
    upsertFocus(h.db, { id: "foc-ins-10", text: "updated", state: "done", now: new Date(stamp(21)) })
    const seen = [...idsOf(first)]
    let cursor: string | null = first.json.nextCursor
    while (cursor !== null) {
      const reply = await call(h, `?view=finished&limit=3&cursor=${encodeURIComponent(cursor)}`)
      seen.push(...idsOf(reply))
      cursor = reply.json.nextCursor
    }
    assert.deepEqual(seen, expected)
    assert.equal(new Set(seen).size, seen.length)
  } finally {
    h.close()
  }
})

test("finished rejects malformed cursors with a 400", async () => {
  const h = harness()
  try {
    finish(h, "foc-cursor", stamp(1))
    const bad = [
      "not-a-cursor!",
      Buffer.from("not json", "utf8").toString("base64url"),
      Buffer.from(JSON.stringify({ sortTime: stamp(1), id: "foc-cursor" }), "utf8").toString("base64url"),
      Buffer.from(JSON.stringify([stamp(1)]), "utf8").toString("base64url"),
      Buffer.from(JSON.stringify([1, 2]), "utf8").toString("base64url"),
      "",
    ]
    for (const raw of bad) {
      await assert.rejects(
        () => call(h, `?view=finished&cursor=${encodeURIComponent(raw)}`),
        (error: unknown) => {
          assert.ok(error instanceof HttpError)
          assert.equal(error.status, 400)
          assert.equal(error.message, "cursor is invalid")
          return true
        },
      )
    }
  } finally {
    h.close()
  }
})

test("unread finished rows stay out of finished pages and finishedTotal", async () => {
  const h = harness()
  try {
    finish(h, "foc-read-a", stamp(1))
    finish(h, "foc-read-b", stamp(2), "dropped")
    finish(h, "foc-read-c", stamp(3))
    finish(h, "foc-unread-a", stamp(4))
    markFocusDelivered(h.db, { focusId: "foc-unread-a", deliveredAt: stamp(5) })
    finish(h, "foc-unread-b", stamp(6), "dropped")
    markFocusDelivered(h.db, { focusId: "foc-unread-b", deliveredAt: stamp(7) })
    finish(h, "foc-open", stamp(8), "open")
    const reply = await call(h, "?view=finished&limit=50")
    assert.equal(reply.status, 200)
    assert.deepEqual(idsOf(reply), ["foc-read-c", "foc-read-b", "foc-read-a"])
    assert.equal(reply.json.total, 3)
    assert.equal(reply.json.nextCursor, null)
    const panel = await call(h, "?view=panel&finished=0")
    assert.equal(panel.json.finishedTotal, 3)
    assert.equal(panel.json.unreadCount, 2)
  } finally {
    h.close()
  }
})

test("panel finished=0 returns every open row and unread finished rows without read finished", async () => {
  const h = harness()
  try {
    finish(h, "foc-open-a", stamp(1), "open")
    finish(h, "foc-open-b", stamp(2), "open")
    finish(h, "foc-read", stamp(3))
    finish(h, "foc-unread", stamp(4))
    markFocusDelivered(h.db, { focusId: "foc-unread", deliveredAt: stamp(5) })
    assert.equal(focusPanelFinishedLimit("0"), 0)
    const panel = await call(h, "?view=panel&finished=0")
    assert.equal(panel.status, 200)
    assert.equal(panel.json.finishedTotal, 1)
    assert.equal(panel.json.unreadCount, 1)
    assert.deepEqual(idsOf(panel).sort(), ["foc-open-a", "foc-open-b", "foc-unread"].sort())
    const unread = (panel.json.items as Array<Record<string, any>>).find((item) => item.id === "foc-unread")
    assert.equal(unread?.state, "done")
    assert.equal(unread?.unread, true)
    const hidden = await call(h, "?view=panel&finished=0&all=1")
    assert.deepEqual(idsOf(hidden), ["foc-open-b", "foc-open-a"])
    const direct = focusPanel(h.db, { finishedLimit: 0 }).map((item) => item.id)
    assert.equal(direct.includes("foc-unread"), true)
    assert.equal(direct.includes("foc-read"), false)
  } finally {
    h.close()
  }
})

test("default panel still caps finished rows at fifty while reporting finishedTotal", async () => {
  const h = harness()
  try {
    finish(h, "foc-open", stamp(0), "open")
    for (let index = 1; index <= 55; index += 1) {
      finish(h, `foc-many-${String(index).padStart(2, "0")}`, stamp(index))
    }
    const panel = await call(h, "?view=panel")
    assert.equal(panel.status, 200)
    assert.equal(panel.json.finishedTotal, 55)
    const items = panel.json.items as Array<Record<string, any>>
    const finished = items.filter((item) => item.state === "done" || item.state === "dropped")
    const open = items.filter((item) => item.state !== "done" && item.state !== "dropped")
    assert.equal(finished.length, 50)
    assert.equal(open.length, 1)
    assert.equal(items.length, 51)
    assert.equal(finished[0]?.id, "foc-many-55")
    assert.equal(finished[49]?.id, "foc-many-06")
  } finally {
    h.close()
  }
})
