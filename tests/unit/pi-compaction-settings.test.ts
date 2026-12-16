import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { SettingsManager } from "@earendil-works/pi-coding-agent"
import {
  CTRL_PI_DEFAULT_SETTINGS,
  CTRL_PI_MODEL,
  CTRL_PI_PROVIDER_ID,
  ensureCtrlPiAgentDir,
  resolveCtrlPiLocation,
} from "../../src/shared/ctrl-pi.ts"
import { rmTreeSync } from "../support/scratch.ts"

const DEFAULT_MODEL_KEY = `${CTRL_PI_PROVIDER_ID}/${CTRL_PI_MODEL}`

test("ctrl pi default settings compact the 1M focus/worker model at 120-150K tokens", async () => {
  const override = CTRL_PI_DEFAULT_SETTINGS.compaction.modelOverrides[
    DEFAULT_MODEL_KEY as keyof typeof CTRL_PI_DEFAULT_SETTINGS.compaction.modelOverrides
  ]
  assert.ok(override.reserveTokens >= 850_000 && override.reserveTokens <= 880_000)
  assert.ok(1_000_000 - override.reserveTokens >= 120_000)
  assert.ok(1_000_000 - override.reserveTokens <= 150_000)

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
    assert.ok(saved.reserveTokens >= 850_000 && saved.reserveTokens <= 880_000)
    assert.equal(saved.keepRecentTokens, 80_000)
    const manager = SettingsManager.create(cwd, location.agentDir, { projectTrusted: true })
    const compaction = manager.getCompactionSettings({ provider: CTRL_PI_PROVIDER_ID, id: CTRL_PI_MODEL })
    assert.equal(compaction.enabled, true)
    assert.equal(compaction.reserveTokens, saved.reserveTokens)
    assert.equal(compaction.keepRecentTokens, 80_000)
    const threshold = 1_000_000 - compaction.reserveTokens
    assert.ok(threshold >= 120_000 && threshold <= 150_000, `threshold ${threshold}`)
    assert.ok(compaction.keepRecentTokens < threshold, "keepRecentTokens must fit under the compaction threshold")
  } finally {
    rmTreeSync(root)
  }
})
