import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { openMemoryDb } from "../../src/memory/db.ts"
import { formatFocusLine, getFocus, upsertFocus, writeFocus } from "../../src/memory/focus.ts"
import type { FocusItem } from "../../src/memory/focus.ts"
import { createFocusListTool, createFocusSetTool } from "../../src/memory/tools.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const focusJs = readFileSync(path.join(repoRoot, "src/web/public/focus.js"), "utf8")
const focusCardJs = readFileSync(path.join(repoRoot, "src/web/public/focus-card.js"), "utf8")

const CONTEXT = { cwd: "/w", allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000 }

const NOW = new Date("2026-03-10T00:00:00.000Z")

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
  const written = writeFocus(db, { text: "只有内容", title: "   ", accept: "可以开始", skipTitleCheck: true })
  assert.equal(written.item.title, undefined, "a blank title must not become a field the panel has to draw")
  const stored = db.prepare("SELECT title FROM focus WHERE id = ?").get(written.item.id)
  assert.equal(stored?.title, null)
  db.close()
})

test("an update can set the title and leaves it alone when the caller says nothing", () => {
  const db = openMemoryDb(":memory:")
  const opened = writeFocus(db, { text: "正文", title: "正文", accept: "可以有标题" })
  const titled = writeFocus(db, { id: opened.item.id, title: "补上的标题" })
  assert.equal(titled.item.title, "补上的标题")
  const kept = writeFocus(db, { id: opened.item.id, text: "正文改了" })
  assert.equal(kept.item.title, "补上的标题", "a write that says nothing about the title keeps the one it has")
  db.close()
})

test("the panel draws its heading through the large card renderer", () => {
  assert.match(focusJs, /focusCardEl\(item, depth/, "focus.js routes every focus row through the large card renderer")
  assert.match(focusCardJs, /"focus-title"/, "focus-card.js draws a .focus-title node")
  assert.match(focusCardJs, /const heading = title !== "" \? title : lines\.find/, "the heading is fed from the title or the first line")
  assert.match(focusCardJs, /el\("h2", "focus-title"\), text\.heading/, "the card paints that heading")
  assert.match(focusCardJs, /"focus-text", text\.summary/, "the summary keeps its own .focus-text node")
  assert.match(focusCardJs, /if \(text\.summary !== ""\)/, "an absent summary draws no extra line")
})

test("the focus_set receipt carries the title next to the id", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const tool = createFocusSetTool({ db })
    const created = String((await tool.execute({ text: "问句区不限高，必须看全再答", title: "设置页限高" }, CONTEXT)).output)
    assert.match(created, /^已新建：\[open\] \S+ 「设置页限高」 问句区不限高，必须看全再答$/u, created)
    const id = /^已新建：\[open\] (\S+) /u.exec(created)?.[1] as string
    const moved = String((await tool.execute({ id, title: "设置页限高" }, CONTEXT)).output)
    assert.match(moved, /「设置页限高」/u, moved)
  } finally {
    db.close()
  }
})

test("a focus_set receipt for an item with no title names no title at all", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const tool = createFocusSetTool({ db })
    const legacy = writeFocus(db, { text: "只有正文", state: "open", accept: "可以开始", skipTitleCheck: true }).item
    const updated = String((await tool.execute({ id: legacy.id, text: "只有正文" }, CONTEXT)).output)
    assert.equal(updated, `[open] ${legacy.id} 只有正文`)
    for (const noise of ["undefined", "null", "title=", "「」"]) {
      assert.equal(updated.includes(noise), false, `no ${noise} in ${updated}`)
    }
    const blank = String((await tool.execute({ id: legacy.id, title: "   " }, CONTEXT)).output)
    assert.equal(blank.includes("「"), false, "a blank title is no title, so the receipt adds nothing")
  } finally {
    db.close()
  }
})

test("a focus_list row carries the title next to the id, and only when the item has one", async () => {
  const db = openMemoryDb(":memory:")
  try {
    const titled = upsertFocus(db, { text: "问句区不限高，必须看全再答", title: "设置页限高", state: "open" })
    const plain = upsertFocus(db, { text: "只有正文", state: "open" })
    const page = String((await createFocusListTool({ db }).execute({}, CONTEXT)).output)
    const rows = page.split("\n")
    assert.equal(
      rows.find((line) => line.startsWith(titled.id)),
      `${titled.id} title=设置页限高 state=open 问句区不限高，必须看全再答 age=0d`,
      page,
    )
    assert.equal(rows.find((line) => line.startsWith(plain.id)), `${plain.id} state=open 只有正文 age=0d`, page)
  } finally {
    db.close()
  }
})

test("a title costs the per-turn focus line nothing, so the prompt keeps its row count", () => {
  const row: FocusItem = { id: "foc-titled", text: "改侧栏", state: "doing", updatedAt: NOW.toISOString(), evidence: [] }
  const titled: FocusItem = { ...row, title: "侧栏导航" }
  assert.equal(
    formatFocusLine(titled, NOW),
    formatFocusLine(row, NOW),
    "DESIGN.md §12: a field rides along on a row only when it replaces one, or the block keeps the same row count",
  )
  assert.equal(formatFocusLine(titled, NOW).includes("侧栏导航"), false, "the per-turn line keeps the bytes it had")
})
