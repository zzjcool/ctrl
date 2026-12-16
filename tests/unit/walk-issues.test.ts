import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { element, flatText, loadApp, reply, requests, resetRequests, respondWith, type FakeElement } from "./app-module.ts"
import { moduleText } from "./app-source.ts"

const app = await loadApp()
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const read = (name: string): string => readFileSync(path.join(repoRoot, "src/web/public", name), "utf8")
const html = read("index.html")
const css = read("styles.css")
const workCss = read("work.css")
const storeUrl = new URL("../../src/web/public/store.js", import.meta.url).href
const store = (await import(storeUrl)) as Record<string, any>
const settings = (await import(new URL("../../src/web/public/settings.js", import.meta.url).href)) as Record<string, any>

const state = store.state as Record<string, any>

function node(id: string): FakeElement {
  const found = element(id)
  assert.ok(found !== undefined, `index.html has no #${id}`)
  return found as FakeElement
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function retries(id: string): FakeElement[] {
  return node(id).querySelectorAll(".ui-retry") as FakeElement[]
}

function click(nodeToClick: FakeElement): void {
  for (const handler of nodeToClick.handlers.get("click") ?? []) handler({ target: nodeToClick, stopPropagation: () => undefined })
}

test("the memory page of the work column holds the search form and the list, and opening it loads both", () => {
  const pageStart = html.indexOf('data-work-page="memory"')
  const pageEnd = html.indexOf('data-work-page="observe"', pageStart)
  const page = html.slice(pageStart, pageEnd)
  assert.match(page, /id="drawer-search"/, "the search form stands in the panel the sidebar opens")
  assert.match(page, /id="drawer-query"/, "the search input stands in that panel")
  assert.match(page, /id="memory-list"/, "the list stands in that panel")
  assert.match(page, /id="memory-empty"/)
  assert.match(page, /id="memory-error"/)
  assert.match(page, /id="memory-state-filter"/, "the tombstone states have a filter of their own")
  assert.match(page, /id="memory-writes"/, "the recent writes stand where the proposals used to")
  const workJs = moduleText("work.js")
  const open = workJs.slice(workJs.indexOf("export function openWork("), workJs.indexOf("export function closeWork("))
  assert.match(open, /name === "memory"/, "the memory page is a page the column opens on purpose")
  assert.match(open, /refreshMemories\(\)/, "opening the page asks for the list through the one loader")
  assert.match(open, /refreshMemoryWrites\(\)/, "opening the page asks for its recent writes through the one loader")
  assert.match(open, /renderMemories\(\)/, "opening the page paints the wait before the reply lands")
})

test("opening the memory page paints the skeleton before the first reply lands", async () => {
  state.memories = []
  state.memoriesLoaded = false
  state.memoriesError = ""
  resetRequests()
  respondWith(() => reply({ memories: [{ id: "m1", text: "面板里的一条", kind: "fact", createdAt: "", importance: 0.5, state: "raw", pinned: false }], count: 1 }))
  const pending = app.refreshMemories() as Promise<unknown>
  app.renderMemories()
  assert.ok((node("memory-list").querySelectorAll(".skeleton-line") as FakeElement[]).length > 0, "the wait is a skeleton, not a blank panel")
  await pending
  assert.ok((node("memory-list").querySelectorAll(".memory-item") as FakeElement[]).length === 1, "the reply replaces the skeleton with the row")
})

test("a failed recent writes read carries a retry that reloads the area and clears the line", async () => {
  app.__resetMemoryDrawerForTests()
  let calls = 0
  resetRequests()
  respondWith(() => {
    calls += 1
    if (calls === 1) return reply({ error: "后端没接上" }, 500)
    return reply({ ops: [], count: 0 })
  })
  await app.refreshMemoryWrites()
  const host = node("memory-writes")
  const retry = (host.querySelectorAll(".ui-retry") as FakeElement[])[0]
  assert.ok(retry !== undefined, "the writes failure line carries a way back")
  assert.match(flatText(host), /拉不到最近的写入/)
  click(retry)
  await settle()
  assert.deepEqual(host.querySelectorAll(".ui-retry"), [], "a good read takes the line away")
  assert.equal(host.hidden, true)
})

test("a failed settings read carries a retry that asks again", async () => {
  state.settings = []
  state.settingsLoaded = false
  state.settingsError = "设置拉不到：boom"
  settings.renderSettings()
  const retry = retries("settings-error")[0]
  assert.ok(retry !== undefined, "the settings failure line carries a way back")
  resetRequests()
  respondWith(() => reply({ settings: [], clamped: [] }))
  click(retry)
  await settle()
  assert.ok(requests.some((call) => String(call.path).includes("/api/v1/settings")), "the retry asks the settings API again")
  assert.equal(state.settingsError, "")
})
