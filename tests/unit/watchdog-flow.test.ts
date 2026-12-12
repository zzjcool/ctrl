import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { formatFocusItem } from "../../src/cli/commands/focus.ts"
import type { CliFocusItem } from "../../src/cli/commands/focus.ts"
import { createSession } from "../../src/engine/durable.ts"
import type { SessionEvent } from "../../src/engine/durable.ts"
import { coalesceNoticeReport, coalesceWatchdogPrompt, noticeNeedsDecision } from "../../src/kernel/queue/inbox.ts"
import type { InboxNotice } from "../../src/kernel/queue/inbox.ts"
import type { FocusNoticeKind } from "../../src/kernel/events/notice.ts"
import type { WatchdogPromptItem } from "../../src/kernel/focus/watchdog.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  bumpTransientRetries,
  extendFocusHeartbeat,
  listFocus,
  transitionFocus,
  upsertFocus,
} from "../../src/memory/focus.ts"
import type { UpsertFocusInput } from "../../src/memory/focus.ts"
import { createFocusHeartbeatTool } from "../../src/memory/focus-heartbeat.ts"
import { LOG_ID } from "../../src/server/agents.ts"
import { EventBus } from "../../src/server/event-bus.ts"
import { sweepDueWatchdogFocus } from "../../src/server/focus-watchdog-loop.ts"
import { drainInbox, enqueueUserMessage, readInboxState, scheduleWatchdogCheck } from "../../src/server/inbox.ts"
import { handleMemoryRoutes } from "../../src/server/memory-routes.ts"
import { conversationEvents, WATCHDOG_CHECK_MESSAGE_KIND } from "../../src/server/route-shared.ts"
import type { AppContext, InboxTurnRequest } from "../../src/server/route-shared.ts"
import { TurnRegistry } from "../../src/server/turns.ts"
import { clearSettingsCache, setSettings } from "../../src/settings/settings.ts"
import { rmTreeSync } from "../support/scratch.ts"

const NOW = new Date("2026-12-12T10:00:00.000Z")

const STALLED_AT = new Date("2026-12-12T08:00:00.000Z")

interface Harness {
  ctx: AppContext
  db: DatabaseSync
  home: string
  requests: InboxTurnRequest[]
  last(): InboxTurnRequest
  log(): SessionEvent[]
  cleanup(): void
}

function seedLog(home: string, texts: readonly string[]): void {
  const session = createSession({ sessionId: LOG_ID, home, cwd: home, model: "fake-model" })
  try {
    for (const text of texts) session.appendUserMessage(text)
  } finally {
    session.close()
  }
}

function events(home: string): SessionEvent[] {
  const session = createSession({ sessionId: LOG_ID, home, cwd: home, model: "fake-model" })
  try {
    return session.events()
  } finally {
    session.close()
  }
}

function harness(): Harness {
  clearSettingsCache()
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-watchdog-flow-"))
  const db = openMemoryDb(":memory:")
  seedLog(home, ["[ctrl] seed"])
  const requests: InboxTurnRequest[] = []
  const ctx = {
    agentHome: home,
    turns: new TurnRegistry(),
    memory: { handle: () => db },
    eventBus: new EventBus(),
    inboxStart: (request: InboxTurnRequest) => {
      requests.push(request)
      return true
    },
  } as unknown as AppContext
  return {
    ctx,
    db,
    home,
    requests,
    last(): InboxTurnRequest {
      const request = requests[requests.length - 1]
      assert.ok(request !== undefined, "a turn was started")
      return request
    },
    log() {
      return events(home)
    },
    cleanup(): void {
      db.close()
      rmTreeSync(home)
    },
  }
}

function waitDrain(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function kindOf(event: SessionEvent): string {
  const kind = (event.data as { kind?: unknown }).kind
  return typeof kind === "string" ? kind : ""
}

function stalled(h: Harness, id: string): void {
  const input: UpsertFocusInput = { id, text: `${id} 的活`, title: `${id} 的活`, state: "doing", now: STALLED_AT }
  upsertFocus(h.db, input)
}

function appendNotice(h: Harness, focusId: string, kind: FocusNoticeKind): void {
  const session = createSession({ sessionId: LOG_ID, home: h.home, cwd: h.home, model: "fake-model" })
  try {
    session.appendFocusNotice({ focusId, kind, title: "跑完了", summary: "单测全绿" })
  } finally {
    session.close()
  }
}

function promptItem(id: string, overrides: Partial<WatchdogPromptItem> = {}): WatchdogPromptItem {
  return {
    id,
    state: "doing",
    title: `${id} 的活`,
    stalledMinutes: 45,
    renewals: 1,
    maxRenewals: 3,
    ...overrides,
  }
}

function notice(overrides: Partial<InboxNotice> = {}): InboxNotice {
  return {
    id: "evt-1",
    seq: 3,
    ts: NOW.toISOString(),
    focusId: "foc-report",
    kind: "done",
    title: "跑完了",
    summary: "单测全绿",
    ...overrides,
  }
}

test("focus_heartbeat renews three times, publishes each change and then refuses the fourth", async () => {
  const db = openMemoryDb(":memory:")
  clearSettingsCache()
  try {
    setSettings(db, { focusWatchdogMinutes: 30, focusWatchdogMaxRenewals: 3 })
    const focus = upsertFocus(db, { id: "foc-heart", text: "慢慢做", state: "doing", now: NOW })
    const pushed: string[] = []
    const tool = createFocusHeartbeatTool({ db, onFocusChange: (id) => pushed.push(id) })

    for (const expected of [1, 2, 3]) {
      const result = await tool.execute({ focus_id: focus.id, note: `还在跑单测 ${expected}` }, {} as never)
      assert.equal(result.ok, true)
      assert.match(result.output, /已续期心跳/u)
      assert.match(result.output, new RegExp(`第 ${expected}/3 次续命`, "u"))
      assert.match(result.output, new RegExp(`剩余 ${3 - expected} 次`, "u"))
    }
    assert.deepEqual(pushed, ["foc-heart", "foc-heart", "foc-heart"], "every renewal publishes focus.update")
    assert.equal(listFocus(db, { limit: "all" })[0]?.watchdogRenewals, 3)

    const refused = await tool.execute({ focus_id: focus.id, note: "再续一次" }, {} as never)
    assert.equal(refused.ok, true)
    assert.match(refused.output, /已续满 3\/3 次心跳/u)
    assert.match(refused.output, /禁止继续空转续命/u)
    assert.match(refused.output, /ask_user/u)
    assert.match(refused.output, /focus_amend/u)
    assert.equal(pushed.length, 3, "a refusal does not publish a change")
  } finally {
    clearSettingsCache()
    db.close()
  }
})

test("focus_heartbeat explains a missing note, an unknown item and a settled one", async () => {
  const db = openMemoryDb(":memory:")
  clearSettingsCache()
  try {
    setSettings(db, { focusWatchdogMinutes: 30, focusWatchdogMaxRenewals: 3 })
    const tool = createFocusHeartbeatTool({ db })
    const focus = upsertFocus(db, { id: "foc-settle", text: "收工", state: "doing", now: NOW })
    assert.match((await tool.execute({ focus_id: focus.id }, {} as never)).output, /needs a note/u)
    assert.match((await tool.execute({ focus_id: "foc-gone", note: "在跑" }, {} as never)).output, /no focus item foc-gone/u)
    assert.match(
      (await tool.execute({ focus_id: focus.id, note: "在跑", extend_minutes: 0 }, {} as never)).output,
      /extend_minutes must be a whole number/u,
    )
    transitionFocus(db, {
      id: focus.id,
      state: "done",
      evidence: ["job 20261212T100000Z-aaa111"],
      system: true,
      systemKind: "worker-settle",
      systemReason: "test",
      now: NOW,
    })
    assert.match((await tool.execute({ focus_id: focus.id, note: "在跑" }, {} as never)).output, /不需要再续心跳/u)
  } finally {
    db.close()
  }
})

test("the watchdog prompt merges every due item and spells out the four moves", () => {
  const batch = coalesceWatchdogPrompt(
    [
      promptItem("foc-a", { renewals: 3, maxRenewals: 3, stage: "2/4 改测试", note: "在跑单测", leaseJobId: "job-1" }),
      promptItem("foc-b", { stalledMinutes: 90, state: "review" }),
    ],
    3,
  )
  assert.ok(batch !== undefined)
  assert.deepEqual(batch.ids, ["foc-b", "foc-a"], "the stalest item is named first")
  for (const said of ["foc-a", "foc-b", "review", "2/4 改测试", "renewals: 3/3", "已续满", "lease job: job-1", "在跑单测"]) {
    assert.ok(batch.text.includes(said), `the prompt names ${said}: ${batch.text}`)
  }
  for (const rule of ["focus_heartbeat", "focus_amend", "focus_set", "ask_user", "等你处理"]) {
    assert.ok(batch.text.includes(rule), `the prompt teaches ${rule}`)
  }
  assert.equal(coalesceWatchdogPrompt([]), undefined, "nothing due is no prompt")
})

test("a stalled focus reaches the low-priority inbox track and its trigger stays out of the conversation", async () => {
  const h = harness()
  try {
    setSettings(h.db, { focusWatchdogMinutes: 30, focusWatchdogMaxRenewals: 3 })
    stalled(h, "foc-stall")
    assert.equal(sweepDueWatchdogFocus(h.ctx, { now: NOW.getTime(), watchdogMinutes: 30, maxRenewals: 3 }), 1)
    await waitDrain()

    const request = h.last()
    assert.equal(request.kind, WATCHDOG_CHECK_MESSAGE_KIND)
    assert.ok(request.text.includes("foc-stall"), request.text)
    assert.match(request.text, /focus_heartbeat/u)

    const raw = h.log()
    assert.equal(
      raw.filter((event) => kindOf(event) === WATCHDOG_CHECK_MESSAGE_KIND).length,
      1,
      "the trigger row is written once",
    )
    const kept = conversationEvents(raw)
    assert.equal(
      kept.filter((event) => kindOf(event) === WATCHDOG_CHECK_MESSAGE_KIND).length,
      0,
      "the internal trigger never reaches the conversation view",
    )
    assert.equal(readInboxState(h.ctx).pending, 0, "the trigger is not a human inbox message")
  } finally {
    h.cleanup()
  }
})

test("a human message outranks a notice report, which outranks the watchdog check", async () => {
  const h = harness()
  try {
    setSettings(h.db, { focusWatchdogMinutes: 30 })
    stalled(h, "foc-order")
    enqueueUserMessage(h.ctx, { text: "人先说话" })
    await waitDrain()
    const human = h.last()
    assert.equal(human.kind, undefined, "the human batch starts first")
    assert.ok(human.text.includes("人先说话"))

    appendNotice(h, "foc-order", "done")
    assert.equal(sweepDueWatchdogFocus(h.ctx, { now: NOW.getTime(), watchdogMinutes: 30 }), 1)
    human.onSettled({ kind: "done" })
    drainInbox(h.ctx)
    const report = h.last()
    assert.equal(report.kind, "notice_report", "the late notice report goes next")
    report.onSettled({ kind: "done" })
    drainInbox(h.ctx)
    const check = h.last()
    assert.equal(check.kind, WATCHDOG_CHECK_MESSAGE_KIND, "the watchdog check is the last track")
  } finally {
    h.cleanup()
  }
})

test("a human message behind a running turn is queued first and never preempts it", async () => {
  const h = harness()
  try {
    setSettings(h.db, { focusWatchdogMinutes: 30 })
    stalled(h, "foc-busy")
    let release: () => void = () => {}
    const running = new Promise<void>((resolve) => {
      release = resolve
    })
    assert.equal(h.ctx.turns.start(LOG_ID, () => running), true)
    assert.equal(sweepDueWatchdogFocus(h.ctx, { now: NOW.getTime(), watchdogMinutes: 30 }), 1)
    await waitDrain()
    assert.equal(h.requests.length, 0, "the watchdog check waits behind the running turn")
    const reply = enqueueUserMessage(h.ctx, { text: "人插一句" })
    assert.equal(reply.accepted, true, "a message is accepted while a turn runs")
    assert.equal(reply.running, true)
    await waitDrain()
    assert.equal(h.requests.length, 0, "nothing starts behind the running turn")
    release()
    await h.ctx.turns.settled(LOG_ID)
    drainInbox(h.ctx)
    const human = h.last()
    assert.equal(human.kind, undefined, "the human message jumps the queued check")
    assert.equal(human.text.includes("人插一句"), true)
    human.onSettled({ kind: "done" })
    drainInbox(h.ctx)
    assert.equal(h.last().kind, WATCHDOG_CHECK_MESSAGE_KIND, "the deferred check runs afterwards")
  } finally {
    h.cleanup()
  }
})

test("a check that changes nothing waits out its cooldown instead of re-arming every tick", async () => {
  const h = harness()
  try {
    setSettings(h.db, { focusWatchdogMinutes: 30 })
    stalled(h, "foc-cool")
    const sweep = { watchdogMinutes: 30, maxRenewals: 3, cooldownMs: 60_000 }
    assert.equal(sweepDueWatchdogFocus(h.ctx, { ...sweep, now: NOW.getTime() }), 1)
    await waitDrain()
    assert.equal(h.requests.length, 1)
    h.last().onSettled({ kind: "done" })
    assert.equal(sweepDueWatchdogFocus(h.ctx, { ...sweep, now: NOW.getTime() }), 0, "the same tick never repeats")
    assert.equal(sweepDueWatchdogFocus(h.ctx, { ...sweep, now: NOW.getTime() + 30_000 }), 0, "the cooldown holds")
    await waitDrain()
    assert.equal(h.requests.length, 1, "no second turn inside the cooldown")
    assert.equal(
      sweepDueWatchdogFocus(h.ctx, { ...sweep, now: NOW.getTime() + 60_001 }),
      1,
      "past the cooldown the watchdog may ask again",
    )
  } finally {
    h.cleanup()
  }
})

test("two due stalls cost one turn, and an in-flight item is not queued twice", async () => {
  const h = harness()
  try {
    setSettings(h.db, { focusWatchdogMinutes: 30 })
    stalled(h, "foc-1")
    stalled(h, "foc-2")
    assert.equal(sweepDueWatchdogFocus(h.ctx, { now: NOW.getTime(), watchdogMinutes: 30 }), 2)
    assert.equal(sweepDueWatchdogFocus(h.ctx, { now: NOW.getTime(), watchdogMinutes: 30 }), 0, "the queue dedupes")
    await waitDrain()
    assert.equal(h.requests.length, 1, "two stalls cost one turn")
    assert.ok(h.last().text.includes("foc-1") && h.last().text.includes("foc-2"))
    assert.equal(
      scheduleWatchdogCheck(h.ctx, [promptItem("foc-1")], { now: NOW.getTime() + 1 }),
      false,
      "an in-flight item is never queued again",
    )
  } finally {
    h.cleanup()
  }
})

test("a failed or review notice carries the tiered repair-or-ask_user escalation", () => {
  const failed = coalesceNoticeReport([notice({ kind: "failed", focusId: "foc-fail" })])
  assert.ok(failed !== undefined)
  assert.match(failed.text, /分级处置/u)
  assert.match(failed.text, /ask_user/u)
  assert.match(failed.text, /focus_amend/u)
  assert.match(failed.text, /等你处理/u)

  const review = notice({ kind: "review" })
  assert.equal(noticeNeedsDecision(review), true)
  assert.equal(noticeNeedsDecision({ ...review, asking: true }), false, "an open question is not asked twice")
  assert.equal(noticeNeedsDecision(notice({ kind: "done" })), false)

  const asked = coalesceNoticeReport([{ ...review, asking: true }])
  assert.ok(asked !== undefined)
  assert.equal(asked.text.includes("分级处置"), false, "a notice that already waits on a question adds no lecture")
})

test("GET /api/v1/focus and ctrl focus show expose the heartbeat fields", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-watchdog-view-"))
  const db = openMemoryDb(":memory:")
  clearSettingsCache()
  try {
    setSettings(db, { focusWatchdogMinutes: 15, focusWatchdogMaxRenewals: 3 })
    const focus = upsertFocus(db, { id: "foc-view", text: "看得见心跳", title: "看得见心跳", state: "doing", now: NOW })
    extendFocusHeartbeat(db, { id: focus.id, extendMinutes: 15, note: "仍在跑单测", now: NOW })
    bumpTransientRetries(db, focus.id)
    const row = await focusRow(home, db, focus.id)
    assert.equal(row.watchdogRenewals, 1)
    assert.equal(row.nextCheckAt, "2026-12-12T10:15:00.000Z")
    assert.equal(row.watchdogNote, "仍在跑单测")
    assert.equal(row.transientRetries, 1)

    const printed = formatFocusItem(row as unknown as CliFocusItem)
    assert.match(printed, /watchdog: next 2026-12-12T10:15:00\.000Z {2}renewals 1 {2}note 仍在跑单测/u)
    assert.match(printed, /retries: 1/u)

    const quiet = upsertFocus(db, { id: "foc-quiet", text: "没有心跳", title: "没有心跳", state: "open", now: NOW })
    const quietRow = await focusRow(home, db, quiet.id)
    assert.equal(quietRow.watchdogRenewals, 0)
    assert.equal(quietRow.transientRetries, 0)
    assert.equal("nextCheckAt" in quietRow, false, "an item without a heartbeat carries no deadline")
    assert.equal(formatFocusItem(quietRow as unknown as CliFocusItem).includes("watchdog:"), false)
  } finally {
    clearSettingsCache()
    db.close()
    rmTreeSync(home)
  }
})

async function focusRow(home: string, db: DatabaseSync, id: string): Promise<Record<string, unknown>> {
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
  const request = { async *[Symbol.asyncIterator]() {} } as unknown as IncomingMessage
  const ctx = { agentHome: home, memory: { handle: () => db } } as unknown as AppContext
  const url = new URL("http://127.0.0.1/api/focus?all=1&limit=all")
  await handleMemoryRoutes(request, raw as unknown as ServerResponse, ctx, url, "GET", ["", "focus"])
  assert.equal(status, 200, payload)
  const items = (JSON.parse(payload) as { items?: Array<Record<string, unknown>> }).items ?? []
  const row = items.find((item) => item.id === id)
  assert.ok(row !== undefined, `focus ${id} is on the panel`)
  return row
}
