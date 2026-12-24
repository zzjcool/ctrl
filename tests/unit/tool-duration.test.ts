import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { fakeElement, type FakeElement } from "./app-module.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const publicText = (name: string): string => readFileSync(path.join(repoRoot, "src/web/public", name), "utf8")
const moduleUrl = new URL("../../src/web/public/tool-duration.js", import.meta.url).href
const statusDigits = (await import(new URL("../../src/web/public/status-digits.js", import.meta.url).href)) as Record<string, any>
const speedRoll = (await import(new URL("../../src/web/public/status-speed-roll.js", import.meta.url).href)) as Record<string, any>
const toolDuration = (await import(moduleUrl)) as Record<string, any>
const formatToolDuration = toolDuration.formatToolDuration as (ms: unknown) => string
const createToolDuration = toolDuration.createToolDuration as (element: any, options?: any) => any

interface TimerEntry {
  fn: () => void
  ms: number
}

function fakeWindow(options: { reduced?: boolean; raf?: boolean; interval?: boolean } = {}) {
  const timeouts = new Map<number, TimerEntry>()
  const intervals = new Map<number, TimerEntry>()
  const frames = new Map<number, (timestamp: number) => void>()
  const cancelled: number[] = []
  let next = 1
  const win: Record<string, unknown> = {
    matchMedia: () => ({ matches: options.reduced === true }),
  }
  win.setTimeout = (fn: () => void, ms: number) => {
    const id = next
    next += 1
    timeouts.set(id, { fn, ms })
    return id
  }
  win.clearTimeout = (id: number) => {
    timeouts.delete(id)
  }
  if (options.interval !== false) {
    win.setInterval = (fn: () => void, ms: number) => {
      const id = next
      next += 1
      intervals.set(id, { fn, ms })
      return id
    }
    win.clearInterval = (id: number) => {
      intervals.delete(id)
    }
  }
  if (options.raf !== false) {
    win.requestAnimationFrame = (callback: (timestamp: number) => void) => {
      const id = next
      next += 1
      frames.set(id, callback)
      return id
    }
    win.cancelAnimationFrame = (id: number) => {
      cancelled.push(id)
      frames.delete(id)
    }
  }
  return { win, timeouts, intervals, frames, cancelled }
}

function fakeDocument(): { createElement: (tag: string) => FakeElement } {
  return { createElement: (tag: string) => fakeElement("", tag) }
}

function setup(options: { reduced?: boolean; raf?: boolean; interval?: boolean } = {}) {
  const doc = fakeDocument()
  const clock = { now: 0 }
  const timers = fakeWindow(options)
  const el = doc.createElement("span")
  el.className = "tool-dur"
  el.textContent = "—"
  const controller = createToolDuration(el, { window: timers.win, now: () => clock.now, document: doc })
  return { doc, el, controller, clock, ...timers }
}

function fireFrame(frames: Map<number, (timestamp: number) => void>, timestamp: number): number {
  const pending = [...frames.entries()]
  frames.clear()
  for (const [, callback] of pending) callback(timestamp)
  return pending.length
}

function settleFrames(frames: Map<number, (timestamp: number) => void>, step = 20): number {
  let timestamp = 0
  let last = 0
  while (frames.size > 0 && timestamp <= 2000) {
    fireFrame(frames, timestamp)
    last = timestamp
    timestamp += step
  }
  return last
}

function fireIntervals(intervals: Map<number, TimerEntry>): number {
  let count = 0
  for (const timer of [...intervals.values()]) {
    timer.fn()
    count += 1
  }
  return count
}

function fireTimeouts(timeouts: Map<number, TimerEntry>): number {
  const pending = [...timeouts.entries()]
  timeouts.clear()
  for (const [, timer] of pending) timer.fn()
  return pending.length
}

test("formatToolDuration keeps the shared duration format and dashes invalid values", () => {
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, undefined, null, "100", {}]) {
    assert.equal(formatToolDuration(value), "—")
  }
  assert.equal(formatToolDuration(0), "0ms")
  assert.equal(formatToolDuration(54), "54ms")
  assert.equal(formatToolDuration(999), "999ms")
  assert.equal(formatToolDuration(999.6), "1.0s")
  assert.equal(formatToolDuration(1000), "1.0s")
  assert.equal(formatToolDuration(6200), "6.2s")
  assert.equal(formatToolDuration(65000), "1m05s")
  assert.equal(formatToolDuration(3600000), "1h00m")
})

test("status digits exports the shared easing and duration formula used by the tool timer", () => {
  assert.equal(typeof statusDigits.easeOutCubic, "function")
  assert.equal(typeof statusDigits.tweenDuration, "function")
  assert.equal(statusDigits.easeOutCubic(0), 0)
  assert.equal(statusDigits.easeOutCubic(1), 1)
  assert.ok(statusDigits.easeOutCubic(0.5) > 0.5)
  assert.ok(statusDigits.tweenDuration(1) >= 300)
  assert.ok(statusDigits.tweenDuration(1_000_000) <= 700)
  assert.equal(speedRoll.SPEED_FORMAT_MS, 460)
  const source = publicText("tool-duration.js")
  assert.match(source, /from "\.\/status-digits\.js"/)
  assert.match(source, /from "\.\/status-speed-roll\.js"/)
  assert.match(source, /easeOutCubic/)
  assert.match(source, /tweenDuration/)
  assert.match(source, /SPEED_FORMAT_MS/)
})

test("start begins at 0ms and ticks the target every 100ms", () => {
  const ui = setup()
  ui.clock.now = 1000
  ui.controller.start()
  assert.equal(ui.controller.running, true)
  assert.equal(ui.controller.text, "0ms")
  assert.equal(ui.controller.value, 0)
  assert.equal(ui.el.textContent, "0ms")
  assert.equal(ui.el.getAttribute("data-text"), "0ms")
  assert.equal(ui.el.getAttribute("aria-label"), "0ms")
  assert.equal([...ui.intervals.values()][0]?.ms, 100)
  ui.clock.now = 1100
  fireIntervals(ui.intervals)
  assert.equal(ui.controller.running, true)
  assert.equal(ui.controller.text, "100ms")
  assert.equal(ui.controller.value, 100)
  assert.equal(ui.el.getAttribute("data-text"), "100ms")
  assert.equal(ui.el.getAttribute("aria-label"), "100ms")
  assert.ok(ui.el.querySelectorAll(".tool-dur-wheel").length > 0)
  assert.ok(ui.el.querySelectorAll(".tool-dur-rolling").length > 0)
  const wheels = ui.el.querySelectorAll(".tool-dur-wheel")
  for (const wheel of wheels) {
    const digits = wheel.querySelectorAll(".tool-dur-digit").map((digit: FakeElement) => digit.textContent)
    assert.equal(digits.length, 30)
    assert.equal(digits.slice(0, 10).join(""), "0123456789")
  }
  const lastWheel = wheels[wheels.length - 1]
  const before = lastWheel.style.transform
  fireFrame(ui.frames, 0)
  fireFrame(ui.frames, 120)
  assert.notEqual(lastWheel.style.transform, before)
  ui.clock.now = 1234
  fireIntervals(ui.intervals)
  assert.equal(ui.controller.text, "234ms")
  assert.equal(ui.controller.value, 234)
  ui.controller.destroy()
})

test("finish animates to the exact final text and settles when frames complete", () => {
  const ui = setup()
  ui.clock.now = 1000
  ui.controller.start()
  ui.clock.now = 1100
  fireIntervals(ui.intervals)
  ui.controller.finish(1234, { animate: true })
  assert.equal(ui.controller.running, false)
  assert.equal(ui.controller.text, "1.2s")
  assert.equal(ui.controller.value, 1234)
  assert.equal(ui.el.getAttribute("data-text"), "1.2s")
  assert.equal(ui.el.getAttribute("aria-label"), "1.2s")
  assert.equal(ui.frames.size, 1)
  assert.equal(ui.el.querySelectorAll(".tool-dur-roll-layer").length, 2)
  const last = settleFrames(ui.frames)
  assert.ok(last >= 460 && last <= 500)
  assert.equal(ui.el.textContent, "1.2s")
  assert.equal(ui.el.querySelectorAll(".tool-dur-roll-layer").length, 0)
  assert.equal(ui.el.querySelectorAll(".tool-dur-wheel").length, 0)
  assert.equal(ui.frames.size, 0)
  ui.controller.destroy()
})

test("finish rounds the 999ms and 1000ms boundary onto the exact final text", () => {
  const fast = setup()
  fast.controller.start()
  fast.controller.finish(999, { animate: true })
  settleFrames(fast.frames)
  assert.equal(fast.el.textContent, "999ms")
  assert.equal(fast.el.getAttribute("data-text"), "999ms")
  const second = setup()
  second.controller.start()
  second.controller.finish(1000, { animate: true })
  settleFrames(second.frames)
  assert.equal(second.el.textContent, "1.0s")
  assert.equal(second.el.getAttribute("data-text"), "1.0s")
})

test("finish without animation or before any local run freezes the exact final text immediately", () => {
  const ui = setup()
  ui.clock.now = 1000
  ui.controller.start()
  ui.clock.now = 1200
  fireIntervals(ui.intervals)
  ui.controller.finish(6200, { animate: false })
  assert.equal(ui.controller.running, false)
  assert.equal(ui.el.textContent, "6.2s")
  assert.equal(ui.controller.text, "6.2s")
  assert.equal(ui.controller.value, 6200)
  assert.equal(ui.frames.size, 0)
  const history = setup()
  history.controller.finish(65000, { animate: true })
  assert.equal(history.el.textContent, "1m05s")
  assert.equal(history.controller.text, "1m05s")
  assert.equal(history.controller.running, false)
  assert.equal(history.frames.size, 0)
  history.controller.finish(null, { animate: false })
  assert.equal(history.el.textContent, "—")
  assert.equal(history.controller.value, null)
})

test("set and setTarget keep history static while consecutive targets roll smoothly", () => {
  const ui = setup()
  ui.controller.set(100)
  assert.equal(ui.el.textContent, "100ms")
  assert.equal(ui.controller.value, 100)
  assert.equal(ui.controller.running, false)
  assert.equal(ui.frames.size, 0)
  ui.controller.setTarget(500)
  assert.equal(ui.controller.text, "500ms")
  assert.equal(ui.controller.value, 500)
  assert.equal(ui.controller.running, false)
  assert.equal(ui.el.getAttribute("data-text"), "500ms")
  assert.equal(ui.frames.size, 1)
  assert.ok(ui.el.querySelectorAll(".tool-dur-wheel").length > 0)
  fireFrame(ui.frames, 0)
  fireFrame(ui.frames, 160)
  const middle = ui.el.textContent
  const middleTransform = ui.el.querySelector(".tool-dur-wheel")?.style.transform
  assert.notEqual(middle, "500ms")
  ui.controller.setTarget(900)
  assert.equal(ui.controller.text, "900ms")
  assert.equal(ui.controller.value, 900)
  assert.equal(ui.frames.size, 1)
  assert.equal(ui.el.textContent, middle)
  assert.ok(ui.cancelled.length > 0)
  fireFrame(ui.frames, 0)
  fireFrame(ui.frames, 160)
  assert.notEqual(ui.el.querySelector(".tool-dur-wheel")?.style.transform, middleTransform)
  const last = settleFrames(ui.frames)
  assert.ok(last >= 300 && last <= 800)
  assert.equal(ui.el.textContent, "900ms")
  assert.equal(ui.el.getAttribute("data-text"), "900ms")
  assert.equal(ui.frames.size, 0)
  ui.controller.set(54)
  assert.equal(ui.el.textContent, "54ms")
  assert.equal(ui.controller.value, 54)
  assert.equal(ui.frames.size, 0)
})

test("format transitions roll for SPEED_FORMAT_MS before settling on the exact final text", () => {
  const ui = setup()
  ui.controller.set(900)
  ui.controller.setTarget(1200)
  assert.equal(ui.controller.text, "1.2s")
  assert.equal(ui.el.getAttribute("data-text"), "1.2s")
  assert.equal(ui.el.querySelectorAll(".tool-dur-roll-layer").length, 2)
  assert.equal(ui.frames.size, 1)
  fireFrame(ui.frames, 0)
  const oldGlyph = ui.el.querySelector(".tool-dur-roll-old")?.querySelector(".tool-dur-glyph")
  assert.ok(oldGlyph)
  const before = oldGlyph.style.transform
  fireFrame(ui.frames, 230)
  assert.notEqual(oldGlyph.style.transform, before)
  fireFrame(ui.frames, 459)
  assert.equal(ui.el.querySelectorAll(".tool-dur-roll-layer").length, 2)
  fireFrame(ui.frames, 460)
  assert.equal(ui.el.querySelectorAll(".tool-dur-roll-layer").length, 0)
  assert.equal(ui.el.querySelectorAll(".tool-dur-wheel").length, 0)
  assert.equal(ui.el.textContent, "1.2s")
  assert.equal(ui.frames.size, 0)
})

test("reduced motion skips every wheel and rAF and updates text immediately", () => {
  const ui = setup({ reduced: true })
  ui.clock.now = 1000
  ui.controller.start()
  assert.equal(ui.el.textContent, "0ms")
  ui.clock.now = 1150
  fireIntervals(ui.intervals)
  assert.equal(ui.controller.text, "150ms")
  assert.equal(ui.el.textContent, "150ms")
  assert.equal(ui.el.getAttribute("data-text"), "150ms")
  assert.equal(ui.frames.size, 0)
  assert.equal(ui.el.querySelectorAll(".tool-dur-wheel").length, 0)
  ui.controller.finish(6200, { animate: true })
  assert.equal(ui.el.textContent, "6.2s")
  assert.equal(ui.frames.size, 0)
  ui.controller.setTarget(1000, { animate: true })
  assert.equal(ui.el.textContent, "1.0s")
  assert.equal(ui.controller.text, "1.0s")
  assert.equal(ui.frames.size, 0)
  ui.controller.destroy()
})

test("timer frames fall back to window timeouts when requestAnimationFrame is missing", () => {
  const ui = setup({ raf: false })
  ui.controller.set(100)
  ui.controller.setTarget(500)
  assert.equal(ui.frames.size, 0)
  assert.equal(ui.timeouts.size, 1)
  let ticks = 0
  while (ui.timeouts.size > 0 && ticks < 120) {
    fireTimeouts(ui.timeouts)
    ticks += 1
  }
  assert.ok(ticks >= 18)
  assert.equal(ui.el.textContent, "500ms")
  assert.equal(ui.timeouts.size, 0)
})

test("tool-duration.css fixes the slot width and keeps every selector on .tool-dur", () => {
  const css = publicText("tool-duration.css")
  assert.match(css, /\.tool-dur\s*\{[^}]*width:\s*44px/)
  assert.match(css, /\.tool-dur\s*\{[^}]*min-width:\s*44px/)
  assert.match(css, /\.tool-dur\s*\{[^}]*max-width:\s*44px/)
  assert.match(css, /\.tool-dur\s*\{[^}]*overflow:\s*hidden/)
  assert.match(css, /font-variant-numeric:\s*tabular-nums/)
  const mask = "linear-gradient\\(to bottom, transparent 0%, currentColor 30%, currentColor 70%, transparent 100%\\)"
  assert.match(css, new RegExp(`-webkit-mask-image:\\s*${mask}`))
  assert.match(css, new RegExp(`mask-image:\\s*${mask}`))
  const selectors: string[] = []
  for (const match of css.matchAll(/([^{}]+)\{/g)) {
    const raw = (match[1] ?? "").trim()
    if (raw.startsWith("@")) continue
    for (const part of raw.split(",")) selectors.push(part.trim())
  }
  assert.ok(selectors.length > 5)
  for (const selector of selectors) assert.ok(selector.startsWith(".tool-dur"), selector)
  assert.match(css, /@media \(prefers-reduced-motion:\s*reduce\)[\s\S]*\.tool-dur-rolling[\s\S]*mask-image:\s*none/)
  const html = publicText("index.html")
  const durationAt = html.indexOf('href="/tool-duration.css"')
  const streamAt = html.indexOf('href="/tool-stream.css"')
  assert.ok(durationAt > 0 && streamAt > durationAt)
})

test("the timer paints only its own element and leaves sibling nodes untouched", () => {
  const ui = setup()
  const parent = ui.doc.createElement("div")
  const sibling = ui.doc.createElement("span")
  sibling.className = "sibling"
  sibling.textContent = "keep"
  sibling.setAttribute("data-text", "keep")
  parent.appendChild(sibling)
  parent.appendChild(ui.el)
  ui.clock.now = 1000
  ui.controller.start()
  ui.clock.now = 1100
  fireIntervals(ui.intervals)
  ui.controller.finish(1234, { animate: true })
  settleFrames(ui.frames)
  ui.controller.setTarget(700)
  settleFrames(ui.frames)
  assert.equal(sibling.textContent, "keep")
  assert.equal(sibling.getAttribute("data-text"), "keep")
  assert.equal(sibling.className, "sibling")
  assert.equal(ui.el.className, "tool-dur")
  assert.equal(parent.children.length, 2)
  for (const child of ui.el.children) {
    assert.ok(String((child as FakeElement).className).startsWith("tool-dur"))
  }
  ui.controller.destroy()
})

test("destroy cancels timers, frames and child nodes and clears the element", () => {
  const ui = setup()
  ui.clock.now = 1000
  ui.controller.start()
  ui.clock.now = 1160
  fireIntervals(ui.intervals)
  assert.ok(ui.intervals.size > 0)
  assert.ok(ui.frames.size > 0)
  ui.controller.destroy()
  assert.equal(ui.intervals.size, 0)
  assert.equal(ui.timeouts.size, 0)
  assert.equal(ui.frames.size, 0)
  assert.equal(ui.el.textContent, "")
  assert.equal(ui.el.getAttribute("data-text"), null)
  assert.equal(ui.el.getAttribute("aria-label"), null)
  assert.equal(ui.el.children.length, 0)
  assert.equal(ui.controller.running, false)
  ui.controller.destroy()
  ui.controller.set(100)
  assert.equal(ui.el.textContent, "")
})

test("createToolDuration degrades gracefully without a document", () => {
  const timers = fakeWindow()
  let clock = 0
  const attrs = new Map<string, string>()
  const el = {
    textContent: "—",
    style: {},
    getAttribute: (name: string) => attrs.get(name) ?? null,
    setAttribute: (name: string, value: unknown) => {
      attrs.set(name, String(value))
    },
    removeAttribute: (name: string) => {
      attrs.delete(name)
    },
  }
  const controller = createToolDuration(el, { window: timers.win, now: () => clock, document: null })
  assert.equal(el.textContent, "—")
  controller.start()
  clock = 150
  fireIntervals(timers.intervals)
  assert.equal(controller.text, "150ms")
  assert.equal(el.textContent, "150ms")
  controller.finish(6200, { animate: true })
  assert.equal(el.textContent, "6.2s")
  assert.equal(timers.frames.size, 0)
  controller.destroy()
  assert.equal(el.textContent, "")
})

test("a full lifecycle never logs console errors", () => {
  const errors: unknown[][] = []
  const original = console.error
  console.error = (...args: unknown[]) => {
    errors.push(args)
  }
  try {
    const ui = setup()
    ui.clock.now = 1000
    ui.controller.start()
    ui.clock.now = 1100
    fireIntervals(ui.intervals)
    settleFrames(ui.frames)
    ui.controller.setTarget(1200)
    settleFrames(ui.frames)
    ui.controller.finish(999, { animate: true })
    settleFrames(ui.frames)
    assert.equal(ui.el.textContent, "999ms")
    ui.controller.set(65000)
    ui.controller.setTarget(3600000)
    settleFrames(ui.frames)
    assert.equal(ui.el.textContent, "1h00m")
    ui.controller.stop()
    ui.controller.destroy()
    assert.equal(errors.length, 0)
  } finally {
    console.error = original
  }
})
