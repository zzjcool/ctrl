import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse, SessionEvent } from "../../src/engine/durable.ts"
import { META_FILENAME, jobsDir } from "../../src/jobs/store.ts"
import { memoryDbPath, openMemoryDb, readMeta } from "../../src/memory/db.ts"
import { upsertFocus } from "../../src/memory/focus.ts"
import { createQuestion, getQuestion } from "../../src/memory/questions.ts"
import { questionNote } from "../../src/kernel/ask/questions.ts"
import { schedulerAttemptKey, schedulerDay } from "../../src/server/scheduler.ts"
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

const BUSY_JOB_ID = "20261201T090000Z-abc123"

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

interface Fixture {
  running: RunningServer
  llm: ScriptedLlm
  workspace: string
}

async function startCtrl(
  llm: ScriptedLlm,
  scheduler: { debounceMs?: number; cooldownMs?: number } = {},
  maxWorkers?: number,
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
    ...(maxWorkers === undefined ? {} : { maxWorkers }),
    scheduler: { debounceMs: 10, cooldownMs: 500, ...scheduler },
    piBin: path.join(root, "pi-not-installed"),
    createLlm: () => llm.client,
  })
  return { running, llm, workspace }
}

function seedRunningJob(agentHome: string, cwd: string): string {
  const dir = path.join(jobsDir(agentHome), BUSY_JOB_ID)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    path.join(dir, META_FILENAME),
    JSON.stringify({
      id: BUSY_JOB_ID,
      task: "只读：慢慢数一遍 src 下的 .ts 文件",
      cwd,
      model: "",
      thinking: "",
      startedAt: new Date().toISOString(),
      pid: process.pid,
    }),
    "utf8",
  )
  return BUSY_JOB_ID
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

async function focusRow(fixture: Fixture, id: string): Promise<Record<string, any>> {
  const reply = await api(fixture, "GET", "/api/focus?all=1&limit=all")
  assert.equal(reply.status, 200, JSON.stringify(reply.json))
  const row = (reply.json.items as Array<Record<string, any>>).find((item) => item.id === id)
  assert.ok(row !== undefined, `focus ${id} is missing from the panel`)
  return row
}

test("a ready focus waits on a busy worker slot instead of waking the agent", async () => {
  const llm = scriptedLlm(["这一段对话不该被叫醒"])
  const fixture = await startCtrl(llm, { cooldownMs: COOLDOWN_MINUTE_MS }, 1)
  const captured: string[] = []
  const original = process.stderr.write
  process.stderr.write = ((chunk: unknown) => {
    captured.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  try {
    const busyJob = seedRunningJob(fixture.running.ctx.agentHome, fixture.workspace)
    const seeded = await api(fixture, "GET", "/api/jobs")
    assert.equal(
      (seeded.json.jobs as Array<Record<string, any>>).filter((job) => job.state === "running").length,
      1,
      "the fixture starts with every worker slot taken",
    )

    const created = await api(fixture, "POST", "/api/focus", {
      text: "把 scheduler 接上",
      title: "把 scheduler 接上",
      accept: "回合真的发出来了",
    })
    assert.equal(created.status, 200, JSON.stringify(created.json))
    const focusId = created.json.item.id as string

    await waitUntil(
      () => captured.some((line) => line.includes("scheduler pump skipped: no-slot")),
      `the scheduler never logged the no-slot wait (${JSON.stringify(captured)})`,
    )
    const skip = captured.find((line) => line.includes("scheduler pump skipped: no-slot")) as string
    assert.match(skip, /scheduler pump skipped: no-slot \(1 ready, 1 pumpable, slot 1\/1\)/u, skip)

    const scheduler = fixture.running.ctx.scheduler
    const pump = scheduler?.activity().pump
    assert.equal(pump?.lastReason, "no-slot")
    assert.equal(pump?.workersStarted, 0, "a busy slot starts no worker")
    assert.equal(pump?.pumped, 0)
    assert.deepEqual(pump?.claimed, [], "nothing was claimed for a worker that never started")
    assert.deepEqual(pump?.wakeFallbacks, {}, "there is no agent turn to fall back to")
    assert.equal(scheduler?.stats().dispatched, 0)

    const today = schedulerDay(Date.now())
    assert.equal(
      metaIn(fixture.running.ctx.agentHome, schedulerAttemptKey(focusId, today)),
      undefined,
      "a slot that is not free spends no attempt",
    )

    const panel = await api(fixture, "GET", "/api/focus")
    assert.equal(panel.status, 200, JSON.stringify(panel.json))
    const row = (panel.json.items as Array<Record<string, any>>).find((item) => item.id === focusId)
    assert.equal(row?.whyNotDispatchable, "no-slot", "the panel names the busy slot as the reason it waits")

    await new Promise((resolve) => setTimeout(resolve, 250))
    assert.equal(llm.calls.length, 0, "a busy worker slot never becomes a turn in the main conversation")

    const snapshot = await events(fixture)
    assert.deepEqual(
      userMessages(snapshot).filter((text) => text.startsWith("[ctrl]")),
      [],
      "a busy slot writes no wake row into the transcript",
    )
    assert.equal(
      JSON.stringify(snapshot.events).includes("槽位空"),
      false,
      "the old empty-slot wake text never reaches the log",
    )

    const jobs = await api(fixture, "GET", "/api/jobs")
    assert.equal(jobs.status, 200, JSON.stringify(jobs.json))
    const listed = (jobs.json.jobs as Array<Record<string, any>>).find((job) => job.id === busyJob)
    assert.equal(listed?.state, "running", "the slot the scheduler saw is the worker that is really running")
  } finally {
    process.stderr.write = original
    if (fixture.running.server.listening) await fixture.running.close()
  }
})

test("an idle scheduler says it has nothing to pump and starts nothing", async () => {
  const llm = scriptedLlm(["不参与"])
  const fixture = await startCtrl(llm, { cooldownMs: 0 })
  const captured: string[] = []
  const original = process.stderr.write
  process.stderr.write = ((chunk: unknown) => {
    captured.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  const idleLines = (): number => captured.filter((line) => line.includes("scheduler pump skipped: no-ready")).length
  try {
    const before = idleLines()
    const blocked = await api(fixture, "POST", "/api/focus", {
      text: "等用户拍板",
      title: "等用户拍板",
      state: "blocked",
      why: "等用户拍板",
      blocked_by: [{ kind: "user", note: "等用户拍板" }],
    })
    assert.equal(blocked.status, 200, JSON.stringify(blocked.json))

    await waitUntil(
      () => idleLines() > before,
      `the scheduler never said it has nothing to pump (${JSON.stringify(captured)})`,
      5_000,
    )
    const idle = captured.filter((line) => line.includes("scheduler pump skipped: no-ready")).at(-1) as string
    assert.match(idle, /scheduler pump skipped: no-ready \(0 ready, 0 pumpable, slot 0\/6\)/u, idle)

    const pump = fixture.running.ctx.scheduler?.activity().pump
    assert.equal(pump?.lastReason, "no-ready")
    assert.equal(pump?.ready, 0)
    assert.equal(pump?.workersStarted, 0)
    assert.equal(fixture.running.ctx.scheduler?.stats().dispatched, 0)
    assert.equal(llm.calls.length, 0, "an idle scheduler never starts a turn")
  } finally {
    process.stderr.write = original
    const snapshot = await events(fixture)
    assert.deepEqual(
      userMessages(snapshot).filter((text) => text.startsWith("[ctrl]")),
      [],
      "an idle scheduler writes nothing into the transcript",
    )
    if (fixture.running.server.listening) await fixture.running.close()
  }
})

test("an amend retires the question holding the item, and the panel stops calling it asking", async () => {
  const llm = scriptedLlm(["不该因为一条过期问句被叫醒"])
  const fixture = await startCtrl(llm, { cooldownMs: COOLDOWN_MINUTE_MS })
  try {
    const agentHome = fixture.running.ctx.agentHome
    const focusId = "foc-incident"
    let questionId = ""
    const seed = openMemoryDb(memoryDbPath(agentHome))
    try {
      const asked = createQuestion(seed, { text: "阶段 1/4 prep 已完成，要不要进阶段 2？", focusId })
      questionId = asked.id
      upsertFocus(seed, {
        id: focusId,
        text: "把 magpie 从 sg2 迁到 sg",
        title: "magpie 迁移",
        state: "blocked",
        why: `等你回答：${questionNote(asked)}`,
        blockedBy: [{ kind: "user", id: asked.id, note: questionNote(asked) }],
      })
    } finally {
      seed.close()
    }

    const blocked = await focusRow(fixture, focusId)
    assert.equal(blocked.state, "blocked")
    assert.equal(blocked.asking, true, "the panel shows the item waiting on the question")
    assert.equal(blocked.ready, false)

    const amended = await api(fixture, "POST", `/api/focus/${focusId}/amend`, {
      text: "授权阶段 2：复用 sg 现有 connector，不新建进程",
    })
    assert.equal(amended.status, 200, JSON.stringify(amended.json))
    assert.deepEqual(amended.json.voidedQuestions, [questionId])
    assert.equal(amended.json.state, "open")

    const released = await focusRow(fixture, focusId)
    assert.equal(released.state, "open")
    assert.equal(released.asking, false, "the old question no longer holds the item")
    assert.equal(released.ready, true)
    assert.deepEqual(released.blockedBy, [])
    assert.ok(
      (released.evidence as string[]).some((line) => line.includes(`作废问句 ${questionId}`)),
      "the withdrawal is visible on the item",
    )

    const after = openMemoryDb(memoryDbPath(agentHome))
    try {
      assert.equal(getQuestion(after, questionId)?.status, "withdrawn")
    } finally {
      after.close()
    }
  } finally {
    if (fixture.running.server.listening) await fixture.running.close()
  }
})

after(async () => {
  for (const dir of scratch) await rmTree(dir)
})
