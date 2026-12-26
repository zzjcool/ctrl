import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { inspectDataLayout, migrateDataLayout, migrateLayoutOnBoot } from "../../src/server/data-layout.ts"
import { LAYOUT_MARKER, LAYOUT_VERSION } from "../../src/shared/data-dirs.ts"
import { runDataMigrateCommand } from "../../src/cli/commands/data.ts"
import { rmTreeSync } from "../support/scratch.ts"

const scratch: string[] = []

function freshRoot(prefix = "ctrl-data-migrate-"): string {
  const root = mkdtempSync(path.join(tmpdir(), prefix))
  scratch.push(root)
  return root
}

function cleanup(): void {
  for (const dir of scratch.splice(0)) rmTreeSync(dir)
}

function seedLegacy(root: string): string {
  const home = path.join(root, "agents", "main")
  mkdirSync(path.join(home, "media-thumbs", "nested"), { recursive: true })
  mkdirSync(path.join(home, "sessions", "main"), { recursive: true })
  mkdirSync(path.join(home, "media"), { recursive: true })
  writeFileSync(path.join(home, "media-thumbs", "a.webp"), "thumb-a")
  writeFileSync(path.join(home, "media-thumbs", "nested", "b.webp"), "thumb-b")
  writeFileSync(path.join(home, "focus-daemon.log"), "daemon-log\n")
  writeFileSync(path.join(home, "focus-daemon-restart.log"), "restart-log\n")
  writeFileSync(path.join(home, "memory.db"), "memory-db")
  writeFileSync(path.join(home, "sessions", "main", "events.jsonl"), "{\"seq\":1}\n")
  writeFileSync(path.join(home, "media", "image.png"), "image")
  writeFileSync(path.join(home, "agent.json"), "{\"v\":1,\"name\":\"main\"}\n")
  writeFileSync(path.join(root, "config.json"), "{\"models\":[]}\n")
  return home
}

function assertUntouched(root: string, home: string): void {
  assert.equal(readFileSync(path.join(home, "memory.db"), "utf8"), "memory-db")
  assert.equal(readFileSync(path.join(home, "sessions", "main", "events.jsonl"), "utf8"), "{\"seq\":1}\n")
  assert.equal(readFileSync(path.join(home, "media", "image.png"), "utf8"), "image")
  assert.equal(readFileSync(path.join(home, "agent.json"), "utf8"), "{\"v\":1,\"name\":\"main\"}\n")
  assert.equal(readFileSync(path.join(root, "config.json"), "utf8"), "{\"models\":[]}\n")
}

test("dry-run reports the plan without moving files or writing the marker", () => {
  const root = freshRoot()
  try {
    const home = seedLegacy(root)
    const result = migrateDataLayout({ root, env: {}, dryRun: true, moveLogs: true })
    assert.equal(result.moved, 0)
    assert.equal(result.failed, 0)
    assert.equal(result.errors.length, 0)
    const statuses = result.actions.map((action) => [action.kind, action.status])
    assert.deepEqual(statuses, [
      ["media-thumbs", "would-move"],
      ["log", "would-move"],
      ["log", "would-move"],
      ["marker", "would-move"],
    ])
    assert.equal(existsSync(path.join(home, "media-thumbs", "a.webp")), true)
    assert.equal(existsSync(path.join(home, "focus-daemon.log")), true)
    assert.equal(existsSync(path.join(root, "cache")), false)
    assert.equal(existsSync(path.join(root, LAYOUT_MARKER)), false)
    assertUntouched(root, home)
  } finally {
    cleanup()
  }
})

test("migrate moves legacy cache thumbs and logs into the unified layout and is idempotent", () => {
  const root = freshRoot()
  try {
    const home = seedLegacy(root)
    const now = new Date("2026-01-02T03:04:05.000Z")
    const result = migrateDataLayout({ root, env: {}, moveLogs: true, now })
    assert.equal(result.failed, 0)
    assert.equal(result.errors.length, 0)
    assert.equal(result.moved, 3)
    assert.equal(result.marker.written, true)
    const thumbs = path.join(root, "cache", "media-thumbs", "main")
    assert.equal(readFileSync(path.join(thumbs, "a.webp"), "utf8"), "thumb-a")
    assert.equal(readFileSync(path.join(thumbs, "nested", "b.webp"), "utf8"), "thumb-b")
    assert.equal(readFileSync(path.join(root, "logs", "main-focus-daemon.log"), "utf8"), "daemon-log\n")
    assert.equal(readFileSync(path.join(root, "logs", "main-focus-daemon-restart.log"), "utf8"), "restart-log\n")
    assert.equal(existsSync(path.join(home, "media-thumbs")), false)
    assert.equal(existsSync(path.join(home, "focus-daemon.log")), false)
    assertUntouched(root, home)
    const marker = JSON.parse(readFileSync(path.join(root, LAYOUT_MARKER), "utf8")) as { version: number; layout: string; migratedAt: string }
    assert.equal(marker.version, LAYOUT_VERSION)
    assert.equal(marker.layout, "unified")
    assert.equal(marker.migratedAt, now.toISOString())
    assert.equal(statSync(path.join(root, LAYOUT_MARKER)).mode & 0o777, 0o600)
    assert.equal(statSync(path.join(root, "cache")).mode & 0o777, 0o700)

    const again = migrateDataLayout({ root, env: {}, moveLogs: true, now })
    assert.equal(again.moved, 0)
    assert.equal(again.failed, 0)
    assert.equal(again.errors.length, 0)
    assert.equal(again.actions.every((action) => action.status === "skipped" || action.status === "none"), true)
    assert.equal(readFileSync(path.join(thumbs, "a.webp"), "utf8"), "thumb-a")
    assertUntouched(root, home)
  } finally {
    cleanup()
  }
})

test("boot migration moves thumbs and the marker but leaves legacy daemon logs in place", () => {
  const root = freshRoot()
  try {
    const home = seedLegacy(root)
    const errors = migrateLayoutOnBoot(root, "main", {})
    assert.deepEqual(errors, [])
    assert.equal(existsSync(path.join(root, "cache", "media-thumbs", "main", "a.webp")), true)
    assert.equal(existsSync(path.join(home, "focus-daemon.log")), true)
    assert.equal(existsSync(path.join(root, "logs", "main-focus-daemon.log")), false)
    assert.equal(existsSync(path.join(root, LAYOUT_MARKER)), true)
    const inspection = inspectDataLayout({ root, env: {} })
    assert.deepEqual(inspection.legacy.thumbs, [])
    assert.deepEqual(inspection.legacy.logs, ["main"])
    assert.equal(inspection.marker.version, LAYOUT_VERSION)
  } finally {
    cleanup()
  }
})

test("a failed move keeps the legacy source intact and reports the failure", () => {
  const root = freshRoot()
  try {
    const home = seedLegacy(root)
    mkdirSync(path.join(root, "cache"), { recursive: true })
    writeFileSync(path.join(root, "cache", "media-thumbs"), "blocker")
    const result = migrateDataLayout({ root, env: {}, moveLogs: false })
    assert.equal(result.moved, 0)
    assert.equal(result.failed, 1)
    assert.equal(result.errors.length, 1)
    assert.match(result.errors[0] ?? "", /media-thumbs \(main\)/u)
    assert.equal(existsSync(path.join(root, LAYOUT_MARKER)), false)
    assert.equal(result.marker.written, false)
    assert.equal(existsSync(path.join(home, "media-thumbs", "a.webp")), true)
    assert.equal(existsSync(path.join(home, "media-thumbs", "nested", "b.webp")), true)
    assert.equal(readFileSync(path.join(home, "media-thumbs", "a.webp"), "utf8"), "thumb-a")
    assertUntouched(root, home)
  } finally {
    cleanup()
  }
})

test("offline migration refuses while an agent lock is held and changes nothing", () => {
  const root = freshRoot()
  try {
    const home = seedLegacy(root)
    writeFileSync(path.join(home, "lock"), `${JSON.stringify({ pid: process.pid, startedAt: "2026-01-01T00:00:00.000Z", owner: "server", bootId: "" })}\n`)
    const result = migrateDataLayout({ root, env: {}, moveLogs: true, requireOffline: true })
    assert.deepEqual(result.busy, ["main"])
    assert.equal(result.moved, 0)
    assert.equal(result.errors.length, 1)
    assert.match(result.errors[0] ?? "", /busy/u)
    assert.equal(existsSync(path.join(home, "media-thumbs", "a.webp")), true)
    assert.equal(existsSync(path.join(home, "focus-daemon.log")), true)
    assert.equal(existsSync(path.join(root, LAYOUT_MARKER)), false)
    assertUntouched(root, home)
  } finally {
    cleanup()
  }
})

test("the data migrate CLI returns non-zero on a dry-run failure case only when files fail, and prints actions", () => {
  const root = freshRoot()
  try {
    const home = seedLegacy(root)
    const lines: string[] = []
    const errors: string[] = []
    const dry = runDataMigrateCommand({ root, env: {}, json: false, dryRun: true, write: (line) => lines.push(line), fail: (line) => errors.push(line) })
    assert.equal(dry, 0)
    assert.match(lines.join("\n"), /ctrl data migrate .* \(dry run\): moved 0/u)
    assert.match(lines.join("\n"), /would move/u)
    assert.equal(existsSync(path.join(home, "media-thumbs", "a.webp")), true)
    const applied = runDataMigrateCommand({ root, env: {}, json: true, write: (line) => lines.push(line), fail: (line) => errors.push(line) })
    assert.equal(applied, 0)
    const payload = JSON.parse(lines.at(-1) ?? "{}") as { moved: number; marker: { written: boolean } }
    assert.equal(payload.moved, 3)
    assert.equal(payload.marker.written, true)
    assert.equal(errors.length, 0)
  } finally {
    cleanup()
  }
})

test("server boot migrates legacy thumbs under the data root and creates cache and logs", async () => {
  const { startServer } = await import("../../src/server/server.ts")
  const root = freshRoot()
  try {
    const home = path.join(root, "agents", "main")
    mkdirSync(path.join(home, "media-thumbs"), { recursive: true })
    writeFileSync(path.join(home, "media-thumbs", "legacy.webp"), "legacy-thumb")
    const running = await startServer({
      root,
      agent: "main",
      workspace: root,
      port: 0,
      host: "127.0.0.1",
      model: "test-model",
      dream: false,
      env: {},
    })
    try {
      assert.equal(running.ctx.root, root)
      assert.equal(running.ctx.agentHome, home)
      assert.equal(readFileSync(path.join(root, "cache", "media-thumbs", "main", "legacy.webp"), "utf8"), "legacy-thumb")
      assert.equal(existsSync(path.join(home, "media-thumbs")), false)
      assert.equal(statSync(path.join(root, "cache")).mode & 0o777, 0o700)
      assert.equal(statSync(path.join(root, "logs")).mode & 0o777, 0o700)
      assert.equal(existsSync(path.join(root, LAYOUT_MARKER)), true)
    } finally {
      await running.close()
    }
  } finally {
    cleanup()
  }
})

test("server boot honors CTRL_DATA_DIR without --root and writes all state under that root", async () => {
  const { startServer } = await import("../../src/server/server.ts")
  const root = freshRoot()
  try {
    const env = { CTRL_DATA_DIR: root }
    const running = await startServer({
      agent: "main",
      workspace: root,
      port: 0,
      host: "127.0.0.1",
      model: "test-model",
      dream: false,
      env,
    })
    try {
      assert.equal(running.ctx.root, root)
      assert.equal(running.ctx.agentHome, path.join(root, "agents", "main"))
      assert.equal(existsSync(path.join(root, "agents", "main", "agent.json")), true)
      assert.equal(existsSync(path.join(root, "agents", "main", "memory.db")), true)
      assert.equal(existsSync(path.join(root, "pi-agent", "settings.json")), true)
      assert.equal(existsSync(path.join(root, "cache")), true)
      assert.equal(existsSync(path.join(root, "logs")), true)
      assert.equal(existsSync(path.join(root, "auth-token")), true)
      assert.equal(existsSync(path.join(root, LAYOUT_MARKER)), true)
    } finally {
      await running.close()
    }
  } finally {
    cleanup()
  }
})
