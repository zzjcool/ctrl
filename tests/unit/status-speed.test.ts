import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { STREAM_TOPICS, startStream, stopStream, wireStream } from "../../src/web/public/stream.js"
import { SPEED_IDLE_MS, applyTokenSpeed, formatTokenSpeed } from "../../src/web/public/speed.js"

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

function fakeClock() {
  let nextId = 1
  let now = 0
  const timers = new Map<number, { at: number; fn: () => void }>()
  const window = {
    setTimeout: (fn: () => void, ms: number) => {
      const id = nextId
      nextId += 1
      timers.set(id, { at: now + ms, fn })
      return id
    },
    clearTimeout: (id: number) => {
      timers.delete(id)
    },
  }
  return {
    window,
    pending: () => timers.size,
    advance: (ms: number) => {
      now += ms
      for (const [id, timer] of [...timers.entries()].sort((left, right) => left[1].at - right[1].at)) {
        if (timer.at > now) continue
        timers.delete(id)
        timer.fn()
      }
    },
  }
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

test("index.html places the speed badge after focus and keeps workers second", () => {
  assert.ok(html.indexOf('href="/speed.css"') > html.indexOf('href="/styles.css"'), "speed.css loads after styles.css")
  const workersStart = html.indexOf('<span class="status-item status-workers"')
  const focusStart = html.indexOf('<span class="status-item status-focus"')
  const speedStart = html.indexOf('<span class="status-item status-speed"')
  const selfEditStart = html.indexOf('id="status-selfedit-item"')
  assert.ok(workersStart > 0 && focusStart > workersStart && speedStart > focusStart && speedStart < selfEditStart)
  assert.equal((html.slice(0, workersStart).match(/class="status-item/g) ?? []).length, 1)
  assert.equal((html.slice(0, speedStart).match(/class="status-item/g) ?? []).length, 3)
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
  const maskStripped = css.replace(/^\s*(?:-webkit-)?mask-image:[^;]+;/gm, "")
  assert.doesNotMatch(maskStripped, /(?:linear|radial|conic)-gradient/i)
  assert.doesNotMatch(maskStripped, /#[0-9a-fA-F]{3,8}\b|\b(?:rgb|rgba|hsl|hsla)\(/)
  assert.match(
    css,
    /\.bar-items \.status-num \.num-part \.num-cell\.is-rolling\s*\{[^}]*-webkit-mask-image:\s*linear-gradient\(to bottom, transparent 0%, currentColor 30%, currentColor 70%, transparent 100%\)/,
  )
  assert.match(
    css,
    /\.bar-items \.status-num \.num-part \.num-cell\.is-rolling\s*\{[^}]*mask-image:\s*linear-gradient\(to bottom, transparent 0%, currentColor 30%, currentColor 70%, transparent 100%\)/,
  )
  assert.match(
    css,
    /@media \(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.bar-items \.status-num \.num-part \.num-cell\.is-rolling\s*\{[^}]*-webkit-mask-image:\s*none[\s\S]*?mask-image:\s*none/,
  )
  assert.match(css, /\.bar-items \.status-speed\s*\{[^}]*align-self:\s*center/, "speed slot centers itself so format-roll baseline changes cannot move the status row")
  assert.match(css, /\.bar-items \.status-num \.num-part\.is-format-rolling\s*\{[^}]*position:\s*relative[\s\S]*?overflow:\s*hidden/)
  assert.match(css, /\.bar-items \.status-num \.num-roll-layer\s*\{[^}]*position:\s*absolute/)
  assert.match(css, /\.bar-items \.status-num \.num-roll-layer \.num-glyph\s*\{[^}]*will-change:\s*transform/)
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

test("an unreported idle speed expires to zero, clears the active mark and leaves no timer", () => {
  const clock = fakeClock()
  const item = fakeNode()
  const value = fakeNode()
  applyTokenSpeed(543, { item, value }, { window: clock.window })
  assert.equal(value.textContent, "543 tok/s")
  assert.equal(item.getAttribute("data-active"), "true")
  assert.equal(clock.pending(), 1)
  clock.advance(SPEED_IDLE_MS - 1)
  assert.equal(value.textContent, "543 tok/s")
  assert.equal(item.getAttribute("data-active"), "true")
  clock.advance(1)
  assert.equal(value.textContent, "0 tok/s")
  assert.equal(item.getAttribute("data-active"), "false")
  assert.equal(item.title, "0 tok/s")
  assert.equal(clock.pending(), 0)
  clock.advance(60_000)
  assert.equal(value.textContent, "0 tok/s")
  assert.equal(clock.pending(), 0)
})

test("fresh frames slide the idle window and explicit resets clear stale speed immediately", () => {
  const clock = fakeClock()
  const item = fakeNode()
  const value = fakeNode()
  applyTokenSpeed(300, { item, value }, { window: clock.window })
  clock.advance(1000)
  applyTokenSpeed(500, { item, value }, { window: clock.window })
  assert.equal(value.textContent, "500 tok/s")
  assert.equal(clock.pending(), 1)
  clock.advance(SPEED_IDLE_MS - 1)
  assert.equal(value.textContent, "500 tok/s")
  applyTokenSpeed({ tps: 0, reset: true }, { item, value }, { window: clock.window })
  assert.equal(value.textContent, "0 tok/s")
  assert.equal(item.getAttribute("data-active"), "false")
  assert.equal(clock.pending(), 0)
  applyTokenSpeed(200, { item, value }, { window: clock.window })
  assert.equal(clock.pending(), 1)
  applyTokenSpeed({ tps: 0 }, { item, value }, { window: clock.window })
  assert.equal(value.textContent, "0 tok/s")
  assert.equal(clock.pending(), 0)
  applyTokenSpeed(200, { item, value }, { window: clock.window })
  assert.equal(clock.pending(), 1)
  clock.advance(SPEED_IDLE_MS)
  assert.equal(value.textContent, "0 tok/s")
  assert.equal(clock.pending(), 0)
  applyTokenSpeed(0.4, { item, value }, { window: clock.window })
  assert.equal(value.textContent, "0 tok/s")
  assert.equal(clock.pending(), 0)
})

class TestEventSource {
  static open: TestEventSource[] = []
  url: string
  closed = false
  onopen: (() => void) | null = null
  onerror: (() => void) | null = null
  listeners = new Map<string, Array<(event: { data: string }) => void>>()
  constructor(url: string) {
    this.url = url
    TestEventSource.open.push(this)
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

test("a speed.update frame from the stream paints and clears the badge", () => {
  const item = fakeNode()
  const value = fakeNode()
  const scope = globalThis as unknown as Record<string, unknown>
  const previousWindow = scope.window
  const previousDocument = scope.document
  const visibility: { handler: (() => void) | null } = { handler: null }
  const fakeDocument: Record<string, unknown> = {
    readyState: "complete",
    visibilityState: "visible",
    addEventListener: (type: string, handler: () => void) => {
      if (type === "visibilitychange") visibility.handler = handler
    },
  }
  TestEventSource.open = []
  scope.window = { EventSource: TestEventSource, setTimeout: () => 0, clearTimeout: () => undefined }
  scope.document = fakeDocument
  try {
    wireStream({
      state: { streamLive: false, turn: null, errors: 0 },
      setConnected: () => undefined,
      schedulePoll: () => undefined,
      applySpeed: (payload: unknown) => applyTokenSpeed(payload, { item, value }),
    })
    assert.notEqual(startStream(), null)
    const source = TestEventSource.open[0]
    assert.ok(source)
    assert.equal(source.listeners.has("speed.update"), true, "the stream client subscribes to speed.update")
    assert.equal(source.listeners.has("snapshot"), true, "the stream client reads speed from the snapshot")
    source.emit("speed.update", { tps: 123 })
    assert.equal(item.hidden, false)
    assert.equal(value.textContent, "123 tok/s")
    assert.equal(item.getAttribute("data-active"), "true")
    source.emit("snapshot", { speed: 222 })
    assert.equal(value.textContent, "222 tok/s")
    assert.equal(item.getAttribute("data-active"), "true")
    fakeDocument.visibilityState = "hidden"
    visibility.handler?.()
    assert.equal(value.textContent, "0 tok/s")
    assert.equal(item.getAttribute("data-active"), "false")
    assert.equal(source.closed, true)
    fakeDocument.visibilityState = "visible"
    visibility.handler?.()
    assert.equal(value.textContent, "0 tok/s")
    const resumed = TestEventSource.open[1]
    assert.ok(resumed)
    resumed.onopen?.()
    resumed.emit("snapshot", { speed: 150 })
    assert.equal(value.textContent, "150 tok/s")
    resumed.emit("snapshot", { speed: 0 })
    assert.equal(value.textContent, "0 tok/s")
    assert.equal(item.getAttribute("data-active"), "false")
    resumed.emit("speed.update", { tps: 350 })
    assert.equal(value.textContent, "350 tok/s")
    assert.equal(item.getAttribute("data-active"), "true")
    resumed.onerror?.()
    assert.equal(value.textContent, "0 tok/s")
    assert.equal(item.getAttribute("data-active"), "false")
    assert.equal(resumed.closed, true)
    stopStream()
    assert.equal(value.textContent, "0 tok/s")
    assert.equal(item.getAttribute("data-active"), "false")
  } finally {
    if (previousWindow === undefined) delete scope.window
    else scope.window = previousWindow
    if (previousDocument === undefined) delete scope.document
    else scope.document = previousDocument
  }
})
