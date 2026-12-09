import assert from "node:assert/strict"
import { test } from "node:test"
import { element, loadApp, pendingTimers, reply, requests, resetRequests, resetTimers, respondWith, tick } from "./app-module.ts"

const realSetTimeout = globalThis.setTimeout

const app = await loadApp()

const apiUrl = new URL("../../src/web/public/api.js", import.meta.url).href
const api = (await import(apiUrl)) as {
  request: (path: string, options?: Record<string, unknown>) => Promise<unknown>
}

const DEFAULT_DEADLINE_MS = 20_000

function late(ms = 400): Promise<"late"> {
  return new Promise((resolve) => {
    realSetTimeout(() => resolve("late"), ms)
  })
}

function hang(): Promise<never> {
  return new Promise<never>(() => undefined)
}

function item(id: string): Record<string, unknown> {
  return { id, text: `事项 ${id}`, state: "open", updatedAt: "2026-12-06T07:00:00.000Z", parent: null }
}

function focusReply(items: Array<Record<string, unknown>>): (call: { path: string }) => Record<string, unknown> {
  return (call) => reply({ items: call.path.startsWith("/api/focus?state=done,dropped") ? [] : items })
}

function errorRow(): Record<string, unknown> {
  const found = element("focus-error")
  assert.ok(found, "index.html lost #focus-error")
  return found as unknown as Record<string, unknown>
}

function clearList(): void {
  const list = element("focus-list")
  assert.ok(list, "index.html lost #focus-list")
  list.replaceChildren()
}

function listIds(): string[] {
  const list = element("focus-list")
  assert.ok(list, "index.html lost #focus-list")
  const ids = (list.children as Array<Record<string, unknown>>).map((row) =>
    String(row.dataset && (row.dataset as Record<string, unknown>).id),
  )
  return [...new Set(ids)]
}

async function startEmpty(): Promise<void> {
  respondWith(focusReply([]))
  assert.equal(await app.refreshFocus(), true, "the panel starts from a reply it accepted")
  clearList()
}

async function hangOnce(): Promise<boolean> {
  respondWith(() => hang())
  const attempt = app.refreshFocus() as Promise<boolean>
  tick(DEFAULT_DEADLINE_MS + 1_000)
  const settled = await Promise.race([attempt, late()])
  if (settled === "late") assert.fail("a hung focus read must fail on its own deadline instead of waiting forever")
  return settled
}

test("a reply that never arrives fails on a deadline instead of holding the caller", async () => {
  resetTimers()
  respondWith(() => hang())
  const pending = api.request("/api/focus", { timeoutMs: 50 })
  const outcome = pending.then(
    () => ({ ok: true as const }),
    (error: Record<string, unknown>) => ({ ok: false as const, error }),
  )
  tick(60)
  const settled = await Promise.race([outcome, late()])
  if (settled === "late") assert.fail("request must give up on its own deadline; a fetch that never settles used to block the caller forever")
  assert.equal(settled.ok, false, "a timed out request rejects instead of resolving with an empty payload")
  const error = settled.ok ? {} : settled.error
  assert.equal(error.code, "timeout", "the caller can tell a timeout apart from a server error")
  assert.match(String(error.message), /超时/, "the message names the timeout instead of looking like a network failure")
})

test("a reply that arrives in time leaves no deadline timer armed", async () => {
  resetTimers()
  respondWith(() => reply({ ok: true }))
  const data = await api.request("/api/focus")
  assert.deepEqual(data, { ok: true })
  assert.equal(
    pendingTimers().length,
    0,
    "the request clears its own timer once the reply is in; a leaked deadline later aborts a request nobody is waiting for",
  )
})

test("a hung focus read releases the guard, so the next poll still asks", async () => {
  resetTimers()
  resetRequests()
  await startEmpty()
  assert.equal(await hangOnce(), false, "a hung snapshot fails instead of holding the panel busy")
  respondWith(focusReply([item("foc-after-hang")]))
  resetRequests()
  const again = await app.refreshFocus()
  assert.equal(again, true, "the guard is free again, so the next poll reads instead of returning early")
  assert.equal(requests.filter((call) => call.path.startsWith("/api/focus")).length, 2, "the retry really went back to the server")
  assert.equal(requests.filter((call) => call.path === "/api/questions").length, 1, "the answered archive rides along with the same poll instead of a second visit")
  assert.deepEqual(listIds(), ["foc-after-hang"])
})

test("two hung reads in a row still leave the third one able to paint", async () => {
  resetTimers()
  await startEmpty()
  assert.equal(await hangOnce(), false, "the first hang gives up")
  assert.equal(await hangOnce(), false, "the second hang gives up")
  respondWith(focusReply([item("foc-third")]))
  assert.equal(await app.refreshFocus(), true, "the third read is not blocked by the two that timed out")
  assert.deepEqual(listIds(), ["foc-third"], "the recovered reply paints the panel")
  assert.equal(errorRow().hidden, true, "a reply that arrives hides the error line")
})

test("a hang shows the error line and keeps the rows already on the panel", async () => {
  resetTimers()
  await startEmpty()
  respondWith(focusReply([item("foc-kept")]))
  assert.equal(await app.refreshFocus(), true)
  assert.equal(errorRow().hidden, true, "a good reply hides the error line")
  assert.equal(await hangOnce(), false)
  assert.equal(errorRow().hidden, false, "the timeout is visible, not silent")
  assert.deepEqual(listIds(), ["foc-kept"], "the last good snapshot stays on screen instead of being wiped")
})

test("a reply whose body never arrives fails on the same deadline", async () => {
  resetTimers()
  respondWith(() => ({
    ok: true,
    status: 200,
    text: () => hang(),
  }))
  const pending = api.request("/api/focus", { timeoutMs: 50 })
  const outcome = pending.then(
    () => ({ ok: true as const }),
    (error: Record<string, unknown>) => ({ ok: false as const, error }),
  )
  tick(60)
  const settled = await Promise.race([outcome, late()])
  if (settled === "late") assert.fail("a body that never arrives must fail on the deadline; clearing the timer at the headers used to strand the caller forever")
  assert.equal(settled.ok, false, "the stalled body rejects instead of resolving")
  const error = settled.ok ? {} : settled.error
  assert.equal(error.code, "timeout", "the caller can tell a body timeout apart from a server error")
})

test("a body that arrives inside the deadline still resolves and leaves nothing armed", async () => {
  resetTimers()
  respondWith(() => ({
    ok: true,
    status: 200,
    text: () =>
      new Promise<string>((resolve) => {
        setTimeout(() => resolve(JSON.stringify({ ok: true })), 30)
      }),
  }))
  const pending = api.request("/api/focus", { timeoutMs: 50 })
  await new Promise((resolve) => realSetTimeout(resolve, 0))
  tick(40)
  const data = await pending
  assert.deepEqual(data, { ok: true }, "a slow body inside the budget is a success, not a timeout")
  assert.equal(pendingTimers().length, 0, "the deadline is cleared once the body lands")
})

test("a reply the panel cannot read shows the error line instead of failing silently", async () => {
  resetTimers()
  await startEmpty()
  respondWith(() => reply({ items: "not a list" }))
  assert.equal(await app.refreshFocus(), false, "a snapshot the panel cannot read is not a successful read")
  assert.equal(errorRow().hidden, false, "an unreadable reply is a failure the reader can see")
  respondWith(focusReply([item("foc-after-bad")]))
  assert.equal(await app.refreshFocus(), true)
  assert.equal(errorRow().hidden, true, "the next readable reply clears the error line")
  assert.deepEqual(listIds(), ["foc-after-bad"])
})
