import assert from "node:assert/strict"
import { test } from "node:test"
import { loadApp, reply, resetRequests, respondWith, requests } from "./app-module.ts"

await loadApp()

const moduleOf = (name: string): Promise<Record<string, any>> =>
  import(new URL(`../../src/web/public/${name}`, import.meta.url).href) as Promise<Record<string, any>>

const queue = await moduleOf("composer-queue.js")
const polling = await moduleOf("polling.js")
const store = await moduleOf("store.js")
const state = store.state as Record<string, any>
const els = store.els as Record<string, any>

function inboxReply(items: Array<{ seq: number; text: string }>, consumedSeq = items.length === 0 ? 2 : 0) {
  return reply({ items, pending: items.length, limit: 8, consumedSeq })
}

function deferred() {
  let resolve: (value: unknown) => void = () => {}
  const promise = new Promise<unknown>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve))
}

test("a stale inbox reply never brings a consumed message back", async () => {
  state.inbox = { items: [{ seq: 1, text: "sent" }], pending: 1, limit: 8, consumedSeq: 0 }
  respondWith(() => inboxReply([], 2))
  assert.equal(await queue.refreshInbox(), true)
  assert.deepEqual(state.inbox.items, [])
  assert.equal(els.queueBar.hidden, true)
  respondWith(() => inboxReply([{ seq: 1, text: "sent" }], 1))
  assert.equal(await queue.refreshInbox(), false, "an older cursor is refused")
  assert.deepEqual(state.inbox.items, [], "the consumed row stays gone")
  assert.equal(els.queueBar.hidden, true)
  respondWith(null)
})

test("a refresh asked while a request is in flight replays once with the newer state", async () => {
  state.inbox = { items: [{ seq: 1, text: "sent" }], pending: 1, limit: 8, consumedSeq: 0 }
  const pending = deferred()
  let calls = 0
  respondWith((call) => {
    if (!call.path.endsWith("/inbox")) return new Promise(() => {})
    calls += 1
    if (calls === 1) return pending.promise
    return inboxReply([], 1)
  })
  const first = queue.refreshInbox()
  await settle()
  assert.equal(calls, 1)
  assert.equal(await queue.refreshInbox(), false, "the busy call is remembered, not dropped")
  pending.resolve(inboxReply([{ seq: 1, text: "sent" }], 0))
  assert.equal(await first, true)
  assert.equal(calls, 2, "the newer ask fetches the state after the first reply")
  assert.deepEqual(state.inbox.items, [], "the running turn cleared the queue")
  assert.equal(els.queueBar.hidden, true)
  respondWith(null)
})

test("a cancel during an in-flight refresh discards the older reply and refetches", async () => {
  state.inbox = { items: [{ seq: 1, text: "drop me" }, { seq: 2, text: "keep me" }], pending: 2, limit: 8, consumedSeq: 0 }
  const pending = deferred()
  let gets = 0
  respondWith((call) => {
    if (call.path.endsWith("/inbox/1") && call.init.method === "DELETE") return reply({ cancelled: true, seq: 1, pending: 1 })
    if (!call.path.endsWith("/inbox")) return new Promise(() => {})
    gets += 1
    if (gets === 1) return pending.promise
    return inboxReply([{ seq: 2, text: "keep me" }], 0)
  })
  const refreshing = queue.refreshInbox()
  await settle()
  assert.equal(await queue.cancelInboxItem(1), true)
  pending.resolve(inboxReply([{ seq: 1, text: "drop me" }, { seq: 2, text: "keep me" }], 0))
  assert.equal(await refreshing, true)
  assert.equal(gets, 2, "the stale reply is thrown away and read again")
  assert.deepEqual(state.inbox.items.map((item: { seq: number }) => item.seq), [2], "only the cancelled row is gone")
  assert.deepEqual(requests.filter((call) => call.path.endsWith("/inbox/1")).map((call) => call.init.method), ["DELETE"])
  respondWith(null)
})

test("polling refreshes the queue when no stream frame arrived", async () => {
  resetRequests()
  respondWith((call) => (call.path.endsWith("/inbox") ? inboxReply([]) : new Promise(() => {})))
  polling.refreshPanel(true)
  await settle()
  assert.equal(requests.some((call) => call.path.endsWith("/inbox")), true, "the poll tick asks the inbox route")
  respondWith(null)
})
