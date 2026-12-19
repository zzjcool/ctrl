import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import { upsertFocus } from "../../src/memory/focus.ts"
import { seedConfigFileSettings } from "../../src/server/cli-seeds.ts"
import { handleMemoryRoutes } from "../../src/server/memory-routes.ts"
import type { AppContext } from "../../src/server/routes.ts"
import {
  SettingsError,
  clearSettingsCache,
  deleteSetting,
  getIntSetting,
  isOverridden,
  setSettings,
} from "../../src/settings/settings.ts"
import { rmTreeSync } from "../support/scratch.ts"

interface Harness {
  db: DatabaseSync
  home: string
  ctx: AppContext
  close(): void
}

interface Reply {
  status: number
  json: Record<string, any>
}

function harness(): Harness {
  clearSettingsCache()
  const home = mkdtempSync(path.join(tmpdir(), "work-queue-limit-"))
  const db = openMemoryDb(":memory:")
  const ctx = { agentHome: home, memory: { handle: () => db } } as unknown as AppContext
  return {
    db,
    home,
    ctx,
    close() {
      this.db.close()
      clearSettingsCache()
      rmTreeSync(home)
    },
  }
}

function fakeRequest(): IncomingMessage {
  return {
    async *[Symbol.asyncIterator]() {},
  } as unknown as IncomingMessage
}

async function call(h: Harness, method: string, query = ""): Promise<Reply> {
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
  const response = raw as unknown as ServerResponse
  const url = new URL(`http://127.0.0.1/api/focus${query}`)
  await handleMemoryRoutes(fakeRequest(), response, h.ctx, url, method, ["", "focus"])
  return { status, json: payload === "" ? {} : (JSON.parse(payload) as Record<string, any>) }
}

function seedOpen(h: Harness, count: number): void {
  for (let index = 0; index < count; index += 1) {
    upsertFocus(h.db, {
      id: `foc-queue-${String(index).padStart(2, "0")}`,
      text: `待做 ${index}`,
      state: "open",
      accept: "验收通过",
      now: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
    })
  }
}

function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(path.join(tmpdir(), "work-queue-config-"))
  try {
    return fn(dir)
  } finally {
    rmTreeSync(dir)
  }
}

function scratchDb(): DatabaseSync {
  clearSettingsCache()
  return openMemoryDb(":memory:")
}

test("workQueueLimit defaults to 50", () => {
  clearSettingsCache()
  try {
    assert.equal(getIntSetting("workQueueLimit"), 50)
    assert.equal(isOverridden("workQueueLimit"), false)
  } finally {
    clearSettingsCache()
  }
})

test("workQueueLimit clamps out of range values, rejects invalid types and resets to 50", () => {
  const db = scratchDb()
  try {
    const low = setSettings(db, { workQueueLimit: 0 })
    assert.equal(getIntSetting("workQueueLimit"), 1)
    assert.deepEqual(low.clamped, [{ key: "workQueueLimit", requested: 0, applied: 1 }])

    const high = setSettings(db, { workQueueLimit: 10_000 })
    assert.equal(getIntSetting("workQueueLimit"), 999)
    assert.deepEqual(high.clamped, [{ key: "workQueueLimit", requested: 10_000, applied: 999 }])

    assert.throws(
      () => setSettings(db, { workQueueLimit: "3" }),
      (error: unknown) => error instanceof SettingsError && error.status === 400,
    )
    assert.throws(
      () => setSettings(db, { workQueueLimit: true }),
      (error: unknown) => error instanceof SettingsError && error.status === 400,
    )

    setSettings(db, { workQueueLimit: 3.7 })
    assert.equal(getIntSetting("workQueueLimit"), 3)

    deleteSetting(db, "workQueueLimit")
    assert.equal(getIntSetting("workQueueLimit"), 50)
    assert.equal(isOverridden("workQueueLimit"), false)
  } finally {
    db.close()
    clearSettingsCache()
  }
})

test("workQueueLimit changes take effect on the next panel and focus list requests", async () => {
  const h = harness()
  try {
    seedOpen(h, 12)

    const panelDefault = await call(h, "GET", "?view=panel&finished=0")
    assert.equal(panelDefault.status, 200)
    assert.equal(panelDefault.json.workQueueLimit, 50)
    assert.equal((panelDefault.json.items as unknown[]).length, 12)
    assert.equal(panelDefault.json.unreadCount, 0)
    assert.equal(panelDefault.json.finishedTotal, 0)

    const listDefault = await call(h, "GET", "")
    assert.equal(listDefault.status, 200)
    assert.equal((listDefault.json.items as unknown[]).length, 12)

    setSettings(h.db, { workQueueLimit: 3 })
    const panelSmall = await call(h, "GET", "?view=panel&finished=0")
    assert.equal(panelSmall.status, 200)
    assert.equal(panelSmall.json.workQueueLimit, 3)
    assert.equal((panelSmall.json.items as unknown[]).length, 12)

    const listThree = await call(h, "GET", "")
    assert.equal(listThree.status, 200)
    assert.equal((listThree.json.items as unknown[]).length, 3)

    setSettings(h.db, { workQueueLimit: 8 })
    const listEight = await call(h, "GET", "")
    assert.equal(listEight.status, 200)
    assert.equal((listEight.json.items as unknown[]).length, 8)

    const listAll = await call(h, "GET", "?limit=all")
    assert.equal(listAll.status, 200)
    assert.equal((listAll.json.items as unknown[]).length, 12)
  } finally {
    h.close()
  }
})

test("seedConfigFileSettings reads top-level workQueueLimit", () => {
  withTempDir((dir) => {
    writeFileSync(path.join(dir, "config.json"), JSON.stringify({ workQueueLimit: 77 }))
    const db = scratchDb()
    try {
      seedConfigFileSettings(db, dir)
      assert.equal(getIntSetting("workQueueLimit"), 77)
      assert.equal(isOverridden("workQueueLimit"), true)
    } finally {
      db.close()
      clearSettingsCache()
    }
  })
})

test("seedConfigFileSettings does not overwrite an explicit setting", () => {
  withTempDir((dir) => {
    writeFileSync(path.join(dir, "config.json"), JSON.stringify({ workQueueLimit: 77 }))
    const db = scratchDb()
    try {
      setSettings(db, { workQueueLimit: 9 })
      seedConfigFileSettings(db, dir)
      assert.equal(getIntSetting("workQueueLimit"), 9)
    } finally {
      db.close()
      clearSettingsCache()
    }
  })
})

test("seedConfigFileSettings supports workQueue.max and workQueue.limit with clamping", () => {
  withTempDir((dir) => {
    writeFileSync(path.join(dir, "config.json"), JSON.stringify({ workQueue: { max: 66 } }))
    const maxDb = scratchDb()
    try {
      seedConfigFileSettings(maxDb, dir)
      assert.equal(getIntSetting("workQueueLimit"), 66)
    } finally {
      maxDb.close()
      clearSettingsCache()
    }

    writeFileSync(path.join(dir, "config.json"), JSON.stringify({ workQueue: { limit: 55 } }))
    const limitDb = scratchDb()
    try {
      seedConfigFileSettings(limitDb, dir)
      assert.equal(getIntSetting("workQueueLimit"), 55)
    } finally {
      limitDb.close()
      clearSettingsCache()
    }

    writeFileSync(path.join(dir, "config.json"), JSON.stringify({ workQueueLimit: 10_000 }))
    const highDb = scratchDb()
    try {
      seedConfigFileSettings(highDb, dir)
      assert.equal(getIntSetting("workQueueLimit"), 999)
    } finally {
      highDb.close()
      clearSettingsCache()
    }
  })
})

test("seedConfigFileSettings ignores missing or invalid config files and keeps the default 50", () => {
  withTempDir((dir) => {
    const configPath = path.join(dir, "config.json")
    const cases: Array<string | undefined> = [
      undefined,
      "{",
      "[]",
      JSON.stringify({ workQueueLimit: "77" }),
      JSON.stringify({ workQueueLimit: 1.5 }),
      JSON.stringify({ workQueueLimit: true }),
      JSON.stringify({ workQueue: { max: "66" } }),
      JSON.stringify({ workQueue: { limit: 1.2 } }),
    ]
    for (const content of cases) {
      if (content === undefined) rmSync(configPath, { force: true })
      else writeFileSync(configPath, content)
      const db = scratchDb()
      try {
        assert.doesNotThrow(() => seedConfigFileSettings(db, dir))
        assert.equal(getIntSetting("workQueueLimit"), 50)
        assert.equal(isOverridden("workQueueLimit"), false)
      } finally {
        db.close()
        clearSettingsCache()
      }
    }
  })
})
