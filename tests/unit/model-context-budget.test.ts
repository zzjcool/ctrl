import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import {
  MODEL_CONTEXT_WINDOWS,
  MODEL_CONTEXT_WINDOW_DEFAULT,
  contextWindowForModel,
} from "../../src/settings/models.ts"
import { SETTING_KEYS, SETTING_SPECS } from "../../src/settings/registry.ts"
import { getIntSetting } from "../../src/settings/settings.ts"
import { sdkModel } from "../../src/engine/stream-usage.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const engine = readFileSync(path.join(repoRoot, "src/engine/stream-usage.ts"), "utf8")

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

test("the settings surface keeps its 42 keys", () => {
  assert.equal(SETTING_SPECS.length, 42)
  assert.equal(new Set(SETTING_KEYS).size, 42)
  for (const key of ["modelContextWindows", "compactionBudget", "contextWindow", "keepRecentTokens"]) {
    assert.equal(SETTING_SPECS.some((spec) => spec.key === key), false, `${key} is derived, not a new setting`)
  }
})
