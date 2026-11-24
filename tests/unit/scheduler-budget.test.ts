import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import {
  DEFAULT_SCHEDULER_TOKEN_BUDGET,
  SCHEDULER_BUDGET_SPENT_REASON,
  schedulerBudgetState,
} from "../../src/server/scheduler.ts"
import { SETTING_SPECS, settingSpec } from "../../src/settings/registry.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const MEASURED_TURN_PROMPT = 1_124_532
const MEASURED_TURN_BILLABLE = 227_636

test("schedulerTokenBudget is a core setting with its own one million default", () => {
  const spec = settingSpec("schedulerTokenBudget")
  assert.ok(spec, "the registry must carry schedulerTokenBudget")
  assert.equal(spec.key, "schedulerTokenBudget")
  assert.equal(spec.group, "core")
  assert.equal(spec.kind, "int")
  assert.equal(spec.min, 0)
  assert.equal(spec.max, 20_000_000)
  assert.equal(spec.fallback(), 1_000_000)
  assert.equal(DEFAULT_SCHEDULER_TOKEN_BUDGET, 1_000_000)
  assert.equal(spec.unit, "token")
  assert.match(spec.notes, /不限制/, "a zero budget is unlimited, not forbidden")
  assert.match(spec.notes, /缓存/, "the notes must say cached prompt tokens are not billed")
  assert.match(spec.notes, /heartbeatTokenBudget/, "the notes must say it is not the heartbeat budget")
  assert.match(spec.notes, /自然日/, "the notes must say when the pause ends")
  assert.match(spec.notes, /调度回合/, "the notes must translate the number into dispatch turns")
  assert.equal(SETTING_SPECS.filter((entry) => entry.key === "schedulerTokenBudget").length, 1)
})

test("the notes estimate the cap with a formula and a range instead of one fixed turn count", () => {
  const spec = settingSpec("schedulerTokenBudget")
  assert.ok(spec, "the registry must carry schedulerTokenBudget")
  const notes = spec.notes
  assert.doesNotMatch(notes, /\d+\.\d+ 个调度回合/, "a single fixed turn count goes stale as soon as the cache hit rate moves")
  assert.equal(notes.includes("4.4"), false, "the old 4.4 turn estimate must be gone")
  assert.match(notes, /prompt/, "the notes must name the prompt side of the ledger")
  assert.match(notes, /cached/, "the notes must name the cached side of the ledger")
  assert.match(notes, /billable = \(prompt - cached\) \+ completion/, "the notes must spell out the billing formula")
  assert.match(notes, /0 表示不限制/, "zero must read as unlimited, not as a ban")
  assert.match(notes, /自然日切换/, "the notes must say the pause runs until the day flips")
  assert.match(notes, /17~50/, "the capacity estimate must be a range")
  assert.match(notes, /区间/, "the range must be called a range in words")
  assert.match(notes, /10\.5 万/, "the measured average prompt must be in the notes")
  assert.match(notes, /4\.8 万/, "the measured average cached prompt must be in the notes")
  assert.match(notes, /5\.7 万/, "the measured average billable must be in the notes")
  assert.match(notes, /46%~99%/, "the notes must say how far the cache hit rate floats")
  assert.match(notes, /旧记录/, "the notes must warn about the old rows")
  assert.match(notes, /全额/, "the old rows must be described as billed in full")
  assert.doesNotMatch(notes, /22\.8/, "the stale per-turn average must be gone")
})

test("a zero budget never pauses the scheduler", () => {
  for (const used of [0, 1, 1_000, 9_999_999, MEASURED_TURN_BILLABLE]) {
    const state = schedulerBudgetState(used, used, 0)
    assert.equal(state.paused, false, `a zero budget must stay unpaused at ${used} billed tokens`)
    assert.equal(state.reason, null)
    assert.equal(state.budget, 0)
  }
})

test("an exhausted budget pauses with a reason that names the budget", () => {
  const state = schedulerBudgetState(MEASURED_TURN_PROMPT, 1_200_000, 1_000_000)
  assert.equal(state.paused, true)
  assert.equal(typeof state.reason, "string")
  assert.match(String(state.reason), /budget/)
  assert.equal(state.reason, SCHEDULER_BUDGET_SPENT_REASON)
  assert.equal(state.budget, 1_000_000)
})

test("an unpaused scheduler reports a null reason instead of an empty string", () => {
  assert.equal(schedulerBudgetState(0, 0, 1_000_000).reason, null)
  assert.equal(schedulerBudgetState(10_000, 999_999, 1_000_000).reason, null)
  assert.deepEqual(schedulerBudgetState(10_000, 999_999, 1_000_000), {
    paused: false,
    reason: null,
    todayTokens: 10_000,
    todayBillableTokens: 999_999,
    budget: 1_000_000,
  })
})

test("the boundary bills at or above the budget, not strictly above", () => {
  assert.deepEqual(schedulerBudgetState(1_000_001, 999_999, 1_000_000), {
    paused: false,
    reason: null,
    todayTokens: 1_000_001,
    todayBillableTokens: 999_999,
    budget: 1_000_000,
  })
  assert.deepEqual(schedulerBudgetState(1_100_000, 1_000_000, 1_000_000), {
    paused: true,
    reason: SCHEDULER_BUDGET_SPENT_REASON,
    todayTokens: 1_100_000,
    todayBillableTokens: 1_000_000,
    budget: 1_000_000,
  })
})

test("the shown total and the billed total are different numbers", () => {
  const state = schedulerBudgetState(MEASURED_TURN_PROMPT, MEASURED_TURN_BILLABLE, 1_000_000)
  assert.equal(state.todayTokens, 1_124_532)
  assert.equal(state.todayBillableTokens, 227_636)
  assert.notEqual(state.todayTokens, state.todayBillableTokens)
  assert.equal(state.paused, false, "one measured turn bills about a fifth of the default budget")
  assert.equal(schedulerBudgetState(9_000_000, MEASURED_TURN_BILLABLE, 1_000_000).paused, false)
})

test("the scheduler wires its own setting and bills the uncached side of the ledger", () => {
  const server = readFileSync(path.join(repoRoot, "src/server/server.ts"), "utf8")
  assert.match(server, /settingOverride\("schedulerTokenBudget"\)/, "the scheduler budget must come from its own setting")
  assert.match(
    server,
    /schedulerBudgetState\(todayTokens, todayBillableTokens, budget\)/,
    "the pause decision must go through the pure budget state",
  )
  assert.match(server, /todayBillableTokensByKind\(db, \["scheduler"\]\)/, "the pause must bill uncached tokens")
  const block = server.slice(server.indexOf("budget: () => {"))
  const head = block.slice(0, block.indexOf("start: (text, settled)"))
  assert.equal(head.includes("heartbeat"), false, "the scheduler budget must not read the heartbeat budget")
  assert.equal(head.includes("budgetExhausted"), false, "the old boolean dependency must be gone")
})
