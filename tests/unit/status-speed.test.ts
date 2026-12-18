import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { STREAM_TOPICS, startStream, stopStream, wireStream } from "../../src/web/public/stream.js"
import { applyTokenSpeed, formatTokenSpeed } from "../../src/web/public/speed.js"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

function publicText(name: string): string {
  return readFileSync(path.join(repoRoot, "src/web/public", name), "utf8")
}

const html = publicText("index.html")
const css = publicText("speed.css")

interface FakeNode {
  hidden: boolean
  textContent: string
  title: string
  attrs: Map<string, string>
  setAttribute: (name: string, value: unknown) => void
  getAttribute: (name: string) => string | null
  removeAttribute: (name: string) => void
  [key: string]: unknown
}

function fakeNode(): FakeNode {
  const node: FakeNode = {
    hidden: true,
    textContent: "",
    title: "",
    attrs: new Map<string, string>(),
    setAttribute: (name: string, value: unknown) => {
      node.attrs.set(name, String(value))
    },
    getAttribute: (name: string) => node.attrs.get(name) ?? null,
    removeAttribute: (name: string) => {
      node.attrs.delete(name)
    },
  }
  return node
}

test("formatTokenSpeed formats live rates and keeps a visible zero reading when idle", () => {
  assert.equal(formatTokenSpeed(0), "0 tok/s")
  assert.equal(formatTokenSpeed(0.4), "0 tok/s")
  assert.equal(formatTokenSpeed(1), "1 tok/s")
  assert.equal(formatTokenSpeed(123), "123 tok/s")
  assert.equal(formatTokenSpeed(999), "999 tok/s")
  assert.equal(formatTokenSpeed(1000), "1.0k tok/s")
  assert.equal(formatTokenSpeed(1250), "1.3k tok/s")
  assert.equal(formatTokenSpeed(9999), "10.0k tok/s")
  assert.equal(formatTokenSpeed(10000), "10k tok/s")
  assert.equal(formatTokenSpeed(12345), "12k tok/s")
  for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, -1, "123", null, undefined, {}]) {
    assert.equal(formatTokenSpeed(invalid), "0 tok/s", `invalid tps ${String(invalid)} settles on a visible zero`)
  }
})

test("applyTokenSpeed keeps the badge visible with a zero idle reading and marks active flow", () => {
  const item = fakeNode()
  const value = fakeNode()
  value.textContent = "stale"
  applyTokenSpeed(123, { item, value })
  assert.equal(item.hidden, false)
  assert.equal(value.textContent, "123 tok/s")
  assert.equal(item.title, "123 tok/s")
  assert.equal(item.getAttribute("data-active"), "true")
  assert.equal(item.getAttribute("aria-label"), "全站生成速度 123 tok/s")
  applyTokenSpeed({ tps: 1500 }, { item, value })
  assert.equal(item.hidden, false)
  assert.equal(value.textContent, "1.5k tok/s")
  assert.equal(item.title, "1.5k tok/s")
  assert.equal(item.getAttribute("data-active"), "true")
  applyTokenSpeed(0, { item, value })
  assert.equal(item.hidden, false, "idle keeps the slot visible instead of hiding it")
  assert.equal(value.textContent, "0 tok/s")
  assert.equal(item.title, "0 tok/s")
  assert.equal(item.getAttribute("data-active"), "false")
  assert.equal(item.getAttribute("aria-label"), "全站生成速度 0 tok/s")
  applyTokenSpeed(0.4, { item, value })
  assert.equal(item.hidden, false)
  assert.equal(value.textContent, "0 tok/s")
  assert.equal(item.getAttribute("data-active"), "false")
  assert.doesNotThrow(() => applyTokenSpeed(500, { item: null, value: null }))
  assert.doesNotThrow(() => applyTokenSpeed(500))
})

test("index.html places the speed badge after focus and keeps workers third", () => {
  assert.ok(html.indexOf('href="/speed.css"') > html.indexOf('href="/styles.css"'), "speed.css loads after styles.css")
  const workersStart = html.indexOf('<span class="status-item status-workers"')
  const focusStart = html.indexOf('<span class="status-item status-focus"')
  const speedStart = html.indexOf('<span class="status-item status-speed"')
  const selfEditStart = html.indexOf('id="status-selfedit-item"')
  assert.ok(workersStart > 0 && focusStart > workersStart && speedStart > focusStart && speedStart < selfEditStart)
  assert.equal((html.slice(0, workersStart).match(/class="status-item/g) ?? []).length, 2)
  assert.equal((html.slice(0, speedStart).match(/class="status-item/g) ?? []).length, 4)
  const speedItem = html.slice(speedStart, html.indexOf("</span>", html.indexOf('id="status-speed"', speedStart)) + 7)
  assert.match(speedItem, /id="status-speed-item"/)
  assert.equal(/\shidden(?:\s|>)/.test(speedItem), false, "the speed slot must stay in the status bar instead of starting hidden")
  assert.match(speedItem, /data-active="false"/)
  assert.match(speedItem, /class="status-key status-key-icon" role="img" aria-label="全站生成速度"/)
  assert.match(speedItem, /data-icon="pulse"/)
  assert.match(speedItem, /<span class="status-value is-mono" id="status-speed">0 tok\/s<\/span>/)
})

test("speed.css keeps the speed badge visible on narrow screens and dims it while idle", () => {
  assert.equal(css.includes("/*"), false, "speed.css carries no comments")
  assert.doesNotMatch(css, /(?:linear|radial|conic)-gradient/i)
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b|\b(?:rgb|rgba|hsl|hsla)\(/)
  const media = /@media\s*\(max-width:\s*900px\)\s*\{([\s\S]*?)\}\s*\}/.exec(css)
  assert.ok(media, "speed.css defines the max-width 900px override")
  const body = media[1] ?? ""
  assert.match(body, /\.bar-items \.status-speed\s*\{[^}]*display:\s*inline-flex/)
  assert.match(css, /\.bar-items \.status-speed \.status-value\s*\{[^}]*color:\s*var\(--fg-faint\)/)
  assert.match(css, /\.bar-items \.status-speed\[data-active="true"\] \.status-value\s*\{[^}]*color:\s*var\(--fg\)/)
  for (const match of css.matchAll(/([a-z-]+)\s*:\s*([^;{}]+)/g)) {
    const property = match[1] ?? ""
    const value = (match[2] ?? "").trim()
    if (/^(?:padding|margin)(?:-[a-z-]+)?$|^(?:row-gap|column-gap|gap)$/.test(property)) {
      for (const part of value.split(/\s+/)) {
        assert.match(part, /^(?:0|auto|var\(--space-[a-z0-9-]+\)|\d*[04]px)$/, `${property}: ${value} is off the spacing grid`)
      }
    }
    if (property === "font-size") assert.match(value, /^var\(--text-[a-z0-9-]+\)$/)
    if (/border(?:-.*)?-radius/.test(property)) assert.match(value, /^var\(--radius-[a-z0-9-]+\)$/)
  }
  const app = publicText("app.js")
  const store = publicText("store.js")
  const stream = publicText("stream.js")
  assert.match(app, /import \{ applyTokenSpeed \} from "\.\/speed\.js"/)
  assert.match(app, /applySpeed:\s*\(payload\)\s*=>\s*applyTokenSpeed\(payload,\s*\{\s*item:\s*els\.speedItem,\s*value:\s*els\.speed\s*\}\)/)
  assert.match(store, /speedItem:\s*document\.getElementById\("status-speed-item"\)/)
  assert.match(store, /speed:\s*document\.getElementById\("status-speed"\)/)
  assert.equal(stream.includes('"speed.update"'), true)
  assert.equal(STREAM_TOPICS.includes("speed.update"), true)
})

test("a speed.update frame from the stream paints and clears the badge", () => {
  const item = fakeNode()
  const value = fakeNode()
  const scope = globalThis as unknown as Record<string, unknown>
  const previousWindow = scope.window
  const previousDocument = scope.document
  class FakeEventSource {
    static open: FakeEventSource[] = []
    url: string
    closed = false
    listeners = new Map<string, Array<(event: { data: string }) => void>>()
    constructor(url: string) {
      this.url = url
      FakeEventSource.open.push(this)
    }
    addEventListener(topic: string, listener: (event: { data: string }) => void): void {
      const list = this.listeners.get(topic) ?? []
      list.push(listener)
      this.listeners.set(topic, list)
    }
    emit(topic: string, payload: unknown): void {
      const raw = JSON.stringify(payload)
      for (const listener of this.listeners.get(topic) ?? []) listener({ data: raw })
    }
    close(): void {
      this.closed = true
    }
  }
  scope.window = { EventSource: FakeEventSource, setTimeout: () => 0, clearTimeout: () => undefined }
  scope.document = { visibilityState: "visible", addEventListener: () => undefined }
  try {
    wireStream({
      state: { streamLive: false, turn: null, errors: 0 },
      setConnected: () => undefined,
      applySpeed: (payload: unknown) => applyTokenSpeed(payload, { item, value }),
    })
    assert.notEqual(startStream(), null)
    const source = FakeEventSource.open[0]
    assert.ok(source)
    assert.equal(source.listeners.has("speed.update"), true, "the stream client subscribes to speed.update")
    source.emit("speed.update", { tps: 123 })
    assert.equal(item.hidden, false)
    assert.equal(value.textContent, "123 tok/s")
    assert.equal(item.getAttribute("data-active"), "true")
    source.emit("speed.update", { tps: 0 })
    assert.equal(item.hidden, false, "the end of a stream falls back to a visible zero")
    assert.equal(value.textContent, "0 tok/s")
    assert.equal(item.getAttribute("data-active"), "false")
    stopStream()
    assert.equal(source.closed, true)
  } finally {
    if (previousWindow === undefined) delete scope.window
    else scope.window = previousWindow
    if (previousDocument === undefined) delete scope.document
    else scope.document = previousDocument
  }
})
