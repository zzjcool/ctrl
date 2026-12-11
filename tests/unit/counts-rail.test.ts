import assert from "node:assert/strict"
import { test } from "node:test"
import { element, loadApp, reply, requests, resetRequests, respondWith } from "./app-module.ts"
import { moduleText } from "./app-source.ts"

const app = await loadApp()

const RAIL = [
  ["focus", "focus-count"],
  ["workers", "worker-count"],
  ["changes", "proposal-count"],
  ["memories", "memory-btn-count"],
] as const

const IDS = RAIL.map(([, id]) => id)

function textOf(id: string): string {
  const node = element(id)
  assert.ok(node, `index.html lost #${id}`)
  return String(node.textContent)
}

function counts(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    focus: { count: 1, known: true },
    workers: { count: 0, known: true },
    changes: { count: 3, known: true },
    memories: { count: 4, known: true },
    ...overrides,
  }
}

async function paint(handler: (call: { path: string; init: Record<string, unknown> }) => unknown): Promise<boolean> {
  respondWith(handler)
  resetRequests()
  return await (app.refreshCounts() as Promise<boolean>)
}

test("one reply paints all four rail counters", async () => {
  const ok = await paint(() => reply(counts()))
  assert.equal(ok, true, "a 200 with every field the rail needs is a successful read")
  assert.equal(requests.length, 1, "refreshCounts asks once, not once per counter")
  assert.equal(requests[0]?.path, "/api/v1/counts")
  assert.equal(textOf("focus-count"), "1")
  assert.equal(textOf("worker-count"), "0", "a measured zero is a number, not a dash")
  assert.equal(textOf("proposal-count"), "3")
  assert.equal(textOf("memory-btn-count"), "4")
})

test("a failed reply turns all four to a dash at once", async () => {
  await paint(() => reply(counts()))
  assert.equal(textOf("focus-count"), "1", "the counters held numbers before the failure")

  const failures = [
    ["a 500", () => reply({ error: "counts are down" }, 500)],
    ["a network error", () => {
      throw new Error("network down")
    }],
  ] as const

  for (const [label, handler] of failures) {
    const ok = await paint(handler)
    assert.equal(ok, false, `${label} is not a successful read`)
    for (const id of IDS) {
      assert.equal(textOf(id), "—", `#${id} kept a number after ${label}; every counter that cannot be measured must say so`)
    }
  }
})

test("a 200 carrying something that is not counts leaves all four unknown", async () => {
  const ok = await paint(() => ({ ok: true, status: 200, text: async () => "<html>not json</html>" }))
  assert.equal(ok, true, "the reply itself was a 200")
  for (const id of IDS) {
    assert.equal(textOf(id), "—", `#${id} read a number out of a reply that carried none`)
  }
})

test("one field the server could not read is a dash while the other three keep their numbers", async () => {
  const ok = await paint(() => reply(counts({ changes: { count: null, known: false } })))
  assert.equal(ok, true, "the reply arrived; only one field is unknown")
  assert.equal(textOf("proposal-count"), "—")
  assert.equal(textOf("focus-count"), "1")
  assert.equal(textOf("worker-count"), "0")
  assert.equal(textOf("memory-btn-count"), "4")
})

test("a known zero still reads as zero for three counters, and as nothing for 记忆", async () => {
  const ok = await paint(() =>
    reply(counts({ focus: { count: 0, known: true }, workers: { count: 0, known: true }, memories: { count: 0, known: true } })),
  )
  assert.equal(ok, true)
  assert.equal(textOf("focus-count"), "0")
  assert.equal(textOf("worker-count"), "0")
  assert.equal(textOf("memory-btn-count"), "", "the memory row has always gone blank at zero; a dash there would claim it never loaded")
})

test("one refresh is one request, so the rail cannot be assembled from four replies", async () => {
  respondWith(() => reply(counts()))
  resetRequests()
  await app.refreshCounts()
  await app.refreshCounts()
  assert.equal(requests.length, 2, "two refreshes, two requests")
  assert.deepEqual([...new Set(requests.map((call) => call.path))], ["/api/v1/counts"])
})

test("a worker count the server could not read is a dash while the other three keep their numbers", async () => {
  const ok = await paint(() => reply(counts({ workers: { count: null, known: false } })))
  assert.equal(ok, true, "the reply arrived; only the worker field is unknown")
  assert.equal(textOf("worker-count"), "—", "an unreadable worker count must not paint a 0")
  assert.equal(textOf("focus-count"), "1")
  assert.equal(textOf("proposal-count"), "3")
  assert.equal(textOf("memory-btn-count"), "4")
})

test("an entry that claims to be known without a number is a dash", async () => {
  await paint(() => reply(counts({ focus: { count: null, known: true } })))
  assert.equal(textOf("focus-count"), "—", "known without a count is not a measurement")
})

test("the rail reads no inbox field, because the row left with its page", async () => {
  const source = moduleText("counts.js")
  assert.doesNotMatch(source, /inbox/i, "the inbox row is gone, so no counter may still read a payload.inbox that is always undefined")
  assert.doesNotMatch(source, /els\.inboxCount/, "els.inboxCount is undefined since the row left; reading it was a no-op that hid a dead field")
})

test("a reply carrying only the four remaining readings fills the whole rail", async () => {
  const ok = await paint(() => reply(counts()))
  assert.equal(ok, true, "the four readings the server still sends are enough for every counter")
  assert.equal(textOf("focus-count"), "1")
  assert.equal(textOf("worker-count"), "0")
  assert.equal(textOf("proposal-count"), "3")
  assert.equal(textOf("memory-btn-count"), "4")
})
