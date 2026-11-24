import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { fileURLToPath } from "node:url"
import { DatabaseSync } from "node:sqlite"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { recordUsage, todayBillableTokensByKind, todayTokensByKind } from "../../src/memory/usage.ts"
import { LOG_ID } from "../../src/server/agents.ts"
import { DEFAULT_HEARTBEAT_TOKEN_BUDGET } from "../../src/server/heartbeat.ts"
import { SCHEDULER_BUDGET_SPENT_REASON, schedulerBudgetState } from "../../src/server/scheduler.ts"
import { startServer } from "../../src/server/server.ts"
import type { RunningServer } from "../../src/server/server.ts"
import { settingSpec } from "../../src/settings/registry.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const scratch: string[] = []
const booted: RunningServer[] = []

const MEASURED_PROMPT = 331_696
const MEASURED_CACHED = 300_000
const MEASURED_COMPLETION = 2_000
const MEASURED_ROUNDS = 4
const LEGACY_TOTAL = MEASURED_ROUNDS * (MEASURED_PROMPT + MEASURED_COMPLETION)
const BILLABLE_TOTAL = MEASURED_ROUNDS * (MEASURED_PROMPT - MEASURED_CACHED + MEASURED_COMPLETION)

const LEGACY_USAGE_DDL = `
CREATE TABLE IF NOT EXISTS usage (
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  kind TEXT NOT NULL,
  model TEXT,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  ms INTEGER NOT NULL DEFAULT 0,
  ok INTEGER NOT NULL DEFAULT 1
);
`

after(async () => {
  for (const running of booted.splice(0)) await running.close()
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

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

async function boot(opts: { heartbeatBudget?: number; heartbeatMaxPerDay?: number } = {}): Promise<RunningServer> {
  const running = await startServer({
    root: await scratchDir("ctrl-heartbeat-budget-root-"),
    agent: `heartbeat-budget-${Math.random().toString(36).slice(2, 8)}`,
    workspace: await scratchDir("ctrl-heartbeat-budget-work-"),
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    maxSteps: 2,
    dream: false,
    heartbeatIdleMinutes: 0.001,
    heartbeatMaxPerDay: opts.heartbeatMaxPerDay ?? 10,
    ...(opts.heartbeatBudget === undefined ? {} : { heartbeatBudget: opts.heartbeatBudget }),
    scheduler: { enabled: false },
    createLlm: () => fakeClient(),
  })
  booted.push(running)
  return running
}

async function seedFocusAndIdle(running: RunningServer, text: string): Promise<void> {
  const response = await fetch(`${running.url}/api/focus`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text, accept: `${text} 做完的标准` }),
  })
  assert.equal(response.status, 200, await response.text())
  await new Promise((resolve) => setTimeout(resolve, 250))
}

function usageDb(running: RunningServer): DatabaseSync {
  const db = running.ctx.memory.handle()
  assert.ok(db, "the memory database must be open")
  return db
}

function seedBeats(db: DatabaseSync, rounds: number): void {
  for (let round = 0; round < rounds; round += 1) {
    recordUsage(db, {
      kind: "heartbeat",
      model: "fake-model",
      promptTokens: MEASURED_PROMPT,
      cachedTokens: MEASURED_CACHED,
      completionTokens: MEASURED_COMPLETION,
      ms: 5,
    })
  }
}

async function settle(running: RunningServer): Promise<void> {
  const deadline = Date.now() + 5_000
  while (running.ctx.turns.isRunning(LOG_ID)) {
    if (Date.now() > deadline) throw new Error("the heartbeat turn never settled")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test("four measured heartbeats still fit the default day once the cache hits are not billed", async () => {
  const running = await boot()
  try {
    await seedFocusAndIdle(running, "heartbeat budget focus")
    const db = usageDb(running)
    seedBeats(db, MEASURED_ROUNDS)

    const legacy = todayTokensByKind(db, ["heartbeat"])
    const billable = todayBillableTokensByKind(db, ["heartbeat"])
    assert.equal(legacy, LEGACY_TOTAL, `the old meter reads ${legacy}`)
    assert.equal(billable, BILLABLE_TOTAL, `the billable meter reads ${billable}`)
    assert.ok(billable * 2 < legacy, `billable=${billable} against prompt-only ${legacy}`)
    assert.ok(
      billable < DEFAULT_HEARTBEAT_TOKEN_BUDGET,
      `${billable} billable tokens must fit the default budget of ${DEFAULT_HEARTBEAT_TOKEN_BUDGET}`,
    )
    assert.ok(
      legacy >= DEFAULT_HEARTBEAT_TOKEN_BUDGET,
      `${legacy} prompt-inclusive tokens must blow the default budget of ${DEFAULT_HEARTBEAT_TOKEN_BUDGET}`,
    )

    assert.equal(
      running.ctx.heartbeat.tick(),
      true,
      `four beats billing ${billable} tokens must not pause a ${DEFAULT_HEARTBEAT_TOKEN_BUDGET} budget`,
    )
    await settle(running)
    assert.equal(running.ctx.heartbeat.maxPerDay, 10)
  } finally {
    await running.close()
  }
})

test("a zero heartbeat budget never pauses, no matter how much the day already billed", async () => {
  const running = await boot({ heartbeatBudget: 0 })
  try {
    await seedFocusAndIdle(running, "zero budget focus")
    const db = usageDb(running)
    recordUsage(db, { kind: "heartbeat", promptTokens: 9_000_000, completionTokens: 1_000, ms: 5 })
    assert.ok(todayBillableTokensByKind(db, ["heartbeat"]) > 5_000_000)
    assert.equal(
      running.ctx.heartbeat.tick(),
      true,
      "zero means unlimited, exactly like schedulerTokenBudget",
    )
    await settle(running)
  } finally {
    await running.close()
  }
})

test("a cache hit larger than the prompt never turns the bill negative", () => {
  const db = openMemoryDb(":memory:")
  try {
    recordUsage(db, { kind: "heartbeat", promptTokens: 100, cachedTokens: 500, completionTokens: 30, ms: 1 })
    recordUsage(db, { kind: "heartbeat", promptTokens: 10, cachedTokens: 340, ms: 1 })
    assert.equal(todayBillableTokensByKind(db, ["heartbeat"]), 30)
    assert.ok(todayBillableTokensByKind(db, ["heartbeat"]) >= 0)
  } finally {
    db.close()
  }
})

test("a heartbeat row from before the cache column is billed in full", async () => {
  const home = await scratchDir("ctrl-heartbeat-budget-legacy-")
  const db = openMemoryDb(memoryDbPath(home))
  try {
    db.exec("DROP TABLE usage")
    db.exec(LEGACY_USAGE_DDL)
    db.prepare(
      "INSERT INTO usage(id, ts, kind, model, prompt_tokens, completion_tokens, ms, ok) VALUES (?, ?, ?, ?, ?, ?, 1, 1)",
    ).run("legacy-heartbeat", new Date().toISOString(), "heartbeat", "m", MEASURED_PROMPT, MEASURED_COMPLETION)
    assert.equal(todayBillableTokensByKind(db, ["heartbeat"]), MEASURED_PROMPT + MEASURED_COMPLETION)
    assert.equal(todayTokensByKind(db, ["heartbeat"]), MEASURED_PROMPT + MEASURED_COMPLETION)
  } finally {
    db.close()
  }
})

test("the scheduler budget keeps billing only its own uncached rounds", () => {
  const db = openMemoryDb(":memory:")
  try {
    seedBeats(db, MEASURED_ROUNDS)
    assert.equal(todayBillableTokensByKind(db, ["scheduler"]), 0, "heartbeat spend must not reach the scheduler")
    assert.equal(todayTokensByKind(db, ["scheduler"]), 0)

    recordUsage(db, { kind: "scheduler", promptTokens: 1_000, cachedTokens: 900, completionTokens: 60, ms: 1 })
    const billable = todayBillableTokensByKind(db, ["scheduler"])
    assert.equal(billable, 160)
    assert.equal(todayTokensByKind(db, ["scheduler"]), 1_060)

    const paused = schedulerBudgetState(todayTokensByKind(db, ["scheduler"]), billable, 160)
    assert.equal(paused.paused, true, "the scheduler still pauses once its billable spend reaches the budget")
    assert.equal(paused.reason, SCHEDULER_BUDGET_SPENT_REASON)
    assert.equal(paused.todayBillableTokens, 160)
    assert.equal(paused.todayTokens, 1_060)

    const under = schedulerBudgetState(todayTokensByKind(db, ["scheduler"]), billable, 161)
    assert.equal(under.paused, false)
    assert.equal(under.reason, null)
  } finally {
    db.close()
  }
})

test("the server wires both budgets to the same uncached column", () => {
  const server = readFileSync(path.join(repoRoot, "src/server/server.ts"), "utf8")
  assert.match(server, /todayBillableTokensByKind\(db, \["heartbeat"\]\)/, "the heartbeat budget must bill uncached tokens")
  assert.match(server, /todayBillableTokensByKind\(db, \["scheduler"\]\)/, "the scheduler budget must stay billable")
  assert.match(server, /schedulerBudgetState\(todayTokens, todayBillableTokens, budget\)/)

  const start = server.indexOf("ctx.heartbeat = createHeartbeat(")
  assert.ok(start > 0, "the heartbeat wiring must be in server.ts")
  const heartbeatBlock = server.slice(start, server.indexOf("const schedulerConfig", start))
  assert.ok(heartbeatBlock.length > 0)
  assert.equal(
    heartbeatBlock.includes("todayTokensByKind"),
    false,
    "the heartbeat budget must not read the cache-inclusive total",
  )
})

test("heartbeatTokenBudget keeps its one hundred fifty thousand default and explains the bill", () => {
  const spec = settingSpec("heartbeatTokenBudget")
  assert.ok(spec, "the registry must carry heartbeatTokenBudget")
  assert.equal(spec.group, "core")
  assert.equal(spec.kind, "int")
  assert.equal(spec.min, 0)
  assert.equal(spec.max, 5_000_000)
  assert.equal(spec.fallback(), 150_000)
  assert.equal(DEFAULT_HEARTBEAT_TOKEN_BUDGET, 150_000)
  assert.equal(spec.unit, "token")
  assert.match(spec.notes, /非缓存/, "the notes must name the uncached billing")
  assert.match(spec.notes, /cached/, "the notes must show what is subtracted")
  assert.match(spec.notes, /prompt/, "the notes must name the prompt side")
  assert.match(spec.notes, /completion/, "the notes must name the completion side")
  assert.match(spec.notes, /0 表示不限制/, "zero is unlimited, not forbidden")
})
