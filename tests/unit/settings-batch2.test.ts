import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, test } from "node:test"
import { DEFAULT_LLM_MODEL, DEFAULT_TURN_MODEL } from "../../src/engine/llm.ts"
import { openMemoryDb, readMeta } from "../../src/memory/db.ts"
import { upsertFocusStrict } from "../../src/memory/focus.ts"
import { DEFAULT_DREAM_REASONING_EFFORT, DreamController, resolveDreamReasoningEffort, runDream } from "../../src/memory/dream.ts"
import type { DreamLlm, DreamResult } from "../../src/memory/dream.ts"
import type { LogEvent } from "../../src/memory/events.ts"
import { createHeartbeat } from "../../src/server/heartbeat.ts"
import type { HeartbeatDeps } from "../../src/server/heartbeat.ts"
import { createScheduler, schedulerBudgetState } from "../../src/server/scheduler.ts"
import type { BlockedRef, FocusItem, ResolvedRef, SchedulerDeps } from "../../src/server/scheduler.ts"
import { createSettingLlmFactory } from "../../src/server/llm-factory.ts"
import { handleApiRequest } from "../../src/server/routes.ts"
import type { AppContext } from "../../src/server/routes.ts"
import {
  SettingsError,
  clearSettingsCache,
  getIntSetting,
  getSetting,
  loadSettings,
  setSettings,
  settingDbKey,
} from "../../src/settings/settings.ts"

const NOW = Date.parse("2026-11-23T10:00:00.000Z")
const MINUTE = 60_000

const homes: string[] = []

after(async () => {
  for (const home of homes) await rm(home, { recursive: true, force: true })
})

function scratchDb(): DatabaseSync {
  clearSettingsCache()
  return openMemoryDb(":memory:")
}

function storedRows(db: DatabaseSync): Array<[unknown, unknown]> {
  const rows = db.prepare("SELECT key, value FROM meta WHERE substr(key, 1, 8) = 'setting.'").all() as Array<
    Record<string, unknown>
  >
  return rows.map((row) => [row.key, row.value])
}

function rejected(status: number): (error: unknown) => boolean {
  return (error: unknown) => error instanceof SettingsError && error.status === status
}

function fakeRequest(method: string, url: string, body?: unknown): IncomingMessage {
  const text = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body)
  const chunks = text === "" ? [] : [Buffer.from(text, "utf8")]
  return {
    method,
    url,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  } as unknown as IncomingMessage
}

interface Reply {
  status: number
  json: Record<string, unknown>
}

async function callSettings(db: DatabaseSync | undefined, method: string, body?: unknown): Promise<Reply> {
  let status = 0
  let payload = ""
  const raw = {
    writableEnded: false,
    writeHead(code: number) {
      status = code
      return raw
    },
    end(chunk?: string) {
      payload = typeof chunk === "string" ? chunk : ""
      raw.writableEnded = true
      return raw
    },
  }
  const ctx = { memory: { handle: () => db } } as unknown as AppContext
  await handleApiRequest(fakeRequest(method, "/api/settings", body), raw as unknown as ServerResponse, ctx)
  return { status, json: payload === "" ? {} : (JSON.parse(payload) as Record<string, unknown>) }
}

function settingsByKey(reply: Reply): Map<string, Record<string, unknown>> {
  const settings = reply.json.settings as Array<Record<string, unknown>>
  return new Map(settings.map((entry) => [String(entry.key), entry]))
}

interface Recorder {
  bodies: Record<string, unknown>[]
  fetch: typeof fetch
}

function recorder(): Recorder {
  const bodies: Record<string, unknown>[] = []
  const fetchImpl: typeof fetch = async (_input, init) => {
    bodies.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>)
    const body = {
      choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })
  }
  return { bodies, fetch: fetchImpl }
}

function turnFactory(recorded: Recorder): ReturnType<typeof createSettingLlmFactory> {
  return createSettingLlmFactory({
    baseModel: DEFAULT_TURN_MODEL,
    baseEffort: "max",
    env: {},
    maxTokens: 64,
    agent: "scout",
    clientOptions: { baseUrl: "http://fake.local/v1", apiKey: "test-key", fetch: recorded.fetch },
  })
}

test("turnEffort is read per call, so the next completion uses the new value", async () => {
  const db = scratchDb()
  const recorded = recorder()
  try {
    const factory = turnFactory(recorded)
    const client = factory(DEFAULT_TURN_MODEL, "turn")
    await client.complete({ messages: [{ role: "user", content: "one" }] })
    assert.equal(recorded.bodies[0]?.reasoning_effort, "max")

    setSettings(db, { turnEffort: "low" })
    assert.equal(factory(DEFAULT_TURN_MODEL, "turn"), client, "the client must be reused so the test proves a per-call read")
    await client.complete({ messages: [{ role: "user", content: "two" }] })
    assert.equal(recorded.bodies[1]?.reasoning_effort, "low")

    setSettings(db, { turnEffort: "off" })
    await client.complete({ messages: [{ role: "user", content: "three" }] })
    assert.equal(recorded.bodies[2]?.reasoning_effort, "off")
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("turnModel rebuilds the cached client and the next call carries the new model", async () => {
  const db = scratchDb()
  const recorded = recorder()
  try {
    const factory = turnFactory(recorded)
    const first = factory(DEFAULT_TURN_MODEL, "turn")
    assert.equal(first.model, DEFAULT_TURN_MODEL)
    await first.complete({ messages: [{ role: "user", content: "one" }] })
    assert.equal(recorded.bodies[0]?.model, DEFAULT_TURN_MODEL)

    setSettings(db, { turnModel: DEFAULT_LLM_MODEL })
    const second = factory(DEFAULT_TURN_MODEL, "turn")
    assert.notEqual(second, first, "a new model must not reuse the old client")
    assert.equal(second.model, DEFAULT_LLM_MODEL)
    await second.complete({ messages: [{ role: "user", content: "two" }] })
    assert.equal(recorded.bodies[1]?.model, DEFAULT_LLM_MODEL)
    assert.equal(factory(DEFAULT_TURN_MODEL, "turn"), second, "the same model keeps one client")
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("turnModel inherit falls back to the model the caller asked for", async () => {
  const db = scratchDb()
  const recorded = recorder()
  try {
    const factory = turnFactory(recorded)
    setSettings(db, { turnModel: "inherit" })
    assert.equal(getSetting("turnModel"), "inherit")
    const client = factory("workbuddy/agent-chosen", "turn")
    assert.equal(client.model, "workbuddy/agent-chosen")
    await client.complete({ messages: [{ role: "user", content: "hi" }] })
    assert.equal(recorded.bodies[0]?.model, "workbuddy/agent-chosen")
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("a model outside the whitelist is rejected with 400 and never stored", async () => {
  const db = scratchDb()
  try {
    for (const key of ["turnModel", "dreamModel", "schedulerModel"]) {
      assert.throws(() => setSettings(db, { [key]: "gpt-9-turbo" }), rejected(400), `${key} must reject an unknown model`)
      assert.throws(() => setSettings(db, { [key]: "" }), rejected(400), `${key} must reject an empty model`)
      assert.throws(() => setSettings(db, { [key]: "inherit " }), rejected(400), `${key} must reject a padded model`)
    }
    assert.deepEqual(storedRows(db), [])

    const reply = await callSettings(db, "POST", { values: { turnModel: "gpt-9-turbo" } })
    assert.equal(reply.status, 400)
    assert.equal(typeof reply.json.error, "string")
    assert.deepEqual(storedRows(db), [])

    setSettings(db, { turnModel: DEFAULT_LLM_MODEL })
    assert.deepEqual(storedRows(db), [["setting.turnModel", DEFAULT_LLM_MODEL]])
  } finally {
    db.close()
    clearSettingsCache()
  }
})

async function dreamHome(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-settings-batch2-"))
  homes.push(root)
  const home = path.join(root, "agents", "scout")
  await mkdir(home, { recursive: true })
  await writeFile(path.join(root, "config.json"), `${JSON.stringify({ dreamReasoningEffort: "low" }, null, 2)}\n`, "utf8")
  return home
}

function dreamEvent(seq: number): LogEvent {
  return {
    seq,
    ts: "2026-11-23T09:00:00.000Z",
    type: "user_message",
    data: { text: `event ${seq}` },
  } as unknown as LogEvent
}

function dreamLlm(calls: Array<{ reasoningEffort?: string }>): DreamLlm {
  return {
    complete: async (request) => {
      calls.push(request)
      return { text: "{}" }
    },
  }
}

test("dreamEffort wins over config.json and reaches the next dream request", async () => {
  const db = scratchDb()
  const home = await dreamHome()
  try {
    assert.equal(DEFAULT_DREAM_REASONING_EFFORT, "off")
    assert.equal(resolveDreamReasoningEffort(undefined, home), "low")

    setSettings(db, { dreamEffort: "high" })
    assert.equal(resolveDreamReasoningEffort(undefined, home), "high")

    upsertFocusStrict(db, { id: "f1", text: "整理这批事件", state: "open", accept: "batch2 test" })
    const calls: Array<{ reasoningEffort?: string }> = []
    const events = [dreamEvent(1)]
    const result: DreamResult = await runDream({ db, agentHome: home, events, llm: dreamLlm(calls), force: true })
    assert.equal(result.error, undefined)
    assert.equal(calls.length > 0, true, "dream must call the model")
    for (const call of calls) assert.equal(call.reasoningEffort, "high")

    setSettings(db, { dreamEffort: "off" })
    const second: Array<{ reasoningEffort?: string }> = []
    await runDream({ db, agentHome: home, events: [dreamEvent(1), dreamEvent(2)], llm: dreamLlm(second), force: true })
    assert.equal(second.length > 0, true, "a non-empty batch must still call the model")
    for (const call of second) assert.equal(call.reasoningEffort, "off")

    const idle: Array<{ reasoningEffort?: string }> = []
    await runDream({ db, agentHome: home, events: [dreamEvent(1), dreamEvent(2)], llm: dreamLlm(idle), force: true })
    assert.equal(idle.length, 0, "an empty batch never calls the model, even when forced")
  } finally {
    db.close()
    clearSettingsCache()
  }
})

interface SchedulerHarness {
  deps: SchedulerDeps
  clock: { now: number }
  starts: string[]
}

function schedulerHarness(): SchedulerHarness {
  const clock = { now: NOW }
  const starts: string[] = []
  const exhausted: string[] = []
  const attempts = new Map<string, number>()
  const items: FocusItem[] = [{ id: "f1", text: "条目 f1", state: "open", updatedAt: "2026-11-20T00:00:00.000Z" }]
  const deps: SchedulerDeps = {
    now: () => clock.now,
    listFocus: () => items,
    resolveRef: (ref: BlockedRef): ResolvedRef => ({ kind: ref.kind, id: "f1", met: true, detail: "met" }),
    turnRunning: () => false,
    jobRunning: () => false,
    budget: () => schedulerBudgetState(0, 0, 0),
    start: (text) => {
      starts.push(text)
      return true
    },
    log: () => undefined,
    readAttempts: (id, day) => attempts.get(`${id}:${day}`) ?? 0,
    writeAttempts: (id, day, n) => {
      attempts.set(`${id}:${day}`, n)
    },
    markExhausted: (id) => {
      exhausted.push(id)
    },
  }
  return { deps, clock, starts }
}

test("schedulerCooldownMs is read at dispatch time, so the next tick obeys the new value", () => {
  const db = scratchDb()
  const harness = schedulerHarness()
  const scheduler = createScheduler(harness.deps, {
    debounceMs: 0,
    cooldownMs: () => getIntSetting("schedulerCooldownMs"),
    maxAttemptsPerDay: () => getIntSetting("schedulerMaxAttemptsPerDay"),
    tickMs: 0,
  })
  try {
    assert.equal(scheduler.tick(), true)
    harness.clock.now += MINUTE / 2
    assert.equal(scheduler.tick(), false, "the default one minute cooldown still holds")

    setSettings(db, { schedulerCooldownMs: 0 })
    assert.equal(scheduler.tick(), true, "no cooldown means the next tick dispatches")
    assert.equal(harness.starts.length, 2)
  } finally {
    scheduler.stop()
    db.close()
    clearSettingsCache()
  }
})

test("schedulerTickMs is advertised as requiring a restart, the value items are not", async () => {
  const db = scratchDb()
  try {
    const reply = await callSettings(db, "GET")
    assert.equal(reply.status, 200)
    const byKey = settingsByKey(reply)
    assert.equal(byKey.get("schedulerTickMs")?.restartRequired, true)
    assert.equal(byKey.get("schedulerTickMs")?.value, 300_000)
    assert.equal(byKey.get("schedulerTickMs")?.min, 1_000)
    assert.equal(byKey.get("schedulerCooldownMs")?.restartRequired, undefined)
    assert.equal(byKey.get("schedulerDebounceMs")?.restartRequired, undefined)
    assert.equal(byKey.get("schedulerMaxAttemptsPerDay")?.restartRequired, undefined)
    assert.equal(byKey.get("heartbeatIdleMinutes")?.restartRequired, undefined)
    assert.equal(byKey.get("turnModel")?.kind, "enum")
    assert.equal(byKey.get("turnEffort")?.kind, "enum")
    assert.deepEqual(byKey.get("turnEffort")?.options, ["off", "low", "medium", "high", "max"])
    assert.equal(byKey.get("turnEffort")?.fallback, "max")
    assert.equal(byKey.get("dreamEffort")?.fallback, "off")
    assert.equal(byKey.get("dreamIdleMinutes")?.fallback, 10)
    assert.equal(byKey.get("heartbeatTokenBudget")?.fallback, 2_500_000)
    assert.equal(byKey.get("schedulerMaxAttemptsPerDay")?.fallback, 3)
    assert.deepEqual(storedRows(db), [], "reading must not copy defaults into the database")
  } finally {
    db.close()
    clearSettingsCache()
  }
})

interface HeartbeatHarness {
  deps: HeartbeatDeps
  starts: string[]
  counter: { used: number }
}

function heartbeatHarness(): HeartbeatHarness {
  const starts: string[] = []
  const counter = { used: 0 }
  const deps: HeartbeatDeps = {
    now: () => NOW,
    usageToday: () => ({ tokens: 0 }),
    openFocus: () => 1,
    focusTexts: () => ["ship the batch"],
    openProposals: () => [],
    lastEventAt: () => new Date(NOW - 24 * 60 * MINUTE).toISOString(),
    turnRunning: () => false,
    start: (text, settled) => {
      starts.push(text)
      settled?.(true)
    },
    readCounter: () => counter.used,
    writeCounter: (_date, count) => {
      counter.used = count
    },
    limits: () => ({
      idleMinutes: getIntSetting("heartbeatIdleMinutes"),
      dailyTokenBudget: getIntSetting("heartbeatTokenBudget"),
      maxPerDay: getIntSetting("heartbeatMaxPerDay"),
    }),
  }
  return { deps, starts, counter }
}

test("heartbeatMaxPerDay 0 removes the daily cap without a restart", () => {
  const db = scratchDb()
  const harness = heartbeatHarness()
  const heartbeat = createHeartbeat(harness.deps, { tickMs: 0 })
  try {
    harness.counter.used = 500
    assert.equal(heartbeat.tick(), false, "the default cap of four blocks a five hundredth beat")
    assert.deepEqual(harness.starts, [])

    setSettings(db, { heartbeatMaxPerDay: 0 })
    assert.equal(heartbeat.tick(), true)
    assert.equal(harness.starts.length, 1)
    assert.equal(harness.counter.used, 501)
    assert.equal(heartbeat.tick(), true)
    assert.equal(harness.starts.length, 2)
  } finally {
    heartbeat.stop()
    db.close()
    clearSettingsCache()
  }
})

test("dreamIdleMinutes 0 turns the automatic dream off", async () => {
  const db = scratchDb()
  let runs = 0
  const ran = async (): Promise<DreamResult> => {
    runs += 1
    return {
      id: "dream-test",
      startedAt: "2026-11-23T09:00:00.000Z",
      endedAt: "2026-11-23T09:00:01.000Z",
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
  const controller = new DreamController({
    run: ran,
    lastActivity: () => NOW - 60 * MINUTE,
    now: () => NOW,
    idleMs: () => getIntSetting("dreamIdleMinutes") * MINUTE,
  })
  try {
    assert.equal(controller.tick(), true, "ten idle minutes are enough by default")
    await controller.settle()
    assert.equal(runs, 1)

    setSettings(db, { dreamIdleMinutes: 0 })
    assert.equal(controller.tick(), false, "zero disables the automatic dream")
    assert.equal(runs, 1)

    setSettings(db, { dreamIdleMinutes: 120 })
    assert.equal(controller.tick(), false, "one idle hour is under the new two hour threshold")
    setSettings(db, { dreamIdleMinutes: 5 })
    assert.equal(controller.tick(), true)
    await controller.settle()
    assert.equal(runs, 2)
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("heartbeatIdleMinutes applies to the very next tick", () => {
  const db = scratchDb()
  const harness = heartbeatHarness()
  const deps: HeartbeatDeps = {
    ...harness.deps,
    lastEventAt: () => new Date(NOW - 90 * MINUTE).toISOString(),
  }
  const heartbeat = createHeartbeat(deps, { tickMs: 0 })
  try {
    assert.equal(heartbeat.tick(), true, "ninety idle minutes clear the default sixty")
    assert.equal(harness.starts.length, 1)

    setSettings(db, { heartbeatIdleMinutes: 120 })
    assert.equal(heartbeat.tick(), false, "two hours of idle is required now")
    assert.equal(harness.starts.length, 1)

    setSettings(db, { heartbeatIdleMinutes: 30 })
    assert.equal(heartbeat.tick(), true, "thirty minutes is enough again")
    assert.equal(harness.starts.length, 2)
    assert.equal(heartbeat.idleMinutes, 30)
  } finally {
    heartbeat.stop()
    db.close()
    clearSettingsCache()
  }
})

test("heartbeatIdleMinutes 0 is the switch that turns the heartbeat off", () => {
  const db = scratchDb()
  const harness = heartbeatHarness()
  const heartbeat = createHeartbeat(harness.deps, { tickMs: 0 })
  try {
    setSettings(db, { heartbeatIdleMinutes: 0 })
    assert.equal(heartbeat.tick(), false)
    assert.deepEqual(harness.starts, [])
    assert.equal(heartbeat.idleMinutes, 0)
  } finally {
    heartbeat.stop()
    db.close()
    clearSettingsCache()
  }
})

test("stored model and effort choices survive a restart and land in the specs", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-settings-batch2-db-"))
  homes.push(dir)
  const file = path.join(dir, "memory.db")
  try {
    const first = openMemoryDb(file)
    clearSettingsCache()
    setSettings(first, { turnModel: DEFAULT_LLM_MODEL, turnEffort: "medium", dreamIdleMinutes: 0 })
    first.close()

    clearSettingsCache()
    assert.equal(getSetting("turnModel"), "inherit")

    const second = openMemoryDb(file)
    try {
      loadSettings(second)
      assert.equal(getSetting("turnModel"), DEFAULT_LLM_MODEL)
      assert.equal(getSetting("turnEffort"), "medium")
      assert.equal(getIntSetting("dreamIdleMinutes"), 0)
      assert.equal(readMeta(second, settingDbKey("turnEffort")), "medium")
    } finally {
      second.close()
    }
  } finally {
    clearSettingsCache()
  }
})

test("a stored model that left the whitelist never reaches the gateway", async () => {
  const db = scratchDb()
  const recorded = recorder()
  try {
    db.prepare("INSERT INTO meta(key, value) VALUES (?, ?)").run(settingDbKey("turnModel"), "workbuddy/retired-model")
    loadSettings(db)
    assert.equal(getSetting("turnModel"), "workbuddy/retired-model")
    const factory = turnFactory(recorded)
    const client = factory("workbuddy/agent-chosen", "turn")
    assert.equal(client.model, "workbuddy/agent-chosen")
    await client.complete({ messages: [{ role: "user", content: "hi" }] })
    assert.equal(recorded.bodies[0]?.model, "workbuddy/agent-chosen")
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("a junk effort row is ignored while a retired model row is kept and flagged", async () => {
  const db = scratchDb()
  try {
    db.prepare("INSERT INTO meta(key, value) VALUES (?, ?)").run(settingDbKey("turnEffort"), "turbo")
    db.prepare("INSERT INTO meta(key, value) VALUES (?, ?)").run(settingDbKey("turnModel"), "gpt-9")
    loadSettings(db)
    assert.equal(getSetting("turnEffort"), "max")
    assert.equal(getSetting("turnModel"), "gpt-9")
    const byKey = settingsByKey(await callSettings(db, "GET"))
    assert.equal(byKey.get("turnModel")?.value, "gpt-9")
    assert.equal(byKey.get("turnModel")?.valueUnknown, true)
    assert.equal(byKey.get("turnEffort")?.valueUnknown, undefined)
  } finally {
    db.close()
    clearSettingsCache()
  }
})
