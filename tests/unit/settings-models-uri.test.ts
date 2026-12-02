import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { DEFAULT_LLM_BASE_URL } from "../../src/engine/llm.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { SETTING_SPECS, settingSpec } from "../../src/settings/registry.ts"
import { resolveModelsUri } from "../../src/settings/remote-models.ts"
import {
  clearSettingsCache,
  deleteSetting,
  getSetting,
  loadSettings,
  setSettings,
} from "../../src/settings/settings.ts"

function scratchDb(): DatabaseSync {
  clearSettingsCache()
  return openMemoryDb(":memory:")
}

test("modelsUri is a plain string setting in the model block with an empty default", () => {
  const spec = settingSpec("modelsUri")
  assert.ok(spec !== undefined)
  assert.equal(spec.key, "modelsUri")
  assert.equal(spec.group, "core")
  assert.equal(spec.block, "model")
  assert.equal(spec.tier, "advanced")
  assert.equal(spec.kind, "string")
  assert.equal(spec.fallback(), "")
  assert.equal(spec.options, undefined)
  assert.equal(spec.optionsOf, undefined)
  assert.equal(spec.restartRequired, undefined)
  assert.equal(SETTING_SPECS.filter((entry) => entry.key === "modelsUri").length, 1)
  assert.match(spec.notes, /默认/u)
  assert.match(spec.notes, /\/v1\/models/u)
  assert.match(spec.notes, /5 分钟/u)
  assert.match(spec.notes, /失败/u)
})

test("an empty setting falls back to the openai model list address of the base url", () => {
  assert.equal(DEFAULT_LLM_BASE_URL, "http://localhost:3425/v1")
  assert.equal(resolveModelsUri({}, ""), "http://localhost:3425/v1/models")
  assert.equal(resolveModelsUri({}, undefined), "http://localhost:3425/v1/models")
  assert.equal(resolveModelsUri({}, "   "), "http://localhost:3425/v1/models")
  assert.equal(resolveModelsUri({ PI_DURABLE_BASE_URL: "http://other.test/v1" }, ""), "http://other.test/v1/models")
})

test("a configured uri wins and a trailing slash never doubles", () => {
  assert.equal(
    resolveModelsUri({ PI_DURABLE_BASE_URL: "http://ignored.test/v1" }, " http://list.test/v1/models "),
    "http://list.test/v1/models",
  )
  assert.equal(resolveModelsUri({ PI_DURABLE_BASE_URL: "http://other.test/v1/" }, ""), "http://other.test/v1/models")
  assert.equal(resolveModelsUri({ PI_DURABLE_BASE_URL: "http://other.test/v1///" }, ""), "http://other.test/v1/models")
  assert.equal(resolveModelsUri({ PI_DURABLE_BASE_URL: "  http://other.test/v1  " }, ""), "http://other.test/v1/models")
  assert.equal(
    resolveModelsUri({ PI_DURABLE_BASE_URL: "http://other.test/v1//" }, "http://list.test/v1/models"),
    "http://list.test/v1/models",
  )
})

test("what the settings entry stores is what the resolver reads, and clearing it restores the default", () => {
  const db = scratchDb()
  try {
    assert.equal(getSetting("modelsUri"), "")
    assert.equal(resolveModelsUri({}, getSetting("modelsUri")), `${DEFAULT_LLM_BASE_URL}/models`)

    setSettings(db, { modelsUri: "http://list.test/v1/models" })
    assert.equal(getSetting("modelsUri"), "http://list.test/v1/models")
    assert.equal(resolveModelsUri({}, getSetting("modelsUri")), "http://list.test/v1/models")

    clearSettingsCache()
    loadSettings(db)
    assert.equal(getSetting("modelsUri"), "http://list.test/v1/models", "the stored uri must survive a reload")

    deleteSetting(db, "modelsUri")
    assert.equal(getSetting("modelsUri"), "")
    assert.equal(resolveModelsUri({}, getSetting("modelsUri")), `${DEFAULT_LLM_BASE_URL}/models`)

    setSettings(db, { modelsUri: "" })
    assert.equal(getSetting("modelsUri"), "")
    assert.equal(
      resolveModelsUri({ PI_DURABLE_BASE_URL: "http://other.test/v1" }, getSetting("modelsUri")),
      "http://other.test/v1/models",
      "an empty setting is the derived default, not a switched off source",
    )
  } finally {
    db.close()
    clearSettingsCache()
  }
})
