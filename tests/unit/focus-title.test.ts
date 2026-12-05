import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { openMemoryDb } from "../../src/memory/db.ts"
import { getFocus, writeFocus } from "../../src/memory/focus.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const focusJs = readFileSync(path.join(repoRoot, "src/web/public/focus.js"), "utf8")

function columnNames(db: ReturnType<typeof openMemoryDb>): string[] {
  const columns = db.prepare("PRAGMA table_info(focus)").all() as Array<Record<string, unknown>>
  return columns.map((row) => String(row.name ?? ""))
}

test("a focus carries a title next to its text and reads both back", () => {
  const db = openMemoryDb(":memory:")
  assert.ok(columnNames(db).includes("title"), "the focus table needs a title column")
  const written = writeFocus(db, { text: "问句区不限高，必须看全再答", title: "设置页限高", accept: "标题在前" })
  assert.equal(written.item.title, "设置页限高")
  const read = getFocus(db, written.item.id)
  assert.equal(read?.title, "设置页限高", "the title survives the round trip")
  assert.equal(read?.text, "问句区不限高，必须看全再答", "the text is still the body, not the title")
  db.close()
})

test("a row written before the title column existed still reads as plain text", () => {
  const db = openMemoryDb(":memory:")
  db.prepare("INSERT INTO focus(id, text, state, updated_at) VALUES (?, ?, ?, ?)").run(
    "foc-legacy",
    "只有内容的历史行",
    "open",
    "2026-11-01T00:00:00.000Z",
  )
  const read = getFocus(db, "foc-legacy")
  assert.equal(read?.text, "只有内容的历史行")
  assert.equal(read?.title, undefined, "a null title is an absent title, not an empty one")
  const stored = db.prepare("SELECT title FROM focus WHERE id = ?").get("foc-legacy")
  assert.equal(stored?.title, null, "the legacy row keeps a null title")
  db.close()
})

test("an empty title is no title at all, so it is stored as null", () => {
  const db = openMemoryDb(":memory:")
  const written = writeFocus(db, { text: "只有内容", title: "   ", accept: "可以开始" })
  assert.equal(written.item.title, undefined, "a blank title must not become a field the panel has to draw")
  const stored = db.prepare("SELECT title FROM focus WHERE id = ?").get(written.item.id)
  assert.equal(stored?.title, null)
  db.close()
})

test("an update can set the title and leaves it alone when the caller says nothing", () => {
  const db = openMemoryDb(":memory:")
  const opened = writeFocus(db, { text: "正文", accept: "可以有标题" })
  const titled = writeFocus(db, { id: opened.item.id, title: "补上的标题" })
  assert.equal(titled.item.title, "补上的标题")
  const kept = writeFocus(db, { id: opened.item.id, text: "正文改了" })
  assert.equal(kept.item.title, "补上的标题", "a write that says nothing about the title keeps the one it has")
  db.close()
})

test("the panel draws a title line only when the item has a title", () => {
  assert.match(focusJs, /"focus-title"/, "focus.js must draw a .focus-title node")
  assert.match(
    focusJs,
    /item\.title[^\n]*"focus-title"|"focus-title"[^\n]*item\.title/,
    "the title node is fed from item.title",
  )
  assert.match(focusJs, /"focus-text", item\.text/, "the body keeps its own .focus-text node")
  assert.match(
    focusJs,
    /typeof item\.title === "string" && item\.title !== ""/,
    "an absent title draws nothing: no empty line above the text",
  )
})
