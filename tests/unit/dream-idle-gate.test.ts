import assert from "node:assert/strict"
import { test } from "node:test"
import { DreamController, type DreamResult } from "../../src/memory/dream.ts"

const MINUTE = 60_000
const NOW = Date.parse("2026-12-07T09:00:00.000Z")

function settled(): DreamResult {
  return {
    id: "dream-test",
    startedAt: "2026-12-07T09:00:00.000Z",
    endedAt: "2026-12-07T09:00:01.000Z",
    fromSeq: 0,
    toSeq: 0,
    added: 0,
    merged: 0,
    superseded: 0,
    profileRewritten: false,
    batchEvents: 0,
    lessons: 0,
  }
}

interface Rig {
  controller: DreamController
  runs: () => number
  warns: string[]
}

function rig(opts: { gapMs: number; lastDream: string | undefined; idleMs?: number }): Rig {
  const warns: string[] = []
  let runs = 0
  const controller = new DreamController({
    run: async () => {
      runs += 1
      return settled()
    },
    hasWork: () => true,
    busy: () => false,
    lastActivity: () => NOW - opts.gapMs,
    now: () => NOW,
    idleMs: opts.idleMs ?? 10 * MINUTE,
    lastDreamAt: () => opts.lastDream,
    warn: (message) => warns.push(message),
  })
  return { controller, runs: () => runs, warns }
}

test("an agent that never goes ten minutes quiet still dreams once the last run is four hours old", async () => {
  const r = rig({ gapMs: 9 * MINUTE, lastDream: new Date(NOW - 4 * 60 * MINUTE).toISOString() })
  assert.equal(r.controller.tick(), true, "a four hour old dream outranks a nine minute old event")
  await r.controller.settle()
  assert.equal(r.runs(), 1)
  assert.equal(
    r.warns.some((message) => message.includes("idle window")),
    true,
    `the stale fallback says why it ran: ${JSON.stringify(r.warns)}`,
  )
})

test("the fallback does not rerun a dream that already happened ten minutes ago", async () => {
  const r = rig({ gapMs: 9 * MINUTE, lastDream: new Date(NOW - 10 * MINUTE).toISOString() })
  assert.equal(r.controller.tick(), false, "a nine minute gap is still an active stretch")
  assert.equal(r.runs(), 0)
})

test("a user who asked for a two hour idle window is not overruled at three and a half hours", async () => {
  const r = rig({
    gapMs: 9 * MINUTE,
    lastDream: new Date(NOW - 210 * MINUTE).toISOString(),
    idleMs: 120 * MINUTE,
  })
  assert.equal(r.controller.tick(), false, "the fallback never undercuts the configured idle window")
})

test("zero idle minutes keeps the automatic dream off even when the last run is a month old", async () => {
  const r = rig({ gapMs: 9 * MINUTE, lastDream: new Date(NOW - 30 * 24 * 60 * MINUTE).toISOString(), idleMs: 0 })
  assert.equal(r.controller.tick(), false, "the off switch wins over the fallback")
})
