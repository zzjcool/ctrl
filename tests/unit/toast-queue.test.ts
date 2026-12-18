import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { element, isElement, loadApp, reply, resetTimers, respondWith, tick, type FakeElement } from "./app-module.ts"

await loadApp()

resetTimers()

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
const apiUrl = new URL("../../src/web/public/api.js", import.meta.url).href
const storeUrl = new URL("../../src/web/public/store.js", import.meta.url).href
const pollingUrl = new URL("../../src/web/public/polling.js", import.meta.url).href

const api = (await import(apiUrl)) as {
  toast: (message: unknown) => void
  TOAST_DWELL_MS: number
  TOAST_FADE_MS: number
  TOAST_VISIBLE: number
  TOAST_CAP: number
}

const store = (await import(storeUrl)) as { state: Record<string, any> }
const polling = (await import(pollingUrl)) as { pollOnce: () => Promise<void> }

function host(): FakeElement {
  const found = element("toast")
  assert.ok(found, "index.html carries the toast live region")
  return found
}

function entries(): FakeElement[] {
  return host().children.filter(isElement)
}

function texts(): string[] {
  return entries().map((entry) => String(entry.textContent))
}

function shown(): string[] {
  return entries()
    .filter((entry) => entry.classList.contains("show"))
    .map((entry) => String(entry.textContent))
}

function drain(): void {
  for (let round = 0; round < 10 && texts().length > 0; round += 1) tick(api.TOAST_DWELL_MS)
  tick(16)
  assert.deepEqual(texts(), [], "the queue is empty before the case starts")
}

test("two arrivals in a row are two entries, not one written over the other", () => {
  drain()
  api.toast("上传失败：网络炸了")
  api.toast("已回退，服务正在重启")
  tick(16)
  assert.deepEqual(texts(), ["上传失败：网络炸了", "已回退，服务正在重启"], "the first message is still on screen")
  assert.deepEqual(shown(), ["上传失败：网络炸了", "已回退，服务正在重启"], "both entries hold a visible slot")
})

test("a turn error survives the toast that arrives behind it", async () => {
  drain()
  store.state.turn = { running: false, error: "模型返回了 500" }
  respondWith((call) => {
    if (call.path.includes("/api/events")) {
      return reply({ turn: { running: false, error: "模型返回了 500" }, events: [], total: 0 })
    }
    return reply({})
  })
  await polling.pollOnce()
  api.toast("上传失败：网络炸了")
  tick(16)
  assert.ok(texts().includes("本轮执行失败：模型返回了 500"), "the poll's turn error keeps its own entry")
  assert.ok(texts().includes("上传失败：网络炸了"), "and the later failure does not erase it")
  store.state.turn = null
  respondWith(null)
})

test("three entries show at once and the rest wait in arrival order", () => {
  drain()
  for (const text of ["一", "二", "三", "四", "五"]) api.toast(text)
  tick(16)
  assert.deepEqual(shown(), ["一", "二", "三"], "the waiting pair does not crowd the visible three")
  assert.equal(api.TOAST_VISIBLE, 3)
  tick(api.TOAST_DWELL_MS)
  tick(16)
  assert.deepEqual(shown(), ["四", "五"], "the freed slots take the waiting entries in arrival order")
})

test("a ninth arrival drops the oldest waiting entry, never one on screen", () => {
  drain()
  for (const text of ["1", "2", "3", "4", "5", "6", "7", "8", "9"]) api.toast(text)
  tick(16)
  assert.equal(api.TOAST_CAP, 8)
  assert.deepEqual(shown(), ["1", "2", "3"], "the entries on screen are never dropped to make room")
  tick(api.TOAST_DWELL_MS)
  tick(16)
  assert.deepEqual(shown(), ["5", "6", "7"], "4 was the oldest waiting entry and is the one that went")
})

test("identical text is one entry and keeps its own clock", () => {
  drain()
  api.toast("连不上 ctrl，正在重试…")
  tick(api.TOAST_DWELL_MS - 500)
  api.toast("连不上 ctrl，正在重试…")
  tick(16)
  assert.deepEqual(texts(), ["连不上 ctrl，正在重试…"], "a repeat adds no slot")
  tick(500)
  tick(api.TOAST_FADE_MS)
  assert.deepEqual(texts(), [], "the repeat did not restart the dwell")
})

test("a click removes an entry and frees its slot", () => {
  drain()
  api.toast("甲")
  api.toast("乙")
  tick(16)
  for (const handler of entries()[0].handlers.get("click") ?? []) handler()
  assert.deepEqual(texts(), ["乙"], "the clicked entry is gone at once")
})

test("the fade the queue waits on is the --motion-fast token", () => {
  const found = /--motion-fast:\s*(\d+)ms/.exec(styles)
  assert.ok(found, "styles.css names --motion-fast")
  assert.equal(Number(found[1]), api.TOAST_FADE_MS, "the JS fade-out wait cannot drift from the CSS fade")
  assert.equal(api.TOAST_DWELL_MS, 3600)
})
