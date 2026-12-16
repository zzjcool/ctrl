import assert from "node:assert/strict"
import { test } from "node:test"
import { element, loadApp } from "./app-module.ts"

await loadApp()

const api = (await import(new URL("../../src/web/public/api.js", import.meta.url).href)) as {
  setConnected: (ok: boolean, live?: boolean) => void
}

function lamp(): { text: string; dot: string; bar: string; failing: boolean; warning: boolean } {
  return {
    text: element("conn-text")?.textContent ?? "",
    dot: element("conn-dot")?.className ?? "",
    bar: element("bar-conn")?.textContent ?? "",
    failing: element("body")?.classList.contains("is-conn-fail") ?? false,
    warning: element("body")?.classList.contains("is-conn-warn") ?? false,
  }
}

test("the connection lamp distinguishes the push stream from poll-only", () => {
  api.setConnected(true, true)
  assert.equal(lamp().text, "已连接")
  assert.match(lamp().dot, /dot-ok/)
  assert.equal(lamp().failing, false)
  assert.equal(lamp().warning, false, "a live stream is not degraded")
  api.setConnected(true, false)
  assert.equal(lamp().text, "仅轮询", "polls answering while the stream is down reads as poll-only, not as fully connected")
  assert.match(lamp().dot, /dot-warn/)
  assert.equal(lamp().bar, "仅轮询")
  assert.equal(lamp().failing, false, "poll-only is degraded, not down")
  assert.equal(lamp().warning, true, "poll-only raises the warn body class beside the warn dot")
  api.setConnected(true)
  assert.equal(lamp().text, "仅轮询", "a poll success must not upgrade the lamp while the push stream stays down")
  api.setConnected(false)
  assert.equal(lamp().text, "连接断开")
  assert.match(lamp().dot, /dot-fail/)
  assert.equal(lamp().warning, false, "down is fail, not warn")
  assert.equal(lamp().failing, true)
  api.setConnected(true, true)
  assert.equal(lamp().text, "已连接", "the stream returning restores the live reading")
  assert.equal(lamp().failing, false)
  assert.equal(lamp().warning, false)
})

test("the connection dot keeps its words for the side rail", () => {
  api.setConnected(true, true)
  assert.equal(element("side-conn")?.getAttribute("title"), "已连接")
  assert.equal(element("side-conn")?.getAttribute("aria-label"), "已连接")
  api.setConnected(true, false)
  assert.equal(element("side-conn")?.getAttribute("title"), "仅轮询")
  assert.equal(element("side-conn")?.getAttribute("aria-label"), "仅轮询")
  api.setConnected(false)
  assert.equal(element("side-conn")?.getAttribute("title"), "连接断开")
  assert.equal(element("side-conn")?.getAttribute("aria-label"), "连接断开")
  api.setConnected(true, true)
})

test("a stream that never opens announces poll-only instead of pretending live", async () => {
  const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>
  const stream = (await import(new URL("../../src/web/public/stream.js", import.meta.url).href)) as Record<string, any>
  api.setConnected(true, true)
  stream.wireStream({ state: store.state, setConnected: api.setConnected })
  const started = stream.startStream()
  assert.equal(started, null, "the fake window has no EventSource, so no client starts")
  assert.equal(lamp().text, "仅轮询", "never-opened must read poll-only; a poll success alone used to fake a live lamp")
})
