import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import type { FocusItem } from "../../src/memory/focus.ts"
import {
  IDLE_HEARTBEAT_STATUS,
  PROPOSAL_BLOCKING_MS,
  createHeartbeat,
  healthPayload,
  heartbeatDate,
  readHeartbeatStatus,
  type Heartbeat,
  type HeartbeatAttention,
  type HeartbeatDeps,
  type ProposalSummary,
} from "../../src/server/heartbeat.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { rmTree } from "../support/scratch.ts"

const NOW = Date.parse("2026-05-04T12:00:00.000Z")
const MINUTE = 60_000
const TODAY = heartbeatDate(NOW)

const scratch: string[] = []
const booted: RunningServer[] = []

after(async () => {
  for (const running of booted.splice(0)) await running.close()
  for (const dir of scratch.splice(0)) await rmTree(dir)
})

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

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

const HOUR = 60 * MINUTE

const BLOCKING_PROPOSALS: ProposalSummary[] = [
  { id: "20261119-090000", ageMs: 30 * HOUR, diffstat: "src/a.ts | 2 ++", blocking: 30 * HOUR > PROPOSAL_BLOCKING_MS },
]

const STALE_FOCUS: FocusItem[] = [
  {
    id: "foc-status",
    text: "surface the blocked ledger",
    state: "open",
    updatedAt: new Date(NOW - 4 * 24 * HOUR).toISOString(),
  },
]

interface Harness {
  deps: HeartbeatDeps
  notices: HeartbeatAttention[][]
  counters: Map<string, number>
}

function harness(overrides: Partial<HeartbeatDeps> = {}): Harness {
  const notices: HeartbeatAttention[][] = []
  const counters = new Map<string, number>()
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

function idle(overrides: Partial<HeartbeatDeps> = {}): Harness {
  return harness({ openFocus: () => 0, openProposals: () => [], staleFocus: () => [], ...overrides })
}

test("a ledger that refuses the write leaves the heartbeat blocked with the reason", () => {
  const h = harness({
    writeCounter: () => {
      throw new Error("database is locked")
    },
  })
  const heartbeat = createHeartbeat(h.deps, { tickMs: 0 })
  try {
    assert.deepEqual(heartbeat.status(), IDLE_HEARTBEAT_STATUS, "a heartbeat that never ran carries the idle status")
    withCapture(() => {
      assert.equal(heartbeat.tick(), true, "the beat itself goes out, only the ledger is broken")
      const blocked = heartbeat.status()
      assert.equal(blocked.blocked, true, "an unrecorded beat under a day cap must report the block")
      assert.equal(blocked.lastError, `heartbeat quota write failed: database is locked (${TODAY} needs 1)`)
      assert.equal(typeof blocked.lastTickAt, "string", "the beat that did go out is stamped")
      assert.equal(blocked.lastSettleAt, null, "a beat the ledger never took has no settle stamp")

      assert.equal(heartbeat.tick(), false, "the next tick stays shut")
      assert.equal(h.notices.length, 1, "the blocked heartbeat refuses to spend a second beat")
      assert.equal(heartbeat.status().blocked, true)
    })
  } finally {
    heartbeat.stop()
  }
})

test("a ledger that silently drops the write is reported as a block too", () => {
  const h = harness({ writeCounter: () => {} })
  const heartbeat = createHeartbeat(h.deps, { tickMs: 0 })
  try {
    withCapture(() => {
      assert.equal(heartbeat.tick(), true)
      const blocked = heartbeat.status()
      assert.equal(blocked.blocked, true, "a no-op sink is a dead ledger, not a healthy one")
      assert.equal(blocked.lastError, `heartbeat quota lost: ${TODAY} still reads 0 after writing 1`)
      assert.equal(heartbeat.tick(), false)
      assert.equal(h.notices.length, 1)
    })
  } finally {
    heartbeat.stop()
  }
})

test("one good write clears both the block and the stale reason", () => {
  let broken = true
  const counters = new Map<string, number>()
  const h = harness({
    readCounter: (date) => counters.get(date) ?? 0,
    writeCounter: (date, count) => {
      if (broken) throw new Error("database is locked")
      counters.set(date, count)
    },
  })
  const heartbeat = createHeartbeat(h.deps, { tickMs: 0 })
  try {
    withCapture(() => {
      assert.equal(heartbeat.tick(), true)
      assert.equal(heartbeat.status().blocked, true)
      assert.match(heartbeat.status().lastError ?? "", /^heartbeat quota write failed: database is locked/)

      broken = false
      assert.equal(heartbeat.tick(), true, "the owed beat lands first and only then the next beat goes out")
      const healed = heartbeat.status()
      assert.equal(healed.blocked, false, "one good write must lift the block, not leave it sticky")
      assert.equal(healed.lastError, null, "one good write must clear the stale reason")
      assert.equal(typeof healed.lastSettleAt, "string", "the recovered settle is stamped")
      assert.equal(counters.get(TODAY), 2)
    })
  } finally {
    heartbeat.stop()
  }
})

test("a landed beat stamps both the tick and the settle, and stays unblocked", () => {
  const h = harness()
  const heartbeat = createHeartbeat(h.deps, { tickMs: 0 })
  try {
    withCapture((captured) => {
      assert.equal(heartbeat.tick(), true)
      const status = heartbeat.status()
      assert.equal(status.blocked, false)
      assert.equal(status.lastError, null)
      assert.ok(Number.isFinite(Date.parse(status.lastTickAt ?? "")), "the landing tick is stamped")
      assert.ok(Number.isFinite(Date.parse(status.lastSettleAt ?? "")), "the landing settle is stamped")
      assert.equal(h.counters.get(TODAY), 1, "the landed path still counts exactly one beat")
      assert.deepEqual(
        captured.lines.filter((line) => line.includes("heartbeat quota")),
        [],
        "a healthy ledger never warns",
      )
    })
  } finally {
    heartbeat.stop()
  }
})

test("a broken ledger with no day cap reports the fault without claiming a block", () => {
  const h = harness({ writeCounter: () => {} })
  const heartbeat = createHeartbeat(h.deps, { tickMs: 0, maxPerDay: 0 })
  try {
    withCapture(() => {
      assert.equal(heartbeat.tick(), true)
      assert.equal(heartbeat.status().blocked, false, "no day cap, no block: the quota cannot stop the beat")
      assert.match(heartbeat.status().lastError ?? "", /^heartbeat quota lost: /)
      assert.equal(heartbeat.tick(), true, "the uncapped day keeps beating")
      assert.equal(h.notices.length, 2)
    })
  } finally {
    heartbeat.stop()
  }
})

test("a missing or throwing heartbeat reads as a status instead of a crash", () => {
  assert.deepEqual(readHeartbeatStatus(undefined), IDLE_HEARTBEAT_STATUS)
  const throwing = {
    status: () => {
      throw new Error("boom")
    },
  } as unknown as Heartbeat
  const failed = readHeartbeatStatus(throwing)
  assert.equal(failed.blocked, false)
  assert.equal(failed.lastError, "boom")
  const sparse = { status: () => ({}) } as unknown as Heartbeat
  assert.deepEqual(readHeartbeatStatus(sparse), IDLE_HEARTBEAT_STATUS, "a sparse status reads as idle, never as blocked")
})

test("the known-good health body is byte for byte untouched unless the heartbeat is blocked", () => {
  assert.equal(JSON.stringify(healthPayload("scout", IDLE_HEARTBEAT_STATUS)), '{"status":"ok","agent":"scout"}')
  assert.equal(
    JSON.stringify(healthPayload("scout", { ...IDLE_HEARTBEAT_STATUS, lastError: "heartbeat quota lost: x" })),
    '{"status":"ok","agent":"scout"}',
    "a reason without a block is not worth a health line",
  )
  assert.deepEqual(healthPayload("scout", { ...IDLE_HEARTBEAT_STATUS, blocked: true, lastError: "x" }), {
    status: "ok",
    agent: "scout",
    heartbeat: "blocked",
  })
})

function fakeClient(): LlmClient {
  return {
    model: "fake-model",
    async complete(request: LlmCompleteRequest): Promise<LlmResponse> {
      void request
      return {
        text: "nothing here is worth pushing right now",
        toolCalls: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: "stop",
      }
    },
  }
}

async function boot(agent: string): Promise<RunningServer> {
  const running = await startServer({
    root: await scratchDir("ctrl-heartbeat-status-root-"),
    agent,
    workspace: await scratchDir("ctrl-heartbeat-status-work-"),
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    dream: false,
    heartbeatIdleMinutes: 0,
    scheduler: { enabled: false },
    createLlm: () => fakeClient(),
  })
  booted.push(running)
  return running
}

async function getText(url: string): Promise<string> {
  const response = await fetch(url)
  assert.equal(response.status, 200)
  return await response.text()
}

async function getJson<T>(url: string): Promise<T> {
  return JSON.parse(await getText(url)) as T
}

test("/api/agent reports the heartbeat block and /api/health only speaks when it is blocked", async () => {
  const agent = `heartbeat-status-${Math.random().toString(36).slice(2, 8)}`
  const running = await boot(agent)
  try {
    const idle = await getJson<{ heartbeat: unknown }>(`${running.url}/api/agent`)
    assert.deepEqual(idle.heartbeat, IDLE_HEARTBEAT_STATUS, "a quiet heartbeat is a readable status block, not a missing key")
    assert.equal(
      await getText(`${running.url}/api/health`),
      JSON.stringify({ status: "ok", agent }),
      "the known-good health body must not change while the heartbeat is healthy",
    )

    const broken = createHeartbeat(
      harness({
        writeCounter: () => {
          throw new Error("database is locked")
        },
      }).deps,
      { tickMs: 0 },
    )
    try {
      withCapture(() => {
        assert.equal(broken.tick(), true)
      })
      const original = running.ctx.heartbeat
      running.ctx.heartbeat = broken
      try {
        const blocked = await getJson<{ heartbeat: { blocked: boolean; lastError: unknown; lastTickAt: unknown } }>(
          `${running.url}/api/agent`,
        )
        assert.equal(blocked.heartbeat.blocked, true, "a blocked heartbeat must be readable from /api/agent")
        assert.match(String(blocked.heartbeat.lastError), /^heartbeat quota write failed: database is locked/)
        assert.equal(typeof blocked.heartbeat.lastTickAt, "string")
        assert.equal(
          await getText(`${running.url}/api/health`),
          JSON.stringify({ status: "ok", agent, heartbeat: "blocked" }),
        )
      } finally {
        running.ctx.heartbeat = original
      }
      assert.equal(
        await getText(`${running.url}/api/health`),
        JSON.stringify({ status: "ok", agent }),
        "restoring a healthy heartbeat restores the known-good health body",
      )
    } finally {
      broken.stop()
    }
  } finally {
    await running.close()
  }
})

test("/api/agent carries the check clock, the dispatch clock and the skip reason", async () => {
  const agent = `heartbeat-shape-${Math.random().toString(36).slice(2, 8)}`
  const running = await boot(agent)
  const quiet = createHeartbeat(idle().deps, { tickMs: 0 })
  const original = running.ctx.heartbeat
  try {
    assert.equal(quiet.tick(), false)
    running.ctx.heartbeat = quiet
    const detail = await getJson<{ heartbeat: Record<string, unknown> }>(`${running.url}/api/agent`)
    assert.deepEqual(Object.keys(detail.heartbeat).sort(), [
      "blocked",
      "lastCheckAt",
      "lastDispatchAt",
      "lastError",
      "lastSettleAt",
      "lastSkipReason",
      "lastTickAt",
    ])
    assert.equal(typeof detail.heartbeat.lastCheckAt, "string", "a check that dispatched nothing is still on the wire")
    assert.equal(detail.heartbeat.lastDispatchAt, null, "no beat means no dispatch stamp")
    assert.equal(detail.heartbeat.lastTickAt, null, "the legacy alias never invents a dispatch")
    assert.equal(detail.heartbeat.lastSkipReason, "no-work", "the wire names why the beat stayed quiet")
  } finally {
    running.ctx.heartbeat = original
    quiet.stop()
    await running.close()
  }
})
