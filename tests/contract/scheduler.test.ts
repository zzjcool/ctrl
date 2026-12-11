import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse, SessionEvent } from "../../src/engine/durable.ts"
import { memoryDbPath, openMemoryDb, readMeta } from "../../src/memory/db.ts"
import { heartbeatCounterKey, heartbeatDate } from "../../src/server/heartbeat.ts"
import { SCHEDULER_PREFIX, SCHEDULER_PUMP_PREFIX, schedulerAttemptKey, schedulerDay } from "../../src/server/scheduler.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { rmTree } from "../support/scratch.ts"

interface ScriptedLlm {
  client: LlmClient
  calls: LlmCompleteRequest[]
}

function scriptedLlm(replies: string[]): ScriptedLlm {
  const queue = [...replies]
  const calls: LlmCompleteRequest[] = []
  return {
    calls,
    client: {
      model: "fake-model",
      async complete(request: LlmCompleteRequest): Promise<LlmResponse> {
        calls.push(request)
        return {
          text: queue.shift() ?? "nothing to add",
          toolCalls: [],
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          finishReason: "stop",
        }
      },
    },
  }
}

const scratch: string[] = []

const COOLDOWN_MINUTE_MS = 60_000

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

interface Fixture {
  running: RunningServer
  llm: ScriptedLlm
}

async function startCtrl(
  llm: ScriptedLlm,
  scheduler: { debounceMs?: number; cooldownMs?: number } = {},
): Promise<Fixture> {
  const root = await scratchDir("ctrl-scheduler-root-")
  const workspace = await scratchDir("ctrl-scheduler-work-")
  const running = await startServer({
    root,
    agent: `scheduler-${Math.random().toString(36).slice(2, 8)}`,
    workspace,
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    dream: false,
    heartbeatIdleMinutes: 0.001,
    heartbeatMaxPerDay: 1,
    scheduler: { debounceMs: 10, cooldownMs: 500, ...scheduler },
    piBin: path.join(root, "pi-not-installed"),
    createLlm: () => llm.client,
  })
  return { running, llm }
}

interface Stream {
  events: SessionEvent[]
  total: number
  since: number
  turn: { running: boolean }
}

async function api(fixture: Fixture, method: string, requestPath: string, body?: unknown): Promise<{ status: number; json: any }> {
  const response = await fetch(`${fixture.running.url}${requestPath}`, {
    method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  })
  const text = await response.text()
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: response.status, json }
}

async function events(fixture: Fixture): Promise<Stream> {
  const reply = await api(fixture, "GET", "/api/agent/events?since=0")
  assert.equal(reply.status, 200, JSON.stringify(reply.json))
  return reply.json as Stream
}

function userMessages(snapshot: Stream): string[] {
  return snapshot.events
    .filter((event): event is Extract<SessionEvent, { type: "user_message" }> => event.type === "user_message")
    .map((event) => event.data.text)
}

async function waitFor(
  read: () => Promise<Stream>,
  done: (snapshot: Stream) => boolean,
  label: string,
  timeoutMs = 10_000,
): Promise<Stream> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const snapshot = await read()
    if (done(snapshot)) return snapshot
    if (Date.now() > deadline) throw new Error(`${label} (last: ${JSON.stringify(snapshot.events.slice(-3))})`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

async function waitUntil(done: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (done()) return
    if (Date.now() > deadline) throw new Error(label)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function metaIn(agentHome: string, key: string): string | undefined {
  const db = openMemoryDb(memoryDbPath(agentHome))
  try {
    return readMeta(db, key)
  } finally {
    db.close()
  }
}

test("a ready focus item becomes one pump wake turn, and the heartbeat keeps its budget", async () => {
  const llm = scriptedLlm(["先把这一条推完", "不该有第二个回合"])
  const fixture = await startCtrl(llm, { cooldownMs: COOLDOWN_MINUTE_MS })
  try {
    const created = await api(fixture, "POST", "/api/focus", {
      text: "把 scheduler 接上",
      title: "把 scheduler 接上",
      accept: "回合真的发出来了",
    })
    assert.equal(created.status, 200, JSON.stringify(created.json))
    const focusId = created.json.item.id as string

    const settled = await waitFor(
      () => events(fixture),
      (snapshot) =>
        !snapshot.turn.running && userMessages(snapshot).some((text) => text.startsWith(SCHEDULER_PUMP_PREFIX)),
      "no scheduler turn reached /api/agent/events",
    )
    const text = userMessages(settled).find((candidate) => candidate.startsWith(SCHEDULER_PUMP_PREFIX)) as string
    assert.ok(text.startsWith(`${SCHEDULER_PUMP_PREFIX}空闲 worker 槽位 3/3，worker 起不来`), text)
    assert.match(text, /要做什么：回合真的发出来了/u)
    assert.match(text, /背景（[^\n]*）：\n把 scheduler 接上/u)
    assert.equal(text.includes("做完能解锁"), false, "nothing depends on it yet")

    const stats = fixture.running.ctx.scheduler?.stats()
    assert.equal(stats?.dispatched, 1)
    assert.equal(typeof stats?.lastDispatchAt, "number")
    assert.ok((stats?.notified ?? 0) >= 1)
    assert.equal(llm.calls.length, 1)

    const pump = fixture.running.ctx.scheduler?.activity().pump
    assert.equal(pump?.workersStarted, 0, "the pump tried a worker before it fell back to the wake")
    assert.equal(
      pump?.wakeFallbacks["dispatch-failed"],
      1,
      "a missing worker binary is why this focus went to the agent instead of a worker",
    )

    const today = schedulerDay(Date.now())
    assert.equal(metaIn(fixture.running.ctx.agentHome, schedulerAttemptKey(focusId, today)), "1")

    const scheduler = fixture.running.ctx.scheduler
    const skippedBefore = scheduler?.activity().skipped.cooldown ?? 0
    await api(fixture, "POST", "/api/focus", { text: "第二条也在等", title: "第二条也在等", accept: "冷却期过了才轮到它" })
    await waitUntil(
      () => (scheduler?.activity().skipped.cooldown ?? 0) > skippedBefore,
      "the scheduler never consulted the cooldown for the second focus item",
    )
    assert.equal(llm.calls.length, 1, "the cooldown swallowed the second event")
    assert.equal(fixture.running.ctx.scheduler?.stats().dispatched, 1)
    assert.equal(fixture.running.ctx.scheduler?.activity().pump.workersStarted, 0)

    const date = heartbeatDate(Date.now())
    assert.equal(metaIn(fixture.running.ctx.agentHome, heartbeatCounterKey(date)), undefined)
    assert.equal(
      fixture.running.ctx.heartbeat.tick(),
      false,
      "the scheduler just reached a focus, so the safety net stays shut",
    )
    assert.equal(metaIn(fixture.running.ctx.agentHome, heartbeatCounterKey(date)), undefined)
    assert.equal(llm.calls.length, 1)
  } finally {
    if (fixture.running.server.listening) await fixture.running.close()
  }
})

test("an idle scheduler writes its waiting line and starts nothing", async () => {
  const llm = scriptedLlm(["不参与"])
  const fixture = await startCtrl(llm, { cooldownMs: 0 })
  const captured: string[] = []
  const original = process.stderr.write
  process.stderr.write = ((chunk: unknown) => {
    captured.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  try {
    const blocked = await api(fixture, "POST", "/api/focus", {
      text: "等用户拍板",
      title: "等用户拍板",
      state: "blocked",
      why: "等用户拍板",
      blocked_by: [{ kind: "user", note: "等用户拍板" }],
    })
    assert.equal(blocked.status, 200, JSON.stringify(blocked.json))

    const deadline = Date.now() + 5_000
    while (!captured.some((line) => line.includes("scheduler idle —")) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    const idle = captured.find((line) => line.includes("scheduler idle —"))
    assert.ok(idle !== undefined, JSON.stringify(captured))
    assert.ok(idle.startsWith("ctrl: scheduler idle — 0 ready (0 dispatchable today), 1 waiting"), idle)
    assert.ok(idle.includes("(top: user × 1)"), idle)
    assert.equal(llm.calls.length, 0, "an idle scheduler never starts a turn")
  } finally {
    process.stderr.write = original
    const snapshot = await events(fixture)
    assert.equal(
      userMessages(snapshot).some(
        (text) => text.startsWith(SCHEDULER_PREFIX) || text.startsWith(SCHEDULER_PUMP_PREFIX),
      ),
      false,
    )
    if (fixture.running.server.listening) await fixture.running.close()
  }
})

after(async () => {
  for (const dir of scratch) await rmTree(dir)
})
