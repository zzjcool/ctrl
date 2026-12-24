import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { element, loadApp, reply, respondWith, type FakeElement } from "./app-module.ts"

await loadApp()

const moduleOf = (name: string): Promise<Record<string, any>> =>
  import(new URL(`../../src/web/public/${name}`, import.meta.url).href) as Promise<Record<string, any>>

const store = await moduleOf("store.js")
const settings = await moduleOf("settings.js")
const state = store.state as Record<string, any>
const html = readFileSync(new URL("../../src/web/public/index.html", import.meta.url), "utf8")

function node(id: string): FakeElement {
  const found = element(id)
  assert.ok(found, `index.html lost #${id}`)
  return found as FakeElement
}

function fire(target: FakeElement, type: string): void {
  for (const handler of [...(target.handlers.get(type) ?? [])]) handler({ type, target })
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function fixture(): Array<Record<string, unknown>> {
  return [
    {
      key: "temperature",
      group: "core",
      block: "model",
      tier: "advanced",
      kind: "string",
      value: "",
      fallback: "",
      label: "温度",
      notes: "控制输出的随机性",
      overridden: false,
      restartRequired: false,
      valueUnknown: false,
    },
    {
      key: "workerLimit",
      group: "core",
      block: "jobs",
      tier: "basic",
      kind: "int",
      value: 6,
      fallback: 6,
      label: "Worker 并发上限",
      notes: "同时最多跑几个 worker",
      overridden: false,
      restartRequired: false,
      valueUnknown: false,
    },
    {
      key: "theme",
      group: "core",
      block: "appearance",
      tier: "basic",
      kind: "string",
      value: "auto",
      fallback: "auto",
      label: "主题",
      notes: "选择 light 或 dark",
      overridden: false,
      restartRequired: false,
      valueUnknown: false,
    },
  ]
}

async function open(rows: Array<Record<string, unknown>> = fixture()): Promise<void> {
  globalThis.localStorage?.clear?.()
  state.settings = rows
  state.settingsLoaded = true
  state.settingsError = ""
  state.settingsClamped = []
  state.settingsAdvanced = false
  state.settingsFolded = []
  state.settingsDrafts = {}
  state.settingsNotesOpen = {}
  respondWith(() => reply({ settings: rows, clamped: [] }))
  settings.settingsPageOpen()
  await settle()
}

function rows(): FakeElement[] {
  return node("settings-body").querySelectorAll(".setting-row") as FakeElement[]
}

function groups(): FakeElement[] {
  return node("settings-body").querySelectorAll(".settings-group") as FakeElement[]
}

function shown(target: FakeElement): boolean {
  let current: FakeElement | null = target
  while (current !== null) {
    if (current.hidden) return false
    if (current.tagName === "DETAILS" && current.open !== true) return false
    current = current.parentElement
  }
  return true
}

function shownRows(): FakeElement[] {
  return rows().filter(shown)
}

function shownGroups(): FakeElement[] {
  return groups().filter(shown)
}

function groupOf(block: string): FakeElement {
  const found = groups().find((group) => group.dataset.block === block)
  assert.ok(found, `missing block ${block}`)
  return found as FakeElement
}

function search(value: string): void {
  const input = node("settings-search")
  input.value = value
  fire(input, "input")
}

test("the settings page renders no rail and carries the search field at its head", () => {
  assert.equal(html.includes("settings-rail"), false, "the bottom block rail is gone")
  assert.equal(html.includes("data-settings-block="), false, "no block tab survives")
  assert.match(html, /id="settings-search"[^>]*type="search"/, "the search input stands at the page top")
  assert.match(html, /placeholder="搜索设置项…"/, "its placeholder names what it searches")
  assert.match(html, /aria-label="搜索设置项"/, "a screen reader names the search too")
  assert.match(html, /id="settings-search-clear"[^>]*type="button"[^>]*aria-label="清空搜索"/, "clearing is a labelled button")
  const emptyStart = html.indexOf('id="settings-search-empty"')
  const empty = html.slice(html.lastIndexOf("<", emptyStart), html.indexOf("</div>", emptyStart))
  assert.match(empty, /role="status"/, "the empty state announces itself")
  assert.match(empty, /\shidden(?:\s|>)/, "the empty state ships hidden")
  assert.match(empty, /没有匹配的设置项/, "the empty state names the miss")
  assert.match(empty, /id="settings-search-reset"/, "the empty state offers clearing the search")
})

test("typing filters rows by label, notes and key, case-insensitively, and expands the matching group", async () => {
  await open()
  const model = groupOf("model")
  const fold = model.querySelector(".settings-group-fold") as FakeElement
  fire(fold, "click")
  assert.equal(shownRows().some((row) => row.dataset.key === "temperature"), false, "the folded model block hides its row")

  search("温度")
  assert.deepEqual(
    shownRows().map((row) => row.dataset.key),
    ["temperature"],
    "a Chinese label match filters to the matching row",
  )
  assert.equal(shown(model), true, "a matching group opens even when it was folded")
  assert.equal(fold.hidden, false, "the fold control stays in place while searching")
  assert.equal(fold.getAttribute("aria-expanded"), "true", "the matching group reads expanded while searching")
  assert.equal(groupOf("model").querySelector(".settings-group-count")?.textContent, "1", "the count reports the matches")

  search("WORKER")
  assert.deepEqual(
    shownRows().map((row) => row.dataset.key),
    ["workerLimit"],
    "matching is case-insensitive",
  )

  search("随机性")
  assert.deepEqual(
    shownRows().map((row) => row.dataset.key),
    ["temperature"],
    "a notes match finds the row too",
  )

  search("theme")
  assert.deepEqual(
    shownRows().map((row) => row.dataset.key),
    ["theme"],
    "the setting key can be searched as well",
  )
})

test("advanced matches surface while searching and return to the tier gate when cleared", async () => {
  await open()
  assert.equal(shownRows().some((row) => row.dataset.key === "temperature"), false, "advanced rows stay hidden by default")
  search("温度")
  assert.equal(shownRows().some((row) => row.dataset.key === "temperature"), true, "a matching advanced row surfaces")

  const clear = node("settings-search-clear")
  assert.equal(clear.hidden, false, "清空 appears while a query is present")
  fire(clear, "click")
  assert.equal(node("settings-search").value, "", "清空 empties the field")
  assert.equal(clear.hidden, true, "清空 hides again with no query")
  assert.equal(shownRows().some((row) => row.dataset.key === "temperature"), false, "clearing restores the tier gate")
})

test("no match shows the empty state and clearing restores the folded view", async () => {
  await open()
  const fold = groupOf("model").querySelector(".settings-group-fold") as FakeElement
  fire(fold, "click")
  const baseline = shownRows().map((row) => row.dataset.key)
  assert.ok(baseline.length > 0, "the page starts with rows")

  search("zzzz-no-such-setting")
  assert.deepEqual(shownRows(), [], "no row matches")
  assert.deepEqual(shownGroups(), [], "no block matches")
  const empty = node("settings-search-empty")
  assert.equal(empty.hidden, false, "the empty state stands when nothing matches")

  fire(node("settings-search-clear"), "click")
  assert.equal(empty.hidden, true, "clearing hides the empty state")
  assert.deepEqual(shownRows().map((row) => row.dataset.key), baseline, "the original folded category view returns")
  assert.equal(groupOf("model").querySelector(".settings-group-fold")?.hidden, false, "the fold control returns with the category view")
})
