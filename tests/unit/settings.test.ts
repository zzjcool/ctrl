import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { DEFAULT_MAX_RECALL, REPLAY_TOOL_CHARS, replayToolOutput } from "../../src/engine/sdk-agent.ts"
import { DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT } from "../../src/jobs/store.ts"
import { openMemoryDb, readMeta, writeMeta } from "../../src/memory/db.ts"
import { clampListLimit } from "../../src/server/job-routes.ts"
import { handleApiRequest } from "../../src/server/routes.ts"
import type { AppContext } from "../../src/server/routes.ts"
import {
  SettingsError,
  clearSettingsCache,
  deleteSetting,
  getIntSetting,
  getSetting,
  loadSettings,
  setSettings,
  settingDbKey,
} from "../../src/settings/settings.ts"

const EXPECTED_KEYS = [
  "jobStatusWaitMs",
  "jobStatusMaxWaitMs",
  "maxRecall",
  "recallBlockMaxChars",
  "maxSearchChars",
  "maxSearchQueries",
  "replayToolChars",
  "wakeTailLines",
  "maxPendingAttempts",
  "pendingRetryMs",
  "jobsListLimit",
  "jobsListLimitMax",
  "compactionReserveTokens",
  "sdkMaxTokens",
]

function scratchDb(): DatabaseSync {
  clearSettingsCache()
  return openMemoryDb(":memory:")
}

function storedRows(db: DatabaseSync): Array<[unknown, unknown]> {
  const rows = db.prepare("SELECT key, value FROM meta WHERE substr(key, 1, 8) = 'setting.'").all() as Array<
    Record<string, unknown>
  >
  return rows.map((row) => [row.key, row.value])
}

function rejected(status: number): (error: unknown) => boolean {
  return (error: unknown) => error instanceof SettingsError && error.status === status
}

function fakeRequest(method: string, url: string, body?: unknown): IncomingMessage {
  const text = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body)
  const chunks = text === "" ? [] : [Buffer.from(text, "utf8")]
  return {
    method,
    url,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  } as unknown as IncomingMessage
}

interface Reply {
  status: number
  json: Record<string, unknown>
}

async function callSettings(db: DatabaseSync | undefined, method: string, body?: unknown): Promise<Reply> {
  let status = 0
  let payload = ""
  const raw = {
    writableEnded: false,
    writeHead(code: number) {
      status = code
      return raw
    },
    end(chunk?: string) {
      payload = typeof chunk === "string" ? chunk : ""
      raw.writableEnded = true
      return raw
    },
  }
  const ctx = { memory: { handle: () => db } } as unknown as AppContext
  await handleApiRequest(fakeRequest(method, "/api/settings", body), raw as unknown as ServerResponse, ctx)
  return { status, json: payload === "" ? {} : (JSON.parse(payload) as Record<string, unknown>) }
}

test("a written setting takes effect in the same process without rebuilding anything", () => {
  const db = scratchDb()
  try {
    assert.equal(getSetting("maxRecall"), DEFAULT_MAX_RECALL)
    setSettings(db, { maxRecall: 3 })
    assert.equal(getSetting("maxRecall"), 3)
    assert.equal(getIntSetting("maxRecall"), 3)
    assert.equal(readMeta(db, settingDbKey("maxRecall")), "3")
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("an out of range value is clamped, stored clamped and reported as clamped", () => {
  const db = scratchDb()
  try {
    const written = setSettings(db, { maxRecall: 999 })
    assert.equal(getSetting("maxRecall"), 50)
    assert.deepEqual(written.clamped, [{ key: "maxRecall", requested: 999, applied: 50 }])
    assert.equal(readMeta(db, settingDbKey("maxRecall")), "50")
    assert.equal(storedRows(db).length, 1)
    assert.deepEqual(storedRows(db), [["setting.maxRecall", "50"]])
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("a setting that was never written falls back to the constant, and a delete returns to it", () => {
  const db = scratchDb()
  try {
    assert.equal(getSetting("maxRecall"), DEFAULT_MAX_RECALL)
    assert.equal(getSetting("jobsListLimit"), DEFAULT_LIST_LIMIT)
    assert.equal(getSetting("jobsListLimitMax"), MAX_LIST_LIMIT)
    setSettings(db, { maxRecall: 2 })
    assert.equal(getSetting("maxRecall"), 2)
    deleteSetting(db, "maxRecall")
    assert.equal(getSetting("maxRecall"), DEFAULT_MAX_RECALL)
    assert.equal(readMeta(db, settingDbKey("maxRecall")), undefined)
    assert.deepEqual(storedRows(db), [])
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("a setting outside the registry is rejected and never reaches the database", async () => {
  const db = scratchDb()
  try {
    for (const name of ["devMode", "SDK_CONTEXT_WINDOW", "protectedPaths", "setting.devMode"]) {
      assert.throws(() => setSettings(db, { [name]: true }), rejected(400), `${name} must not be writable`)
    }
    assert.throws(() => setSettings(db, { maxRecall: 2, devMode: true }), rejected(400))
    assert.equal(readMeta(db, settingDbKey("devMode")), undefined)
    assert.equal(readMeta(db, settingDbKey("SDK_CONTEXT_WINDOW")), undefined)
    assert.equal(readMeta(db, settingDbKey("protectedPaths")), undefined)
    assert.equal(readMeta(db, settingDbKey("maxRecall")), undefined, "a rejected patch must not write the valid keys either")
    assert.deepEqual(storedRows(db), [])

    const reply = await callSettings(db, "POST", { values: { devMode: true } })
    assert.equal(reply.status, 400)
    assert.equal(typeof reply.json.error, "string")
    assert.equal(readMeta(db, settingDbKey("devMode")), undefined)
    assert.deepEqual(storedRows(db), [])
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("a value that is not a number is rejected and nothing is written", async () => {
  const db = scratchDb()
  try {
    assert.throws(() => setSettings(db, { maxRecall: "abc" }), rejected(400))
    assert.throws(() => setSettings(db, { maxRecall: null }), rejected(400))
    assert.throws(() => setSettings(db, { maxRecall: true }), rejected(400))
    assert.deepEqual(storedRows(db), [])

    const reply = await callSettings(db, "POST", { values: { maxRecall: "abc" } })
    assert.equal(reply.status, 400)
    assert.equal(typeof reply.json.error, "string")
    assert.deepEqual(storedRows(db), [])

    const untyped = await callSettings(db, "POST", { maxRecall: 1 })
    assert.equal(untyped.status, 400)
    assert.deepEqual(storedRows(db), [])
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("the job list default can never exceed the list hard cap", () => {
  const db = scratchDb()
  try {
    setSettings(db, { jobsListLimitMax: 10 })
    assert.equal(getIntSetting("jobsListLimitMax"), 10)

    const clamped = setSettings(db, { jobsListLimit: 50 })
    assert.equal(getIntSetting("jobsListLimit"), 10)
    assert.deepEqual(clamped.clamped, [{ key: "jobsListLimit", requested: 50, applied: 10 }])
    assert.equal(readMeta(db, settingDbKey("jobsListLimit")), "10")
    assert.equal(clampListLimit(null), 10)
    assert.equal(clampListLimit("50"), 10)
    assert.equal(clampListLimit("3"), 3)

    clearSettingsCache()
    loadSettings(db)
    const both = setSettings(db, { jobsListLimit: 80, jobsListLimitMax: 6 })
    assert.equal(getIntSetting("jobsListLimit"), 6)
    assert.equal(getIntSetting("jobsListLimitMax"), 6)
    assert.deepEqual(both.clamped, [{ key: "jobsListLimit", requested: 80, applied: 6 }])
    assert.equal(readMeta(db, settingDbKey("jobsListLimit")), "6")
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("GET /api/settings returns the full spec of every setting", async () => {
  const db = scratchDb()
  try {
    const reply = await callSettings(db, "GET")
    assert.equal(reply.status, 200)
    const settings = reply.json.settings as Array<Record<string, unknown>>
    assert.equal(Array.isArray(settings), true)
    assert.deepEqual(
      settings.map((entry) => entry.key),
      EXPECTED_KEYS,
    )
    for (const entry of settings) {
      assert.equal(typeof entry.group, "string")
      assert.equal(entry.kind, "int")
      assert.equal(typeof entry.label, "string")
      assert.equal((entry.label as string).length > 0, true, `${String(entry.key)} needs a label`)
      assert.equal(typeof entry.notes, "string")
      assert.equal((entry.notes as string).length > 40, true, `${String(entry.key)} needs real notes`)
      assert.match(entry.notes as string, /默认/, `${String(entry.key)} notes must name the default`)
      assert.match(entry.notes as string, /调大/, `${String(entry.key)} notes must say what raising it does`)
      assert.match(entry.notes as string, /调小/, `${String(entry.key)} notes must say what lowering it does`)
      assert.equal(typeof entry.fallback, "number")
      assert.equal(typeof entry.min, "number")
      assert.equal(typeof entry.max, "number")
      assert.equal(entry.overridden, false)
      assert.equal(entry.value, entry.fallback)
      assert.equal(typeof entry.unit, "string")
    }
    const byKey = new Map(settings.map((entry) => [String(entry.key), entry]))
    assert.equal(byKey.get("maxRecall")?.fallback, DEFAULT_MAX_RECALL)
    assert.equal(byKey.get("jobsListLimit")?.fallback, DEFAULT_LIST_LIMIT)
    assert.equal(byKey.get("jobsListLimitMax")?.fallback, MAX_LIST_LIMIT)
    assert.equal(byKey.get("replayToolChars")?.fallback, REPLAY_TOOL_CHARS)
    assert.equal(byKey.get("pendingRetryMs")?.restartRequired, true)
    assert.equal(byKey.get("maxRecall")?.restartRequired, undefined)
    assert.deepEqual(storedRows(db), [], "a read must not copy defaults into the database")

    const written = await callSettings(db, "POST", { values: { maxRecall: 3 } })
    assert.equal(written.status, 200)
    assert.deepEqual(written.json.clamped, [])
    const after = (written.json.settings as Array<Record<string, unknown>>).find((entry) => entry.key === "maxRecall")
    assert.equal(after?.value, 3)
    assert.equal(after?.fallback, DEFAULT_MAX_RECALL)
    assert.equal(after?.overridden, true)
    assert.deepEqual(storedRows(db), [["setting.maxRecall", "3"]])
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("the settings endpoint refuses bodies it cannot read and methods it does not serve", async () => {
  const db = scratchDb()
  try {
    for (const body of [{}, { values: null }, { values: [1] }, { values: "nope" }, "not json {"]) {
      const reply = await callSettings(db, "POST", body)
      assert.equal(reply.status, 400, `body ${JSON.stringify(body)} must be a 400`)
      assert.equal(typeof reply.json.error, "string")
    }
    const removed = await callSettings(db, "DELETE")
    assert.equal(removed.status, 405)
    assert.deepEqual(storedRows(db), [])
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("a stored override survives a process restart", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-settings-"))
  const file = path.join(home, "memory.db")
  try {
    const first = openMemoryDb(file)
    clearSettingsCache()
    setSettings(first, { maxRecall: 3, jobsListLimitMax: 42 })
    first.close()

    clearSettingsCache()
    assert.equal(getSetting("maxRecall"), DEFAULT_MAX_RECALL)

    const second = openMemoryDb(file)
    try {
      loadSettings(second)
      assert.equal(getSetting("maxRecall"), 3)
      assert.equal(getSetting("jobsListLimitMax"), 42)
    } finally {
      second.close()
    }
  } finally {
    clearSettingsCache()
  }
})

test("junk rows in the database are ignored instead of leaking into the cache", () => {
  const db = scratchDb()
  try {
    writeMeta(db, settingDbKey("maxRecall"), "not-a-number")
    writeMeta(db, settingDbKey("sdkMaxTokens"), "999999999")
    writeMeta(db, settingDbKey("devMode"), "1")
    loadSettings(db)
    assert.equal(getSetting("maxRecall"), DEFAULT_MAX_RECALL)
    assert.equal(getSetting("sdkMaxTokens"), 65_536)
    assert.equal(readMeta(db, settingDbKey("devMode")), "1")
    assert.throws(() => getSetting("devMode"), rejected(400))
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("the replayed tool output follows the setting, not the frozen constant", () => {
  const db = scratchDb()
  try {
    const big = "x".repeat(9_000)
    assert.equal(replayToolOutput(big).length <= REPLAY_TOOL_CHARS + 200, true)
    setSettings(db, { replayToolChars: 100 })
    const replayed = replayToolOutput(big)
    assert.equal(replayed.length <= 100 + 200, true, `the replay must follow the new cap, got ${replayed.length}`)
    assert.match(replayed, /truncated/)
  } finally {
    db.close()
    clearSettingsCache()
  }
})
