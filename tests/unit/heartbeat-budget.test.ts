import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { fileURLToPath } from "node:url"
import { DatabaseSync } from "node:sqlite"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { createProposal } from "../../src/memory/proposals.ts"
import { recordUsage, todayBillableTokensByKind, todayTokensByKind } from "../../src/memory/usage.ts"
import { DEFAULT_HEARTBEAT_TOKEN_BUDGET } from "../../src/server/heartbeat.ts"
import { SCHEDULER_BUDGET_SPENT_REASON, DEFAULT_SCHEDULER_TOKEN_BUDGET, schedulerBudgetState } from "../../src/server/scheduler.ts"
import { startServer } from "../../src/server/server.ts"
import type { RunningServer } from "../../src/server/server.ts"
import { settingSpec } from "../../src/settings/registry.ts"
import { SETTING_TOKEN_CEILING } from "../../src/settings/limits.ts"
import { rmTree } from "../support/scratch.ts"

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
  for (const dir of scratch.splice(0)) await rmTree(dir)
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
    body: JSON.stringify({ text, title: text, accept: `${text} 做完的标准` }),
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

function seedBlockingProposal(running: RunningServer): void {
  const db = usageDb(running)
  createProposal(db, {
    id: "20260101-000000",
    branch: "self/20260101-000000",
    base: "main",
    task: "heartbeat budget proposal",
    status: "open",
    createdAt: new Date(Date.now() - 30 * 60 * 60 * 1000).toISOString(),
    diffstat: "src/a.ts | 2 ++",
  })
}

test("four measured heartbeats still fit the default day once the cache hits are not billed", async () => {
  const running = await boot()
  try {
    await seedFocusAndIdle(running, "heartbeat budget focus")
    seedBlockingProposal(running)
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
    const billableRounds = DEFAULT_HEARTBEAT_TOKEN_BUDGET / (BILLABLE_TOTAL / MEASURED_ROUNDS)
    const legacyRounds = DEFAULT_HEARTBEAT_TOKEN_BUDGET / (LEGACY_TOTAL / MEASURED_ROUNDS)
    assert.ok(
      billableRounds > legacyRounds,
      `the same ${DEFAULT_HEARTBEAT_TOKEN_BUDGET} budget affords ${billableRounds.toFixed(1)} billable beats ` +
        `against ${legacyRounds.toFixed(1)} prompt-inclusive ones`,
    )

    assert.equal(
      running.ctx.heartbeat.tick(),
      true,
      `four beats billing ${billable} tokens must not pause a ${DEFAULT_HEARTBEAT_TOKEN_BUDGET} budget`,
    )
    assert.equal(running.ctx.heartbeat.maxPerDay, 10)
  } finally {
    await running.close()
  }
})

test("a zero heartbeat budget never pauses, no matter how much the day already billed", async () => {
  const running = await boot({ heartbeatBudget: 0 })
  try {
    await seedFocusAndIdle(running, "zero budget focus")
    seedBlockingProposal(running)
    const db = usageDb(running)
    recordUsage(db, { kind: "heartbeat", promptTokens: 9_000_000, completionTokens: 1_000, ms: 5 })
    assert.ok(todayBillableTokensByKind(db, ["heartbeat"]) > 5_000_000)
    assert.equal(
      running.ctx.heartbeat.tick(),
      true,
      "zero means unlimited, exactly like schedulerTokenBudget",
    )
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
  assert.match(
    server,
    /todayBillableTokensByKind\(db, \["heartbeat"\], \{ timeZone: usageTimeZone\(\) \}\)/,
    "the heartbeat budget must bill uncached tokens on the configured zone",
  )
  assert.match(
    server,
    /todayBillableTokensByKind\(db, \["scheduler"\], \{ timeZone: usageTimeZone\(\) \}\)/,
    "the scheduler budget must stay billable on the configured zone",
  )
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

test("heartbeatTokenBudget stays inside its own ceiling and clears one cold beat", () => {
  const spec = settingSpec("heartbeatTokenBudget")
  assert.ok(spec, "the registry must carry heartbeatTokenBudget")
  assert.equal(spec.group, "core")
  assert.equal(spec.kind, "int")
  assert.equal(spec.min, 0, "min stays at zero so 0 can still mean unlimited")
  assert.equal(spec.unit, "token")
  assert.equal(DEFAULT_HEARTBEAT_TOKEN_BUDGET, 2_500_000)
  assert.equal(spec.fallback(), 2_500_000)
  assert.equal(spec.max, SETTING_TOKEN_CEILING, "the ceiling is the shared token guard, not a fresh five-million")
  assert.ok(spec.max !== undefined && spec.max >= 2_500_000, `the ceiling ${spec.max} must clear the default`)
  assert.ok(
    DEFAULT_HEARTBEAT_TOKEN_BUDGET <= (spec.max ?? 0),
    `the ${DEFAULT_HEARTBEAT_TOKEN_BUDGET} default must sit inside the ${spec.max} ceiling`,
  )
  assert.ok(DEFAULT_HEARTBEAT_TOKEN_BUDGET >= 1_200_000, "the default must cover more than one worst-case beat")

  const maxPerDay = settingSpec("heartbeatMaxPerDay")
  assert.equal(maxPerDay?.fallback(), 4, "the budget is sized against four beats a day")
  const warmBeat = 2_456
  const coldBeat = 157_244
  assert.ok(
    DEFAULT_HEARTBEAT_TOKEN_BUDGET >= 4 * warmBeat,
    `${DEFAULT_HEARTBEAT_TOKEN_BUDGET} must cover four warm beats of ${warmBeat}`,
  )
  assert.ok(
    DEFAULT_HEARTBEAT_TOKEN_BUDGET >= 4 * coldBeat,
    `${DEFAULT_HEARTBEAT_TOKEN_BUDGET} must still cover four cold beats of ${coldBeat}`,
  )
})

test("the heartbeatTokenBudget notes spell out the meter, the zero, the pause and the measured capacity", () => {
  const spec = settingSpec("heartbeatTokenBudget")
  assert.ok(spec, "the registry must carry heartbeatTokenBudget")
  assert.match(spec.notes, /非缓存/, "the notes must name the uncached billing")
  assert.match(spec.notes, /cached/, "the notes must show what is subtracted")
  assert.match(spec.notes, /prompt/, "the notes must name the prompt side")
  assert.match(spec.notes, /completion/, "the notes must name the completion side")
  assert.ok(
    spec.notes.includes("billable = (prompt - cached) + completion"),
    "the notes must carry the exact billing formula",
  )
  assert.match(spec.notes, /0 表示不限制/, "zero is unlimited, not forbidden")
  assert.match(spec.notes, /schedulerTokenBudget/, "the notes must say it is not the scheduler budget")
  assert.match(spec.notes, /自然日/, "the notes must say it pauses until the natural day rolls over")
  assert.match(spec.notes, /heartbeatMaxPerDay/, "the notes must tie the capacity to the daily cap")
  assert.match(spec.notes, /2500000/, "the notes must state the new default")
  assert.match(spec.notes, /cached_tokens = 0/, "the notes must warn that pre-cache rows bill in full")
})

const STALE_NOTE_NUMBERS = [
  { pattern: /56 万/, label: "the history-wide per-turn median" },
  { pattern: /133 万/, label: "the worst case from the uncached era" },
  { pattern: /(?:^|[^0-9])5\.7 万/, label: "the scheduler average from the uncached era" },
  { pattern: /17~50/, label: "the old scheduler range" },
  { pattern: /22\.8/, label: "the stale scheduler per-turn average" },
]

test("neither budget note still quotes a number carried over from the uncached era", () => {
  for (const key of ["heartbeatTokenBudget", "schedulerTokenBudget"]) {
    const spec = settingSpec(key)
    assert.ok(spec, `the registry must carry ${key}`)
    for (const stale of STALE_NOTE_NUMBERS) {
      assert.doesNotMatch(spec.notes, stale.pattern, `${key} must not quote ${stale.label}`)
    }
  }
})

test("the heartbeatTokenBudget notes quote measured per-turn costs with their sample size", () => {
  const spec = settingSpec("heartbeatTokenBudget")
  assert.ok(spec, "the registry must carry heartbeatTokenBudget")
  const notes = spec.notes
  assert.match(notes, /2\.5 千/, "the cached turn must be quoted from the current ledger")
  assert.match(notes, /15\.7 万/, "the cold turn must be quoted from the current ledger")
  assert.match(notes, /实测/, "the numbers must be labelled as measured")
  assert.match(notes, /实测 n=3/, "the cached median must carry its sample size")
  assert.match(notes, /实测 n=1/, "the cold start must carry its sample size")
  assert.match(notes, /样本偏少/, "a one-sample cold start must be flagged as thin")
  assert.match(notes, /排除旧行/, "the numbers must be scoped to the rows that carry a cache column")
  assert.match(notes, /\(预算 - 已用\) \/ 单回合成本/, "the capacity must stay a formula, not a number")
  assert.doesNotMatch(notes, /约 \d+ 个回合/, "a single fixed turn count goes stale with the cache hit rate")
  assert.doesNotMatch(notes, /够 \d+ 次/, "a single fixed turn count goes stale with the cache hit rate")
})

test("the heartbeatTokenBudget notes separate the daily cap from the spend", () => {
  const spec = settingSpec("heartbeatTokenBudget")
  assert.ok(spec, "the registry must carry heartbeatTokenBudget")
  const notes = spec.notes
  assert.match(notes, /不是一个维度/, "the cap and the budget must be told apart")
  assert.match(notes, /全局硬上限/, "maxPerDay must be named as the hard count ceiling")
  assert.match(notes, /管次数/, "maxPerDay must be described as the count knob")
  assert.match(notes, /管花费/, "the budget must be described as the spend knob")
  assert.match(notes, /先撞预算/, "an all-cold day must hit the budget first")
  assert.match(notes, /形同虚设/, "an all-warm day must make the budget inert")
})

test("both budget notes say the pre-cache rows were billed in full and are not today's cost", () => {
  for (const key of ["heartbeatTokenBudget", "schedulerTokenBudget"]) {
    const spec = settingSpec(key)
    assert.ok(spec, `the registry must carry ${key}`)
    assert.match(spec.notes, /cached_tokens = 0/, `${key} must warn that pre-cache rows bill in full`)
    assert.match(spec.notes, /全额计费/, `${key} must describe the old rows as billed in full`)
    assert.match(spec.notes, /历史记账方式/, `${key} must call the old rows a bookkeeping artifact`)
  }
})

test("the two budgets keep their fallbacks, floors and ceilings after the note rewrite", () => {
  const heartbeat = settingSpec("heartbeatTokenBudget")
  assert.ok(heartbeat, "the registry must carry heartbeatTokenBudget")
  assert.equal(heartbeat.min, 0)
  assert.equal(heartbeat.max, SETTING_TOKEN_CEILING, "the heartbeat budget reads the shared token guard")
  assert.equal(heartbeat.fallback(), 2_500_000)
  const scheduler = settingSpec("schedulerTokenBudget")
  assert.ok(scheduler, "the registry must carry schedulerTokenBudget")
  assert.equal(scheduler.min, 0)
  assert.equal(scheduler.max, SETTING_TOKEN_CEILING)
  assert.equal(scheduler.fallback(), 1_000_000)
})

test("the schedulerTokenBudget default and meter survive next to the resized heartbeat budget", () => {
  const spec = settingSpec("schedulerTokenBudget")
  assert.ok(spec, "the registry must carry schedulerTokenBudget")
  assert.equal(spec.fallback(), DEFAULT_SCHEDULER_TOKEN_BUDGET)
  assert.equal(DEFAULT_SCHEDULER_TOKEN_BUDGET, 1_000_000)
  assert.equal(spec.min, 0)
  assert.equal(spec.max, SETTING_TOKEN_CEILING)
  assert.match(spec.notes, /billable = \(prompt - cached\) \+ completion/, "the scheduler keeps the same meter")
  assert.match(spec.notes, /回合数/, "the scheduler notes keep their capacity guidance")
  assert.match(spec.notes, /heartbeatTokenBudget/, "the scheduler notes must still exclude heartbeat spend")
})
