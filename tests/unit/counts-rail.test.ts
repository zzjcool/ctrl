import assert from "node:assert/strict"
import { test } from "node:test"
import { element, loadApp, reply, requests, resetRequests, respondWith } from "./app-module.ts"
import { moduleText } from "./app-source.ts"

const app = await loadApp()

const RAIL = [
  ["focus", "focus-count"],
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
    memories: { count: 4, known: true },
    ...overrides,
  }
}

async function paint(handler: (call: { path: string; init: Record<string, unknown> }) => unknown): Promise<boolean> {
  respondWith(handler)
  resetRequests()
  return await (app.refreshCounts() as Promise<boolean>)
}

test("one reply paints the remaining rail counter and keeps informational or worker counts out of the rail row", async () => {
  const ok = await paint(() => reply(counts()))
  assert.equal(ok, true, "a 200 with every field the rail needs is a successful read")
  assert.equal(requests.length, 1, "refreshCounts asks once, not once per counter")
  assert.equal(requests[0]?.path, "/api/v1/counts")
  assert.equal(textOf("focus-count"), "1")
  assert.equal(element("memory-btn-count"), undefined, "记忆 is an informational inventory count and carries no rail badge")
  assert.equal(element("worker-count"), undefined, "the rail focus row carries no second worker badge; the bar owns that count")
})

test("a failed reply turns every rail counter to a dash at once", async () => {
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

test("a 200 carrying something that is not counts leaves every rail counter unknown", async () => {
  const ok = await paint(() => ({ ok: true, status: 200, text: async () => "<html>not json</html>" }))
  assert.equal(ok, true, "the reply itself was a 200")
  for (const id of IDS) {
    assert.equal(textOf(id), "—", `#${id} read a number out of a reply that carried none`)
  }
})

test("known zeroes paint no badge, while an unknown focus count still paints a dash", async () => {
  const ok = await paint(() =>
    reply(counts({ focus: { count: 0, known: true }, workers: { count: 0, known: true }, memories: { count: 0, known: true } })),
  )
  assert.equal(ok, true)
  assert.equal(textOf("focus-count"), "", "a zero focus count draws no 0 badge")
  assert.equal(element("memory-btn-count"), undefined, "the memory row never mounts a badge")
  await paint(() => reply(counts({ focus: { count: null, known: true } })))
  assert.equal(textOf("focus-count"), "—", "known without a count is still a dash, never a zero")
})

test("a refresh requested while one is in flight runs again after it settles", async () => {
  let releaseFirst: (value: unknown) => void = () => {}
  const first = new Promise<unknown>((resolve) => {
    releaseFirst = resolve
  })
  let calls = 0
  respondWith(() => {
    calls += 1
    return calls === 1 ? first : reply(counts({ workerRunning: { count: 0, known: true }, workerTotal: { count: 0, known: true } }))
  })
  resetRequests()

  const inflight = app.refreshCounts() as Promise<boolean>
  const overlapping = app.refreshCounts() as Promise<boolean>
  assert.equal(await overlapping, false, "the overlapping call is coalesced instead of issuing a second request")
  assert.equal(requests.length, 1)

  releaseFirst(reply(counts({ workerRunning: { count: 2, known: true }, workerTotal: { count: 2, known: true } })))
  assert.equal(await inflight, true, "the first request still reports its own outcome")
  assert.equal(requests.length, 2, "the overlapping refresh runs once the in-flight request finishes")
  assert.equal(element("status-workers")?.textContent, "0", "the latest reply wins so a finished worker is not frozen on screen")
})

test("one refresh is one request, so the rail cannot be assembled from three replies", async () => {
  respondWith(() => reply(counts()))
  resetRequests()
  await app.refreshCounts()
  await app.refreshCounts()
  assert.equal(requests.length, 2, "two refreshes, two requests")
  assert.deepEqual([...new Set(requests.map((call) => call.path))], ["/api/v1/counts"])
})

test("the rail reads no inbox field, because the row left with its page", async () => {
  const source = moduleText("counts.js")
  assert.doesNotMatch(source, /inbox/i, "the inbox row is gone, so no counter may still read a payload.inbox that is always undefined")
  assert.doesNotMatch(source, /els\.inboxCount/, "els.inboxCount is undefined since the row left; reading it was a no-op that hid a dead field")
  assert.doesNotMatch(source, /workerCount|worker-count/, "the rail no longer paints a worker badge; workers stay in the bar")
})

test("the informational memory total never reaches the rail", async () => {
  const source = moduleText("counts.js")
  assert.doesNotMatch(source, /memoryBtnCount|view\.memories|"memories"/, "the memory total is inventory, not an unread badge")
  assert.equal(element("memory-btn-count"), undefined, "the memory row carries no number in any rail shape")
})

test("a reply carrying only the rail readings fills the remaining rail badge", async () => {
  const ok = await paint(() => reply(counts()))
  assert.equal(ok, true, "the reading the rail keeps is enough for its badge")
  assert.equal(textOf("focus-count"), "1")
  assert.equal(element("memory-btn-count"), undefined)
})
