import assert from "node:assert/strict"
import { test } from "node:test"
import type { FocusItem } from "../../src/memory/focus.ts"
import {
  DEFAULT_HEARTBEAT_TOKEN_BUDGET,
  HEARTBEAT_DETAIL_MAX,
  PROPOSAL_BLOCKING_MS,
  createHeartbeat,
  heartbeatAttention,
  heartbeatDate,
  proposalSummary,
  type HeartbeatAttention,
  type HeartbeatDeps,
  type ProposalSummary,
} from "../../src/server/heartbeat.ts"

const NOW = Date.parse("2026-03-05T12:00:00.000Z")
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const TODAY = heartbeatDate(NOW)

function summary(id: string, ageMs: number, diffstat = "src/a.ts | 2 ++"): ProposalSummary {
  return { id, ageMs, diffstat, blocking: ageMs > PROPOSAL_BLOCKING_MS }
}

function focusItem(id: string, text: string, overrides: Partial<FocusItem> = {}): FocusItem {
  return { id, text, state: "open", updatedAt: new Date(NOW - 4 * DAY).toISOString(), ...overrides }
}

const OPEN_PROPOSALS: ProposalSummary[] = [summary("20261119-090000", 30 * HOUR, "src/stale.ts | 3 +++")]

const STALE_FOCUS: FocusItem[] = [focusItem("foc-stale", "陈旧任务")]

interface Harness {
  deps: HeartbeatDeps
  notices: HeartbeatAttention[][]
  counters: Map<string, number>
}

function harness(overrides: Partial<HeartbeatDeps> = {}, seed: Record<string, number> = {}): Harness {
  const notices: HeartbeatAttention[][] = []
  const counters = new Map<string, number>(Object.entries(seed))
  const deps: HeartbeatDeps = {
    now: () => NOW,
    usageToday: () => ({ tokens: 0 }),
    openFocus: () => 2,
    openProposals: () => OPEN_PROPOSALS,
    staleFocus: () => STALE_FOCUS,
    lastEventAt: () => new Date(NOW - 90 * MINUTE).toISOString(),
    notify: (items) => {
      notices.push(items)
    },
    readCounter: (date) => counters.get(date) ?? 0,
    writeCounter: (date, count) => {
      counters.set(date, count)
    },
    ...overrides,
  }
  return { deps, notices, counters }
}

function tickOnce(h: Harness, opts: { idleMinutes?: number; dailyTokenBudget?: number; maxPerDay?: number } = {}): boolean {
  const heartbeat = createHeartbeat(h.deps, { tickMs: 0, ...opts })
  try {
    return heartbeat.tick()
  } finally {
    heartbeat.stop()
  }
}

test("an idle clock under idleMinutes notifies nothing", () => {
  const h = harness({ lastEventAt: () => new Date(NOW - 59 * MINUTE).toISOString() })
  assert.equal(tickOnce(h), false)
  assert.deepEqual(h.notices, [])
  assert.equal(h.counters.get(TODAY), undefined)
})

test("a last event that never happened notifies nothing", () => {
  const h = harness({ lastEventAt: () => undefined })
  assert.equal(tickOnce(h), false)
  assert.deepEqual(h.notices, [])
})

test("no open focus and no open proposal notifies nothing", () => {
  const h = harness({ openFocus: () => 0, openProposals: () => [], staleFocus: () => [] })
  assert.equal(tickOnce(h), false)
  assert.deepEqual(h.notices, [])
})

test("a spent daily token budget notifies nothing, one token short still does", () => {
  const spent = harness({ usageToday: () => ({ tokens: DEFAULT_HEARTBEAT_TOKEN_BUDGET }) })
  assert.equal(tickOnce(spent), false)
  assert.deepEqual(spent.notices, [])

  const short = harness({ usageToday: () => ({ tokens: DEFAULT_HEARTBEAT_TOKEN_BUDGET - 1 }) })
  assert.equal(tickOnce(short), true)
  assert.equal(short.notices.length, 1)
})

test("the daily cap stops the heartbeat at maxPerDay", () => {
  const h = harness({}, { [TODAY]: 4 })
  assert.equal(tickOnce(h), false)
  assert.deepEqual(h.notices, [])
  assert.equal(h.counters.get(TODAY), 4)
})

test("an idle heartbeat notifies the attention items and counts one beat each", () => {
  const h = harness()
  const heartbeat = createHeartbeat(h.deps, { tickMs: 0 })
  try {
    assert.equal(heartbeat.tick(), true)
    assert.deepEqual(h.notices, [
      heartbeatAttention({ idleMs: 90 * MINUTE, openProposals: OPEN_PROPOSALS, staleFocus: STALE_FOCUS }),
    ])
    const items = h.notices[0] ?? []
    assert.deepEqual(
      items.map((item) => [item.focusId, item.kind]),
      [
        ["20261119-090000", "review"],
        ["foc-stale", "blocked_user"],
      ],
    )
    assert.equal(h.counters.get(TODAY), 1)

    for (const wanted of [2, 3, 4]) {
      assert.equal(heartbeat.tick(), true)
      assert.equal(h.counters.get(TODAY), wanted)
    }
    assert.equal(heartbeat.tick(), false)
    assert.equal(h.notices.length, 4)
    assert.equal(h.counters.get(TODAY), 4)
    assert.equal(heartbeat.status().lastSkipReason, "over-daily-cap")
  } finally {
    heartbeat.stop()
  }
})

test("the counter only counts the day it was written on", () => {
  const yesterday = heartbeatDate(NOW - DAY)
  const h = harness({}, { [yesterday]: 4 })
  assert.equal(tickOnce(h), true)
  assert.equal(h.counters.get(TODAY), 1)
  assert.equal(h.counters.get(yesterday), 4)
})

test("an open focus with a fresh proposal and nothing stale notifies nothing", () => {
  const h = harness({
    openFocus: () => 2,
    openProposals: () => [summary("20261121-101010", 10 * MINUTE, "src/fresh.ts | 1 +")],
    staleFocus: () => [],
  })
  assert.equal(tickOnce(h), false)
  assert.deepEqual(h.notices, [])
  assert.equal(h.counters.get(TODAY), undefined)
})

test("a stale focus alone keeps the heartbeat alive without any proposal", () => {
  const h = harness({ openFocus: () => 1, openProposals: () => [] })
  assert.equal(tickOnce(h), true)
  assert.deepEqual(
    (h.notices[0] ?? []).map((item) => [item.focusId, item.kind]),
    [["foc-stale", "blocked_user"]],
  )
})

test("a blocking proposal alone keeps the heartbeat alive without any focus", () => {
  const h = harness({ openFocus: () => 0, staleFocus: () => [] })
  assert.equal(tickOnce(h), true)
  assert.deepEqual(
    (h.notices[0] ?? []).map((item) => [item.focusId, item.kind]),
    [["20261119-090000", "review"]],
  )
})

test("a notify that throws refuses the beat and leaves the day's counter alone", () => {
  const h = harness(
    {
      notify: () => {
        throw new Error("no sink")
      },
    },
    { [TODAY]: 2 },
  )
  const heartbeat = createHeartbeat(h.deps, { tickMs: 0 })
  try {
    assert.equal(heartbeat.tick(), false)
    assert.equal(h.counters.get(TODAY), 2, "a beat that never landed spends nothing")
    assert.equal(heartbeat.status().lastSkipReason, "start-failed")
    assert.equal(heartbeat.status().lastDispatchAt, null, "a refused notify is not a dispatch")
  } finally {
    heartbeat.stop()
  }
})

test("0 idle minutes turns the heartbeat off", () => {
  for (const opts of [{ idleMinutes: 0 }, { idleMinutes: -5 }]) {
    const h = harness()
    assert.equal(tickOnce(h, opts), false, JSON.stringify(opts))
    assert.deepEqual(h.notices, [], JSON.stringify(opts))
  }
})

test("the interval ticks on its own and stop() clears it", async () => {
  const h = harness()
  const heartbeat = createHeartbeat(h.deps, { tickMs: 5, maxPerDay: 100 })
  try {
    await new Promise((resolve) => setTimeout(resolve, 60))
    heartbeat.stop()
    const seen = h.notices.length
    assert.ok(seen > 0, "the timer never fired")
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(h.notices.length, seen)
  } finally {
    heartbeat.stop()
  }
})

test("heartbeatAttention raises one review item per blocking proposal", () => {
  const fresh = summary("20261121-101010", 10 * MINUTE, "src/fresh.ts | 1 +")
  const blocking = summary("20261119-090000", 30 * HOUR, "src/stale.ts | 3 +++")
  const items = heartbeatAttention({ idleMs: 90 * MINUTE, openProposals: [fresh, blocking], staleFocus: [] })
  assert.equal(items.length, 1, "the fresh proposal produces nothing")
  assert.equal(items[0]?.focusId, "20261119-090000", "the proposal id is the focus the notice points at")
  assert.equal(items[0]?.kind, "review")
  assert.match(items[0]?.title ?? "", /20261119-090000/)
  assert.match(items[0]?.summary ?? "", /30h 00m/)
  assert.match(items[0]?.summary ?? "", /src\/stale\.ts \| 3 \+\+\+/)
  assert.match(items[0]?.summary ?? "", /discard/)
})

test("heartbeatAttention raises one blocked_user item per stale focus, title over text", () => {
  const items = heartbeatAttention({
    idleMs: 90 * MINUTE,
    openProposals: [],
    staleFocus: [focusItem("foc-a", "陈旧任务"), focusItem("foc-b", "被覆盖的正文", { title: "标题优先" })],
  })
  assert.equal(items.length, 2)
  assert.deepEqual(
    items.map((item) => [item.focusId, item.kind]),
    [
      ["foc-a", "blocked_user"],
      ["foc-b", "blocked_user"],
    ],
  )
  assert.equal(items[0]?.title, "陈旧任务")
  assert.equal(items[1]?.title, "标题优先", "the title wins over the text when the row carries one")
  assert.match(items[0]?.summary ?? "", /idle 1h 30m/)
  assert.match(items[0]?.summary ?? "", /3 天/)
})

test("heartbeatAttention keeps every proposal above the stale focus rows", () => {
  const items = heartbeatAttention({
    idleMs: 90 * MINUTE,
    openProposals: [summary("20261119-090000", 30 * HOUR), summary("20261118-090000", 50 * HOUR)],
    staleFocus: [focusItem("foc-a", "陈旧任务")],
  })
  assert.deepEqual(
    items.map((item) => item.focusId),
    ["20261119-090000", "20261118-090000", "foc-a"],
  )
  assert.deepEqual(
    items.map((item) => item.kind),
    ["review", "review", "blocked_user"],
  )
})

test("heartbeatAttention clips a long stale title instead of shipping it whole", () => {
  const long = "陈旧".repeat(HEARTBEAT_DETAIL_MAX)
  const items = heartbeatAttention({ idleMs: MINUTE, openProposals: [], staleFocus: [focusItem("foc-long", long)] })
  const title = items[0]?.title ?? ""
  assert.equal(title.length, HEARTBEAT_DETAIL_MAX)
  assert.equal(title, long.slice(0, HEARTBEAT_DETAIL_MAX))
  assert.ok(title.length < long.length, "the title is clipped rather than shipped whole")
})

test("heartbeatAttention returns nothing when nothing is blocking or stale", () => {
  assert.deepEqual(heartbeatAttention({ idleMs: 90 * MINUTE, openProposals: [], staleFocus: [] }), [])
  assert.deepEqual(
    heartbeatAttention({
      idleMs: 90 * MINUTE,
      openProposals: [summary("20261121-101010", 10 * MINUTE)],
      staleFocus: [],
    }),
    [],
  )
})

test("proposalSummary flattens the diffstat and flags anything past a day", () => {
  const fresh = proposalSummary(
    { id: "p1", createdAt: new Date(NOW - 10 * MINUTE).toISOString(), diffstat: "a.ts | 1 +\nb.ts | 2 ++" },
    NOW,
  )
  assert.equal(fresh.ageMs, 10 * MINUTE)
  assert.equal(fresh.diffstat, "a.ts | 1 + b.ts | 2 ++")
  assert.equal(fresh.blocking, false)

  const stale = proposalSummary({ id: "p2", createdAt: new Date(NOW - 25 * HOUR).toISOString() }, NOW)
  assert.equal(stale.blocking, true)
  assert.equal(stale.diffstat, "no diffstat")

  const broken = proposalSummary({ id: "p3", createdAt: "not a date" }, NOW)
  assert.equal(broken.ageMs, 0)
})
