import assert from "node:assert/strict"
import { test } from "node:test"
import { element, loadApp, type FakeElement } from "./app-module.ts"

await loadApp()

const moduleOf = (name: string): Promise<Record<string, any>> =>
  import(new URL(`../../src/web/public/${name}`, import.meta.url).href) as Promise<Record<string, any>>

const store = await moduleOf("store.js")
const settings = await moduleOf("settings.js")
const queue = await moduleOf("composer-queue.js")

const state = store.state as Record<string, any>
const doc = (globalThis as unknown as Record<string, any>).document as Record<string, any>

type Focusable = FakeElement & { focus: () => void }

function focusOn(node: FakeElement): void {
  (node as unknown as Focusable).focus()
}

const create = doc.createElement.bind(doc)

doc.createElement = (tag: string) => {
  const node = create(tag) as Record<string, any>
  node.focus = () => {
    doc.activeElement = node
  }
  node.blur = () => {
    if (doc.activeElement === node) doc.activeElement = doc.body
  }
  return node
}

function patchReplace(target: FakeElement): void {
  const original = target.replaceChildren.bind(target)
  target.replaceChildren = (...nodes: unknown[]) => {
    let inside = false
    let walk = doc.activeElement
    while (walk) {
      if (walk === target) {
        inside = true
        break
      }
      walk = walk.parentElement
    }
    original(...nodes)
    if (inside) doc.activeElement = doc.body
  }
}

const body = element("settings-body")
const queueText = element("queue-text")
assert.ok(body, "index.html lost #settings-body")
assert.ok(queueText, "index.html lost #queue-text")
patchReplace(body as FakeElement)
patchReplace(queueText as FakeElement)

function settingOf(key: string, value = 2): Record<string, unknown> {
  return {
    key,
    group: "turn",
    block: "jobs",
    tier: "basic",
    kind: "int",
    value,
    fallback: value - 1,
    label: key,
    notes: "",
    overridden: false,
    restartRequired: false,
    valueUnknown: false,
  }
}

function paint(rows: Array<Record<string, unknown>>): void {
  state.settings = rows
  state.settingsLoaded = true
  state.settingsError = ""
  settings.renderSettings()
}

function rowFor(key: string): FakeElement {
  const found = (body as FakeElement).querySelectorAll(".setting-row").find((row) => row.dataset.key === key)
  assert.ok(found, `missing setting row ${key}`)
  return found as FakeElement
}

test("a focused setting input is focused again after the rebuild", () => {
  paint([settingOf("focusMaxConcurrent")])
  const before = rowFor("focusMaxConcurrent").querySelector(".setting-input")
  assert.ok(before, "the row draws an input")
  focusOn(before as FakeElement)
  assert.equal(doc.activeElement, before)
  settings.renderSettings()
  const after = rowFor("focusMaxConcurrent").querySelector(".setting-input")
  assert.ok(after, "the rebuilt row draws an input")
  assert.notEqual(after, before, "the rebuild really replaced the node")
  assert.equal(doc.activeElement, after, "focus follows the setting, not the old node")
})

test("a focused setting save button is focused again after the rebuild", () => {
  state.settingsDrafts = { focusMaxConcurrent: "3" }
  paint([settingOf("focusMaxConcurrent")])
  const before = rowFor("focusMaxConcurrent").querySelector(".btn-setting-save")
  assert.ok(before, "the row draws a save button")
  assert.equal((before as FakeElement).hidden, false, "the save button is on screen")
  focusOn(before as FakeElement)
  settings.renderSettings()
  const after = rowFor("focusMaxConcurrent").querySelector(".btn-setting-save")
  assert.ok(after, "the rebuilt row draws a save button")
  assert.notEqual(after, before, "the rebuild really replaced the node")
  assert.equal(doc.activeElement, after, "focus follows the button, not the old node")
  state.settingsDrafts = {}
})

test("a focused group fold is focused again after the rebuild", () => {
  paint([settingOf("focusMaxConcurrent")])
  const before = (body as FakeElement).querySelectorAll(".settings-group-fold")[0]
  assert.ok(before, "the group draws a fold button")
  focusOn(before as FakeElement)
  settings.renderSettings()
  const after = (body as FakeElement).querySelectorAll(".settings-group-fold")[0]
  assert.notEqual(after, before, "the rebuild really replaced the node")
  assert.equal(doc.activeElement, after, "focus follows the fold, not the old node")
})

test("focus outside the settings panel is not taken by the rebuild", () => {
  paint([settingOf("focusMaxConcurrent")])
  const outside = element("input")
  assert.ok(outside, "index.html lost #input")
  doc.activeElement = outside
  settings.renderSettings()
  assert.equal(doc.activeElement, outside, "a rebuild never steals focus from outside")
})

test("a focused setting that the rebuild drops leaves focus alone without throwing", () => {
  paint([settingOf("focusMaxConcurrent"), settingOf("maxQueuedJobs")])
  const before = rowFor("maxQueuedJobs").querySelector(".setting-input")
  assert.ok(before, "the row draws an input")
  focusOn(before as FakeElement)
  assert.doesNotThrow(() => paint([settingOf("focusMaxConcurrent")]))
  const rows = (body as FakeElement).querySelectorAll(".setting-row")
  assert.equal(rows.length, 1, "the gone setting is really gone")
  assert.equal(rows[0].dataset.key, "focusMaxConcurrent")
  assert.equal(doc.activeElement, doc.body, "focus falls back to the body instead of a stale node")
})

test("the queue keeps focus on a surviving item's drop button", () => {
  state.inbox = { items: [{ seq: 1, text: "first" }, { seq: 2, text: "second" }], pending: 2, limit: 8, consumedSeq: 0 }
  queue.renderQueue()
  const beforeRows = (queueText as FakeElement).querySelectorAll(".queue-item")
  assert.equal(beforeRows.length, 2, "the queue drew both items")
  const before = beforeRows[1].querySelector(".queue-item-drop")
  assert.ok(before, "the row draws a drop button")
  focusOn(before as FakeElement)
  state.inbox = { items: [{ seq: 2, text: "second" }], pending: 1, limit: 8, consumedSeq: 1 }
  queue.renderQueue()
  const afterRows = (queueText as FakeElement).querySelectorAll(".queue-item")
  assert.equal(afterRows.length, 1, "the removed item is gone")
  const after = afterRows[0].querySelector(".queue-item-drop")
  assert.ok(after, "the surviving row draws a drop button")
  assert.notEqual(after, before, "the queue really rebuilt the row")
  assert.equal(doc.activeElement, after, "focus follows the surviving item")
})
