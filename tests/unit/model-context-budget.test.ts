import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import {
  COMPACTION_KEEP_RECENT_MAX,
  COMPACTION_KEEP_RECENT_MIN,
  MODEL_CONTEXT_WINDOWS,
  MODEL_CONTEXT_WINDOW_DEFAULT,
  compactionBudgetFor,
  contextWindowForModel,
} from "../../src/settings/models.ts"
import { SETTING_KEYS, SETTING_SPECS } from "../../src/settings/registry.ts"
import { getIntSetting } from "../../src/settings/settings.ts"
import { sdkModel } from "../../src/engine/stream-usage.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const engine = readFileSync(path.join(repoRoot, "src/engine/stream-usage.ts"), "utf8")
const defaults = readFileSync(path.join(repoRoot, "src/settings/defaults.ts"), "utf8")

test("every model family the agent may run on has an honest window", () => {
  assert.equal(contextWindowForModel("claude-sonnet-4-5"), 200_000)
  assert.equal(contextWindowForModel("anthropic/claude-opus-4-1"), 200_000)
  assert.equal(contextWindowForModel("claude-3-5-sonnet"), 200_000)
  assert.equal(contextWindowForModel("gpt-4o"), 128_000)
  assert.equal(contextWindowForModel("gpt-4o-mini"), 128_000)
  assert.equal(contextWindowForModel("o1-preview"), 200_000)
  assert.equal(contextWindowForModel("o3-mini"), 200_000)
  assert.equal(contextWindowForModel("o4-mini"), 200_000)
  assert.equal(contextWindowForModel("deepseek-chat"), 128_000)
  assert.equal(contextWindowForModel("deepseek-reasoner"), 128_000)
  assert.equal(contextWindowForModel("workbuddy/deepseek-v4.1-flash"), 1_000_000)
  assert.equal(contextWindowForModel("gemini-2.5-pro"), 1_000_000)
})

test("an unknown or empty model falls back to the sdk window", () => {
  assert.equal(contextWindowForModel("fake-model"), MODEL_CONTEXT_WINDOW_DEFAULT)
  assert.equal(contextWindowForModel(""), MODEL_CONTEXT_WINDOW_DEFAULT)
  assert.equal(contextWindowForModel(undefined), MODEL_CONTEXT_WINDOW_DEFAULT)
  assert.equal(MODEL_CONTEXT_WINDOW_DEFAULT, 1_000_000)
  assert.match(engine, /SDK_CONTEXT_WINDOW = 1_000_000/u, "the sdk window declaration stays where the contract reads it")
})

test("the declared table only holds positive windows", () => {
  const entries = Object.entries(MODEL_CONTEXT_WINDOWS)
  assert.ok(entries.length >= 10, "the table must cover more than one family")
  for (const [key, window] of entries) {
    assert.equal(key, key.toLowerCase(), `${key} is matched lowercase`)
    assert.ok(Number.isFinite(window) && window >= 128_000, `${key} carries a believable window`)
    assert.ok(window <= MODEL_CONTEXT_WINDOW_DEFAULT, `${key} never claims more than the sdk window`)
  }
})

test("a legal reserve override is respected, so the live policy does not move", () => {
  const budget = compactionBudgetFor("fake-model", 600_000)
  assert.equal(budget.contextWindow, 1_000_000)
  assert.equal(budget.reserveTokens, 600_000, "600k is below a 1M window and stays exactly as configured")
  assert.equal(budget.triggerTokens, 400_000, "compaction still triggers in the 300k-500k band")
  assert.equal(budget.keepRecentTokens, COMPACTION_KEEP_RECENT_MAX)
})

test("without an override the reserve is the 30% headroom of the window", () => {
  const budget = compactionBudgetFor("gpt-4o")
  assert.equal(budget.contextWindow, 128_000)
  assert.equal(budget.reserveTokens, 38_400)
  assert.equal(budget.triggerTokens, 89_600)
  assert.equal(budget.keepRecentTokens, 19_200, "15% of the window")
  for (const model of ["claude-sonnet-4-5", "gemini-2.5-pro", "deepseek-v4.1-flash"]) {
    const sized = compactionBudgetFor(model)
    assert.ok(sized.reserveTokens < sized.contextWindow, `${model} reserves less than its window`)
    assert.ok(sized.triggerTokens > 0, `${model} still leaves room to work`)
    assert.ok(sized.keepRecentTokens >= COMPACTION_KEEP_RECENT_MIN && sized.keepRecentTokens <= COMPACTION_KEEP_RECENT_MAX)
  }
})

test("an override that cannot fit the window is clamped, never honoured blindly", () => {
  const tooBig = compactionBudgetFor("gpt-4o", 600_000)
  assert.ok(tooBig.reserveTokens < tooBig.contextWindow, "a 600k reserve on a 128k window is refused")
  assert.equal(tooBig.reserveTokens, 38_400, "the model's own 30% policy takes over")
  const exactlyWindow = compactionBudgetFor("gpt-4o", 128_000)
  assert.ok(exactlyWindow.reserveTokens < exactlyWindow.contextWindow, "reserve == window would never trigger")
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const budget = compactionBudgetFor("fake-model", bad)
    assert.ok(budget.reserveTokens > 0 && budget.reserveTokens < budget.contextWindow, `${bad} is not a reserve`)
  }
  const huge = compactionBudgetFor("fake-model", 2_000_000)
  assert.equal(huge.reserveTokens, 300_000, "an override above the window falls back to the policy")
})

test("the model the turn builds carries the window the table declares", () => {
  assert.match(engine, /contextWindow: contextWindowForModel\(name\)/u, "the sdk model takes its window from the table")
  assert.match(engine, /maxTokens: getIntSetting\("sdkMaxTokens"\)/u)
  const model = sdkModel("gpt-4o")
  assert.equal(model.contextWindow, contextWindowForModel("gpt-4o"))
  assert.equal(model.maxTokens, getIntSetting("sdkMaxTokens"))
  const durableModel = readFileSync(path.join(repoRoot, "src/engine/durable/model.ts"), "utf8")
  assert.match(durableModel, /sdkModel\(options\.model\)/u, "the durable turn builds on the same model")
  assert.doesNotMatch(durableModel, /JSON\.stringify\(context\)/u, "the turn metric must not serialize the whole context")
})

test("the settings surface keeps its 42 keys and the reserve default the policy declares", () => {
  assert.equal(SETTING_SPECS.length, 42)
  assert.equal(new Set(SETTING_KEYS).size, 42)
  for (const key of ["modelContextWindows", "compactionBudget", "contextWindow", "keepRecentTokens"]) {
    assert.equal(SETTING_SPECS.some((spec) => spec.key === key), false, `${key} is derived, not a new setting`)
  }
  assert.match(defaults, /COMPACTION_RESERVE_TOKENS = 600_000/u)
})
