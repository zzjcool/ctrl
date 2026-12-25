import assert from "node:assert/strict"
import { test } from "node:test"
import { flushTimers, loadApp, reply, resetRequests, resetTimers, respondWith } from "./app-module.ts"

const app = await loadApp()
const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>
const timeline = (await import(new URL("../../src/web/public/timeline.js", import.meta.url).href)) as Record<string, any>
const state = store.state as Record<string, any>

test("a long boot tail paints in deferred chunks while keeping every row and cursor", async () => {
  resetTimers()
  resetRequests()
  state.seen = new Set()
  state.rows = []
  state.since = 0
  state.eventCount = 0
  state.oldest = null
  const rows = store.els.rows
  rows.children.length = 0
  const events = Array.from({ length: 100 }, (_, index) => ({ seq: index + 1, ts: "2026-12-25T00:00:00.000Z", type: "user_message", data: { text: `消息 ${index + 1}` } }))
  respondWith((call: { path: string }) => {
    if (call.path.startsWith("/api/v1/agent/events")) return reply({ total: 100, events })
    return reply({})
  })
  const pending = timeline.loadTail({ scroll: false })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(rows.children.length, 65, "the first chunk paints before the rest")
  flushTimers(200)
  assert.equal(await pending, true)
  assert.equal(rows.children.length, 101, "all tail rows land after the deferred chunks")
  assert.equal(state.since, 101)
  assert.equal(state.eventCount, 101)
  assert.equal(typeof app.refreshFocus, "function")
})
