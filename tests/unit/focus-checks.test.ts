import assert from "node:assert/strict"
import { test } from "node:test"
import { migrate, openMemoryDb } from "../../src/memory/db.ts"
import { FocusError, listFocus, writeFocus } from "../../src/memory/focus.ts"
import { createFocusListTool, createFocusSetTool } from "../../src/memory/tools.ts"
import {
  focusChecksJson,
  focusChecksRefusal,
  focusChecksSummary,
  normalizeFocusChecks,
  parseAcceptArgument,
  parseFocusChecksJson,
} from "../../src/kernel/focus/checks.ts"

const CONTEXT = { cwd: "/w", allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 }

const COMMAND_CHECK = { kind: "command" as const, run: "npm test" }
const URL_CHECK = { kind: "url" as const, url: "http://127.0.0.1:7333/app.js", expect: "timeline" }
const DEPLOY_CHECK = { kind: "deploy" as const, url: "http://127.0.0.1:7333/app.js", expect: "timeline" }

function refusal(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  return undefined
}

test("a legacy accept string still lands, reads back and lists unchanged", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const created = writeFocus(db, { text: "老写法", title: "老写法", accept: "三处实测数字都对上" })
    assert.equal(created.item.accept, "三处实测数字都对上", "the prose accept is kept verbatim")
    assert.equal(created.item.checks, undefined, "a prose accept is not silently turned into checks")
    const tool = createFocusListTool({ db })
    const listed = await tool.execute({}, CONTEXT)
    assert.match(String(listed.output), /accept=三处实测数字都对上/u, String(listed.output))
    assert.doesNotMatch(String(listed.output), /checks=/u, "a legacy row grows no checks line")
  } finally {
    db.close()
  }
})

test("a structured accept lands as checks, round-trips and keeps the prose beside it", () => {
  const db = openMemoryDb(":memory:")
  try {
    const created = writeFocus(db, {
      text: "按检查项验收",
      title: "按检查项验收",
      accept: "测试与线上都得过",
      checks: [COMMAND_CHECK, URL_CHECK, DEPLOY_CHECK],
    })
    assert.deepEqual(created.item.checks, [COMMAND_CHECK, URL_CHECK, DEPLOY_CHECK], "checks are kept as declared")
    assert.equal(created.item.accept, "测试与线上都得过", "the prose accept survives next to the checks")
    const readBack = listFocus(db, { limit: "all" })[0]
    assert.deepEqual(readBack?.checks, [COMMAND_CHECK, URL_CHECK, DEPLOY_CHECK], "a read goes through the stored JSON")
    const raw = db.prepare("SELECT accept, checks FROM focus").get() as { accept: string | null; checks: string | null }
    assert.equal(raw.accept, "测试与线上都得过", "the prose accept stays a plain column")
    assert.equal(raw.checks, focusChecksJson([COMMAND_CHECK, URL_CHECK, DEPLOY_CHECK]), "the checks column is JSON")
  } finally {
    db.close()
  }
})

test("an update that omits checks keeps them, and an empty array clears them", () => {
  const db = openMemoryDb(":memory:")
  try {
    const created = writeFocus(db, { text: "有检查", title: "有检查", checks: [COMMAND_CHECK] })
    const moved = writeFocus(db, { id: created.item.id, state: "doing", evidence: ["开工"] })
    assert.deepEqual(moved.item.checks, [COMMAND_CHECK], "omitting checks never clears them")
    const cleared = writeFocus(db, { id: created.item.id, checks: [], evidence: ["改成人肉验收"] })
    assert.equal(cleared.item.checks, undefined, "an explicit empty list drops the checks")
  } finally {
    db.close()
  }
})

test("a malformed check is refused and lands nothing", () => {
  const db = openMemoryDb(":memory:")
  try {
    const error = refusal(() => writeFocus(db, { text: "坏检查", title: "坏检查", checks: [{ kind: "command" }] as never }))
    assert.ok(error instanceof FocusError, `expected a FocusError, got ${String(error)}`)
    assert.equal(error.code, "invalid-check")
    assert.equal(error.field, "checks")
    assert.match(error.message, /command 需要 run/u)
    assert.equal(listFocus(db, { limit: "all" }).length, 0, "a refused write lands nothing")
    assert.equal(focusChecksRefusal([{ kind: "deploy", sha: "abc1234" }]), "checks[0]（第 1 项）：deploy 的 sha 需要 path 指明被检查的仓库或 dist 目录")
  } finally {
    db.close()
  }
})

test("the focus_set tool takes accept as an array or as a JSON array string", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const tool = createFocusSetTool({ db })
    const created = await tool.execute(
      { text: "结构化验收", title: "结构化验收", accept: [COMMAND_CHECK, DEPLOY_CHECK] },
      CONTEXT,
    )
    assert.match(String(created.output), /已新建/u, String(created.output))
    const row = listFocus(db, { limit: "all" })[0]
    assert.deepEqual(row?.checks, [COMMAND_CHECK, DEPLOY_CHECK], "the tool writes the declared checks")
    const legacyShape = await tool.execute(
      { text: "JSON 字符串验收", title: "JSON 字符串验收", accept: JSON.stringify([URL_CHECK]) },
      CONTEXT,
    )
    assert.match(String(legacyShape.output), /已新建/u, String(legacyShape.output))
    const json = listFocus(db, { limit: "all" }).find((item) => item.text === "JSON 字符串验收")
    assert.deepEqual(json?.checks, [URL_CHECK], "a string that is a JSON check list is read as checks")
    const listed = await createFocusListTool({ db }).execute({}, CONTEXT)
    assert.match(String(listed.output), /checks=2 条检查（command\/deploy）/u, String(listed.output))
  } finally {
    db.close()
  }
})

test("an old focus table gains the checks column and keeps every string accept", () => {
  const db = openMemoryDb(":memory:")
  try {
    db.exec(`DROP TABLE focus`)
    db.exec(`CREATE TABLE focus (
      id TEXT PRIMARY KEY, text TEXT, state TEXT, updated_at TEXT, source TEXT, seq INTEGER,
      evidence TEXT, accept TEXT, why TEXT, reason TEXT)`)
    db.exec(`INSERT INTO focus(id, text, state, updated_at, source, seq, accept)
      VALUES ('foc-old', '老焦点', 'open', '2026-01-01T00:00:00.000Z', 'agent', 7, '老验收还在')`)
    migrate(db)
    const columns = (db.prepare("PRAGMA table_info(focus)").all() as Array<Record<string, unknown>>).map((row) => String(row.name))
    assert.ok(columns.includes("checks"), "the migration adds the checks column")
    const item = listFocus(db, { limit: "all" })[0]
    assert.equal(item?.accept, "老验收还在", "the legacy accept is read as before")
    assert.equal(item?.checks, undefined, "a legacy row has no checks")
  } finally {
    db.close()
  }
})

test("a checks column that is not a valid JSON list reads as no checks", () => {
  const db = openMemoryDb(":memory:")
  try {
    const created = writeFocus(db, { text: "坏列", title: "坏列", accept: "人写的验收" })
    db.prepare("UPDATE focus SET checks = ? WHERE id = ?").run("not json", created.item.id)
    assert.equal(listFocus(db, { limit: "all" })[0]?.checks, undefined, "garbage is dropped instead of throwing")
    db.prepare("UPDATE focus SET checks = ? WHERE id = ?").run('[{"kind":"nope"}]', created.item.id)
    assert.equal(listFocus(db, { limit: "all" })[0]?.checks, undefined, "an unknown kind is dropped")
    assert.equal(parseFocusChecksJson("[]").length, 0)
  } finally {
    db.close()
  }
})

test("the accept parser keeps prose and checks apart and normalizes both", () => {
  assert.deepEqual(parseAcceptArgument("人写的验收"), { text: "人写的验收" })
  assert.deepEqual(parseAcceptArgument("  "), { text: "  " })
  assert.deepEqual(parseAcceptArgument([COMMAND_CHECK]), { checks: [COMMAND_CHECK] })
  assert.deepEqual(parseAcceptArgument("[not json"), { text: "[not json" })
  assert.deepEqual(parseAcceptArgument("[{\"kind\":\"nope\"}]"), { text: "[{\"kind\":\"nope\"}]" })
  assert.deepEqual(parseAcceptArgument(undefined), {})
  assert.deepEqual(normalizeFocusChecks([{ kind: "file", path: " dist/app.js ", expect: " timeline " }]), [
    { kind: "file", path: "dist/app.js", expect: "timeline" },
  ])
  assert.equal(focusChecksSummary([COMMAND_CHECK, URL_CHECK]), "2 条检查（command/url）")
  assert.equal(focusChecksSummary([]), "")
})
