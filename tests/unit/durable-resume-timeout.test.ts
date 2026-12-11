import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { durableResumeMs } from "../../src/engine/durable/engine.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { DEFAULT_DURABLE_RESUME_TIMEOUT_MS } from "../../src/settings/defaults.ts"
import { settingSpec } from "../../src/settings/registry.ts"
import { clearSettingsCache, loadSettings, setSettings } from "../../src/settings/settings.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const engine = readFileSync(path.join(repoRoot, "src/engine/durable/engine.ts"), "utf8")

function withoutEnv<T>(value: string | undefined, run: () => T): T {
  const previous = process.env.CTRL_DURABLE_RESUME_MS
  if (value === undefined) delete process.env.CTRL_DURABLE_RESUME_MS
  else process.env.CTRL_DURABLE_RESUME_MS = value
  try {
    return run()
  } finally {
    if (previous === undefined) delete process.env.CTRL_DURABLE_RESUME_MS
    else process.env.CTRL_DURABLE_RESUME_MS = previous
  }
}

test("the durable resume wait defaults to 120s and follows the setting", () => {
  const db = openMemoryDb(":memory:")
  try {
    clearSettingsCache()
    loadSettings(undefined)
    withoutEnv(undefined, () => {
      assert.equal(DEFAULT_DURABLE_RESUME_TIMEOUT_MS, 120_000)
      assert.equal(durableResumeMs(), 120_000, "the shipped default is the 120s the engine used to hardcode")
    })

    setSettings(db, { durableResumeTimeoutMs: 30_000 })
    assert.equal(durableResumeMs(), 30_000, "the setting drives the wait")
    assert.equal(durableResumeMs(), 30_000, "and does not depend on the environment")
  } finally {
    db.close()
    clearSettingsCache()
    loadSettings(undefined)
  }
})

test("CTRL_DURABLE_RESUME_MS overrides the setting for one process", () => {
  const db = openMemoryDb(":memory:")
  try {
    clearSettingsCache()
    loadSettings(undefined)
    setSettings(db, { durableResumeTimeoutMs: 30_000 })
    withoutEnv("5000", () => {
      assert.equal(durableResumeMs(), 5_000, "the env var wins over the stored setting")
    })
    withoutEnv("nonsense", () => {
      assert.equal(durableResumeMs(), 30_000, "an unusable env var leaves the setting in charge")
    })
    withoutEnv("0", () => {
      assert.equal(durableResumeMs(), 30_000, "a zero wait would abort every resume, so it falls through")
    })
  } finally {
    db.close()
    clearSettingsCache()
    loadSettings(undefined)
  }
})

test("the engine waits on the setting instead of a hardcoded 120s", () => {
  assert.equal(engine.includes("120_000"), false, "the wait is no longer typed into the engine")
  assert.match(engine, /AbortSignal\.timeout\(durableResumeMs\(\)\)/, "the resume budget is read per resume")
  assert.match(engine, /process\.env\.CTRL_DURABLE_RESUME_MS/u, "the override is spelled in the engine")
})

test("the settings row names the default it enforces and the override", () => {
  const spec = settingSpec("durableResumeTimeoutMs")
  assert.ok(spec !== undefined, "the resume wait is a settings row")
  assert.equal(spec?.kind, "int")
  assert.equal(spec?.unit, "毫秒")
  assert.equal(spec?.fallback(), DEFAULT_DURABLE_RESUME_TIMEOUT_MS)
  assert.equal(spec?.fallback(), 120_000)
  assert.match(String(spec?.notes), /120000/, "the note states the same default the code ships")
  assert.match(String(spec?.notes), /CTRL_DURABLE_RESUME_MS/, "the note names the env override")
})
