import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { migrate, openMemoryDb } from "../../src/memory/db.ts"
import { getFocus, upsertFocusStrict } from "../../src/memory/focus.ts"
import type { FocusItem } from "../../src/memory/focus.ts"
import { createFocusSetTool } from "../../src/memory/tools.ts"
import type { ToolContext } from "../../src/engine/types.ts"
import { handleMemoryRoutes } from "../../src/server/memory-routes.ts"
import type { AppContext } from "../../src/server/routes.ts"

const JOB_ID = "20261124T123456Z-abc123"
const RUNNING_JOB = "20261123T101010Z-abc123"
const PROPOSAL_ID = "20261124-153320"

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
  const home = mkdtempSync(path.join(tmpdir(), "focus-chain-"))
  return {
    db: openMemoryDb(":memory:"),
    home,
    close() {
      this.db.close()
      rmSync(home, { recursive: true, force: true })
    },
  }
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

function withFocusTitle(body: Record<string, unknown>): Record<string, unknown> {
  if (body.id !== undefined || body.title !== undefined || typeof body.text !== "string") return body
  return { ...body, title: body.text.split("\n")[0].slice(0, 40) }
}

function postFocus(h: Harness, body: Record<string, unknown>): Promise<Reply> {
  return call(h, "POST", ["", "focus"], withFocusTitle(body))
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

async function create(h: Harness, text: string, extra: Record<string, unknown> = {}): Promise<string> {
  const reply = await postFocus(h, { text, accept: `${text} 做完`, ...extra })
  assert.equal(reply.status, 200, JSON.stringify(reply.json))
  return reply.json.item.id as string
}

test("a follow-up focus reports its parent and the parent lists its children", async () => {
  const h = harness()
  try {
    const root = await create(h, "根因：面板没有链")
    const middle = await create(h, "后续：加 parent 列", { parent: root })
    const leaf = await create(h, "再后续：按链渲染", { parent: middle })

    const rootRow = await focusRow(h, root)
    assert.equal(rootRow.parent, null, "a chain head has no parent")
    assert.deepEqual(rootRow.children, [middle], "children are found by looking up the parent column")

    const middleRow = await focusRow(h, middle)
    assert.equal(middleRow.parent, root)
    assert.deepEqual(middleRow.children, [leaf])

    const leafRow = await focusRow(h, leaf)
    assert.equal(leafRow.parent, middle)
    assert.deepEqual(leafRow.children, [], "the end of the chain has no children")

    assert.equal(rawRow(h.db, middle).parent, root, "the id is stored in the column")
    assert.equal(rawRow(h.db, root).parent, null)
    assert.equal((getFocus(h.db, leaf) as FocusItem).parent, middle)
  } finally {
    h.close()
  }
})

test("a parent that does not exist is refused with the missing id in the message", async () => {
  const h = harness()
  try {
    const reply = await postFocus(h, { text: "指到空气", accept: "写完", parent: "foc-missing" })
    assert.equal(reply.status, 400, JSON.stringify(reply.json))
    assert.equal(reply.json.code, "unknown-parent")
    assert.match(String(reply.json.error), /foc-missing/)
    assert.match(String(reply.json.error), /does not exist/)
    assert.deepEqual(await listFocus(h), [], "a refused write stores nothing")

    const tool = createFocusSetTool({ db: h.db })
    const refused = await tool.execute(
      { text: "工具也指到空气", title: "指到空气", accept: "写完", parent: "foc-missing" },
      toolContext(),
    )
    assert.equal(refused.ok, true)
    assert.match(String(refused.output), /foc-missing/)
    assert.equal((await listFocus(h)).length, 0)

    const properties = (tool.parameters as { properties: Record<string, unknown> }).properties
    assert.ok("parent" in properties, "the focus_set schema offers parent")
  } finally {
    h.close()
  }
})

test("a parent cycle is refused on the second write and keeps the first link", async () => {
  const h = harness()
  try {
    const a = await create(h, "A 是根")
    const b = await create(h, "B 是 A 的后续")
    const first = await postFocus(h, { id: b, parent: a })
    assert.equal(first.status, 200, JSON.stringify(first.json))
    assert.equal(first.json.item.parent, a)

    const second = await postFocus(h, { id: a, parent: b })
    assert.equal(second.status, 400, JSON.stringify(second.json))
    assert.equal(second.json.code, "cycle")
    assert.match(String(second.json.error), new RegExp(`${a} -> ${b} -> ${a}`))
    assert.equal(rawRow(h.db, a).parent, null, "the refused write leaves the column alone")
    assert.equal((await focusRow(h, b)).parent, a)

    const tool = createFocusSetTool({ db: h.db })
    const refused = await tool.execute({ id: a, parent: b }, toolContext())
    assert.match(String(refused.output), /cycle/)
    assert.equal(rawRow(h.db, a).parent, null)
  } finally {
    h.close()
  }
})

test("a focus cannot be its own parent", async () => {
  const h = harness()
  try {
    const id = await create(h, "自己是自己的后续")
    const reply = await postFocus(h, { id, parent: id })
    assert.equal(reply.status, 400, JSON.stringify(reply.json))
    assert.equal(reply.json.code, "cycle")
    assert.match(String(reply.json.error), new RegExp(`focus cycle: ${id} -> ${id}`))
    assert.equal(rawRow(h.db, id).parent, null)
  } finally {
    h.close()
  }
})

test("a focus whose parent vanished is still served and turns into a chain head", async () => {
  const h = harness()
  try {
    const root = await create(h, "原来的根")
    const child = await create(h, "后续", { parent: root })
    h.db.prepare("UPDATE focus SET parent = 'foc-gone' WHERE id = ?").run(child)

    const orphan = await focusRow(h, child)
    assert.equal(orphan.parent, "foc-gone", "the dangling id is handed back as stored")
    assert.deepEqual(orphan.children, [])

    const head = await focusRow(h, root)
    assert.equal(head.parent, null)
    assert.deepEqual(head.children, [], "the old parent no longer claims the child")

    assert.equal((await listFocus(h)).length, 2, "the panel still serves both rows")
  } finally {
    h.close()
  }
})

test("evidence that is exactly a job id is stored as a job reference", async () => {
  const h = harness()
  try {
    const id = await create(h, "job 当证据", { evidence: [JOB_ID] })
    const row = await focusRow(h, id)
    assert.deepEqual(row.evidence, [{ kind: "job", id: JOB_ID }])
    assert.deepEqual((getFocus(h.db, id) as FocusItem).evidence, [{ kind: "job", id: JOB_ID }])
    assert.deepEqual(JSON.parse(String(rawRow(h.db, id).evidence)), [{ kind: "job", id: JOB_ID }])
  } finally {
    h.close()
  }
})

test("evidence that is exactly a proposal id is stored as a proposal reference", async () => {
  const h = harness()
  try {
    const id = await create(h, "提案当证据", { evidence: [PROPOSAL_ID] })
    const row = await focusRow(h, id)
    assert.deepEqual(row.evidence, [{ kind: "proposal", id: PROPOSAL_ID }])
    assert.deepEqual(JSON.parse(String(rawRow(h.db, id).evidence)), [{ kind: "proposal", id: PROPOSAL_ID }])
  } finally {
    h.close()
  }
})

test("evidence that merely mentions a job id keeps the raw string", async () => {
  const h = harness()
  try {
    const text = `see ${JOB_ID} for details`
    const id = await create(h, "子串不算引用", {
      evidence: [text, `${JOB_ID} extra`, JOB_ID.toUpperCase(), `x${PROPOSAL_ID}`],
    })
    const row = await focusRow(h, id)
    assert.deepEqual(row.evidence, [text, `${JOB_ID} extra`, JOB_ID.toUpperCase(), `x${PROPOSAL_ID}`])
    assert.deepEqual(JSON.parse(String(rawRow(h.db, id).evidence)), [
      text,
      `${JOB_ID} extra`,
      JOB_ID.toUpperCase(),
      `x${PROPOSAL_ID}`,
    ])
  } finally {
    h.close()
  }
})

test("structured evidence is left alone and old stored strings are not re-parsed", async () => {
  const h = harness()
  try {
    const refs = [
      { kind: "job", id: JOB_ID },
      { kind: "proposal", id: PROPOSAL_ID },
    ]
    const id = await create(h, "已经是结构化的证据", { evidence: refs })
    assert.deepEqual((await focusRow(h, id)).evidence, refs)

    h.db.prepare("UPDATE focus SET evidence = ? WHERE id = ?").run(JSON.stringify([JOB_ID]), id)
    const legacy = await focusRow(h, id)
    assert.deepEqual(legacy.evidence, [JOB_ID], "a stored string stays a string, no backfill on read")
    assert.equal(typeof (legacy.evidence as unknown[])[0], "string")

    const appended = await postFocus(h, { id, clear_blocked_by: true, evidence: ["npm test"] })
    assert.equal(appended.status, 200, JSON.stringify(appended.json))
    assert.deepEqual(
      appended.json.item.evidence,
      [JOB_ID, "npm test"],
      "the old string is carried over verbatim, never re-parsed on write",
    )
  } finally {
    h.close()
  }
})

test("parent and blocked_by live side by side without touching each other", async () => {
  const h = harness()
  try {
    const root = await create(h, "同一串事的根")
    const follow = await create(h, "后续正在等 job", {
      state: "blocked",
      why: `等 ${RUNNING_JOB}`,
      blocked_by: [{ kind: "job", id: RUNNING_JOB }],
      parent: root,
    })

    const followRow = await focusRow(h, follow)
    assert.equal(followRow.state, "blocked")
    assert.equal(followRow.parent, root, "the belonging survives the blockage")
    assert.equal(followRow.ready, false)
    assert.equal((followRow.blockedBy as Record<string, unknown>[])[0]?.kind, "job")

    const rootRow = await focusRow(h, root)
    assert.equal(rootRow.parent, null)
    assert.deepEqual(rootRow.children, [follow])
    assert.deepEqual(rootRow.blockedBy, [], "the parent is not blocked by its follow-up")

    const cleared = await postFocus(h, { id: follow, clear_blocked_by: true, evidence: ["job 跑完了"] })
    assert.equal(cleared.status, 200, JSON.stringify(cleared.json))
    assert.deepEqual(cleared.json.item.blockedBy, [])
    assert.equal(cleared.json.item.parent, root, "clearing the blockage keeps the chain")
    assert.equal((await focusRow(h, root)).children.length, 1)
  } finally {
    h.close()
  }
})

const LEGACY_FOCUS_DDL = `CREATE TABLE focus (
  id TEXT PRIMARY KEY,
  text TEXT,
  state TEXT,
  updated_at TEXT,
  source TEXT,
  seq INTEGER,
  evidence TEXT,
  accept TEXT,
  why TEXT,
  reason TEXT,
  blocked_by TEXT,
  attempts INTEGER DEFAULT 0
);`

test("the parent column is added once and survives a second migrate", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "focus-parent-migrate-"))
  const file = path.join(dir, "memory.db")
  try {
    const seed = new DatabaseSync(file)
    seed.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE dream_runs (id TEXT PRIMARY KEY, started_at TEXT, ended_at TEXT, from_seq INTEGER, to_seq INTEGER);`)
    seed.exec(LEGACY_FOCUS_DDL)
    seed.prepare("INSERT INTO focus(id, text, state, updated_at, source, seq) VALUES (?, ?, 'doing', ?, 'agent', 1)").run(
      "foc-legacy",
      "老焦点",
      "2026-01-01T00:00:00.000Z",
    )
    seed.close()

    const db = new DatabaseSync(file)
    try {
      const before = db.prepare("PRAGMA table_info(focus)").all() as Array<Record<string, unknown>>
      assert.equal(before.some((row) => String(row.name ?? "") === "parent"), false)

      migrate(db)
      const first = db.prepare("PRAGMA table_info(focus)").all() as Array<Record<string, unknown>>
      assert.equal(first.some((row) => String(row.name ?? "") === "parent"), true)
      assert.equal(rawRow(db, "foc-legacy").parent, null)
      assert.equal(rawRow(db, "foc-legacy").text, "老焦点")

      migrate(db)
      const second = db.prepare("PRAGMA table_info(focus)").all() as Array<Record<string, unknown>>
      assert.equal(second.filter((row) => String(row.name ?? "") === "parent").length, 1, "no duplicate column")
      assert.equal(rawRow(db, "foc-legacy").parent, null)
    } finally {
      db.close()
    }

    const reopened = openMemoryDb(file)
    try {
      const columns = reopened.prepare("PRAGMA table_info(focus)").all() as Array<Record<string, unknown>>
      assert.equal(columns.some((row) => String(row.name ?? "") === "parent"), true)
      assert.equal((getFocus(reopened, "foc-legacy") as FocusItem).text, "老焦点")
    } finally {
      reopened.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a focus can be re-parented to a real focus and the old parent lets it go", async () => {
  const h = harness()
  try {
    const first = await create(h, "第一个根")
    const second = await create(h, "第二个根")
    const child = await create(h, "跟着走的后续", { parent: first })

    const moved = await postFocus(h, { id: child, parent: second })
    assert.equal(moved.status, 200, JSON.stringify(moved.json))
    assert.equal(moved.json.item.parent, second)
    assert.deepEqual(moved.json.item.children, [])
    assert.deepEqual((await focusRow(h, first)).children, [])
    assert.deepEqual((await focusRow(h, second)).children, [child])

    const strict = upsertFocusStrict(h.db, { id: child, parent: "" })
    assert.equal(strict.parent, second, "an empty parent keeps the stored link")
  } finally {
    h.close()
  }
})
