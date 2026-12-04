import assert from "node:assert/strict"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { META_FILENAME } from "../../src/jobs/store.ts"
import { SCHEMA_VERSION, migrate, openMemoryDb, schemaVersion, writeMeta } from "../../src/memory/db.ts"
import { FocusError, getFocus, upsertFocusStrict } from "../../src/memory/focus.ts"
import type { FocusItem, UpsertFocusInput } from "../../src/memory/focus.ts"
import { createFocusSetTool } from "../../src/memory/tools.ts"
import type { ToolContext } from "../../src/engine/types.ts"
import { handleMemoryRoutes } from "../../src/server/memory-routes.ts"
import type { AppContext } from "../../src/server/routes.ts"

const DAY_MS = 24 * 60 * 60 * 1000

const RUNNING_JOB = "20261123T101010Z-abc123"
const MISSING_JOB = "20261124T121212Z-zzz999"

interface Harness {
  db: DatabaseSync
  home: string
  close(): void
}

interface Reply {
  status: number
  json: Record<string, any>
}

function harness(): Harness {
  const home = mkdtempSync(path.join(tmpdir(), "focus-blocked-"))
  return {
    db: openMemoryDb(":memory:"),
    home,
    close() {
      this.db.close()
      rmSync(home, { recursive: true, force: true })
    },
  }
}

function jobMetaPath(home: string, id: string): string {
  const dir = path.join(home, "jobs", id)
  mkdirSync(dir, { recursive: true })
  return path.join(dir, META_FILENAME)
}

function jobMeta(home: string, exited: boolean): string {
  return JSON.stringify({
    id: RUNNING_JOB,
    task: "ship the focus refs",
    cwd: home,
    model: "fake-model",
    thinking: "off",
    startedAt: "2026-11-23T10:10:10.000Z",
    pid: process.pid,
    ...(exited ? { exitedAt: "2026-11-23T10:20:00.000Z", code: 0 } : {}),
  })
}

function fakeRequest(body: unknown): IncomingMessage {
  const text = body === undefined ? "" : JSON.stringify(body)
  const chunks = text === "" ? [] : [Buffer.from(text, "utf8")]
  return {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  } as unknown as IncomingMessage
}

async function call(h: Harness, method: string, segments: string[], body?: unknown): Promise<Reply> {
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
  const ctx = { agentHome: h.home, memory: { handle: () => h.db } } as unknown as AppContext
  const url = new URL("http://127.0.0.1/api/focus")
  await handleMemoryRoutes(fakeRequest(body), response, ctx, url, method, segments)
  return { status, json: payload === "" ? {} : (JSON.parse(payload) as Record<string, any>) }
}

function postFocus(h: Harness, body: Record<string, unknown>): Promise<Reply> {
  return call(h, "POST", ["", "focus"], body)
}

async function listFocus(h: Harness): Promise<Record<string, any>[]> {
  const reply = await call(h, "GET", ["", "focus"])
  assert.equal(reply.status, 200, JSON.stringify(reply.json))
  return reply.json.items as Record<string, any>[]
}

async function focusRow(h: Harness, id: string): Promise<Record<string, any>> {
  const row = (await listFocus(h)).find((item) => item.id === id)
  assert.ok(row !== undefined, `focus ${id} must be on the panel`)
  return row as Record<string, any>
}

function rawRow(db: DatabaseSync, id: string): Record<string, unknown> {
  const row = db.prepare("SELECT * FROM focus WHERE id = ?").get(id)
  assert.ok(row !== undefined, `focus ${id} must be in the table`)
  return row as Record<string, unknown>
}

function toolContext(): ToolContext {
  return { cwd: "/tmp", allowBash: false, timeoutMs: 1000, maxOutputChars: 4000 }
}

function refusal(db: DatabaseSync, input: UpsertFocusInput): FocusError {
  try {
    upsertFocusStrict(db, input)
  } catch (error) {
    assert.ok(error instanceof FocusError, `expected FocusError, got ${String(error)}`)
    return error
  }
  assert.fail(`expected a FocusError for ${JSON.stringify(input)}`)
}

function blockedOn(db: DatabaseSync, id: string, refId: string, text: string): FocusItem {
  return upsertFocusStrict(db, {
    id,
    text,
    state: "blocked",
    why: `等 ${refId}`,
    blockedBy: [{ kind: "focus", id: refId }],
  })
}

test("a satisfied job ref stops blocking without rewriting the stored state", async () => {
  const h = harness()
  try {
    const metaPath = jobMetaPath(h.home, RUNNING_JOB)
    writeFileSync(metaPath, jobMeta(h.home, false))
    const created = await postFocus(h, {
      text: "等 job 跑完",
      state: "blocked",
      why: "等 job 跑完",
      blocked_by: [{ kind: "job", id: RUNNING_JOB }],
    })
    assert.equal(created.status, 200, JSON.stringify(created.json))
    const id = created.json.item.id as string

    const running = await focusRow(h, id)
    assert.equal(running.state, "blocked")
    assert.equal(running.ready, false)
    assert.equal(running.blockedBy.length, 1)
    assert.equal(running.blockedBy[0].kind, "job")
    assert.equal(running.blockedBy[0].id, RUNNING_JOB)
    assert.equal(running.blockedBy[0].met, false)
    assert.equal(running.blockedBy[0].detail, "running")

    writeFileSync(metaPath, jobMeta(h.home, true))
    const exited = await focusRow(h, id)
    assert.equal(exited.ready, true)
    assert.equal(exited.state, "blocked", "the stored state is never rewritten")
    assert.equal(exited.why, "等 job 跑完")
    assert.equal(exited.blockedBy[0].met, true)
    assert.equal(exited.blockedBy[0].detail, "exit=0")
    assert.equal((getFocus(h.db, id) as FocusItem).state, "blocked", "the row keeps its state too")
    assert.equal(rawRow(h.db, id).state, "blocked")
  } finally {
    h.close()
  }
})

test("a user ref never clears itself no matter how old the row is", async () => {
  const h = harness()
  try {
    const created = await postFocus(h, {
      text: "等用户拍板",
      state: "blocked",
      why: "等用户拍板",
      blocked_by: [{ kind: "user", note: "等用户拍板" }],
    })
    assert.equal(created.status, 200, JSON.stringify(created.json))
    const id = created.json.item.id as string

    const tenDaysAgo = new Date(Date.now() - 10 * DAY_MS).toISOString()
    h.db.prepare("UPDATE focus SET updated_at = ? WHERE id = ?").run(tenDaysAgo, id)
    assert.equal(rawRow(h.db, id).updated_at, tenDaysAgo)

    const stale = await focusRow(h, id)
    assert.equal(stale.updatedAt, tenDaysAgo)
    assert.equal(stale.ready, false)
    assert.equal(stale.blockedBy[0].kind, "user")
    assert.equal(stale.blockedBy[0].id, "等用户拍板")
    assert.equal(stale.blockedBy[0].met, false)
    assert.equal(stale.blockedBy[0].detail, "等用户拍板")

    const tenYearsAhead = new Date(Date.now() + 10 * 365 * DAY_MS).toISOString()
    h.db.prepare("UPDATE focus SET updated_at = ? WHERE id = ?").run(tenYearsAhead, id)
    const future = await focusRow(h, id)
    assert.equal(future.updatedAt, tenYearsAhead)
    assert.equal(future.ready, false)
    assert.equal(future.blockedBy[0].met, false)
    assert.equal(future.blockedBy[0].detail, "等用户拍板")
  } finally {
    h.close()
  }
})

test("a focus cycle is refused with the whole id chain and leaves no row behind", () => {
  const db = openMemoryDb(":memory:")
  try {
    blockedOn(db, "foc-A", "foc-B", "A 等 B")
    const two = refusal(db, {
      id: "foc-B",
      text: "B 等 A",
      state: "blocked",
      why: "B 等 A",
      blockedBy: [{ kind: "focus", id: "foc-A" }],
    })
    assert.equal(two.code, "cycle")
    assert.equal(two.field, "blocked_by")
    assert.match(two.message, /foc-A/)
    assert.match(two.message, /foc-B/)
    assert.match(two.message, /foc-B -> foc-A -> foc-B/)
    assert.equal(getFocus(db, "foc-B"), undefined, "a refused write stores nothing")

    const self = refusal(db, {
      id: "foc-C",
      text: "C 等自己",
      state: "blocked",
      why: "C 等自己",
      blockedBy: [{ kind: "focus", id: "foc-C" }],
    })
    assert.equal(self.code, "cycle")
    assert.match(self.message, /foc-C -> foc-C/)
    assert.equal(getFocus(db, "foc-C"), undefined)

    blockedOn(db, "foc-D", "foc-E", "D 等 E")
    blockedOn(db, "foc-E", "foc-F", "E 等 F")
    const three = refusal(db, {
      id: "foc-F",
      text: "F 等 D",
      state: "blocked",
      why: "F 等 D",
      blockedBy: [{ kind: "focus", id: "foc-D" }],
    })
    assert.equal(three.code, "cycle")
    assert.match(three.message, /foc-F -> foc-D -> foc-E -> foc-F/)
    assert.equal(getFocus(db, "foc-F"), undefined)
  } finally {
    db.close()
  }
})

const REAL_MEMORY_DB = path.join(homedir(), ".ctrl", "agents", "scout", "memory.db")

function focusRowCount(db: DatabaseSync): number {
  const row = db.prepare("SELECT count(*) AS n FROM focus").get() as { n: number | bigint }
  return typeof row.n === "bigint" ? Number(row.n) : row.n
}

const FOCUS_V6_COLUMNS = "id, text, state, updated_at, source, seq, evidence, accept, why, reason"

function legacyDatabase(): { file: string; dir: string; rows: number; newest: unknown } {
  const dir = mkdtempSync(path.join(tmpdir(), "focus-migrate-"))
  const file = path.join(dir, "memory.db")
  const real = existsSync(REAL_MEMORY_DB)
  if (real) {
    for (const suffix of ["", "-wal", "-shm"]) {
      if (existsSync(`${REAL_MEMORY_DB}${suffix}`)) copyFileSync(`${REAL_MEMORY_DB}${suffix}`, `${file}${suffix}`)
    }
  } else {
    const seed = new DatabaseSync(file)
    seed.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE dream_runs (id TEXT PRIMARY KEY, started_at TEXT, ended_at TEXT, from_seq INTEGER, to_seq INTEGER);
CREATE TABLE focus (id TEXT PRIMARY KEY, text TEXT, state TEXT, updated_at TEXT, source TEXT, seq INTEGER, evidence TEXT, accept TEXT, why TEXT, reason TEXT);`)
    seed.prepare("INSERT INTO meta(key, value) VALUES ('schema_version', '6')").run()
    for (const id of ["foc-legacy-1", "foc-legacy-2", "foc-legacy-3"]) {
      seed
        .prepare("INSERT INTO focus(id, text, state, updated_at, source, seq) VALUES (?, ?, 'doing', ?, 'agent', 1)")
        .run(id, `老焦点 ${id}`, "2026-01-01T00:00:00.000Z")
    }
    seed.close()
  }

  const db = new DatabaseSync(file)
  const present = focusColumns(db)
  if (present.has("blocked_by") || present.has("attempts")) {
    db.exec(`CREATE TABLE focus_legacy (id TEXT PRIMARY KEY, text TEXT, state TEXT, updated_at TEXT, source TEXT, seq INTEGER, evidence TEXT, accept TEXT, why TEXT, reason TEXT)`)
    db.exec(`INSERT INTO focus_legacy (${FOCUS_V6_COLUMNS}) SELECT ${FOCUS_V6_COLUMNS} FROM focus`)
    db.exec("DROP TABLE focus")
    db.exec("ALTER TABLE focus_legacy RENAME TO focus")
    db.exec("CREATE INDEX IF NOT EXISTS focus_state ON focus(state)")
  }
  writeMeta(db, "schema_version", "6")
  const rows = focusRowCount(db)
  const newest = db.prepare(`SELECT ${FOCUS_V6_COLUMNS} FROM focus ORDER BY updated_at DESC, id ASC LIMIT 1`).get()
  db.close()
  return { file, dir, rows, newest }
}

function focusColumns(db: DatabaseSync): Map<string, Record<string, unknown>> {
  const rows = db.prepare("PRAGMA table_info(focus)").all() as Array<Record<string, unknown>>
  return new Map(rows.map((row) => [String(row.name ?? ""), row]))
}

function attemptsOfLegacyRows(db: DatabaseSync): unknown[] {
  const rows = db.prepare("SELECT attempts FROM focus").all() as Array<Record<string, unknown>>
  return rows.map((row) => row.attempts)
}

test("migrating the real memory database twice adds the columns and keeps every row", () => {
  const copy = legacyDatabase()
  try {
    const db = new DatabaseSync(copy.file)
    try {
      assert.equal(schemaVersion(db), 6)
      const before = focusColumns(db)
      assert.equal(before.has("blocked_by"), false)
      assert.equal(before.has("attempts"), false)

      migrate(db)
      const first = focusColumns(db)
      assert.equal(first.has("blocked_by"), true)
      assert.equal(first.has("attempts"), true)
      assert.equal(schemaVersion(db), 10)
      assert.equal(focusRowCount(db), copy.rows)
      assert.equal(SCHEMA_VERSION, 10)
      const attempts = attemptsOfLegacyRows(db)
      assert.equal(attempts.length, copy.rows)
      if (copy.rows > 0) {
        assert.deepEqual([...new Set(attempts)], [0], "old rows read 0, never null")
        assert.equal(typeof attempts[0], "number")
      }
      assert.deepEqual(
        db.prepare(`SELECT ${FOCUS_V6_COLUMNS} FROM focus ORDER BY updated_at DESC, id ASC LIMIT 1`).get(),
        copy.newest,
        "the rows are carried over untouched",
      )

      migrate(db)
      const second = focusColumns(db)
      assert.equal(second.has("blocked_by"), true)
      assert.equal(second.has("attempts"), true)
      assert.equal(schemaVersion(db), 10)
      assert.equal(focusRowCount(db), copy.rows)
      assert.deepEqual(
        db.prepare(`SELECT ${FOCUS_V6_COLUMNS} FROM focus ORDER BY updated_at DESC, id ASC LIMIT 1`).get(),
        copy.newest,
      )
      if (copy.rows > 0) assert.deepEqual([...new Set(attemptsOfLegacyRows(db))], [0])
    } finally {
      db.close()
    }

    const reopened = openMemoryDb(copy.file)
    try {
      assert.equal(schemaVersion(reopened), 10)
      assert.equal(focusRowCount(reopened), copy.rows)
      assert.equal(focusColumns(reopened).has("blocked_by"), true)
    } finally {
      reopened.close()
    }
  } finally {
    rmSync(copy.dir, { recursive: true, force: true })
  }
})

test("clearing blocked_by is refused without evidence and recorded with it", async () => {
  const h = harness()
  try {
    const created = await postFocus(h, {
      text: "等联调",
      state: "blocked",
      why: "等联调",
      blocked_by: [{ kind: "signal", name: "deploy", until: new Date(Date.now() + DAY_MS).toISOString() }],
    })
    assert.equal(created.status, 200, JSON.stringify(created.json))
    const id = created.json.item.id as string
    assert.notEqual(rawRow(h.db, id).blocked_by, null)

    const withoutEvidence = await postFocus(h, { id, clear_blocked_by: true })
    assert.equal(withoutEvidence.status, 400, JSON.stringify(withoutEvidence.json))
    assert.match(String(withoutEvidence.json.error), /evidence/)
    assert.notEqual(rawRow(h.db, id).blocked_by, null, "a refused clear keeps the refs")

    const cleared = await postFocus(h, { id, clear_blocked_by: true, evidence: ["联调通过：GET /api/focus 200"] })
    assert.equal(cleared.status, 200, JSON.stringify(cleared.json))
    assert.equal(cleared.json.item.ready, true)
    assert.deepEqual(cleared.json.item.blockedBy, [])
    assert.equal(cleared.json.item.state, "blocked")

    const row = rawRow(h.db, id)
    assert.equal(row.blocked_by, null)
    assert.ok((getFocus(h.db, id) as FocusItem).evidence?.includes("联调通过：GET /api/focus 200"))
    assert.equal((await focusRow(h, id)).ready, true)
  } finally {
    h.close()
  }
})

test("the panel says whether it created the row, reused a key or reused a name", async () => {
  const h = harness()
  try {
    const created = await postFocus(h, { text: "面板新建的事", accept: "面板能看到" })
    assert.equal(created.status, 200, JSON.stringify(created.json))
    assert.equal(created.json.outcome, "created")
    const named = await postFocus(h, { text: "  面板新建的事。", accept: "面板能看到" })
    assert.equal(named.json.outcome, "reused-name")
    assert.equal(named.json.item.id, created.json.item.id)
    const keyed = await postFocus(h, { text: "按 key 命名的事", key: "panel-key" })
    assert.equal(keyed.json.outcome, "created")
    const again = await postFocus(h, { text: "按 key 命名的事换了个说法", key: "panel-key" })
    assert.equal(again.json.outcome, "reused-key")
    assert.equal(again.json.item.id, keyed.json.item.id)
    const updated = await postFocus(h, { id: created.json.item.id, state: "doing", evidence: ["开工了"] })
    assert.equal(updated.json.outcome, "updated")
    assert.equal(updated.json.item.state, "doing")
  } finally {
    h.close()
  }
})

test("blocked without blocked_by is refused and stores nothing", async () => {
  const h = harness()
  try {
    const bare = await postFocus(h, { text: "没有依赖", state: "blocked", why: "说不清" })
    assert.equal(bare.status, 400, JSON.stringify(bare.json))
    assert.equal(bare.json.code, "missing-field")
    assert.match(String(bare.json.error), /blocked_by/)

    const empty = await postFocus(h, { text: "空数组", state: "blocked", why: "说不清", blocked_by: [] })
    assert.equal(empty.status, 400, JSON.stringify(empty.json))
    assert.equal(empty.json.code, "missing-field")
    assert.match(String(empty.json.error), /blocked_by/)

    const strict = refusal(h.db, { text: "库里也不行", state: "blocked", why: "说不清" })
    assert.equal(strict.code, "missing-field")
    assert.equal(strict.field, "blocked_by")
    assert.match(strict.message, /blocked_by/)

    assert.deepEqual(await listFocus(h), [])
  } finally {
    h.close()
  }
})

test("a ref whose target vanished stays unmet instead of unlocking", async () => {
  const h = harness()
  try {
    const created = await postFocus(h, {
      text: "等三个都不在的目标",
      state: "blocked",
      why: "目标都没了",
      blocked_by: [
        { kind: "focus", id: "foc-gone" },
        { kind: "job", id: MISSING_JOB },
        { kind: "proposal", id: "prop-20260101-gone" },
      ],
    })
    assert.equal(created.status, 200, JSON.stringify(created.json))
    const row = await focusRow(h, created.json.item.id as string)
    assert.equal(row.ready, false)
    assert.deepEqual(
      (row.blockedBy as Record<string, unknown>[]).map((ref) => [ref.kind, ref.met, ref.detail]),
      [
        ["focus", false, "missing"],
        ["job", false, "missing"],
        ["proposal", false, "missing"],
      ],
    )
  } finally {
    h.close()
  }
})

test("the focus view keeps every old key and adds ready and blockedBy", async () => {
  const h = harness()
  try {
    const open = await postFocus(h, { text: "老键全在", accept: "能读到" })
    assert.equal(open.status, 200, JSON.stringify(open.json))
    assert.deepEqual(Object.keys(open.json.item).sort(), [
      "accept",
      "attempts",
      "backedOff",
      "blockedBy",
      "children",
      "dispatchedToday",
      "id",
      "jobs",
      "parent",
      "proposals",
      "ready",
      "seq",
      "source",
      "state",
      "text",
      "updatedAt",
      "whyNotDispatchable",
    ])
    assert.deepEqual(open.json.item.jobs, [])
    assert.deepEqual(open.json.item.proposals, [])
    assert.equal(open.json.item.ready, true)
    assert.deepEqual(open.json.item.blockedBy, [])

    const blocked = await postFocus(h, {
      text: "阻塞的也在",
      state: "blocked",
      why: "等 job",
      blocked_by: [{ kind: "job", id: RUNNING_JOB }],
    })
    assert.deepEqual(Object.keys(blocked.json.item).sort(), [
      "attempts",
      "backedOff",
      "blockedBy",
      "children",
      "dispatchedToday",
      "id",
      "jobs",
      "parent",
      "proposals",
      "ready",
      "seq",
      "source",
      "state",
      "text",
      "updatedAt",
      "why",
      "whyNotDispatchable",
    ])
    assert.equal(blocked.json.item.ready, false)

    const dropped = await postFocus(h, { text: "放弃的也在", state: "dropped", reason: "不做了" })
    assert.deepEqual(Object.keys(dropped.json.item).sort(), [
      "attempts",
      "backedOff",
      "blockedBy",
      "children",
      "dispatchedToday",
      "id",
      "jobs",
      "parent",
      "proposals",
      "ready",
      "reason",
      "seq",
      "source",
      "state",
      "text",
      "updatedAt",
      "whyNotDispatchable",
    ])
    assert.deepEqual(dropped.json.item.blockedBy, [])

    for (const row of await listFocus(h)) {
      assert.equal(typeof row.ready, "boolean", `${String(row.id)} carries ready`)
      assert.ok(Array.isArray(row.blockedBy), `${String(row.id)} carries blockedBy`)
      assert.ok(Array.isArray(row.jobs), `${String(row.id)} carries jobs`)
      assert.ok(Array.isArray(row.proposals), `${String(row.id)} carries proposals`)
      assert.equal(typeof row.attempts, "number", `${String(row.id)} carries the automatic attempts spent today`)
      assert.equal(typeof row.dispatchedToday, "number", `${String(row.id)} carries the workers started today`)
      assert.equal(typeof row.backedOff, "boolean", `${String(row.id)} carries the backoff flag`)
      assert.ok(
        row.whyNotDispatchable === null || typeof row.whyNotDispatchable === "string",
        `${String(row.id)} carries whyNotDispatchable`,
      )
      assert.equal(typeof row.id, "string")
      assert.equal(typeof row.text, "string")
      assert.equal(typeof row.state, "string")
      assert.equal(typeof row.updatedAt, "string")
      assert.ok("seq" in row)
    }
  } finally {
    h.close()
  }
})

test("the focus_set tool carries blocked_by, refuses a bare blocked item and can clear it", async () => {
  const h = harness()
  try {
    const tool = createFocusSetTool({ db: h.db })
    const properties = (tool.parameters as { properties: Record<string, unknown> }).properties
    assert.ok("blocked_by" in properties, "the schema offers blocked_by")
    assert.ok("clear_blocked_by" in properties, "the schema offers clear_blocked_by")

    const created = await tool.execute(
      {
        text: "tool 写入的依赖",
        state: "blocked",
        why: "等 job",
        blocked_by: [{ kind: "job", id: RUNNING_JOB }],
      },
      toolContext(),
    )
    assert.equal(created.ok, true, created.output)
    const rows = await listFocus(h)
    assert.equal(rows.length, 1, created.output)
    assert.equal(rows[0].ready, false)
    assert.deepEqual(
      (rows[0].blockedBy as Record<string, unknown>[]).map((ref) => [ref.kind, ref.met, ref.detail]),
      [["job", false, "missing"]],
    )

    const bare = await tool.execute({ text: "tool 没有依赖", state: "blocked", why: "说不清" }, toolContext())
    assert.match(String(bare.output), /blocked_by/)
    assert.equal((await listFocus(h)).length, 1, "the refused write stored nothing")

    const cleared = await tool.execute(
      { id: rows[0].id as string, clear_blocked_by: true, evidence: ["工具清空"] },
      toolContext(),
    )
    assert.equal(cleared.ok, true, cleared.output)
    const after = await focusRow(h, rows[0].id as string)
    assert.deepEqual(after.blockedBy, [])
    assert.equal(after.ready, true)
    assert.deepEqual((getFocus(h.db, rows[0].id as string) as FocusItem).evidence, ["工具清空"])
  } finally {
    h.close()
  }
})
