import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { parseArgs, runCommand } from "../../src/cli/index.ts"
import { formatFocusItem } from "../../src/cli/commands/focus.ts"
import type { SessionEvent } from "../../src/engine/types.ts"
import type { FocusNoticeData } from "../../src/kernel/events/notice.ts"
import { compareUnreadFocus, isFocusUnread } from "../../src/kernel/focus/state.ts"
import { migrate, openMemoryDb } from "../../src/memory/db.ts"
import {
  ackAllFocus,
  ackFocus,
  focusFromRow,
  getFocus,
  listUnreadFocus,
  markFocusDelivered,
  transitionFocus,
  unreadFocusCount,
  upsertFocus,
} from "../../src/memory/focus.ts"
import { archiveSettledFocus } from "../../src/memory/focus-archive.ts"
import { createFocusListTool } from "../../src/memory/tools.ts"
import { DELIVERY_UNREAD_KINDS, writeFocusNotice } from "../../src/server/focus-notice.ts"
import { deliveryNotification, notifyDelivery } from "../../src/server/notify.ts"
import type { FocusNoticeWriter } from "../../src/server/focus-notice.ts"
import { handleMemoryRoutes } from "../../src/server/memory-routes.ts"
import { createAuth } from "../../src/server/auth.ts"
import { CONTROL_PLANE_TOOL_NAMES } from "../../src/tools/index.ts"
import type { AppContext } from "../../src/server/routes.ts"
import { startStub } from "../support/cli-stub.ts"
import type { StubServer } from "../support/cli-stub.ts"
import { rmTreeSync } from "../support/scratch.ts"

const CONTEXT = { cwd: "/w", allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 }

const EARLY = new Date("2026-12-01T00:00:00.000Z")

const LATER = new Date("2026-12-02T00:00:00.000Z")

function inMemory(): ReturnType<typeof openMemoryDb> {
  return openMemoryDb(":memory:")
}

function openAt(db: ReturnType<typeof openMemoryDb>, id: string, at: Date = EARLY): void {
  upsertFocus(db, { id, text: `活 ${id}`, state: "open", accept: "做完了", now: at })
}

function settleAt(db: ReturnType<typeof openMemoryDb>, id: string, state: "done" | "dropped", at: Date = EARLY): void {
  transitionFocus(db, {
    id,
    state,
    ...(state === "done" ? { evidence: ["落地了"] } : { reason: "不要了" }),
    system: true,
    systemKind: "internal-migration",
    systemReason: "test",
    now: at,
  })
}

function delivered(db: ReturnType<typeof openMemoryDb>, id: string, at = LATER.toISOString()): void {
  markFocusDelivered(db, { focusId: id, deliveredAt: at, noticeSeq: 7, noticeSummary: "主线合并完了" })
}

test("isFocusUnread reads a terminal delivery that nobody acknowledged", () => {
  assert.equal(isFocusUnread({ state: "done" }), false, "a row that was never delivered is not unread")
  assert.equal(isFocusUnread({ state: "done", deliveredAt: "" }), false, "an empty delivery is not a delivery")
  assert.equal(isFocusUnread({ state: "done", deliveredAt: EARLY.toISOString() }), true)
  assert.equal(isFocusUnread({ state: "dropped", deliveredAt: EARLY.toISOString() }), true)
  assert.equal(isFocusUnread({ state: "done", deliveredAt: EARLY.toISOString(), ackedAt: LATER.toISOString() }), false)
  assert.equal(
    isFocusUnread({ state: "done", deliveredAt: LATER.toISOString(), ackedAt: EARLY.toISOString() }),
    true,
    "a delivery after the acknowledgement is unread again",
  )
  for (const state of ["open", "doing", "blocked", "review"] as const) {
    assert.equal(
      isFocusUnread({ state, deliveredAt: EARLY.toISOString() }),
      false,
      `${state} is not a terminal delivery, so a stale delivery never marks it unread`,
    )
  }
  assert.equal(
    isFocusUnread({ state: "done", deliveredAt: "not-a-time", ackedAt: "also-not-a-time" }),
    true,
    "an unparseable pair still compares as text",
  )
})

test("compareUnreadFocus puts the newest delivery first and breaks ties by id", () => {
  const items = [
    { id: "foc-b", deliveredAt: EARLY.toISOString() },
    { id: "foc-c", deliveredAt: LATER.toISOString() },
    { id: "foc-a", deliveredAt: EARLY.toISOString() },
  ]
  assert.deepEqual([...items].sort(compareUnreadFocus).map((item) => item.id), ["foc-c", "foc-a", "foc-b"])
})

test("an old focus table gains the delivery columns and never marks its history unread", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctrl-focus-unread-"))
  const file = join(dir, "memory.db")
  try {
    const db = new DatabaseSync(file)
    try {
      db.exec("CREATE TABLE focus (id TEXT PRIMARY KEY, text TEXT, state TEXT, updated_at TEXT)")
      db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
      db.prepare("INSERT INTO focus(id, text, state, updated_at) VALUES (?, ?, ?, ?)").run(
        "foc-old",
        "老库里的旧活",
        "done",
        EARLY.toISOString(),
      )
      migrate(db)
      const columns = db.prepare("PRAGMA table_info(focus)").all() as Array<Record<string, unknown>>
      const types = new Map(columns.map((row) => [String(row.name ?? ""), String(row.type ?? "")]))
      assert.equal(types.get("delivered_at"), "TEXT")
      assert.equal(types.get("acked_at"), "TEXT")
      assert.equal(types.get("notice_seq"), "INTEGER")
      assert.equal(types.get("notice_summary"), "TEXT")
      const row = db.prepare("SELECT * FROM focus WHERE id = ?").get("foc-old")
      assert.equal(row?.delivered_at, null, "history was never delivered through a notice")
      assert.equal(isFocusUnread(focusFromRow(row)), false)
      assert.deepEqual(listUnreadFocus(db), [])
      assert.equal(unreadFocusCount(db), 0)
    } finally {
      db.close()
    }
  } finally {
    rmTreeSync(dir)
  }
})

interface NoticeBench {
  db: ReturnType<typeof openMemoryDb>
  events: SessionEvent[]
  published: string[]
  writer: FocusNoticeWriter
}

function noticeBench(): NoticeBench {
  const db = inMemory()
  const events: SessionEvent[] = []
  const published: string[] = []
  let seq = 0
  const writer: FocusNoticeWriter = {
    db: () => db,
    session: () => ({
      appendFocusNotice(input: FocusNoticeData): SessionEvent {
        seq += 1
        const event = {
          type: "focus_notice",
          seq,
          ts: new Date(EARLY.getTime() + seq * 1000).toISOString(),
          data: input,
        } as unknown as SessionEvent
        events.push(event)
        return event
      },
    }),
    publishFocus: (item) => published.push(item.id),
  }
  return { db, events, published, writer }
}

test("a delivered terminal notice marks the item unread with its sequence and summary", () => {
  const bench = noticeBench()
  try {
    for (const [kind, state] of [["done", "done"], ["review", "done"], ["failed", "done"], ["dropped", "dropped"]] as const) {
      const id = `foc-${kind}`
      openAt(bench.db, id)
      settleAt(bench.db, id, state)
      const result = writeFocusNotice(bench.writer, {
        focusId: id,
        kind,
        title: "台账",
        summary: `${kind} 的交付摘要`,
      })
      assert.equal(result.kind, "written")
      const event = bench.events.at(-1)
      const item = getFocus(bench.db, id)
      assert.ok(item)
      assert.equal(isFocusUnread(item), true, `${kind} is a delivery the user has not read`)
      assert.equal(item.deliveredAt, event?.ts)
      assert.equal(item.noticeSeq, event?.seq)
      assert.equal(item.noticeSummary, `${kind} 的交付摘要`)
      assert.equal(bench.published.at(-1), id, "the panel hears about the delivery immediately")
    }
  } finally {
    bench.db.close()
  }
})

test("a blocked_user notice stays in its own area and marks no delivery", () => {
  const bench = noticeBench()
  try {
    openAt(bench.db, "foc-blocked")
    const result = writeFocusNotice(bench.writer, {
      focusId: "foc-blocked",
      kind: "blocked_user",
      title: "等你选",
      summary: "等你选 A 还是 B",
    })
    assert.equal(result.kind, "written")
    assert.equal(DELIVERY_UNREAD_KINDS.has("blocked_user"), false)
    const item = getFocus(bench.db, "foc-blocked")
    assert.ok(item)
    assert.equal(item.deliveredAt, undefined)
    assert.equal(isFocusUnread(item), false)
    assert.equal(unreadFocusCount(bench.db), 0)
    assert.equal(bench.published.at(-1), "foc-blocked", "the item still refreshes the panel")
    const ghost = writeFocusNotice(bench.writer, {
      focusId: "foc-ghost",
      kind: "done",
      title: "没有这条",
      summary: "不该出现",
    })
    assert.equal(ghost.kind, "written")
    assert.equal(bench.published.includes("foc-ghost"), false)
  } finally {
    bench.db.close()
  }
})

test("a non-terminal notice records the delivery but stays out of the unread count", () => {
  const bench = noticeBench()
  try {
    openAt(bench.db, "foc-review")
    const result = writeFocusNotice(bench.writer, {
      focusId: "foc-review",
      kind: "review",
      title: "待复核",
      summary: "先看方案",
    })
    assert.equal(result.kind, "written")
    const item = getFocus(bench.db, "foc-review")
    assert.ok(item)
    assert.equal(item.deliveredAt, bench.events.at(-1)?.ts)
    assert.equal(isFocusUnread(item), false)
    assert.equal(unreadFocusCount(bench.db), 0)
    assert.deepEqual(listUnreadFocus(bench.db), [])
  } finally {
    bench.db.close()
  }
})

test("a delivery notification keeps the quiet mac-only channel", () => {
  const sent: string[] = []
  const input = deliveryNotification("任务已完成", "主线合并完了")
  assert.equal(input.title, "ctrl 干完了")
  assert.match(input.body, /任务已完成/u)
  assert.equal(notifyDelivery(input, { platform: "linux", exec: () => sent.push("x") }), false)
  assert.deepEqual(sent.slice(), [], "no other platform opens osascript")
  assert.equal(notifyDelivery(input, { platform: "darwin", exec: () => sent.push("x") }), true)
  assert.equal(sent.length, 1)
})

test("acknowledging clamps to the delivery time and a later delivery turns unread again", () => {
  const db = inMemory()
  try {
    openAt(db, "foc-one")
    settleAt(db, "foc-one", "done")
    const deliveredItem = markFocusDelivered(db, {
      focusId: "foc-one",
      deliveredAt: LATER.toISOString(),
      noticeSeq: 7,
    })
    assert.ok(deliveredItem)
    assert.equal(isFocusUnread(deliveredItem), true)
    const acked = ackFocus(db, "foc-one", EARLY)
    assert.equal(acked?.ackedAt, LATER.toISOString(), "a clock that runs behind the delivery still clears the read")
    assert.ok(acked)
    assert.equal(isFocusUnread(acked), false)
    const again = markFocusDelivered(db, {
      focusId: "foc-one",
      deliveredAt: new Date(LATER.getTime() + 60_000).toISOString(),
      noticeSummary: "又一轮",
    })
    assert.ok(again)
    assert.equal(isFocusUnread(again), true)
    assert.equal(again?.noticeSeq, 7, "a delivery without a sequence keeps the last one")
    assert.equal(again?.noticeSummary, "又一轮")
    assert.equal(ackFocus(db, "foc-missing"), undefined)
    assert.equal(ackAllFocus(db), 1)
    assert.equal(unreadFocusCount(db), 0)
    assert.deepEqual(listUnreadFocus(db), [])
  } finally {
    db.close()
  }
})

test("reopening a delivered focus clears the old delivery and waits for a new one", () => {
  const db = inMemory()
  try {
    openAt(db, "foc-reopen")
    settleAt(db, "foc-reopen", "done")
    delivered(db, "foc-reopen")
    const before = getFocus(db, "foc-reopen")
    assert.ok(before)
    assert.equal(isFocusUnread(before), true)
    assert.equal(unreadFocusCount(db), 1)
    const running = transitionFocus(db, {
      id: "foc-reopen",
      state: "doing",
      evidence: ["继续做"],
      system: true,
      systemKind: "internal-migration",
      systemReason: "test",
      now: LATER,
    })
    assert.equal(running.state, "doing")
    assert.equal(running.deliveredAt, undefined, "a reopened focus drops the old round delivery")
    assert.equal(running.ackedAt, undefined)
    assert.equal(isFocusUnread(running), false)
    assert.equal(unreadFocusCount(db), 0)
    assert.deepEqual(listUnreadFocus(db), [])
    transitionFocus(db, {
      id: "foc-reopen",
      state: "done",
      evidence: ["又交付"],
      system: true,
      systemKind: "internal-migration",
      systemReason: "test",
      now: LATER,
    })
    markFocusDelivered(db, {
      focusId: "foc-reopen",
      deliveredAt: new Date(LATER.getTime() + 60_000).toISOString(),
      noticeSeq: 8,
      noticeSummary: "再次交付",
    })
    const again = getFocus(db, "foc-reopen")
    assert.ok(again)
    assert.equal(isFocusUnread(again), true)
    assert.equal(unreadFocusCount(db), 1)
  } finally {
    db.close()
  }
})

test("an unread settled item is held back from the archive until it is acknowledged", () => {
  const db = inMemory()
  const old = new Date("2026-10-01T00:00:00.000Z")
  try {
    openAt(db, "foc-held", old)
    settleAt(db, "foc-held", "done", old)
    markFocusDelivered(db, {
      focusId: "foc-held",
      deliveredAt: old.toISOString(),
      noticeSeq: 7,
      noticeSummary: "主线合并完了",
    })
    const held = archiveSettledFocus(db, { now: LATER })
    assert.deepEqual(held.archived, [], "the user has not seen this delivery yet")
    assert.equal(held.held, 1)
    assert.equal(getFocus(db, "foc-held")?.state, "done")
    ackFocus(db, "foc-held", LATER)
    const swept = archiveSettledFocus(db, { now: LATER })
    assert.deepEqual(swept.archived, ["foc-held"])
  } finally {
    db.close()
  }
})

interface Harness {
  db: ReturnType<typeof openMemoryDb>
  home: string
  published: Array<{ topic: string; data: unknown }>
  auth: ReturnType<typeof createAuth>
  cookie: string
  close: () => void
}

function harness(): Harness {
  const home = mkdtempSync(join(tmpdir(), "ctrl-focus-unread-http-"))
  const db = inMemory()
  const published: Array<{ topic: string; data: unknown }> = []
  const auth = createAuth({ required: true, token: "focus-unread-token", tokenPath: join(home, "auth-token") })
  const cookie = auth.sessionCookie().split(";")[0] ?? ""
  return {
    db,
    home,
    published,
    auth,
    cookie,
    close() {
      db.close()
      rmTreeSync(home)
    },
  }
}

function fakeRequest(body?: unknown, headers: Record<string, string> = {}): IncomingMessage {
  const text = body === undefined ? "" : JSON.stringify(body)
  const chunks = text === "" ? [] : [Buffer.from(text, "utf8")]
  return {
    headers,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  } as unknown as IncomingMessage
}

async function call(
  h: Harness,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = { cookie: h.cookie },
): Promise<Record<string, any>> {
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
  const ctx = {
    agentHome: h.home,
    auth: h.auth,
    memory: { handle: () => h.db },
    eventBus: {
      publish: (topic: string, data: unknown) => {
        h.published.push({ topic, data })
      },
    },
  } as unknown as AppContext
  const url = new URL(`http://127.0.0.1${path}`)
  const segments = url.pathname.split("/").filter((part) => part !== "")
  await handleMemoryRoutes(fakeRequest(body, headers), raw as unknown as ServerResponse, ctx, url, method, segments)
  return { status, ...(payload === "" ? {} : (JSON.parse(payload) as Record<string, any>)) }
}

test("GET /api/v1/focus/:id reads one finished focus and refuses an unknown id", async () => {
  const h = harness()
  try {
    openAt(h.db, "foc-detail")
    settleAt(h.db, "foc-detail", "done")
    const reply = await call(h, "GET", "/api/focus/foc-detail")
    assert.equal(reply.status, 200)
    assert.equal(reply.item.id, "foc-detail")
    assert.equal(reply.item.state, "done")
    await assert.rejects(call(h, "GET", "/api/focus/foc-missing"), /focus item not found/u)
  } finally {
    h.close()
  }
})

test("GET /api/v1/focus carries the unread ledger and unreadCount", async () => {
  const h = harness()
  try {
    openAt(h.db, "foc-open")
    openAt(h.db, "foc-done")
    settleAt(h.db, "foc-done", "done")
    delivered(h.db, "foc-done")
    const reply = await call(h, "GET", "/api/focus?all=1&limit=all")
    assert.equal(reply.status, 200)
    assert.equal(reply.unreadCount, 1)
    const item = (reply.items as Record<string, any>[]).find((entry) => entry.id === "foc-done")
    assert.ok(item)
    assert.equal(item.unread, true)
    assert.equal(item.deliveredAt, LATER.toISOString())
    assert.equal(item.noticeSeq, 7)
    assert.equal(item.noticeSummary, "主线合并完了")
    assert.equal(item.ackedAt, undefined)
    const open = (reply.items as Record<string, any>[]).find((entry) => entry.id === "foc-open")
    assert.equal(open?.unread, false)
    const unreadOnly = await call(h, "GET", "/api/focus?unread=1")
    assert.equal(unreadOnly.status, 200)
    assert.deepEqual((unreadOnly.items as Record<string, any>[]).map((entry) => entry.id), ["foc-done"])
    assert.equal(unreadOnly.unreadCount, 1)
  } finally {
    h.close()
  }
})

test("the panel and unread ledger ignore deliveries left on running focuses", async () => {
  const h = harness()
  try {
    openAt(h.db, "foc-running")
    transitionFocus(h.db, {
      id: "foc-running",
      state: "doing",
      evidence: ["跑起来"],
      system: true,
      systemKind: "internal-migration",
      systemReason: "test",
      now: LATER,
    })
    delivered(h.db, "foc-running")
    assert.equal(unreadFocusCount(h.db), 0)
    const runningPanel = await call(h, "GET", "/api/focus?view=panel")
    assert.equal(runningPanel.status, 200)
    assert.equal(runningPanel.unreadCount, 0)
    const running = (runningPanel.items as Record<string, any>[]).find((entry) => entry.id === "foc-running")
    assert.ok(running)
    assert.equal(running.unread, false)
    assert.equal(running.deliveredAt, LATER.toISOString())
    openAt(h.db, "foc-done")
    settleAt(h.db, "foc-done", "done")
    delivered(h.db, "foc-done")
    const mixed = await call(h, "GET", "/api/focus?view=panel")
    assert.equal(mixed.unreadCount, 1)
    assert.equal((mixed.items as Record<string, any>[]).find((entry) => entry.id === "foc-running")?.unread, false)
    assert.equal((mixed.items as Record<string, any>[]).find((entry) => entry.id === "foc-done")?.unread, true)
  } finally {
    h.close()
  }
})

test("the panel keeps an unread terminal item that fell out of the finished page until it is acked", async () => {
  const h = harness()
  try {
    openAt(h.db, "foc-old", EARLY)
    settleAt(h.db, "foc-old", "done", EARLY)
    openAt(h.db, "foc-new", LATER)
    settleAt(h.db, "foc-new", "done", LATER)
    delivered(h.db, "foc-old", EARLY.toISOString())
    const panel = await call(h, "GET", "/api/focus?view=panel&finished=1")
    assert.equal(panel.status, 200)
    const ids = (panel.items as Record<string, any>[]).map((entry) => entry.id)
    assert.ok(ids.includes("foc-old"), "the unread delivery must stay on the panel past the finished page")
    assert.equal(panel.unreadCount, 1)
    const acked = await call(h, "POST", "/api/focus/foc-old/ack")
    assert.equal(acked.status, 200)
    assert.equal(acked.item.unread, false)
    assert.equal(acked.unreadCount, 0)
    assert.equal(h.published.at(-1)?.topic, "focus.update")
    const after = await call(h, "GET", "/api/focus?view=panel&finished=1")
    assert.equal(
      (after.items as Record<string, any>[]).some((entry) => entry.id === "foc-old"),
      false,
      "an acknowledged delivery leaves the active panel again",
    )
    assert.equal(after.unreadCount, 0)
  } finally {
    h.close()
  }
})

test("an acknowledged delivery stays on the panel so the read group survives a reload", async () => {
  const h = harness()
  try {
    openAt(h.db, "foc-read")
    settleAt(h.db, "foc-read", "done")
    delivered(h.db, "foc-read")
    const acked = await call(h, "POST", "/api/focus/foc-read/ack")
    assert.equal(acked.status, 200)
    assert.equal(acked.item.unread, false)
    assert.equal(typeof acked.item.ackedAt, "string")
    assert.equal(acked.item.ackedBy, "human")
    const panel = await call(h, "GET", "/api/focus?view=panel")
    assert.equal(panel.status, 200)
    const item = (panel.items as Record<string, any>[]).find((entry) => entry.id === "foc-read")
    assert.ok(item, "the read delivery is still on the panel for a refresh")
    assert.equal(item.state, "done")
    assert.equal(item.unread, false)
    assert.equal(item.deliveredAt, LATER.toISOString())
    assert.equal(item.ackedAt, acked.item.ackedAt)
    assert.equal(panel.unreadCount, 0)
  } finally {
    h.close()
  }
})

test("POST /api/v1/focus/ack clears every unread delivery and answers how many", async () => {
  const h = harness()
  try {
    for (const id of ["foc-a", "foc-b"]) {
      openAt(h.db, id)
      settleAt(h.db, id, "done")
      delivered(h.db, id)
    }
    assert.equal(unreadFocusCount(h.db), 2)
    const reply = await call(h, "POST", "/api/focus/ack")
    assert.equal(reply.status, 200)
    assert.equal(reply.acked, 2)
    assert.equal(reply.unreadCount, 0)
    assert.equal(h.published.at(-1)?.topic, "focus.update")
    await assert.rejects(call(h, "POST", "/api/focus/foc-missing/ack"), /focus item not found/u)
  } finally {
    h.close()
  }
})

test("an agent bearer is refused on both ack routes and the unread ledger stays untouched", async () => {
  const h = harness()
  try {
    for (const id of ["foc-a", "foc-b"]) {
      openAt(h.db, id)
      settleAt(h.db, id, "done")
      delivered(h.db, id)
    }
    const agent = { authorization: "Bearer focus-unread-token" }
    const refused = (error: unknown): boolean =>
      (error as { status?: number }).status === 403 && /agent credential cannot acknowledge/u.test(String(error))
    await assert.rejects(call(h, "POST", "/api/focus/foc-a/ack", undefined, agent), refused)
    await assert.rejects(call(h, "POST", "/api/focus/ack", undefined, agent), refused)
    const humanOnly = (error: unknown): boolean =>
      (error as { status?: number }).status === 403 && /browser session/u.test(String(error))
    await assert.rejects(call(h, "POST", "/api/focus/ack", undefined, {}), humanOnly)
    assert.equal(unreadFocusCount(h.db), 2, "no refused request clears an unread delivery")
    assert.equal(getFocus(h.db, "foc-a")?.ackedAt, undefined)
    const row = h.db.prepare("SELECT acked_at, acked_by FROM focus WHERE id = ?").get("foc-a") as Record<string, unknown>
    assert.equal(row.acked_at, null)
    assert.equal(row.acked_by, null)
  } finally {
    h.close()
  }
})

test("a browser session acknowledges and the row records the human actor", async () => {
  const h = harness()
  try {
    openAt(h.db, "foc-human")
    settleAt(h.db, "foc-human", "done")
    delivered(h.db, "foc-human")
    const single = await call(h, "POST", "/api/focus/foc-human/ack")
    assert.equal(single.status, 200)
    assert.equal(single.item.ackedBy, "human")
    const row = h.db.prepare("SELECT acked_at, acked_by FROM focus WHERE id = ?").get("foc-human") as Record<string, unknown>
    assert.equal(typeof row.acked_at, "string")
    assert.equal(row.acked_by, "human")
    openAt(h.db, "foc-human-all")
    settleAt(h.db, "foc-human-all", "done")
    delivered(h.db, "foc-human-all")
    const all = await call(h, "POST", "/api/focus/ack")
    assert.equal(all.status, 200)
    assert.equal(all.acked, 1)
    assert.equal(unreadFocusCount(h.db), 0)
    const bulk = h.db.prepare("SELECT acked_by FROM focus WHERE id = ?").get("foc-human-all") as Record<string, unknown>
    assert.equal(bulk.acked_by, "human")
  } finally {
    h.close()
  }
})

test("focus_list names unread deliveries and never clears the ledger", async () => {
  const db = inMemory()
  try {
    openAt(db, "foc-open", LATER)
    openAt(db, "foc-done")
    settleAt(db, "foc-done", "done")
    markFocusDelivered(db, {
      focusId: "foc-done",
      deliveredAt: LATER.toISOString(),
      noticeSeq: 11,
      noticeSummary: "主线合并完了",
    })
    for (const id of ["foc-second", "foc-third"]) {
      openAt(db, id)
      settleAt(db, id, "done")
      markFocusDelivered(db, { focusId: id, deliveredAt: LATER.toISOString() })
    }
    const list = createFocusListTool({ db, now: () => LATER })
    const unread = await list.execute({ unread: true }, CONTEXT)
    assert.match(unread.output, /^foc-done\s+\[未读\]\s+state=done/u)
    assert.match(unread.output, /交付=主线合并完了/u)
    const all = await list.execute({}, CONTEXT)
    assert.match(all.output, /^foc-open /mu)
    assert.match(all.output, /\[未读\] 3 delivery/u)
    assert.match(all.output, /focus_list unread=true lists them/u, "the hint names the listing, never a way to clear it")
    assert.equal(/focus_ack/u.test(all.output), false, "no agent path marks a delivery read on the user's behalf")
    assert.equal(unreadFocusCount(db), 3, "listing unread deliveries leaves every one of them unread")
  } finally {
    db.close()
  }
})

test("the control plane offers no ack tool: only the user's 知道了 / 全部已读 clears the unread ledger", () => {
  assert.equal(CONTROL_PLANE_TOOL_NAMES.includes("focus_ack"), false, "the agent cannot acknowledge the user's deliveries")
  assert.equal(
    CONTROL_PLANE_TOOL_NAMES.filter((name) => name.startsWith("focus_")).sort().join(", "),
    "focus_drop, focus_inspect, focus_message, focus_open, focus_update",
    "the focus tools read and steer work; none of them acknowledges a delivery",
  )
})

test("ctrl focus show prints the delivery ledger", () => {
  const text = formatFocusItem({
    id: "foc-1",
    text: "把台账补上",
    state: "done",
    updatedAt: LATER.toISOString(),
    unread: true,
    deliveredAt: LATER.toISOString(),
    noticeSeq: 9,
    noticeSummary: "台账已落地",
  })
  assert.match(text, /delivery: unread\s+delivered: 2026-12-02T00:00:00.000Z\s+acked: -\s+seq: 9/u)
  assert.match(text, /delivery summary: 台账已落地/u)
})

async function runCli(stub: StubServer, argv: string[]): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = []
  const err: string[] = []
  const code = await runCommand(
    { ...parseArgs(argv), host: stub.host, port: stub.port },
    { out: (line: string) => out.push(line), err: (line: string) => err.push(line), env: {}, token: null },
  )
  return { code, out, err }
}

test("ctrl focus ls --unread and ctrl focus ack call the delivery routes", async () => {
  const replies: Record<string, unknown> = {
    "/api/v1/focus?unread=1": {
      unreadCount: 1,
      items: [
        {
          id: "foc-1",
          state: "done",
          text: "把台账补上",
          updatedAt: LATER.toISOString(),
          unread: true,
          deliveredAt: LATER.toISOString(),
          noticeSeq: 9,
          noticeSummary: "台账已落地",
        },
      ],
    },
    "/api/v1/focus/foc-1/ack": { item: { id: "foc-1", state: "done", unread: false }, unreadCount: 0 },
    "/api/v1/focus/ack": { acked: 1, unreadCount: 0 },
  }
  const stub = await startStub((request) => {
    const body = replies[request.url]
    return body === undefined ? { status: 404, body: { error: "no stub reply" } } : { status: 200, body }
  })
  try {
    const listed = await runCli(stub, ["focus", "ls", "--unread"])
    assert.equal(listed.code, 0, listed.err.join("\n"))
    assert.match(listed.out.join("\n"), /\[未读\]/u)
    assert.match(listed.out.join("\n"), /交付: 台账已落地/u)
    assert.equal(stub.requests.at(-1)?.url, "/api/v1/focus?unread=1")
    const one = await runCli(stub, ["focus", "ack", "foc-1"])
    assert.equal(one.code, 0, one.err.join("\n"))
    assert.equal(one.out.join("\n"), "acked foc-1  unread=0")
    assert.equal(stub.requests.at(-1)?.url, "/api/v1/focus/foc-1/ack")
    const all = await runCli(stub, ["focus", "ack", "--all"])
    assert.equal(all.code, 0, all.err.join("\n"))
    assert.equal(all.out.join("\n"), "acked 1  unread=0")
    assert.equal(stub.requests.at(-1)?.url, "/api/v1/focus/ack")
  } finally {
    await stub.close()
  }
})
