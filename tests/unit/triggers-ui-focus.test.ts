import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { flatText, loadApp, type FakeElement } from "./app-module.ts"

await loadApp()

const moduleOf = (name: string): Promise<Record<string, any>> => import(new URL(`../../src/web/public/${name}`, import.meta.url).href) as Promise<Record<string, any>>

const focusRead = await moduleOf("focus-read.js")
const focusCard = await moduleOf("focus-card.js")
const focusSearch = await moduleOf("focus-search.js")
const fields = await moduleOf("focus-deck-fields.js")
const focus = await moduleOf("focus.js")

function findAllIn(node: FakeElement, className: string): FakeElement[] {
  const hits: FakeElement[] = []
  if (String(node.className ?? "").split(/\s+/).includes(className)) hits.push(node)
  for (const child of node.children as unknown[]) {
    if (child && typeof child === "object" && typeof (child as FakeElement).className === "string") hits.push(...findAllIn(child as FakeElement, className))
  }
  return hits
}

function itemsOf(entry: Record<string, any>): Array<Record<string, any>> {
  const items = focusRead.readFocus({ items: [entry] })
  assert.ok(Array.isArray(items))
  assert.equal(items.length, 1)
  return items
}

test("focus-read keeps triggerId and triggerName and drops legacy schedule", () => {
  const [item] = itemsOf({ id: "foc-1", text: "来自触发器", triggerId: " trg-1 ", triggerName: " 每日巡检 ", schedule: "@daily" })
  assert.equal(item.triggerId, "trg-1")
  assert.equal(item.triggerName, "每日巡检")
  assert.equal("schedule" in item, false)
  const [onlyId] = itemsOf({ id: "foc-2", text: "仅 ID", triggerId: "trg-2", schedule: "0 9 * * *" })
  assert.equal(onlyId.triggerId, "trg-2")
  assert.equal(onlyId.triggerName, undefined)
  assert.equal("schedule" in onlyId, false)
  const [plain] = itemsOf({ id: "foc-3", text: "普通", triggerId: "   ", triggerName: "" })
  assert.equal("triggerId" in plain, false)
  assert.equal("triggerName" in plain, false)
})

test("focus-card shows the trigger source as a tag and keeps the legacy schedule off", () => {
  const [item] = itemsOf({ id: "foc-card-1", text: "巡检任务", state: "open", triggerId: "trg-9", triggerName: "每日巡检", schedule: "@daily" })
  const row = focusCard.focusCardEl(item, 1, [], null) as FakeElement
  const tags = findAllIn(row, "focus-trigger")
  assert.equal(tags.length, 1)
  assert.equal(tags[0].textContent, "触发器 每日巡检")
  assert.equal(tags[0].dataset.triggerId, "trg-9")
  assert.match(flatText(row), /触发器 每日巡检/)
  assert.equal(findAllIn(row, "focus-schedule").length, 0)
  assert.doesNotMatch(flatText(row), /定时/)
  assert.doesNotMatch(flatText(row), /@daily/)
  const [fallback] = itemsOf({ id: "foc-card-2", text: "仅 ID 来源", state: "open", triggerId: "trg-fallback" })
  const fallbackRow = focusCard.focusCardEl(fallback, 1, [], null) as FakeElement
  const fallbackTags = findAllIn(fallbackRow, "focus-trigger")
  assert.equal(fallbackTags.length, 1)
  assert.equal(fallbackTags[0].textContent, "触发器 trg-fallback")
  assert.equal(fallbackTags[0].dataset.triggerId, "trg-fallback")
  const [plain] = itemsOf({ id: "foc-card-3", text: "普通任务", state: "open" })
  const plainRow = focusCard.focusCardEl(plain, 1, [], null) as FakeElement
  assert.equal(findAllIn(plainRow, "focus-trigger").length, 0)
})

test("focus search text includes triggerId and triggerName and matches queries by them", () => {
  const [item] = itemsOf({ id: "foc-search-1", text: "执行任务", state: "open", triggerId: "trg-77", triggerName: "每日巡检任务", schedule: "@daily" })
  const haystack = focusSearch.focusSearchText(item)
  assert.match(haystack, /每日巡检任务/)
  assert.match(haystack, /trg-77/)
  assert.doesNotMatch(haystack, /@daily/)
  assert.equal(focusSearch.focusMatchesQuery(item, "每日巡检任务"), true)
  assert.equal(focusSearch.focusMatchesQuery(item, "trg-77"), true)
  assert.equal(focusSearch.focusMatchesQuery(item, "@daily"), false)
})

test("focus deck fields identity group carries triggerName instead of schedule", () => {
  assert.equal(fields.CANONICAL_FIELD_KEYS.length, 60)
  assert.equal(fields.CANONICAL_FIELD_KEYS.includes("triggerName"), true)
  assert.equal(fields.CANONICAL_FIELD_KEYS.includes("schedule"), false)
  const [item] = itemsOf({ id: "foc-field-1", text: "执行任务", state: "open", triggerId: "trg-55", triggerName: "每日巡检", schedule: "@daily" })
  const groups = fields.fieldRows(item, []) as Array<{ title: string; rows: Array<{ key: string; value: string }> }>
  const identity = groups.find((group) => group.title === "身份")
  assert.ok(identity)
  const keys = identity.rows.map((row) => row.key)
  assert.equal(keys.includes("triggerName"), true)
  assert.equal(keys.includes("schedule"), false)
  const triggerRow = identity.rows.find((row) => row.key === "triggerName")
  assert.equal(triggerRow?.value, "每日巡检")
  assert.equal(identity.rows.some((row) => row.value === "@daily"), false)
  const [onlyId] = itemsOf({ id: "foc-field-2", text: "仅 ID", state: "open", triggerId: "trg-56" })
  const idGroups = fields.fieldRows(onlyId, []) as Array<{ title: string; rows: Array<{ key: string; value: string }> }>
  const idIdentity = idGroups.find((group) => group.title === "身份")
  assert.equal(idIdentity?.rows.find((row) => row.key === "triggerName")?.value, "trg-56")
})

test("phase 0 parsing no longer splits 定时 text and focus.js keeps no 定时 display", () => {
  const parsed = focus.parseFocusInput("每日巡检，定时 @daily", new Date("2026-12-31T00:00:00.000Z"))
  assert.ok(parsed)
  assert.equal(parsed.schedule, undefined)
  assert.equal(parsed.text, "每日巡检，定时 @daily")
  const parsedWithSpace = focus.parseFocusInput("每日巡检 定时 0 9 * * *", new Date("2026-12-31T00:00:00.000Z"))
  assert.ok(parsedWithSpace)
  assert.equal(parsedWithSpace.schedule, undefined)
  assert.equal(parsedWithSpace.text, "每日巡检 定时 0 9 * * *")
  const source = readFileSync(new URL("../../src/web/public/focus.js", import.meta.url), "utf8")
  assert.doesNotMatch(source, /focus-schedule/)
  assert.doesNotMatch(source, /定时/)
  const readSource = readFileSync(new URL("../../src/web/public/focus-read.js", import.meta.url), "utf8")
  assert.doesNotMatch(readSource, /schedule/)
})
