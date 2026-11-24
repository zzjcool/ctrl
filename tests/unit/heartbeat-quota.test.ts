import assert from "node:assert/strict"
import { test } from "node:test"
import {
  createHeartbeat,
  heartbeatDate,
  type HeartbeatDeps,
  type HeartbeatSettle,
} from "../../src/server/heartbeat.ts"

const NOW = Date.parse("2026-03-05T12:00:00.000Z")
const MINUTE = 60_000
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

interface Harness {
  deps: HeartbeatDeps
  starts: string[]
  counters: Map<string, number>
}

function harness(overrides: Partial<HeartbeatDeps> = {}): Harness {
  const starts: string[] = []
  const counters = new Map<string, number>()
  const deps: HeartbeatDeps = {
    now: () => NOW,
    usageToday: () => ({ tokens: 0 }),
    openFocus: () => 1,
    focusTexts: () => ["ship the quota ledger"],
    openProposals: () => [],
    lastEventAt: () => new Date(NOW - 90 * MINUTE).toISOString(),
    turnRunning: () => false,
    start: (text, settled) => {
      starts.push(text)
      settled?.(true)
    },
    readCounter: (date) => counters.get(date) ?? 0,
    writeCounter: (date, count) => {
      counters.set(date, count)
    },
    ...overrides,
  }
  return { deps, starts, counters }
}

test("a sink that silently drops the counter is reported instead of trusted", () => {
  const h = harness({ writeCounter: () => {} })
  withCapture((captured) => {
    const heartbeat = createHeartbeat(h.deps, { tickMs: 0 })
    try {
      assert.equal(heartbeat.tick(), true, "the beat itself is fine, only the ledger is broken")
      assert.equal(h.counters.get(TODAY), undefined)
      const warnings = quoted(captured)
      assert.equal(warnings.length, 1, `expected one quota warning, saw ${JSON.stringify(captured.lines)}`)
      assert.match(warnings[0] as string, /^ctrl: heartbeat quota lost: /)
      assert.ok((warnings[0] as string).includes(TODAY), warnings[0] as string)
      assert.match(warnings[0] as string, /still reads 0 after writing 1/)

      assert.equal(heartbeat.tick(), false, "an unrecorded beat stops the next beat from going out")
      assert.equal(h.starts.length, 1, "the heartbeat refused to spend beat two while beat one is unrecorded")
      assert.equal(quoted(captured).length, 2, "the refusal keeps reporting the broken ledger")
    } finally {
      heartbeat.stop()
    }
  })
})

test("a quota write that throws is retried, and nothing new is dispatched while it is owed", () => {
  const counters = new Map<string, number>()
  const starts: string[] = []
  let broken = true
  const h = harness({
    start: (text, settled) => {
      starts.push(text)
      settled?.(true)
    },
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
      assert.equal(starts.length, 1)
      const failed = quoted(captured)
      assert.equal(failed.length, 2, JSON.stringify(captured.lines))
      assert.match(failed[0] as string, /^ctrl: heartbeat quota write failed: database is locked /)
      assert.match(failed[0] as string, new RegExp(`\\(${TODAY} needs 1\\)`))
      assert.equal(failed[1], failed[0], "the retry reports the same failure again")

      broken = false
      assert.equal(heartbeat.tick(), true, "the owed beat lands first and only then the next beat goes out")
      assert.equal(starts.length, 2)
      assert.equal(counters.get(TODAY), 2, "the retried beat and the fresh beat are both counted exactly once")
      assert.equal(quoted(captured).length, 2, "a recovered ledger stops warning")
    } finally {
      heartbeat.stop()
    }
  })
})

test("a settle whose ledger read fails is reported as a quota failure, not as a turn failure", () => {
  const counters = new Map<string, number>()
  let hook: HeartbeatSettle | undefined
  let readBroken = false
  const h = harness({
    start: (_text, settled) => {
      hook = settled
    },
    readCounter: (date) => {
      if (readBroken) throw new Error("database is locked")
      return counters.get(date) ?? 0
    },
    writeCounter: (date, count) => {
      counters.set(date, count)
    },
  })
  withCapture((captured) => {
    const heartbeat = createHeartbeat(h.deps, { tickMs: 0 })
    try {
      assert.equal(heartbeat.tick(), true)
      assert.equal(counters.get(TODAY), undefined)

      readBroken = true
      assert.doesNotThrow(() => hook?.(true), "a broken ledger read must not break the turn that landed")
      const warnings = quoted(captured)
      assert.equal(warnings.length, 1, JSON.stringify(captured.lines))
      assert.match(warnings[0] as string, /^ctrl: heartbeat quota not counted: database is locked /)
      assert.ok((warnings[0] as string).includes(TODAY), warnings[0] as string)
      assert.equal(counters.get(TODAY), undefined)

      readBroken = false
      hook?.(true)
      assert.equal(counters.get(TODAY), undefined, "the beat was already accounted as unscorable")
      assert.equal(quoted(captured).length, 1, "a repeated settle is silent")
    } finally {
      heartbeat.stop()
    }
  })
})

test("a start that throws still settles the beat it was handed, and never over counts", () => {
  const h = harness()
  let hook: HeartbeatSettle | undefined
  h.deps.start = (_text, settled) => {
    hook = settled
    throw new Error("a turn is already running for this agent")
  }
  withCapture((captured) => {
    const heartbeat = createHeartbeat(h.deps, { tickMs: 0 })
    try {
      assert.equal(heartbeat.tick(), false, "a refused start reports no beat")
      assert.equal(h.counters.get(TODAY), undefined, "a refused start spends nothing")
      assert.equal(quoted(captured).length, 0, "a refused start is not a quota failure")
      assert.equal(
        captured.lines.some((line) => line.includes("heartbeat turn did not start: a turn is already running")),
        true,
        JSON.stringify(captured.lines),
      )

      hook?.(true)
      assert.equal(h.counters.get(TODAY), 1, "a beat that did run is still counted, and counted once")
      hook?.(true)
      assert.equal(h.counters.get(TODAY), 1, "the settle hook stays idempotent after a refused start")
    } finally {
      heartbeat.stop()
    }
  })
})

test("the landed path still counts once and the failed path still spends nothing", () => {
  const counters = new Map<string, number>()
  const hooks: HeartbeatSettle[] = []
  const h = harness({
    start: (_text, settled) => {
      if (settled !== undefined) hooks.push(settled)
    },
    readCounter: (date) => counters.get(date) ?? 0,
    writeCounter: (date, count) => {
      counters.set(date, count)
    },
  })
  withCapture((captured) => {
    const heartbeat = createHeartbeat(h.deps, { tickMs: 0, maxPerDay: 4 })
    try {
      assert.equal(heartbeat.tick(), true)
      assert.equal(hooks.length, 1)
      assert.equal(counters.get(TODAY), undefined, "the quota is not spent up front")

      hooks[0]?.(false)
      assert.equal(counters.get(TODAY), undefined, "a failed turn spends nothing")
      assert.equal(quoted(captured).length, 0, "a failed turn is not a quota failure")

      hooks[0]?.(true)
      assert.equal(counters.get(TODAY), 1, "a landed turn spends exactly one")
      hooks[0]?.(true)
      assert.equal(counters.get(TODAY), 1, "a settle that fires twice still counts once")
      assert.equal(quoted(captured).length, 0, "a healthy ledger is quiet")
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
      assert.equal(h.starts.length, 2)
      assert.ok(quoted(captured).length > 0, "the broken ledger is still reported")
    } finally {
      heartbeat.stop()
    }
  })
})
