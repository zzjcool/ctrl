import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { createSession } from "../../src/engine/durable.ts"
import type { SessionEvent } from "../../src/engine/durable.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { LOG_ID } from "../../src/server/agents.ts"
import { EventBus } from "../../src/server/event-bus.ts"
import type { BusFrame } from "../../src/server/event-bus.ts"
import {
  cancelInboxMessage,
  drainInbox,
  enqueueUserMessage,
  noteConsumedTurnMessage,
  readInboxState,
  resumeInbox,
} from "../../src/server/inbox.ts"
import type { AppContext, InboxTurnOutcome, InboxTurnRequest } from "../../src/server/route-shared.ts"
import { TurnRegistry } from "../../src/server/turns.ts"
import { clearSettingsCache, setSettings } from "../../src/settings/settings.ts"
import { rmTreeSync } from "../support/scratch.ts"

interface Harness {
  ctx: AppContext
  db: DatabaseSync
  home: string
  frames: BusFrame[]
  requests: InboxTurnRequest[]
  last(): InboxTurnRequest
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

function logTexts(home: string): string[] {
  const session = createSession({ sessionId: LOG_ID, home, cwd: home, model: "fake-model" })
  try {
    return session
      .events()
      .flatMap((event) => (event.type === "user_message" ? [event.data.text] : []))
  } finally {
    session.close()
  }
}

function queuedTexts(home: string): string[] {
  const session = createSession({ sessionId: LOG_ID, home, cwd: home, model: "fake-model" })
  try {
    return session
      .events()
      .flatMap((event) => (event.type === "queued_message" ? [event.data.text] : []))
  } finally {
    session.close()
  }
}

function harness(options: { home?: string; db?: DatabaseSync; texts?: readonly string[] } = {}): Harness {
  const home = options.home ?? mkdtempSync(path.join(tmpdir(), "ctrl-server-inbox-"))
  const db = options.db ?? openMemoryDb(":memory:")
  seedLog(home, options.texts ?? [])
  const bus = new EventBus()
  const frames: BusFrame[] = []
  bus.subscribe((frame) => frames.push(frame))
  const requests: InboxTurnRequest[] = []
  const ctx = {
    agentHome: home,
    turns: new TurnRegistry(),
    memory: { handle: () => db },
    eventBus: bus,
    inboxStart: (request: InboxTurnRequest) => {
      requests.push(request)
      return true
    },
  } as unknown as AppContext
  return {
    ctx,
    db,
    home,
    frames,
    requests,
    last(): InboxTurnRequest {
      const request = requests[requests.length - 1]
      assert.ok(request !== undefined, "a turn was handed the batch")
      return request
    },
    cleanup(): void {
      clearSettingsCache()
      if (options.db === undefined) db.close()
      if (options.home === undefined) rmTreeSync(home)
    },
  }
}

function settled(request: InboxTurnRequest, outcome: InboxTurnOutcome): void {
  request.onSettled(outcome)
}

test("an old log starts consumed, so the upgrade never replays the conversation it finds", () => {
  const h = harness({ texts: ["old one", "old two"] })
  try {
    const state = readInboxState(h.ctx)
    assert.equal(state.consumedSeq, 2, "the cursor starts at the last seq the log holds")
    assert.equal(state.pending, 0)
    assert.equal(state.limit, 32)
    drainInbox(h.ctx)
    assert.equal(h.requests.length, 0, "nothing is handed to a turn")
    assert.equal(readInboxState(h.ctx).consumedSeq, 2, "reading again never moves the cursor")
    const next = enqueueUserMessage(h.ctx, { text: "the first word after the upgrade" })
    assert.equal(next.seq, 3, "a new message still lands after the history")
    assert.equal(readInboxState(h.ctx).pending, 1)
  } finally {
    h.cleanup()
  }
})

test("a message is written once, published twice and handed to the drain", () => {
  const h = harness()
  try {
    const reply = enqueueUserMessage(h.ctx, { text: "  hello there  " })
    assert.deepEqual(reply, { accepted: true, seq: 1, pending: 1, running: false, deduped: false })
    assert.deepEqual(logTexts(h.home), [], "a queued message does not enter the conversation log")
    assert.deepEqual(queuedTexts(h.home), ["hello there"], "the text is trimmed once, on the way in")
    assert.deepEqual(
      h.frames.map((frame) => frame.topic),
      ["events.append", "inbox.update"],
      "the log row and the inbox depth reach the stream",
    )
    assert.deepEqual(h.frames[1]?.data, { consumedSeq: 0, pending: 1, limit: 32 })
  } finally {
    h.cleanup()
  }
})

test("an empty message is refused and writes nothing", () => {
  const h = harness()
  try {
    assert.throws(() => enqueueUserMessage(h.ctx, { text: "   " }), /text must be a non-empty string/u)
    assert.deepEqual(logTexts(h.home), [])
  } finally {
    h.cleanup()
  }
})

test("the same idempotency key lands on the seq it already queued", () => {
  const h = harness()
  try {
    const first = enqueueUserMessage(h.ctx, { text: "ship it", idempotencyKey: "turn-42" })
    const again = enqueueUserMessage(h.ctx, { text: "ship it", idempotencyKey: "turn-42" })
    assert.equal(again.seq, first.seq)
    assert.equal(again.deduped, true)
    assert.equal(again.accepted, true)
    assert.deepEqual(queuedTexts(h.home), ["ship it"], "a resend never appends a second queued row")
    assert.deepEqual(logTexts(h.home), [], "the queued message is still not in the conversation")
    const other = enqueueUserMessage(h.ctx, { text: "ship it", idempotencyKey: "turn-43" })
    assert.equal(other.deduped, false)
    assert.equal(other.seq, first.seq + 1)
  } finally {
    h.cleanup()
  }
})

test("a resend after the turn consumed the message still lands on its original seq", () => {
  const h = harness()
  try {
    const first = enqueueUserMessage(h.ctx, { text: "only once", idempotencyKey: "turn-99" })
    drainInbox(h.ctx)
    const session = createSession({ sessionId: LOG_ID, home: h.home, cwd: h.home, model: "fake-model" })
    const events = session.events()
    const user = events.find((event) => event.type === "user_message")
    const queued = events.find((event) => event.type === "queued_message")
    assert.equal(user?.data.clientMessageId, "turn-99", "the confirmed row carries the client message id")
    assert.equal(queued?.data.clientMessageId, "turn-99", "the queued row carries the client message id")
    settled(h.last(), { kind: "done" })
    h.db.prepare("delete from meta where key = ?").run("inbox_idempotency")
    const again = enqueueUserMessage(h.ctx, { text: "only once", idempotencyKey: "turn-99" })
    assert.equal(again.deduped, true, "the durable log alone is enough to find the resend")
    assert.equal(again.seq, first.seq)
    assert.deepEqual(queuedTexts(h.home), ["only once"], "no second queued row is written")
    assert.deepEqual(logTexts(h.home), ["only once"], "no second conversation row is written")
  } finally {
    h.cleanup()
  }
})

test("a second drain after a crash reuses the materialized user row instead of appending another", () => {
  const h = harness()
  try {
    enqueueUserMessage(h.ctx, { text: "resume once", idempotencyKey: "resume-1" })
    h.ctx.inboxStart = (request: InboxTurnRequest) => {
      h.requests.push(request)
      return false
    }
    drainInbox(h.ctx)
    assert.deepEqual(logTexts(h.home), ["resume once"], "the first drain materialized one conversation row")
    assert.equal(readInboxState(h.ctx).pending, 1, "a false start puts the queued message back")
    h.ctx.inboxStart = (request: InboxTurnRequest) => {
      h.requests.push(request)
      return true
    }
    drainInbox(h.ctx)
    assert.deepEqual(logTexts(h.home), ["resume once"], "the second drain adopts the existing row")
    assert.deepEqual(queuedTexts(h.home), ["resume once"])
    assert.equal(h.last().adopt.length, 1)
  } finally {
    h.cleanup()
  }
})

test("deliberately repeated identical text with a fresh key still lands twice", () => {
  const h = harness()
  try {
    const first = enqueueUserMessage(h.ctx, { text: "同一句", idempotencyKey: "turn-100" })
    drainInbox(h.ctx)
    settled(h.last(), { kind: "done" })
    const second = enqueueUserMessage(h.ctx, { text: "同一句", idempotencyKey: "turn-101" })
    assert.equal(second.deduped, false)
    assert.notEqual(second.seq, first.seq)
    drainInbox(h.ctx)
    settled(h.last(), { kind: "done" })
    assert.deepEqual(logTexts(h.home), ["同一句", "同一句"])
    assert.equal(queuedTexts(h.home).length, 2)
  } finally {
    h.cleanup()
  }
})

test("a full inbox refuses the next message with the depth and the limit", () => {
  const h = harness()
  try {
    setSettings(h.db, { maxInboxPending: 2 })
    assert.equal(readInboxState(h.ctx).limit, 2)
    enqueueUserMessage(h.ctx, { text: "one" })
    enqueueUserMessage(h.ctx, { text: "two" })
    let refused: unknown
    try {
      enqueueUserMessage(h.ctx, { text: "three" })
    } catch (error) {
      refused = error
    }
    assert.ok(refused instanceof Error)
    assert.equal((refused as { status?: number }).status, 429)
    assert.deepEqual((refused as { body?: unknown }).body, { pending: 2, limit: 2 })
    assert.deepEqual(queuedTexts(h.home), ["one", "two"], "the refused message never enters the log")
  } finally {
    h.cleanup()
  }
})

test("a queued message becomes one conversation row only when its turn takes it", () => {
  const h = harness()
  try {
    enqueueUserMessage(h.ctx, { text: "wait for the turn" })
    assert.deepEqual(logTexts(h.home), [], "queued means not in the conversation yet")
    assert.equal(readInboxState(h.ctx).pending, 1)
    drainInbox(h.ctx)
    assert.deepEqual(logTexts(h.home), ["wait for the turn"], "the turn takes it into the conversation once")
    assert.equal(readInboxState(h.ctx).pending, 0)
    assert.equal(readInboxState(h.ctx).consumedSeq, 1)
  } finally {
    h.cleanup()
  }
})

test("a queued message is cancelled by its seq and never reaches a turn", () => {
  const h = harness()
  try {
    enqueueUserMessage(h.ctx, { text: "keep me" })
    const second = enqueueUserMessage(h.ctx, { text: "drop me" })
    assert.deepEqual(cancelInboxMessage(h.ctx, second.seq), { cancelled: true, seq: second.seq, pending: 1 })
    assert.deepEqual(
      readInboxState(h.ctx).messages.map((message) => message.text),
      ["keep me"],
    )
    assert.equal(h.frames.at(-1)?.topic, "inbox.update", "the new depth reaches the stream")
    assert.equal((h.frames.at(-1)?.data as { pending: number }).pending, 1)
    drainInbox(h.ctx)
    assert.equal(h.last().text, "keep me")
    assert.deepEqual(h.last().skip, [second.seq], "the withdrawn row never reaches the model as history either")
    assert.equal(cancelInboxMessage(h.ctx, second.seq).cancelled, true, "cancelling twice is still that one row")
    assert.throws(() => cancelInboxMessage(h.ctx, 99), /no inbox message at seq 99/u)
  } finally {
    h.cleanup()
  }
})

test("a consumed message cannot be cancelled again", () => {
  const h = harness({ texts: ["answered"] })
  try {
    assert.throws(() => cancelInboxMessage(h.ctx, 1), (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.equal((error as { status?: number }).status, 409)
      assert.match(error.message, /already consumed/u)
      return true
    })
  } finally {
    h.cleanup()
  }
})

test("a turn is handed the whole suffix as one input and the cursor follows it", () => {
  const h = harness({ texts: ["already answered"] })
  try {
    enqueueUserMessage(h.ctx, { text: "first [image:/tmp/a.png]" })
    enqueueUserMessage(h.ctx, { text: "second [file:/tmp/b.txt]" })
    const third = enqueueUserMessage(h.ctx, { text: "third" })
    const queued = readInboxState(h.ctx)
    drainInbox(h.ctx)
    const request = h.last()
    const written = createSession({ sessionId: LOG_ID, home: h.home, cwd: h.home, model: "fake-model" }).events()
    const rows = written.filter((event) => event.type === "user_message").slice(-3)
    assert.deepEqual(
      request.adopt,
      rows.map((row) => row.id),
      "the batch adopts the conversation rows written when it leaves the queue",
    )
    assert.equal(request.adopt.length, 3)
    assert.equal(request.toSeq, third.seq, "the inbox cursor still follows the queued rows")
    assert.deepEqual(
      request.originSeqs,
      rows.map((row) => row.seq),
      "every message of the batch is an origin pointing at its visible row, so several focus items can trace back to it",
    )
    assert.match(request.text, /^3 messages arrived/)
    assert.ok(request.text.includes("first [image:/tmp/a.png]"))
    assert.ok(request.text.includes("second [file:/tmp/b.txt]"))
    assert.ok(request.text.includes("third"))

    settled(request, { kind: "done" })
    const after = readInboxState(h.ctx)
    assert.equal(after.pending, 0)
    assert.equal(after.consumedSeq, third.seq, "one batch, one cursor move")
    assert.equal(after.idempotency.length, 0)
    drainInbox(h.ctx)
    assert.equal(h.requests.length, 1, "an empty inbox starts no turn")
    assert.deepEqual(logTexts(h.home), ["already answered", "first [image:/tmp/a.png]", "second [file:/tmp/b.txt]", "third"])
  } finally {
    h.cleanup()
  }
})

test("a single message is handed over as it was typed, not wrapped", () => {
  const h = harness()
  try {
    enqueueUserMessage(h.ctx, { text: "one line only" })
    drainInbox(h.ctx)
    assert.equal(h.last().text, "one line only")
  } finally {
    h.cleanup()
  }
})

test("a message that arrives during the turn is the next batch, never swallowed by the cursor", () => {
  const h = harness()
  try {
    enqueueUserMessage(h.ctx, { text: "one" })
    drainInbox(h.ctx)
    const firstBatch = h.last()
    const late = enqueueUserMessage(h.ctx, { text: "two" })
    settled(firstBatch, { kind: "done" })
    assert.equal(readInboxState(h.ctx).consumedSeq, firstBatch.toSeq, "the cursor stops at the batch, not at the log tail")
    assert.equal(readInboxState(h.ctx).pending, 1)
    drainInbox(h.ctx)
    const secondBatch = h.last()
    assert.equal(secondBatch.text, "two")
    assert.equal(secondBatch.toSeq, late.seq)
  } finally {
    h.cleanup()
  }
})

test("an aborted turn keeps the messages that arrived behind it", () => {
  const h = harness()
  try {
    enqueueUserMessage(h.ctx, { text: "one" })
    drainInbox(h.ctx)
    const batch = h.last()
    enqueueUserMessage(h.ctx, { text: "two" })
    enqueueUserMessage(h.ctx, { text: "three" })
    settled(batch, { kind: "aborted", reason: "user" })
    assert.equal(readInboxState(h.ctx).pending, 2, "the aborted batch is consumed, the suffix is not")
    drainInbox(h.ctx)
    assert.equal(h.requests.length, 1, "a user stop does not immediately start the next turn")
    enqueueUserMessage(h.ctx, { text: "four" })
    drainInbox(h.ctx)
    assert.equal(h.requests.length, 2, "the next message asks for a turn again")
    assert.match(h.last().text, /^3 messages arrived/)
    assert.equal(h.last().adopt.length, 3)
  } finally {
    h.cleanup()
  }
})

test("a failed turn moves the cursor so the retry owns the recovery, not a replay", () => {
  const h = harness()
  try {
    const enqueued = enqueueUserMessage(h.ctx, { text: "boom" })
    drainInbox(h.ctx)
    settled(h.last(), { kind: "failed" })
    assert.equal(readInboxState(h.ctx).pending, 0)
    assert.equal(readInboxState(h.ctx).consumedSeq, enqueued.seq)
  } finally {
    h.cleanup()
  }
})

test("a turn that wrote its own message is not handed it again", () => {
  const h = harness()
  try {
    enqueueUserMessage(h.ctx, { text: "from the log" })
    drainInbox(h.ctx)
    settled(h.last(), { kind: "done" })
    const session = createSession({ sessionId: LOG_ID, home: h.home, cwd: h.home, model: "fake-model" })
    const written = session.appendUserMessage("turn wrote this")
    session.close()
    noteConsumedTurnMessage(h.ctx, written)
    assert.equal(readInboxState(h.ctx).pending, 0, "the turn already answered it")
    const tagged = { ...written, data: { text: "job note", kind: "job" } } as SessionEvent
    noteConsumedTurnMessage(h.ctx, tagged)
    assert.deepEqual(readInboxState(h.ctx).messages, [], "a tagged background message is never in the window")
  } finally {
    h.cleanup()
  }
})

test("a restart drains the suffix a crash left behind", () => {
  const h = harness({ texts: ["answered long ago"] })
  try {
    const queue = enqueueUserMessage(h.ctx, { text: "never answered" })
    const before = readInboxState(h.ctx)
    assert.equal(before.pending, 1)
    const restart = harness({ home: h.home, db: h.db })
    const state = readInboxState(restart.ctx)
    assert.equal(state.consumedSeq, before.consumedSeq, "the stored cursor is kept, not re-initialized to the tail")
    assert.equal(state.pending, 1)
    drainInbox(restart.ctx)
    assert.equal(restart.last().text, "never answered", "the suffix the crash left behind runs again")
    settled(restart.last(), { kind: "done" })
    assert.equal(readInboxState(restart.ctx).consumedSeq, queue.seq)
    assert.equal(readInboxState(restart.ctx).pending, 0)
    restart.cleanup()
  } finally {
    h.cleanup()
  }
})

test("a batch leaves the inbox the moment a turn takes it, leaving later messages queued", () => {
  const h = harness()
  try {
    const first = enqueueUserMessage(h.ctx, { text: "first" })
    drainInbox(h.ctx)
    const active = readInboxState(h.ctx)
    assert.equal(active.pending, 0, "the adopted message is no longer pending")
    assert.deepEqual(active.messages, [])
    assert.equal(active.consumedSeq, first.seq, "the cursor moves when the turn starts")
    assert.deepEqual(h.frames.at(-1)?.data, { consumedSeq: first.seq, pending: 0, limit: 32 })

    const late = enqueueUserMessage(h.ctx, { text: "late" })
    const queued = readInboxState(h.ctx)
    assert.equal(queued.pending, 1, "a message arriving during the turn still queues")
    assert.deepEqual(queued.messages.map((message) => message.text), ["late"])
    assert.equal(late.seq, first.seq + 2, "the visible conversation row took the seq between the two queued rows")

    settled(h.last(), { kind: "done" })
    assert.equal(readInboxState(h.ctx).pending, 1, "settling the running batch leaves the suffix pending")
    drainInbox(h.ctx)
    assert.equal(readInboxState(h.ctx).pending, 0, "the next batch leaves the inbox when its turn takes it")
    assert.equal(h.last().text, "late")
  } finally {
    h.cleanup()
  }
})

test("a crash mid-turn returns the adopted batch to the restart", () => {
  const h = harness()
  try {
    const queue = enqueueUserMessage(h.ctx, { text: "still mine" })
    drainInbox(h.ctx)
    assert.equal(readInboxState(h.ctx).pending, 0, "the live turn owns it")
    const restart = harness({ home: h.home, db: h.db })
    resumeInbox(restart.ctx)
    const state = readInboxState(restart.ctx)
    assert.equal(state.pending, 1, "a turn that never settled is drained again after restart")
    assert.equal(state.consumedSeq, queue.seq - 1, "the cursor rolls back to the batch start")
    drainInbox(restart.ctx)
    assert.equal(restart.last().text, "still mine")
    settled(restart.last(), { kind: "done" })
    assert.equal(readInboxState(restart.ctx).pending, 0)
    assert.deepEqual(logTexts(h.home), ["still mine"], "the restarted batch reuses its one conversation row")
    restart.cleanup()
  } finally {
    h.cleanup()
  }
})

test("a turn registry that is already running holds the drain back", async () => {
  const h = harness()
  try {
    enqueueUserMessage(h.ctx, { text: "wait your turn" })
    assert.equal(h.ctx.turns.start(LOG_ID, async () => undefined), true)
    drainInbox(h.ctx)
    assert.equal(h.requests.length, 0, "one turn at a time")
    await h.ctx.turns.settled(LOG_ID)
    drainInbox(h.ctx)
    assert.equal(h.requests.length, 1, "the message runs once the turn slot is free")
  } finally {
    h.cleanup()
  }
})
