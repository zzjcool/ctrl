import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { element, loadApp, reply, resetRequests, respondWith, type FakeElement } from "./app-module.ts"

const app = await loadApp()

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src/web/public")

const html = readFileSync(path.join(webDir, "index.html"), "utf8")

function nodes(id: string): FakeElement {
  const found = element(id)
  assert.ok(found, `index.html lost #${id}`)
  return found as FakeElement
}

function ids(id: string): string[] {
  return (nodes(id).children as FakeElement[]).filter((child) => child && child.dataset !== undefined).map((child) => String(child.dataset.id ?? ""))
}

function item(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "foc-1",
    text: "把在跑区做出来",
    title: "在跑区",
    state: "open",
    updatedAt: "2026-12-12T09:00:00.000Z",
    parent: null,
    children: [],
    jobs: [],
    ...extra,
  }
}

async function paint(items: Array<Record<string, unknown>>): Promise<boolean> {
  for (const id of ["focus-run", "focus-review", "focus-list", "focus-wait", "focus-unread"]) nodes(id).children.length = 0
  resetRequests()
  respondWith((call) => {
    if (call.path.startsWith("/api/v1/focus?view=panel")) return reply({ items, unreadCount: items.filter((entry) => entry.unread === true).length, finishedTotal: items.filter((entry) => ["done", "dropped", "failed"].includes(String(entry.state)) && entry.unread !== true).length })
    if (call.path === "/api/v1/questions") return reply({ answered: [] })
    if (call.path === "/api/v1/counts") return reply({ focus: { count: items.length, known: true }, workers: { count: 0, known: true }, changes: { count: 0, known: true }, memories: { count: 0, known: true }, focusUnread: { count: 0, known: true } })
    return reply({})
  })
  return (await (app.refreshFocus() as Promise<boolean>)) === true
}

test("the panel reads 等你处理, 在跑, 未读, then the ordinary list", () => {
  const at = (needle: string): number => {
    const index = html.indexOf(needle)
    assert.ok(index >= 0, `index.html lost ${needle}`)
    return index
  }
  assert.ok(at('id="focus-wait"') < at('id="focus-run-head"'), "在跑 sits under 等你处理")
  assert.ok(at('id="focus-run-head"') < at('id="focus-run"'), "the 在跑 head names the area above its rows")
  assert.ok(at('id="focus-run"') < at('id="focus-review-head"'), "待复核 sits under 在跑")
  assert.ok(at('id="focus-review-head"') < at('id="focus-review"'), "the 待复核 head names the area above its rows")
  assert.ok(at('id="focus-review"') < at('id="focus-unread-head"'), "待复核 sits above the unread deliveries")
  assert.ok(at('id="focus-unread"') < at('id="focus-list"'), "and the ordinary list follows")
  assert.ok(at('id="focus-list"') < at('id="focus-done-head"'), "已完成 sits under the list")
  assert.ok(at('id="focus-done-head"') < at('id="focus-done-list"'), "the done head names the list below it")
  assert.ok(at('id="focus-done-list"') < at('id="focus-answered"'), "the orphan fallback closes the panel")
})

test("a doing focus is pinned in 在跑, above the unread area and the list", async () => {
  const ok = await paint([
    item({ id: "foc-run-new", state: "doing", updatedAt: "2026-12-12T11:00:00.000Z" }),
    item({ id: "foc-delivered", state: "done", unread: true, deliveredAt: "2026-12-12T10:30:00.000Z", noticeSummary: "三个测试全绿" }),
    item({ id: "foc-open", state: "open", updatedAt: "2026-12-12T10:00:00.000Z" }),
    item({ id: "foc-run-old", state: "doing", updatedAt: "2026-12-12T08:00:00.000Z" }),
  ])
  assert.equal(ok, true, "the panel read succeeded")
  assert.deepEqual(ids("focus-run"), ["foc-run-new", "foc-run-old"], "both doing rows open the panel, in the order the server sent them")
  assert.equal(nodes("focus-run-head").hidden, false, "the area names itself while it holds a row")
  assert.equal(String(nodes("focus-run-head").textContent), "在跑 2")
  assert.deepEqual(ids("focus-unread"), ["foc-delivered"], "the unread delivery keeps its own area under 在跑")
  assert.equal(String(nodes("focus-unread-title").textContent), "刚交付 · 未读 1")
  assert.deepEqual(ids("focus-list"), ["foc-open"], "a doing focus is not drawn a second time in the list")
})

test("a doing row keeps the order it arrived in instead of being re-sorted", async () => {
  const ok = await paint([
    item({ id: "foc-older", state: "doing", updatedAt: "2026-12-12T07:00:00.000Z" }),
    item({ id: "foc-newer", state: "doing", updatedAt: "2026-12-12T12:00:00.000Z" }),
    item({ id: "foc-open", state: "open" }),
  ])
  assert.equal(ok, true)
  assert.deepEqual(ids("focus-run"), ["foc-older", "foc-newer"], "the group's internal order is the panel order, untouched")
  assert.deepEqual(ids("focus-list"), ["foc-open"])
})

test("a doing row's children travel into 在跑 with it", async () => {
  const ok = await paint([
    item({ id: "foc-run", state: "doing", children: ["foc-kid"] }),
    item({ id: "foc-kid", state: "open", parent: "foc-run" }),
    item({ id: "foc-other", state: "open" }),
  ])
  assert.equal(ok, true)
  assert.deepEqual(ids("focus-run"), ["foc-run", "foc-kid"], "the child waits with the row it belongs to")
  assert.deepEqual(ids("focus-list"), ["foc-other"], "and it never shows up in the list under nothing")
})

test("a panel with nothing doing draws no 在跑 area", async () => {
  const ok = await paint([item({ id: "foc-open", state: "open" }), item({ id: "foc-ask", state: "blocked" })])
  assert.equal(ok, true)
  assert.equal(nodes("focus-run-head").hidden, true)
  assert.equal(nodes("focus-run").hidden, true)
  assert.deepEqual(ids("focus-run"), [])
  assert.equal(String(nodes("focus-run-head").textContent), "在跑 0")
  assert.deepEqual(ids("focus-list"), ["foc-open", "foc-ask"])
})

test("an unread delivery that is doing again moves into 在跑 instead of 刚交付", async () => {
  const ok = await paint([
    item({ id: "foc-run", state: "doing", unread: true, deliveredAt: "2026-12-12T10:00:00.000Z" }),
    item({ id: "foc-other", state: "doing" }),
  ])
  assert.equal(ok, true)
  assert.deepEqual(ids("focus-run"), ["foc-run", "foc-other"], "the reopened delivery follows its current state into 在跑")
  assert.equal(String(nodes("focus-run-head").textContent), "在跑 2")
  assert.deepEqual(ids("focus-unread"), [], "the old unread delivery does not stay in 刚交付")
  assert.equal(nodes("focus-unread-head").hidden, true, "no 刚交付 area is drawn for a doing delivery")
  assert.equal(String(nodes("focus-unread-title").textContent), "刚交付 · 未读 0")
  const row = nodes("focus-run").children[0] as FakeElement
  const chip = row.querySelectorAll(".focus-state")[0] as FakeElement
  assert.equal(String(chip.textContent), "在跑", "the card chip matches the group it sits in")
})

test("an unread review or waiting focus follows its current group instead of 刚交付", async () => {
  const ok = await paint([
    item({ id: "foc-review", state: "review", unread: true, deliveredAt: "2026-12-12T10:00:00.000Z" }),
    item({
      id: "foc-wait",
      state: "blocked",
      unread: true,
      deliveredAt: "2026-12-12T09:30:00.000Z",
      blockedBy: [{ kind: "user", id: "q-1", met: false, question: { text: "选哪个？", options: ["A", "B"], askedAt: "2026-12-12T09:30:00.000Z", status: "open" } }],
    }),
    item({ id: "foc-done", state: "done", unread: true, deliveredAt: "2026-12-12T10:30:00.000Z" }),
  ])
  assert.equal(ok, true)
  assert.deepEqual(ids("focus-review"), ["foc-review"])
  assert.equal(String(nodes("focus-review-head").textContent), "待复核 1")
  assert.deepEqual(ids("focus-wait"), ["foc-wait"])
  assert.equal(String(nodes("focus-wait-head").textContent), "等你处理 1")
  assert.deepEqual(ids("focus-unread"), ["foc-done"], "刚交付 keeps only the delivered item whose state is not doing or review or waiting")
  assert.equal(String(nodes("focus-unread-title").textContent), "刚交付 · 未读 1")
  assert.deepEqual(ids("focus-list"), [])
})

test("a review focus sits in 待复核 instead of mixing into the open list", async () => {
  const ok = await paint([
    item({ id: "foc-review", state: "review", text: "待复核示例" }),
    item({ id: "foc-open", state: "open" }),
  ])
  assert.equal(ok, true)
  assert.deepEqual(ids("focus-review"), ["foc-review"])
  assert.equal(nodes("focus-review-head").hidden, false)
  assert.equal(String(nodes("focus-review-head").textContent), "待复核 1")
  assert.deepEqual(ids("focus-list"), ["foc-open"], "a review row is not drawn in the open list")
  const row = nodes("focus-review").children[0] as FakeElement
  const chip = row.querySelectorAll(".focus-state")[0] as FakeElement
  assert.equal(String(chip.textContent), "待复核")
})
