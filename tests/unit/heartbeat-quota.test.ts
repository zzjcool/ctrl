import assert from "node:assert/strict"
import { test } from "node:test"
import type { FocusItem } from "../../src/memory/focus.ts"
import {
  PROPOSAL_BLOCKING_MS,
  createHeartbeat,
  heartbeatDate,
  type HeartbeatAttention,
  type HeartbeatDeps,
  type ProposalSummary,
} from "../../src/server/heartbeat.ts"

const NOW = Date.parse("2026-03-05T12:00:00.000Z")
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const TODAY = heartbeatDate(NOW)

interface Captured {
  lines: string[]
  restore: () => void
}

function captureStderr(): Captured {
  const lines: string[] = []
  const original = process.stderr.write
  process.stderr.write = ((chunk: unknown) => {
    lines.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  return {
    lines,
    restore: () => {
      process.stderr.write = original
    },
  }
}

function withCapture<T>(body: (captured: Captured) => T): T {
  const captured = captureStderr()
  try {
    return body(captured)
  } finally {
    captured.restore()
  }
}

function quoted(captured: Captured): string[] {
  return captured.lines.filter((line) => line.includes("heartbeat quota"))
}

const BLOCKING_PROPOSALS: ProposalSummary[] = [
  { id: "20261119-090000", ageMs: 30 * HOUR, diffstat: "src/a.ts | 2 ++", blocking: 30 * HOUR > PROPOSAL_BLOCKING_MS },
]

const STALE_FOCUS: FocusItem[] = [
  {
    id: "foc-quota",
    text: "ship the quota ledger",
    state: "open",
    updatedAt: new Date(NOW - 4 * 24 * HOUR).toISOString(),
  },
]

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
    openFocus: () => 1,
    openProposals: () => BLOCKING_PROPOSALS,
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

test("a sink that silently drops the counter is reported instead of trusted", () => {
  const h = harness({ writeCounter: () => {} })
  withCapture((captured) => {
    const heartbeat = createHeartbeat(h.deps, { tickMs: 0 })
    try {
      assert.equal(heartbeat.tick(), true, "the notices themselves are fine, only the ledger is broken")
      assert.equal(h.counters.get(TODAY), undefined)
      const warnings = quoted(captured)
      assert.equal(warnings.length, 1, `expected one quota warning, saw ${JSON.stringify(captured.lines)}`)
      assert.match(warnings[0] as string, /^ctrl: heartbeat quota lost: /)
      assert.ok((warnings[0] as string).includes(TODAY), warnings[0] as string)
      assert.match(warnings[0] as string, /still reads 0 after writing 1/)

      assert.equal(heartbeat.tick(), false, "an unrecorded beat stops the next beat from going out")
      assert.equal(h.notices.length, 1, "the heartbeat refused to spend beat two while beat one is unrecorded")
      assert.equal(quoted(captured).length, 2, "the refusal keeps reporting the broken ledger")
    } finally {
      heartbeat.stop()
    }
  })
})

test("a quota write that throws is retried, and nothing new is dispatched while it is owed", () => {
  const counters = new Map<string, number>()
  let broken = true
  const h = harness({
    readCounter: (date) => counters.get(date) ?? 0,
    writeCounter: (date, count) => {
      if (broken) throw new Error("database is locked")
      counters.set(date, count)
    },
  })
  withCapture((captured) => {
    const heartbeat = createHeartbeat(h.deps, { tickMs: 0 })
    try {
      assert.equal(heartbeat.tick(), true)
      assert.equal(counters.get(TODAY), undefined, "the failed write left no count behind")
      assert.equal(heartbeat.tick(), false, "the owed beat keeps the brake on")
      assert.equal(h.notices.length, 1)
      const failed = quoted(captured)
      assert.equal(failed.length, 2, JSON.stringify(captured.lines))
      assert.match(failed[0] as string, /^ctrl: heartbeat quota write failed: database is locked /)
      assert.match(failed[0] as string, new RegExp(`\\(${TODAY} needs 1\\)`))
      assert.equal(failed[1], failed[0], "the retry reports the same failure again")

      broken = false
      assert.equal(heartbeat.tick(), true, "the owed beat lands first and only then the next beat goes out")
      assert.equal(h.notices.length, 2)
      assert.equal(counters.get(TODAY), 2, "the retried beat and the fresh beat are both counted exactly once")
      assert.equal(quoted(captured).length, 2, "a recovered ledger stops warning")
    } finally {
      heartbeat.stop()
    }
  })
})

test("a ledger read that fails while counting is reported without blocking the next beat", () => {
  const counters = new Map<string, number>()
  let reads = 0
  const h = harness({
    readCounter: (date) => {
      reads += 1
      if (reads === 2) throw new Error("database is locked")
      return counters.get(date) ?? 0
    },
    writeCounter: (date, count) => {
      counters.set(date, count)
    },
  })
  withCapture((captured) => {
    const heartbeat = createHeartbeat(h.deps, { tickMs: 0 })
    try {
      assert.equal(heartbeat.tick(), true, "the beat landed, only its count was lost")
      assert.equal(counters.get(TODAY), undefined)
      const warnings = quoted(captured)
      assert.equal(warnings.length, 1, JSON.stringify(captured.lines))
      assert.match(warnings[0] as string, /^ctrl: heartbeat quota not counted: database is locked /)
      assert.ok((warnings[0] as string).includes(TODAY), warnings[0] as string)
      assert.equal(heartbeat.status().blocked, false, "a lost read is not an owed count")

      assert.equal(heartbeat.tick(), true, "the next beat is not held back by the lost count")
      assert.equal(h.notices.length, 2)
      assert.equal(counters.get(TODAY), 1, "the recovered ledger counts the beat it could see")
    } finally {
      heartbeat.stop()
    }
  })
})

test("a notify that throws refuses the beat before any quota is spent", () => {
  const h = harness({
    notify: () => {
      throw new Error("no sink")
    },
  })
  withCapture((captured) => {
    const heartbeat = createHeartbeat(h.deps, { tickMs: 0 })
    try {
      assert.equal(heartbeat.tick(), false, "a notice that never landed is not a beat")
      assert.equal(h.counters.get(TODAY), undefined, "the day's quota is untouched")
      assert.deepEqual(quoted(captured), [], "a refused notify is not a quota failure")
      assert.equal(
        captured.lines.some((line) => line.includes("heartbeat notices did not land: no sink")),
        true,
        JSON.stringify(captured.lines),
      )
      assert.equal(heartbeat.status().lastSkipReason, "start-failed")
    } finally {
      heartbeat.stop()
    }
  })
})

test("an over-budget or over-capped day notifies nothing and spends nothing", () => {
  const budget = harness({ usageToday: () => ({ tokens: 1_000 }) })
  withCapture((captured) => {
    const heartbeat = createHeartbeat(budget.deps, { tickMs: 0, dailyTokenBudget: 1_000 })
    try {
      assert.equal(heartbeat.tick(), false)
      assert.deepEqual(budget.notices, [])
      assert.equal(heartbeat.status().lastSkipReason, "over-budget")
    } finally {
      heartbeat.stop()
    }
    assert.deepEqual(quoted(captured), [])
  })

  const capped = harness({}, { [TODAY]: 4 })
  withCapture(() => {
    const heartbeat = createHeartbeat(capped.deps, { tickMs: 0, maxPerDay: 4 })
    try {
      assert.equal(heartbeat.tick(), false)
      assert.deepEqual(capped.notices, [])
      assert.equal(capped.counters.get(TODAY), 4)
      assert.equal(heartbeat.status().lastSkipReason, "over-daily-cap")
    } finally {
      heartbeat.stop()
    }
  })
})

test("every landed beat counts exactly once and the day stops at maxPerDay", () => {
  const h = harness()
  withCapture((captured) => {
    const heartbeat = createHeartbeat(h.deps, { tickMs: 0, maxPerDay: 3 })
    try {
      for (const wanted of [1, 2, 3]) {
        assert.equal(heartbeat.tick(), true)
        assert.equal(h.counters.get(TODAY), wanted, "one beat, one count")
      }
      assert.equal(h.notices.length, 3)
      assert.equal(heartbeat.tick(), false)
      assert.equal(h.counters.get(TODAY), 3, "a refused beat never writes the counter")
      assert.equal(h.notices.length, 3, "a refused beat never notifies")
      assert.deepEqual(quoted(captured), [], "a healthy ledger is quiet")
    } finally {
      heartbeat.stop()
    }
  })
})

test("an uncapped day keeps beating through a broken ledger and still says so", () => {
  const h = harness({ writeCounter: () => {} })
  withCapture((captured) => {
    const heartbeat = createHeartbeat(h.deps, { tickMs: 0, maxPerDay: 0 })
    try {
      assert.equal(heartbeat.tick(), true)
      assert.equal(heartbeat.tick(), true, "with no day cap a broken ledger cannot block the beat")
      assert.equal(h.notices.length, 2)
      assert.ok(quoted(captured).length > 0, "the broken ledger is still reported")
    } finally {
      heartbeat.stop()
    }
  })
})
