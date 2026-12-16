import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { SettingsManager } from "@earendil-works/pi-coding-agent"
import {
  CTRL_PI_COMPACTION_THRESHOLD_RATIO,
  CTRL_PI_DEFAULT_SETTINGS,
  CTRL_PI_MODEL,
  CTRL_PI_PROVIDER_ID,
  ensureCtrlPiAgentDir,
  piCompactionOverrideForWindow,
  resolveCtrlPiLocation,
} from "../../src/shared/ctrl-pi.ts"
import { rmTreeSync } from "../support/scratch.ts"

const DEFAULT_MODEL_KEY = `${CTRL_PI_PROVIDER_ID}/${CTRL_PI_MODEL}`

const KNOWN_WINDOWS: ReadonlyArray<readonly [string, number]> = [
  [DEFAULT_MODEL_KEY, 1_000_000],
  ["any-endpoint/workbuddy/hy4std", 960_000],
  ["any-endpoint/workbuddy/hy4flash", 960_000],
  ["any-endpoint/workbuddy/glm-5.4", 1_000_000],
  ["any-endpoint/workbuddy/minimax-m4", 1_000_000],
  ["any-endpoint/cursor/gemini-4-neon@1m", 1_000_000],
  ["any-endpoint/cursor/grok-4.7@500k", 500_000],
  ["any-endpoint/openrouter/meta/muse-ember-1.1:free", 1_048_576],
]

test("ctrl pi default settings compact every known model at 35 percent of its window", () => {
  assert.equal(CTRL_PI_COMPACTION_THRESHOLD_RATIO, 0.35)
  assert.deepEqual(piCompactionOverrideForWindow(1_000_000), { reserveTokens: 650_000, keepRecentTokens: 50_000 })
  assert.deepEqual(piCompactionOverrideForWindow(960_000), { reserveTokens: 624_000, keepRecentTokens: 50_000 })
  assert.deepEqual(piCompactionOverrideForWindow(500_000), { reserveTokens: 325_000, keepRecentTokens: 26_250 })
  for (const [key, window] of KNOWN_WINDOWS) {
    const override = CTRL_PI_DEFAULT_SETTINGS.compaction.modelOverrides[key]
    assert.ok(override !== undefined, `${key} must have a default override`)
    assert.deepEqual(override, piCompactionOverrideForWindow(window))
    const threshold = window - override.reserveTokens
    const expected = Math.max(24_000, Math.floor(window * CTRL_PI_COMPACTION_THRESHOLD_RATIO))
    assert.equal(threshold, expected, `${key} threshold`)
    assert.ok(override.keepRecentTokens <= threshold / 2, `${key} keepRecentTokens must fit well under the threshold`)
  }
})

test("ensureCtrlPiAgentDir writes 35 percent compaction overrides that SettingsManager resolves", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-pi-compaction-"))
  try {
    const cwd = path.join(root, "work")
    mkdirSync(cwd, { recursive: true })
    const location = resolveCtrlPiLocation({ homeDir: root, env: {} })
    ensureCtrlPiAgentDir(location)
    const settings = JSON.parse(readFileSync(path.join(location.agentDir, "settings.json"), "utf8")) as {
      compaction: { modelOverrides: Record<string, { reserveTokens: number; keepRecentTokens?: number }> }
    }
    const saved = settings.compaction.modelOverrides[DEFAULT_MODEL_KEY]
    assert.ok(saved !== undefined)
    assert.equal(saved.reserveTokens, 650_000)
    assert.equal(saved.keepRecentTokens, 50_000)
    const manager = SettingsManager.create(cwd, location.agentDir, { projectTrusted: true })
    const compaction = manager.getCompactionSettings({ provider: CTRL_PI_PROVIDER_ID, id: CTRL_PI_MODEL })
    assert.equal(compaction.enabled, true)
    assert.equal(compaction.reserveTokens, 650_000)
    assert.equal(compaction.keepRecentTokens, 50_000)
    const threshold = 1_000_000 - compaction.reserveTokens
    assert.equal(threshold, 350_000)
    assert.equal(threshold / 1_000_000, CTRL_PI_COMPACTION_THRESHOLD_RATIO)
    const hy4std = manager.getCompactionSettings({ provider: CTRL_PI_PROVIDER_ID, id: "workbuddy/hy4std" })
    assert.equal(hy4std.reserveTokens, 624_000)
    assert.equal(hy4std.keepRecentTokens, 50_000)
    assert.equal(960_000 - hy4std.reserveTokens, 336_000)
  } finally {
    rmTreeSync(root)
  }
})

function seedSyncFixture(root: string): { location: ReturnType<typeof resolveCtrlPiLocation>; settingsFile: string } {
  const legacyDir = path.join(root, ".pi", "agent")
  mkdirSync(legacyDir, { recursive: true })
  writeFileSync(
    path.join(legacyDir, "models-store.json"),
    JSON.stringify({
      "any-endpoint": {
        checkedAt: 1,
        models: [
          { id: CTRL_PI_MODEL, contextWindow: 1_000_000 },
          { id: "workbuddy/hy4std", contextWindow: 960_000 },
          { id: "new/model", contextWindow: 128_000 },
        ],
      },
      other: { models: [{ id: "ignored/model", contextWindow: 32_000 }] },
    }),
  )
  const location = resolveCtrlPiLocation({ homeDir: root, env: {} })
  mkdirSync(location.agentDir, { recursive: true })
  const settingsFile = path.join(location.agentDir, "settings.json")
  writeFileSync(
    settingsFile,
    JSON.stringify(
      {
        defaultProvider: CTRL_PI_PROVIDER_ID,
        defaultModel: CTRL_PI_MODEL,
        theme: "dark",
        packages: ["keep-me"],
        compaction: {
          enabled: true,
          reserveTokens: 16384,
          keepRecentTokens: 40000,
          modelOverrides: {
            [DEFAULT_MODEL_KEY]: { reserveTokens: 870_000, keepRecentTokens: 80_000 },
            "any-endpoint/workbuddy/hy4std": { reserveTokens: 660_000, keepRecentTokens: 80_000 },
            "any-endpoint/workbuddy/glm-5.4": { reserveTokens: 650_000 },
            "legacy/history@1m": { reserveTokens: 700_000, keepRecentTokens: 80_000 },
            "custom/untouched": { reserveTokens: 12345, keepRecentTokens: 1000 },
          },
        },
      },
      null,
      2,
    ),
  )
  return { location, settingsFile }
}

test("syncCtrlPiCompactionSettings migrates legacy overrides and adds models from the store", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-pi-compaction-sync-"))
  try {
    const { location, settingsFile } = seedSyncFixture(root)
    ensureCtrlPiAgentDir(location)
    const migrated = JSON.parse(readFileSync(settingsFile, "utf8")) as {
      theme: string
      packages: string[]
      compaction: {
        enabled: boolean
        reserveTokens: number
        keepRecentTokens: number
        modelOverrides: Record<string, Record<string, unknown>>
      }
    }
    assert.equal(migrated.theme, "dark")
    assert.deepEqual(migrated.packages, ["keep-me"])
    assert.equal(migrated.compaction.enabled, true)
    assert.equal(migrated.compaction.reserveTokens, 16384)
    assert.equal(migrated.compaction.keepRecentTokens, 40000)
    const overrides = migrated.compaction.modelOverrides
    assert.deepEqual(overrides[DEFAULT_MODEL_KEY], { reserveTokens: 650_000, keepRecentTokens: 50_000 })
    assert.deepEqual(overrides["any-endpoint/workbuddy/hy4std"], { reserveTokens: 624_000, keepRecentTokens: 50_000 })
    assert.deepEqual(overrides["any-endpoint/workbuddy/glm-5.4"], { reserveTokens: 650_000, keepRecentTokens: 50_000 })
    assert.deepEqual(overrides["legacy/history@1m"], { reserveTokens: 650_000, keepRecentTokens: 50_000 })
    assert.deepEqual(overrides["any-endpoint/new/model"], { reserveTokens: 83_200, keepRecentTokens: 12_000 })
    assert.deepEqual(overrides["custom/untouched"], { reserveTokens: 12345, keepRecentTokens: 1000 })
    assert.equal(overrides["any-endpoint/ignored/model"], undefined)
    const fixedTime = new Date("2026-01-01T00:00:00.000Z")
    utimesSync(settingsFile, fixedTime, fixedTime)
    const before = statSync(settingsFile).mtimeMs
    ensureCtrlPiAgentDir(location)
    assert.equal(statSync(settingsFile).mtimeMs, before)
    assert.deepEqual(JSON.parse(readFileSync(settingsFile, "utf8")), migrated)
  } finally {
    rmTreeSync(root)
  }
})
