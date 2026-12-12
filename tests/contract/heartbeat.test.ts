import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse, SessionEvent } from "../../src/engine/durable.ts"
import { memoryDbPath, openMemoryDb, readMeta } from "../../src/memory/db.ts"
import { heartbeatCounterKey, heartbeatDate } from "../../src/server/heartbeat.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { rmTree } from "../support/scratch.ts"

const HEARTBEAT_MARK = "[ctrl] heartbeat"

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
          text: queue.shift() ?? "(nothing to do)",
          toolCalls: [],
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          finishReason: "stop",
        }
      },
    },
  }
}

interface Fixture {
  running: RunningServer
  llm: ScriptedLlm
  root: string
  workspace: string
}

const scratch: string[] = []

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

async function startCtrl(root: string, workspace: string, llm: ScriptedLlm): Promise<Fixture> {
  const running = await startServer({
    root,
    agent: "heartbeat",
    workspace,
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    dream: false,
    heartbeatIdleMinutes: 0.001,
    heartbeatMaxPerDay: 1,
    piBin: path.join(root, "pi-not-installed"),
    scheduler: { enabled: false },
    createLlm: () => llm.client,
  })
  return { running, llm, root, workspace }
}

interface Stream {
  events: SessionEvent[]
  total: number
  since: number
  turn: { running: boolean }
}

type FocusNoticeEvent = Extract<SessionEvent, { type: "focus_notice" }>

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

function focusNotices(snapshot: Stream): FocusNoticeEvent[] {
  return snapshot.events.filter((event): event is FocusNoticeEvent => event.type === "focus_notice")
}

function heartbeatTurns(snapshot: Stream): string[] {
  return userMessages(snapshot).filter((text) => text.startsWith(HEARTBEAT_MARK))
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

function counterIn(agentHome: string, date: string): string | undefined {
  const db = openMemoryDb(memoryDbPath(agentHome))
  try {
    return readMeta(db, heartbeatCounterKey(date))
  } finally {
    db.close()
  }
}

async function seedFocus(fixture: Fixture, text: string): Promise<void> {
  const reply = await api(fixture, "POST", "/api/focus", { text, title: text, accept: `${text} 做完的标准` })
  assert.equal(reply.status, 200, JSON.stringify(reply.json))
  assert.equal(reply.json?.item?.accept, `${text} 做完的标准`)
}

function focusIdOf(fixture: Fixture, text: string): string {
  const db = openMemoryDb(memoryDbPath(fixture.running.ctx.agentHome))
  try {
    const row = db.prepare("SELECT id FROM focus WHERE text = ?").get(text) as { id?: string } | undefined
    assert.equal(typeof row?.id, "string", `seeded focus ${text} is in the table`)
    return row?.id as string
  } finally {
    db.close()
  }
}

function ageFocus(fixture: Fixture, text: string, days: number): void {
  const db = openMemoryDb(memoryDbPath(fixture.running.ctx.agentHome))
  try {
    db.prepare("UPDATE focus SET updated_at = ? WHERE id = ?").run(
      new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString(),
      focusIdOf(fixture, text),
    )
  } finally {
    db.close()
  }
}

async function settleBoot(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 250))
}

test("an idle heartbeat lands as a focus notice instead of a [ctrl] heartbeat turn, once a day", async () => {
  const root = await scratchDir("ctrl-heartbeat-root-")
  const workspace = await scratchDir("ctrl-heartbeat-work-")
  const llm = scriptedLlm(["nothing here is worth pushing today"])
  const fixture = await startCtrl(root, workspace, llm)
  try {
    await seedFocus(fixture, "contract heartbeat focus")
    const focusId = focusIdOf(fixture, "contract heartbeat focus")
    ageFocus(fixture, "contract heartbeat focus", 4)
    await settleBoot()

    assert.equal(fixture.running.ctx.heartbeat.tick(), true, "the idle clock and the stale focus should let one heartbeat through")

    const settled = await waitFor(
      () => events(fixture),
      (snapshot) => focusNotices(snapshot).length > 0,
      "no heartbeat focus notice reached /api/agent/events",
    )
    const notices = focusNotices(settled)
    assert.equal(notices.length, 1)
    assert.equal(notices[0]?.data.focusId, focusId, "the notice points back at the stale focus")
    assert.equal(notices[0]?.data.kind, "blocked_user")
    assert.match(notices[0]?.data.title ?? "", /contract heartbeat focus/)
    assert.match(notices[0]?.data.summary ?? "", /idle/)
    assert.deepEqual(heartbeatTurns(settled), [], "the heartbeat no longer opens a main-conversation turn")
    assert.equal(llm.calls.length, 0, "a heartbeat notice costs no model call")

    const date = heartbeatDate(Date.now())
    assert.equal(counterIn(fixture.running.ctx.agentHome, date), "1")
    assert.equal(fixture.running.ctx.heartbeat.tick(), false, "a beat the day already spent is not spent twice")
    assert.equal(counterIn(fixture.running.ctx.agentHome, date), "1", "the refused tick leaves the counter alone")

    await fixture.running.close()

    const again = await startCtrl(root, workspace, scriptedLlm(["nothing to do"]))
    try {
      await settleBoot()
      assert.equal(again.running.ctx.heartbeat.tick(), false, "the day's counter survived the restart")
      assert.equal(counterIn(again.running.ctx.agentHome, date), "1")
      assert.equal(focusNotices(await events(again)).length, 1, "the restart re-delivers nothing the day already saw")
    } finally {
      await again.running.close()
    }
  } finally {
    if (fixture.running.server.listening) await fixture.running.close()
  }
})

test("a spent beat is not repeated and never starts a turn", async () => {
  const root = await scratchDir("ctrl-heartbeat-root-")
  const workspace = await scratchDir("ctrl-heartbeat-work-")
  const llm = scriptedLlm(["thinking", "done"])
  const fixture = await startCtrl(root, workspace, llm)
  try {
    await seedFocus(fixture, "another contract focus")
    ageFocus(fixture, "another contract focus", 5)
    await settleBoot()

    assert.equal(fixture.running.ctx.heartbeat.tick(), true)
    assert.equal(fixture.running.ctx.heartbeat.tick(), false)
    const settled = await waitFor(
      () => events(fixture),
      (snapshot) => focusNotices(snapshot).length > 0,
      "the heartbeat notice never reached the event stream",
    )
    assert.equal(focusNotices(settled).length, 1)
    assert.deepEqual(heartbeatTurns(settled), [])
    assert.equal(llm.calls.length, 0)
    assert.notEqual(fixture.running.ctx.heartbeat.status().lastSkipReason, null, "the refused tick names a gate")
    assert.equal(
      counterIn(fixture.running.ctx.agentHome, heartbeatDate(Date.now())),
      "1",
      "one beat, one count, however many ticks follow",
    )
  } finally {
    await fixture.running.close()
  }
})

test("every stale focus becomes one blocked_user notice, oldest first, and the fresh row stays quiet", async () => {
  const root = await scratchDir("ctrl-heartbeat-root-")
  const workspace = await scratchDir("ctrl-heartbeat-work-")
  const fixture = await startCtrl(root, workspace, scriptedLlm(["nothing to do"]))
  try {
    await seedFocus(fixture, "陈旧 focus 甲")
    await seedFocus(fixture, "陈旧 focus 乙")
    await seedFocus(fixture, "新鲜 focus")
    const older = focusIdOf(fixture, "陈旧 focus 甲")
    const newer = focusIdOf(fixture, "陈旧 focus 乙")
    const fresh = focusIdOf(fixture, "新鲜 focus")
    ageFocus(fixture, "陈旧 focus 甲", 5)
    ageFocus(fixture, "陈旧 focus 乙", 4)
    await settleBoot()

    assert.equal(fixture.running.ctx.heartbeat.tick(), true)
    const settled = await waitFor(
      () => events(fixture),
      (snapshot) => focusNotices(snapshot).length >= 2,
      "no heartbeat focus notice reached /api/agent/events",
    )
    const notices = focusNotices(settled)
    assert.deepEqual(
      notices.map((notice) => notice.data.focusId),
      [older, newer],
      "one notice per stale row, the older row first",
    )
    assert.deepEqual(
      notices.map((notice) => notice.data.kind),
      ["blocked_user", "blocked_user"],
    )
    assert.match(notices[0]?.data.title ?? "", /陈旧 focus 甲/)
    assert.match(notices[1]?.data.title ?? "", /陈旧 focus 乙/)
    assert.equal(
      notices.some((notice) => notice.data.focusId === fresh),
      false,
      "a row written just now is not stale",
    )
    assert.deepEqual(heartbeatTurns(settled), [], "no stale row opens a turn either")
  } finally {
    await fixture.running.close()
  }
})

after(async () => {
  for (const dir of scratch) await rmTree(dir)
})
