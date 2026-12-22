import assert from "node:assert/strict"
import { test } from "node:test"
import { element, loadApp, reply, respondWith } from "./app-module.ts"

const app = await loadApp()

function item(id: string, state: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, text: `事项 ${id}`, state, updatedAt: "2026-12-04T10:00:00.000Z", parent: null, ...extra }
}

function blockedOn(id: string, refs: Array<Record<string, unknown>>, asking = true): Record<string, unknown> {
  return item(id, "blocked", { ready: false, asking, blockedBy: refs })
}

const ask: Record<string, unknown> = { kind: "user", id: "qst-1", note: "部署到哪台", met: false }

async function paint(items: Array<Record<string, unknown>>): Promise<boolean> {
  respondWith(() => reply({ items }))
  return await (app.refreshFocus() as Promise<boolean>)
}

function dot(): Record<string, unknown> {
  const found = element("focus-dot")
  assert.ok(found, "index.html lost #focus-dot")
  return found as unknown as Record<string, unknown>
}

function panelDot(): Record<string, unknown> {
  const found = element("panel-dot")
  assert.ok(found, "index.html lost #panel-dot")
  return found as unknown as Record<string, unknown>
}

function toggleLabel(): string {
  const toggle = element("panel-toggle")
  assert.ok(toggle, "index.html lost #panel-toggle")
  return String(toggle.getAttribute("aria-label"))
}

function toggleWaiting(): boolean {
  const toggle = element("panel-toggle")
  assert.ok(toggle, "index.html lost #panel-toggle")
  return toggle.classList.contains("is-waiting")
}

test("the badge lights only while the panel says something waits on the reader", async () => {
  await paint([])
  assert.equal(dot().hidden, true, "an empty panel lights nothing")
  assert.equal(panelDot().hidden, true, "the collapsed rail must not claim work that is not there")
  assert.equal(toggleLabel(), "导航", "no badge is no sentence")
  assert.equal(toggleWaiting(), false, "an empty panel leaves the phone hump's chevron in place")

  await paint([item("foc-doing", "doing")])
  assert.equal(dot().hidden, true, "an item the agent is working on is not the reader's task")

  await paint([item("foc-open", "open")])
  assert.equal(dot().hidden, true, "an item the pump will pick up is not the reader's task")

  const ok = await paint([blockedOn("foc-ask", [ask])])
  assert.equal(ok, true, "the focus reply arrived")
  assert.equal(dot().hidden, false, "an item the server marks as waiting on the reader is the reader's task")
  assert.equal(panelDot().hidden, false, "the collapsed rail carries the same badge, so the signal survives the collapse")
  assert.equal(toggleWaiting(), true, "the phone hump drops its chevron for the one dot this same measurement lights")
  assert.equal(toggleLabel(), "导航（1 项待处理）", "the badge is not colour alone: the toggle names what waits")
})

test("the badge leaves as soon as the wait ends", async () => {
  await paint([blockedOn("foc-ask", [{ ...ask, met: true }], false)])
  assert.equal(dot().hidden, true, "an answered question is not waiting on the reader")
  assert.equal(panelDot().hidden, true)
  assert.equal(toggleWaiting(), false, "the chevron comes back as soon as the wait ends")
  assert.equal(toggleLabel(), "导航")

  await paint([item("foc-ask", "blocked", { ready: true, blockedBy: [{ ...ask, met: true }] })])
  assert.equal(dot().hidden, true, "a blocked row whose refs are all met is already on its way out")

  await paint([item("foc-ask", "done", { ready: true, blockedBy: [] })])
  assert.equal(dot().hidden, true, "a finished item never waits")
})

test("a wait on the world is not a wait on the reader", async () => {
  const signal = { kind: "signal", name: "wait", until: "2026-12-05T09:00:00.000Z", met: false }
  await paint([blockedOn("foc-signal", [signal], false)])
  assert.equal(dot().hidden, true, "a timed wait clears itself; a badge for it would train the reader to ignore the badge")
  assert.equal(toggleWaiting(), false, "a wait on the world leaves the chevron alone")

  await paint([blockedOn("foc-job", [{ kind: "job", id: "job-1", met: false }], false)])
  assert.equal(dot().hidden, true, "a job that has not finished is not a question")

  await paint([blockedOn("foc-mixed", [signal, ask], true)])
  assert.equal(dot().hidden, false, "one unanswered user ref among the others still lights the badge")
  assert.equal(toggleWaiting(), true, "and the phone hump still swaps its chevron for the dot")
})

test("the badge counts what waits and leaves the active-focus counter out of the rail", async () => {
  await paint([blockedOn("foc-a", [ask]), blockedOn("foc-b", [{ ...ask, id: "qst-2" }]), item("foc-doing", "doing")])
  assert.equal(dot().hidden, false)
  assert.equal(toggleLabel(), "导航（2 项待处理）", "the sentence names how many wait")
  assert.equal(element("focus-count"), undefined, "the rail carries only the wait dot and unread badge")
})

test("review, doing and answered items never light the wait dot", async () => {
  await paint([item("foc-review", "review"), item("foc-doing", "doing"), item("foc-done", "done")])
  assert.equal(dot().hidden, true, "review and running work are not a question waiting on the reader")
  assert.equal(panelDot().hidden, true)
  await paint([blockedOn("foc-ask", [ask])])
  assert.equal(dot().hidden, false)
  await paint([blockedOn("foc-ask", [{ ...ask, met: true }], false)])
  assert.equal(dot().hidden, true, "answering the last user ref clears the dot")
  assert.equal(panelDot().hidden, true)
  assert.equal(toggleWaiting(), false)
})

test("a failed focus reply keeps the badge on its last reading instead of inventing a quiet one", async () => {
  await paint([blockedOn("foc-ask", [ask])])
  assert.equal(dot().hidden, false, "the badge was on before the failure")
  assert.equal(toggleWaiting(), true, "the phone hump was showing the dot before the failure")

  respondWith(() => {
    throw new Error("network down")
  })
  const ok = await (app.refreshFocus() as Promise<boolean>)
  assert.equal(ok, false, "a network error is not a successful read")
  assert.equal(dot().hidden, false, "the last reading stands; a badge that clears on a failed reply says the queue is empty when nobody looked")
  assert.equal(toggleWaiting(), true, "and the hump keeps its dot instead of flipping back to a chevron on a failed read")
})
