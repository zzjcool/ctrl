import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, before, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import {
  appendFocusMessage,
  createActorFocus,
  updateActorFocusState,
  updateActorFocusStatus,
} from "../../src/memory/focus-actor-ledger.ts"
import { ensureFocusArchiveTable } from "../../src/memory/focus-archive.ts"
import { getFocus } from "../../src/memory/focus.ts"
import { SCHEMA_VERSION, migrate, openMemoryDb, schemaVersion } from "../../src/memory/db.ts"
import { updateFocusDeliveryRow } from "../../src/memory/store-focus.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { focusStatsOf, focusStatsView } from "../../src/server/focus-stats.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { FocusSpeedTracker, GlobalTokenSpeed } from "../../src/server/token-speed.ts"
import { rmTree } from "../support/scratch.ts"

const STAMP = "2026-01-01T00:00:00.000Z"

const AGENT = "focus-stats"

interface Reply {
  status: number
  headers: Record<string, string | string[] | undefined>
  text: string
  json: any
}

interface Fixture {
  running: RunningServer
  runtime: FakeFocusActorRuntime
  root: string
  workspace: string
}

let fixture: Fixture

function idleLlm(): LlmClient {
  return {
    model: "fake-model",
    async complete(_request: LlmCompleteRequest): Promise<LlmResponse> {
      return {
        text: "(nothing to do)",
        toolCalls: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: "stop",
      }
    },
  }
}

before(async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-focus-stats-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-focus-stats-work-"))
  const runtime = new FakeFocusActorRuntime()
  const running = await startServer({
    root,
    agent: AGENT,
    workspace,
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    dream: false,
    scheduler: { debounceMs: 60_000 },
    createLlm: () => idleLlm(),
    focusRuntime: runtime,
  })
  fixture = { running, runtime, root, workspace }
})

after(async () => {
  await fixture.running.close()
  await rmTree(fixture.root)
  await rmTree(fixture.workspace)
})

function send(method: string, requestPath: string, body?: unknown): Promise<Reply> {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  return new Promise<Reply>((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: fixture.running.port,
        method,
        path: requestPath,
        headers:
          payload === undefined
            ? {}
            : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8")
          let json: unknown
          try {
            json = JSON.parse(text)
          } catch {
            json = undefined
          }
          resolve({ status: response.statusCode ?? 0, headers: response.headers, text, json })
        })
      },
    )
    req.on("error", reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

function columnsOf(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>).map((row) =>
    String(row.name ?? ""),
  )
}

test("focusStatsOf covers doing, done, legacy terminal states, missing starts and tps null", () => {
  const started = STAMP
  assert.deepEqual(
    focusStatsOf({
      state: "doing",
      createdAt: started,
      updatedAt: "2026-01-01T00:00:20.000Z",
      usage: { totalTokens: 120 },
      tps: 5.4,
      nowMs: Date.parse("2026-01-01T00:00:10.000Z"),
    }),
    { tokens: 120, startedAt: started, endedAt: null, durationMs: 10000, tps: 5 },
  )
  assert.deepEqual(
    focusStatsOf({
      state: "done",
      createdAt: started,
      deliveredAt: "2026-01-01T00:00:12.000Z",
      updatedAt: "2026-01-01T00:00:20.000Z",
      usage: { promptTokens: 80, completionTokens: 20 },
      tps: 9,
      nowMs: Date.parse("2026-01-01T00:00:30.000Z"),
    }),
    {
      tokens: 100,
      startedAt: started,
      endedAt: "2026-01-01T00:00:12.000Z",
      durationMs: 12000,
      tps: null,
    },
  )
  assert.deepEqual(
    focusStatsOf({
      state: "dropped",
      createdAt: started,
      updatedAt: "2026-01-01T00:00:08.000Z",
      usage: { promptTokens: 3, completionTokens: 4 },
    }),
    { tokens: 7, startedAt: started, endedAt: "2026-01-01T00:00:08.000Z", durationMs: 8000, tps: null },
  )
  assert.deepEqual(
    focusStatsOf({
      state: "failed",
      createdAt: started,
      updatedAt: "2026-01-01T00:00:05.000Z",
      usage: { totalTokens: 12.9 },
      tps: 3,
    }),
    { tokens: 12, startedAt: started, endedAt: "2026-01-01T00:00:05.000Z", durationMs: 5000, tps: null },
  )
  assert.deepEqual(
    focusStatsOf({ state: "doing", usage: { totalTokens: 5 }, nowMs: 1000 }),
    { tokens: 5, startedAt: null, endedAt: null, durationMs: null, tps: null },
  )
  assert.equal(focusStatsOf({ state: "doing", createdAt: started, tps: 2.6, nowMs: Date.parse(started) }).tps, 3)
  assert.equal(focusStatsOf({ state: "doing", createdAt: started, tps: -4, nowMs: Date.parse(started) }).tps, 0)
  assert.equal(focusStatsOf({ state: "open", createdAt: started, tps: 8, nowMs: Date.parse(started) }).tps, null)
  assert.equal(focusStatsOf({ state: "doing", createdAt: started, nowMs: Date.parse(started) - 5000 }).durationMs, 0)
})

test("migration 57 adds created_at and createActorFocus writes it", () => {
  const db = openMemoryDb(":memory:")
  try {
    assert.equal(SCHEMA_VERSION, 57)
    assert.ok(columnsOf(db, "focus").includes("created_at"))
    ensureFocusArchiveTable(db)
    assert.ok(columnsOf(db, "focus_archive").includes("created_at"))
    const stamp = "2026-02-02T03:04:05.000Z"
    createActorFocus(db, {
      id: "foc-created-at",
      title: "created at",
      goal: "write created_at",
      cwd: "/work",
      sessionDir: "/tmp/session",
      checks: [],
      deployRequired: false,
      now: stamp,
    })
    const raw = db.prepare("SELECT created_at FROM focus WHERE id = ?").get("foc-created-at") as Record<
      string,
      unknown
    >
    assert.equal(raw.created_at, stamp)
    assert.equal(getFocus(db, "foc-created-at")?.createdAt, stamp)
    db.prepare("UPDATE focus SET updated_at = ? WHERE id = ?").run("2026-02-03T03:04:05.000Z", "foc-created-at")
    assert.equal(getFocus(db, "foc-created-at")?.createdAt, stamp)
  } finally {
    db.close()
  }
})

test("legacy focus and archive rows gain created_at and backfill from the earliest focus message", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ctrl-focus-created-at-"))
  const file = path.join(dir, "memory.db")
  try {
    const legacy = new DatabaseSync(file)
    legacy.exec(
      "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)",
    )
    legacy.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
    legacy.exec("CREATE TABLE focus (id TEXT PRIMARY KEY, text TEXT, state TEXT, updated_at TEXT)")
    legacy.exec("CREATE TABLE focus_archive (archived_at TEXT NOT NULL, id TEXT PRIMARY KEY, state TEXT)")
    legacy.exec(
      "CREATE TABLE focus_messages (id TEXT PRIMARY KEY, focus_id TEXT NOT NULL, seq INTEGER, sender TEXT, mode TEXT, text TEXT, meta TEXT, created_at TEXT NOT NULL)",
    )
    const applied = legacy.prepare("INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)")
    for (let version = 1; version <= 55; version += 1) applied.run(version, `legacy-${version}`, STAMP)
    legacy.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '55')").run()
    legacy.prepare("INSERT INTO focus(id, text, state, updated_at) VALUES (?, ?, ?, ?)").run(
      "foc-legacy-live",
      "live",
      "doing",
      "2026-01-02T00:00:00.000Z",
    )
    legacy
      .prepare("INSERT INTO focus_archive(archived_at, id, state) VALUES (?, ?, ?)")
      .run("2026-01-03T00:00:00.000Z", "foc-legacy-arch", "done")
    legacy
      .prepare("INSERT INTO focus_messages(id, focus_id, created_at) VALUES (?, ?, ?), (?, ?, ?)")
      .run(
        "m1",
        "foc-legacy-live",
        "2026-01-01T00:00:00.000Z",
        "m2",
        "foc-legacy-live",
        "2026-01-01T01:00:00.000Z",
      )
    legacy
      .prepare("INSERT INTO focus_messages(id, focus_id, created_at) VALUES (?, ?, ?)")
      .run("m3", "foc-legacy-arch", "2026-01-01T02:00:00.000Z")
    legacy.close()
    const db = openMemoryDb(file)
    try {
      assert.equal(schemaVersion(db), SCHEMA_VERSION)
      assert.equal(columnsOf(db, "focus").includes("created_at"), true)
      assert.equal(columnsOf(db, "focus_archive").includes("created_at"), true)
      const live = db.prepare("SELECT created_at FROM focus WHERE id = ?").get("foc-legacy-live") as Record<
        string,
        unknown
      >
      assert.equal(live.created_at, "2026-01-01T00:00:00.000Z")
      const archived = db
        .prepare("SELECT created_at FROM focus_archive WHERE id = ?")
        .get("foc-legacy-arch") as Record<string, unknown>
      assert.equal(archived.created_at, "2026-01-01T02:00:00.000Z")
      migrate(db)
      assert.equal(getFocus(db, "foc-legacy-live")?.createdAt, "2026-01-01T00:00:00.000Z")
    } finally {
      db.close()
    }
  } finally {
    await rmTree(dir)
  }
})

test("migrating backfills emptied created_at columns from focus_messages for live and archived rows", () => {
  const db = openMemoryDb(":memory:")
  try {
    createActorFocus(db, {
      id: "foc-backfill",
      title: "backfill",
      goal: "restore created_at",
      cwd: "/work",
      sessionDir: "/tmp/session",
      checks: [],
      deployRequired: false,
      now: "2026-04-01T00:00:00.000Z",
    })
    appendFocusMessage(db, {
      focusId: "foc-backfill",
      sender: "human",
      mode: "normal",
      text: "first",
      now: "2026-03-01T00:00:00.000Z",
    })
    appendFocusMessage(db, {
      focusId: "foc-backfill",
      sender: "human",
      mode: "normal",
      text: "second",
      now: "2026-03-01T01:00:00.000Z",
    })
    db.prepare("UPDATE focus SET created_at = NULL WHERE id = ?").run("foc-backfill")
    ensureFocusArchiveTable(db)
    db.prepare("INSERT INTO focus_archive(archived_at, id, text, state, created_at) VALUES (?, ?, ?, ?, NULL)").run(
      "2026-04-02T00:00:00.000Z",
      "foc-backfill-arch",
      "old",
      "done",
    )
    appendFocusMessage(db, {
      focusId: "foc-backfill-arch",
      sender: "human",
      mode: "normal",
      text: "archive first",
      now: "2026-02-01T00:00:00.000Z",
    })
    migrate(db)
    assert.equal(getFocus(db, "foc-backfill")?.createdAt, "2026-03-01T00:00:00.000Z")
    const archived = db
      .prepare("SELECT created_at FROM focus_archive WHERE id = ?")
      .get("foc-backfill-arch") as Record<string, unknown>
    assert.equal(archived.created_at, "2026-02-01T00:00:00.000Z")
  } finally {
    db.close()
  }
})

test("focusStatsView resolves actor state, usage and doing-only tps for live and legacy focuses", () => {
  const db = openMemoryDb(":memory:")
  try {
    let now = 1000
    const speed = new GlobalTokenSpeed({ now: () => now, windowMs: 2000 })
    const tracker = new FocusSpeedTracker(speed)
    createActorFocus(db, {
      id: "foc-view-live",
      title: "live",
      goal: "read stats",
      cwd: "/work",
      sessionDir: "/tmp/session",
      checks: [],
      deployRequired: false,
      now: STAMP,
    })
    updateActorFocusStatus(db, "foc-view-live", "running")
    tracker.event({ focusId: "foc-view-live", kind: "text", data: { delta: "a".repeat(30) } })
    const liveUsage = {
      calls: 1,
      promptTokens: 80,
      completionTokens: 20,
      cachedTokens: 0,
      steps: 1,
      totalTokens: 100,
    }
    const view = focusStatsView(
      db,
      "foc-view-live",
      tracker,
      liveUsage,
      Date.parse("2026-01-01T00:00:05.000Z"),
    )
    assert.deepEqual(view, {
      id: "foc-view-live",
      state: "doing",
      actorState: "active",
      actorStatus: "running",
      stats: { tokens: 100, startedAt: STAMP, endedAt: null, durationMs: 5000, tps: 5 },
    })
    updateActorFocusState(db, "foc-view-live", "done", { now: "2026-01-01T00:00:10.000Z" })
    updateFocusDeliveryRow(db, {
      id: "foc-view-live",
      deliveredAt: "2026-01-01T00:00:10.000Z",
      noticeSeq: null,
      noticeSummary: null,
    })
    const done = focusStatsView(
      db,
      "foc-view-live",
      tracker,
      liveUsage,
      Date.parse("2026-01-01T00:00:20.000Z"),
    )
    assert.equal(done?.state, "done")
    assert.equal(done?.actorState, "done")
    assert.equal(done?.stats.endedAt, "2026-01-01T00:00:10.000Z")
    assert.equal(done?.stats.durationMs, 10000)
    assert.equal(done?.stats.tps, null)
    db.prepare(
      "INSERT INTO focus(id, text, title, state, updated_at, created_at, source) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("foc-view-legacy", "legacy", "legacy", "dropped", "2026-01-01T00:00:08.000Z", STAMP, "user")
    const legacy = focusStatsView(db, "foc-view-legacy", tracker, undefined, Date.parse("2026-01-01T00:00:20.000Z"))
    assert.equal(legacy?.state, "dropped")
    assert.equal(legacy?.actorState, null)
    assert.equal(legacy?.actorStatus, null)
    assert.deepEqual(legacy?.stats, {
      tokens: 0,
      startedAt: STAMP,
      endedAt: "2026-01-01T00:00:08.000Z",
      durationMs: 8000,
      tps: null,
    })
    assert.equal(focusStatsView(db, "foc-missing", tracker), undefined)
    now = 4000
    assert.equal(tracker.rateFor("foc-view-live"), 0)
  } finally {
    db.close()
  }
})

test("GET /api/v1/focus/:id/stats returns the view, guards methods and exposes stats on list and detail", async () => {
  const db = fixture.running.ctx.memory.handle()
  assert.ok(db, "the server wires the memory database")
  const id = "foc-stats-doing"
  createActorFocus(db, {
    id,
    title: "stats doing",
    goal: "expose live stats",
    cwd: fixture.workspace,
    sessionDir: path.join(fixture.root, "focus-stats", id, "pi"),
    checks: [],
    deployRequired: false,
    now: STAMP,
  })
  updateActorFocusStatus(db, id, "running")
  const tracker = fixture.running.ctx.focusSpeed
  assert.ok(tracker, "the server wires FocusSpeedTracker")
  tracker.event({ focusId: id, kind: "turn_start", data: {} })
  tracker.event({ focusId: id, kind: "text", data: { delta: "a".repeat(30) } })
  const reply = await send("GET", `/api/v1/focus/${id}/stats`)
  assert.equal(reply.status, 200, reply.text)
  assert.deepEqual(Object.keys(reply.json).sort(), ["actorState", "actorStatus", "id", "state", "stats"])
  assert.equal(reply.json.id, id)
  assert.equal(reply.json.state, "doing")
  assert.equal(reply.json.actorState, "active")
  assert.equal(reply.json.actorStatus, "running")
  assert.deepEqual(Object.keys(reply.json.stats).sort(), [
    "durationMs",
    "endedAt",
    "startedAt",
    "tokens",
    "tps",
  ])
  assert.equal(reply.json.stats.tokens, 0)
  assert.equal(reply.json.stats.startedAt, STAMP)
  assert.equal(reply.json.stats.endedAt, null)
  assert.equal(typeof reply.json.stats.durationMs, "number")
  assert.ok(reply.json.stats.durationMs >= 0)
  assert.equal(reply.json.stats.tps, 5)
  const legacyPath = await send("GET", `/api/focus/${id}/stats`)
  assert.equal(legacyPath.status, 200, legacyPath.text)
  assert.equal(legacyPath.json.id, reply.json.id)
  assert.equal(legacyPath.json.state, reply.json.state)
  assert.equal(legacyPath.json.actorState, reply.json.actorState)
  assert.equal(legacyPath.json.actorStatus, reply.json.actorStatus)
  assert.equal(legacyPath.json.stats.tokens, reply.json.stats.tokens)
  assert.equal(legacyPath.json.stats.startedAt, reply.json.stats.startedAt)
  assert.equal(legacyPath.json.stats.endedAt, reply.json.stats.endedAt)
  assert.equal(legacyPath.json.stats.tps, reply.json.stats.tps)
  assert.equal(typeof legacyPath.json.stats.durationMs, "number")
  const missing = await send("GET", "/api/v1/focus/foc-missing/stats")
  assert.equal(missing.status, 404)
  const wrongMethod = await send("POST", `/api/v1/focus/${id}/stats`, {})
  assert.equal(wrongMethod.status, 405)
  const legacyId = "foc-stats-legacy"
  db.prepare(
    "INSERT INTO focus(id, text, title, state, updated_at, created_at, source) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(legacyId, "legacy", "legacy", "dropped", "2026-01-01T00:00:08.000Z", STAMP, "user")
  const legacyReply = await send("GET", `/api/v1/focus/${legacyId}/stats`)
  assert.equal(legacyReply.status, 200, legacyReply.text)
  assert.equal(legacyReply.json.state, "dropped")
  assert.equal(legacyReply.json.actorState, null)
  assert.equal(legacyReply.json.actorStatus, null)
  assert.equal(legacyReply.json.stats.tps, null)
  assert.equal(legacyReply.json.stats.startedAt, STAMP)
  assert.equal(legacyReply.json.stats.endedAt, "2026-01-01T00:00:08.000Z")
  assert.equal(legacyReply.json.stats.durationMs, 8000)
})

test("focus list and detail expose stats for legacy focuses", async () => {
  const db = fixture.running.ctx.memory.handle()
  assert.ok(db, "the server wires the memory database")
  const id = "foc-stats-legacy-list"
  db.prepare(
    "INSERT INTO focus(id, text, title, state, updated_at, created_at, source) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(id, "legacy", "legacy", "dropped", "2026-01-01T00:00:08.000Z", STAMP, "user")
  const list = await send("GET", "/api/v1/focus?all=1&limit=all")
  assert.equal(list.status, 200, list.text)
  const listRow = (list.json.items as Array<Record<string, any>>).find((entry) => entry.id === id)
  assert.ok(listRow !== undefined, "the legacy focus is listed")
  assert.equal(listRow.state, "dropped")
  assert.equal(listRow.stats.startedAt, STAMP)
  assert.equal(listRow.stats.endedAt, "2026-01-01T00:00:08.000Z")
  assert.equal(listRow.stats.tps, null)
  const detail = await send("GET", `/api/v1/focus/${id}`)
  assert.equal(detail.status, 200, detail.text)
  assert.equal(detail.json.item.stats.startedAt, STAMP)
  assert.equal(detail.json.item.stats.durationMs, 8000)
  assert.equal(detail.json.item.stats.tps, null)
})
