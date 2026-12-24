import assert from "node:assert/strict"
import { test } from "node:test"
import type { SessionEvent } from "../../src/engine/durable.ts"
import { projectCards } from "../../src/server/cards.ts"
import {
  conversationEvents,
  isJobLifecycleMessage,
  JOB_MESSAGE_KIND,
  MAX_EVENTS_PER_CALL,
  pageEvents,
  pageEventsAt,
  sinceWindow,
} from "../../src/server/routes.ts"

function events(count: number): SessionEvent[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `e${index}`,
    seq: index,
    ts: new Date(1_700_000_000_000 + index).toISOString(),
    type: "user_message",
    data: { text: `m${index}` },
  })) as SessionEvent[]
}

function seqs(page: { events: SessionEvent[] }): number[] {
  return page.events.map((event) => event.seq)
}

test("since=N returns events from seq N, and says where it started", () => {
  const page = pageEvents(events(5), { since: "2" })
  assert.equal(page.total, 5)
  assert.equal(page.since, 2)
  assert.deepEqual(seqs(page), [2, 3, 4])
})

test("no `since` at all means the beginning", () => {
  const page = pageEvents(events(3), {})
  assert.equal(page.since, 0)
  assert.deepEqual(seqs(page), [0, 1, 2])
})

test("a poller that is already up to date gets nothing and keeps its cursor", () => {
  const page = pageEvents(events(5), { since: "5" })
  assert.deepEqual(page.events, [])
  assert.equal(page.total, 5)
  assert.equal(page.since, 5, "unchanged, so the page does not rewind")
})

test("a cursor past the end is clamped, so the page cannot ask for 999 forever", () => {
  const page = pageEvents(events(3), { since: "999" })
  assert.deepEqual(page.events, [])
  assert.equal(page.total, 3)
  assert.equal(page.since, 3)
})

test("garbage and negative since fall back to the beginning", () => {
  for (const since of ["", "abc", "-4", "null", "1.5"]) {
    const page = pageEvents(events(2), { since })
    assert.deepEqual(seqs(page), [0, 1], `since=${JSON.stringify(since)}`)
  }
  assert.deepEqual(seqs(pageEvents(events(2), { since: null })), [0, 1])
  assert.deepEqual(seqs(pageEvents(events(2), { since: 1 })), [1], "a number works too")
})

test("one call never returns more than 200 events", () => {
  const page = pageEvents(events(250), { since: "0" })
  assert.equal(page.events.length, MAX_EVENTS_PER_CALL)
  assert.equal(page.total, 250, "the total is the whole log, not the slice")
  assert.deepEqual(seqs(page), Array.from({ length: 200 }, (_, index) => index))
})

test("tail=T is the last T events, since = the seq of the first one", () => {
  const page = pageEvents(events(10), { tail: "3" })
  assert.equal(page.total, 10)
  assert.deepEqual(seqs(page), [7, 8, 9])
  assert.equal(page.since, 7)
})

test("tail larger than the log returns the whole log", () => {
  const page = pageEvents(events(4), { tail: "100" })
  assert.deepEqual(seqs(page), [0, 1, 2, 3])
  assert.equal(page.since, 0, "since 0 means there is nothing earlier to load")
})

test("a tail over 200 is capped", () => {
  const page = pageEvents(events(500), { tail: "1000" })
  assert.equal(page.events.length, MAX_EVENTS_PER_CALL)
  assert.equal(page.since, 300)
})

test("tail=0 asks for nothing instead of slice(-0) returning everything", () => {
  for (const tail of ["0", "-3"]) {
    const page = pageEvents(events(5), { tail })
    assert.deepEqual(page.events, [], `tail=${tail}`)
    assert.equal(page.since, 0)
    assert.equal(page.total, 5)
  }
})

test("before=S&tail=T is the T events just before seq S", () => {
  const page = pageEvents(events(10), { before: "7", tail: "3" })
  assert.deepEqual(seqs(page), [4, 5, 6])
  assert.equal(page.since, 4)
  assert.equal(page.total, 10)
})

test("before at the start of the log yields nothing, so the button can stop", () => {
  const page = pageEvents(events(10), { before: "0", tail: "3" })
  assert.deepEqual(page.events, [])
  assert.equal(page.since, 0)
})

test("before without a tail looks back a full page", () => {
  const page = pageEvents(events(300), { before: "300" })
  assert.equal(page.events.length, MAX_EVENTS_PER_CALL)
  assert.equal(page.since, 100)
  assert.equal(page.events.at(-1)?.seq, 299)
})

test("paging up reaches the very first event one page at a time", () => {
  const log = events(450)
  const collected: number[] = []
  let before: string | undefined = String(log.length)
  for (let guard = 0; guard < 10; guard += 1) {
    const page = pageEvents(log, { before, tail: "200" })
    collected.unshift(...seqs(page))
    if (page.since === 0) break
    before = String(page.since)
  }
  assert.deepEqual(collected, seqs({ events: log }))
})

test("priority is before > tail > since", () => {
  const withBefore = pageEvents(events(10), { before: "7", tail: "2", since: "9" })
  assert.deepEqual(seqs(withBefore), [5, 6])

  const withTail = pageEvents(events(10), { tail: "2", since: "9" })
  assert.deepEqual(seqs(withTail), [8, 9])
})

test("an empty log is not an error in any mode", () => {
  for (const query of [{}, { since: "0" }, { tail: "10" }, { before: "5", tail: "10" }]) {
    assert.deepEqual(pageEvents([], query), { events: [], total: 0, since: 0 }, JSON.stringify(query))
  }
})

function jobWake(seq: number, kind: string | undefined): SessionEvent {
  return {
    id: `e${seq}`,
    seq,
    ts: new Date(1_700_000_000_000 + seq).toISOString(),
    type: "user_message",
    data: {
      text: `[ctrl] worker job-${seq} finished (exited, 1.2s) — report the result to the user.`,
      ...(kind === undefined ? {} : { kind }),
    },
  } as SessionEvent
}

test("the conversation view hides tagged job lifecycle messages, not the history it already had", () => {
  const log: SessionEvent[] = [
    events(1)[0] as SessionEvent,
    jobWake(1, JOB_MESSAGE_KIND),
    jobWake(2, undefined),
    { id: "e3", seq: 3, ts: new Date(1_700_000_000_003).toISOString(), type: "assistant_message", data: { text: "done" } } as SessionEvent,
  ]

  assert.equal(isJobLifecycleMessage(log[1] as SessionEvent), true)
  assert.equal(isJobLifecycleMessage(log[2] as SessionEvent), false, "an untagged wake from before the marker existed keeps its old rendering")
  assert.equal(isJobLifecycleMessage(log[3] as SessionEvent), false, "only user_messages can be job lifecycle")

  assert.deepEqual(conversationEvents(log).map((event) => event.seq), [0, 2, 3])
  assert.equal(log.length, 4, "filtering is a view, it does not drop the stored log")
  assert.equal(conversationEvents(events(3)).length, 3, "an ordinary log is passed through")
})

test("the conversation view keeps a compaction marker without its summary body", () => {
  const compacted = {
    id: "c1",
    seq: 5,
    ts: new Date(1_700_000_000_005).toISOString(),
    type: "compaction",
    data: { summary: "a very long context summary", firstKeptSeq: 3 },
  } as SessionEvent
  const kept = conversationEvents([compacted])
  assert.equal(kept.length, 1, "the marker still reaches the timeline")
  assert.equal(kept[0]?.type, "compaction")
  assert.deepEqual(kept[0]?.type === "compaction" ? kept[0].data : null, { summary: "", firstKeptSeq: 3 })
  assert.equal((compacted.data as { summary?: string }).summary, "a very long context summary", "the stored event is untouched")
  const cards = projectCards(kept)
  assert.equal(cards.length, 1, "the cards view carries the same marker card")
  assert.equal(cards[0]?.kind, "compaction")
  assert.equal((cards[0] as { summary?: string }).summary, "", "no summary body leaks through the card")
})

function windowedPage(log: SessionEvent[], query: { since?: unknown; tail?: unknown; before?: unknown }) {
  const window = sinceWindow(query)
  if (window === undefined) return pageEvents(log, query)
  return pageEventsAt(log.slice(window.from, window.from + window.limit), log.length, window.from)
}

test("sinceWindow fires only for a bare positive since, because before and tail outrank it and 0 is the cold full load", () => {
  assert.deepEqual(sinceWindow({ since: "2" }), { from: 2, limit: MAX_EVENTS_PER_CALL })
  assert.deepEqual(sinceWindow({ since: 150 }), { from: 150, limit: MAX_EVENTS_PER_CALL }, "a number works too")
  assert.equal(sinceWindow({}), undefined, "no since means the cold start reads the whole log once")
  assert.equal(sinceWindow({ since: "0" }), undefined, "since=0 is the same cold start")
  assert.equal(sinceWindow({ since: "-4" }), undefined, "a negative since falls back to the beginning")
  assert.equal(sinceWindow({ since: "abc" }), undefined)
  assert.equal(sinceWindow({ since: "1.5" }), undefined)
  assert.equal(sinceWindow({ since: "2", tail: "5" }), undefined, "tail outranks since, so the tail read decides")
  assert.equal(sinceWindow({ since: "2", before: "5" }), undefined, "before outranks since too")
  assert.deepEqual(sinceWindow({ since: "2", tail: "abc" }), { from: 2, limit: MAX_EVENTS_PER_CALL }, "a garbage tail is not a tail")
})

test("the pushed-down window reproduces the in-memory filter page for page at every cursor, so a wrong operator cannot drop or repeat an event", () => {
  const log = events(320)
  for (const since of ["0", "1", "2", "199", "200", "201", "318", "319", "320", "321", "999"]) {
    assert.deepStrictEqual(windowedPage(log, { since }), pageEvents(log, { since }), `since=${since}`)
  }
})

test("since keeps >= semantics because the cursor is the last seq the client already has, so a > push-down would silently skip one event", () => {
  const log = events(5)
  const page = pageEvents(log, { since: "2" })
  assert.deepEqual(seqs(page), [2, 3, 4], "seq 2 itself is still delivered")
  assert.deepEqual(seqs(windowedPage(log, { since: "2" })), [2, 3, 4], "the pushed-down copy agrees")
  assert.deepEqual(seqs(pageEvents(log, { since: "3" })), [3, 4], "moving the cursor one forward drops exactly one event")
})

test("the four since boundaries keep the same cursor and total as the full-read filter, so a poller can neither rewind nor spin", () => {
  const log = events(26)
  const total = 26
  const cases = [
    { query: {}, label: "missing", cursor: 0, delivered: 26 },
    { query: { since: "0" }, label: "zero", cursor: 0, delivered: 26 },
    { query: { since: String(total - 1) }, label: "last seq", cursor: total - 1, delivered: 1 },
    { query: { since: String(total) }, label: "one past the end", cursor: total, delivered: 0 },
    { query: { since: String(total + 500) }, label: "far past the end", cursor: total, delivered: 0 },
  ]
  for (const { query, label, cursor, delivered } of cases) {
    const reference = pageEvents(log, query)
    const pushedDown = windowedPage(log, query)
    assert.deepStrictEqual(pushedDown, reference, label)
    assert.equal(reference.total, total, `${label} keeps the real total`)
    assert.equal(reference.since, cursor, `${label} keeps the cursor where the client put it`)
    assert.equal(reference.events.length, delivered, label)
  }
})

test("a log longer than one page is cut at exactly 200 rows by the same limit in both paths, so page boundaries never shift", () => {
  const log = events(451)
  for (const since of ["1", "250", "400"]) {
    const reference = pageEvents(log, { since })
    const pushedDown = windowedPage(log, { since })
    assert.deepStrictEqual(pushedDown, reference, `since=${since}`)
    assert.equal(pushedDown.events.length, Math.min(MAX_EVENTS_PER_CALL, 451 - Number(since)), `since=${since}`)
    assert.equal(pushedDown.since, Number(since), `since=${since} starts the page at the cursor`)
    assert.equal(pushedDown.total, 451, `since=${since} still reports the full log`)
  }
})

test("a truncated window still reports the full total, because the frontend feeds total into the event counter that must never shrink", () => {
  const log = events(1000)
  const page = windowedPage(log, { since: "10" })
  assert.equal(page.events.length, MAX_EVENTS_PER_CALL)
  assert.equal(page.total, 1000)
  assert.equal(page.since, 10)
  assert.equal(page.events.at(-1)?.seq, 209)
})

test("around centers the window on a seq and keeps a contiguous slice", () => {
  const page = pageEvents(events(30), { around: "15", tail: "10" })
  assert.equal(page.total, 30)
  assert.deepEqual(seqs(page), [10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
  assert.equal(page.since, 10)
})

test("around clamps to the first and last page at both edges and falls back to the tail past the end", () => {
  const log = events(30)
  assert.deepEqual(seqs(pageEvents(log, { around: "1", tail: "10" })), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
  assert.deepEqual(seqs(pageEvents(log, { around: "29", tail: "10" })), [20, 21, 22, 23, 24, 25, 26, 27, 28, 29])
  assert.deepEqual(seqs(pageEvents(log, { around: "999", tail: "10" })), [20, 21, 22, 23, 24, 25, 26, 27, 28, 29])
  assert.equal(pageEvents(log, { around: "999", tail: "10" }).since, 20)
})

test("around uses at most a full page when tail is absent or overlarge and treats tiny tail safely", () => {
  const log = events(300)
  const page = pageEvents(log, { around: "150" })
  assert.equal(page.events.length, MAX_EVENTS_PER_CALL)
  assert.deepEqual(seqs(page), Array.from({ length: MAX_EVENTS_PER_CALL }, (_, index) => 50 + index))
  const big = pageEvents(log, { around: "150", tail: "999" })
  assert.equal(big.events.length, MAX_EVENTS_PER_CALL)
  const tiny = pageEvents(log, { around: "150", tail: "0" })
  assert.deepEqual(seqs(tiny), [150])
  const negative = pageEvents(log, { around: "150", tail: "-5" })
  assert.deepEqual(seqs(negative), [150])
})

test("around outranks since and invalid around falls back to the ordinary paging rules", () => {
  const log = events(30)
  assert.deepEqual(seqs(pageEvents(log, { around: "10", tail: "5", since: "20" })), [8, 9, 10, 11, 12])
  assert.equal(sinceWindow({ since: "2", around: "10" }), undefined)
  assert.deepEqual(sinceWindow({ since: "2", around: "abc" }), { from: 2, limit: MAX_EVENTS_PER_CALL })
  assert.deepEqual(seqs(pageEvents(log, { around: "-1", tail: "3" })), [27, 28, 29])
  assert.deepEqual(seqs(pageEvents(log, { around: "abc", since: "28" })), [28, 29])
  assert.deepEqual(pageEvents([], { around: "10", tail: "5" }), { events: [], total: 0, since: 0 })
  assert.deepEqual(pageEvents([], { around: "10" }), { events: [], total: 0, since: 0 })
})
