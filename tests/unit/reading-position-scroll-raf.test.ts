import assert from "node:assert/strict"
import { test } from "node:test"
import { loadApp, pendingTimers, resetTimers, tick, type FakeElement } from "./app-module.ts"
import { moduleText } from "./app-source.ts"

const app = await loadApp()
const reading = (await import(new URL("../../src/web/public/reading-position.js", import.meta.url).href)) as Record<string, any>
const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>

test("reading-position scroll events coalesce into one frame and sample scrollTop once", () => {
  resetTimers()
  const timeline = store.els.timeline as FakeElement
  const handlers = (timeline.handlers.get("scroll") ?? []) as Array<((event: unknown) => void) & { name?: string }>
  const handler = handlers.find((entry) => entry.name === "onTimelineScroll" || String(entry).includes("pendingScrollEvent"))
  assert.ok(handler, "the reading-position scroll listener is wired")
  const original = Object.getOwnPropertyDescriptor(timeline, "scrollTop")
  let reads = 0
  let stored = 420
  Object.defineProperty(timeline, "scrollTop", {
    configurable: true,
    get: () => {
      reads += 1
      return stored
    },
    set: (value: number) => {
      stored = value
    },
  })
  try {
    resetTimers()
    for (let index = 0; index < 5; index += 1) {
      stored = 400 + index
      handler({ isTrusted: false })
    }
    assert.equal(pendingTimers().filter((timer) => timer.kind === "raf").length, 1, "one scroll frame is queued")
    assert.equal(reads, 0, "the scroll listener performs no synchronous layout read")
    tick(16)
    assert.equal(reads, 1, "the queued frame samples scrollTop once")
  } finally {
    if (original) Object.defineProperty(timeline, "scrollTop", original)
    else delete timeline.scrollTop
    resetTimers()
  }
})

test("noteProgrammaticScroll uses the target argument instead of reading layout back", () => {
  const timeline = store.els.timeline as FakeElement
  const original = Object.getOwnPropertyDescriptor(timeline, "scrollTop")
  let reads = 0
  let stored = 120
  Object.defineProperty(timeline, "scrollTop", {
    configurable: true,
    get: () => {
      reads += 1
      return stored
    },
    set: (value: number) => {
      stored = value
    },
  })
  try {
    reading.noteProgrammaticScroll(8359)
    assert.equal(reads, 0, "a supplied target avoids reading scrollTop")
  } finally {
    if (original) Object.defineProperty(timeline, "scrollTop", original)
    else delete timeline.scrollTop
  }
})

test("reading-position writes scrollTop from the computed value instead of reading it back", () => {
  const source = moduleText("reading-position.js")
  assert.equal(source.includes("programmaticTop = timeline.scrollTop"), false, "setTimelineTop does not read back after writing")
  assert.equal(source.includes("state.lastTimelineScrollTop = timeline.scrollTop"), false, "callers do not read scrollTop after setting it")
  assert.equal(source.includes("markProgrammatic() {\n  programmaticUntil = nowMs() + PROGRAMMATIC_GUARD_MS\n  if"), false, "markProgrammatic does not call the scroll hook synchronously")
})
