import assert from "node:assert/strict"
import { test } from "node:test"
import { documentHandlersOf, ensureElement, fakeElement, loadApp, reply, resetRequests, resetTimers, requests, respondWith, tick, type FakeElement } from "./app-module.ts"

const app = await loadApp()
const reading = (await import(new URL("../../src/web/public/reading-position.js", import.meta.url).href)) as Record<string, any>
const ownership = (await import(new URL("../../src/web/public/reading-ownership.js", import.meta.url).href)) as Record<string, any>
const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>
const state = store.state as Record<string, any>
const els = store.els as Record<string, any>
const doc = (globalThis as Record<string, any>).document

const EMPTY_RECT = { top: 0, bottom: 0, height: 0, left: 0, right: 0, width: 0 }
const ROW_RECT = { top: 120, bottom: 220, height: 100, left: 0, right: 800, width: 800 }

function seedRows(): void {
  els.rows.replaceChildren()
  state.rows = []
  for (const seq of [11, 12, 13]) {
    const node = fakeElement(`row-${seq}`, "div")
    node.className = "row row-assistant"
    node.dataset.seq = String(seq)
    node.getBoundingClientRect = () => ({ ...ROW_RECT, top: 80 + (seq - 11) * 100, bottom: 180 + (seq - 11) * 100 })
    els.rows.appendChild(node)
    state.rows.push({ seq, date: new Date("2026-12-24T00:00:00.000Z"), day: "2026-12-24", el: node, callIds: [] })
  }
  els.rows.getBoundingClientRect = () => ({ top: -380, bottom: 5000, height: 5380, left: 0, right: 800, width: 800 })
}

function setTimeline(valid: boolean): void {
  els.timeline.scrollTop = 500
  els.timeline.scrollHeight = valid ? 5000 : 0
  els.timeline.clientHeight = valid ? 600 : 0
  els.timeline.clientWidth = valid ? 800 : 0
  els.timeline.getBoundingClientRect = () => (valid ? { top: 100, bottom: 700, height: 600, left: 0, right: 800, width: 800 } : { ...EMPTY_RECT })
}

function positionPayload(ownerId: string, revision = 1) {
  return {
    sessionId: "main",
    revision,
    anchor: { seq: 11, offsetRatio: 0.2 },
    atBottom: false,
    scrollRatio: 0.1,
    updatedAt: "2026-12-24T00:00:00.000Z",
    origin: { deviceId: "dev-flush", tabId: "tab-flush" },
    ownerId,
    ownerEpoch: 1,
    ownerSince: "2026-12-24T00:00:00.000Z",
    ownerHeartbeatAt: "2026-12-24T00:00:00.000Z",
    ownerLeaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    ownerActive: true,
  }
}

function wireHandlers() {
  const wheels = (els.timeline.handlers.get("wheel") ?? []) as Array<(event: unknown) => void>
  assert.ok(wheels.length > 0, "wheel listeners are wired")
  return (event: unknown) => {
    for (const handler of wheels) handler(event)
  }
}

function visibilityChange(): void {
  for (const handler of documentHandlersOf("visibilitychange")) handler({})
}

async function prepareScene(server: Record<string, unknown>): Promise<void> {
  resetRequests()
  resetTimers()
  respondWith((call) => {
    if (call.path.includes("/reading-position")) {
      if (String(call.init.method ?? "GET").toUpperCase() === "GET") return reply(server)
      return reply({ ...server, revision: Number(server.revision) + 1 })
    }
    return reply({})
  })
  setTimeline(true)
  seedRows()
  state.loaded = true
  state.stickToBottom = false
  state.auth = { locked: false }
  const prepared = reading.prepareReadingPosition()
  await Promise.resolve()
  await Promise.resolve()
  await prepared
}

test("visibility hidden flushes the pending snapshot in the old layout and sends it keepalive", async () => {
  ownership.ensureOrigin()
  const clientId = ownership.getClientId()
  const server = positionPayload(clientId, 1)
  await prepareScene(server)
  resetRequests()
  const wheel = wireHandlers()
  wheel({ isTrusted: true, type: "wheel", deltaY: 120 })
  assert.equal(requests.filter((call) => call.path.includes("/reading-position") && String(call.init.method).toUpperCase() === "PUT").length, 0)
  Object.defineProperty(doc, "hidden", { configurable: true, get: () => true })
  Object.defineProperty(doc, "visibilityState", { configurable: true, get: () => "hidden" })
  visibilityChange()
  const puts = requests.filter((call) => call.path.includes("/reading-position") && String(call.init.method).toUpperCase() === "PUT")
  assert.equal(puts.length, 1, "hidden flush issues one keepalive PUT before clearing input state")
  assert.equal(puts[0].init.keepalive, true)
  const body = JSON.parse(String(puts[0].init.body))
  assert.deepEqual(body.anchor, { seq: 11, offsetRatio: 0.2 })
  assert.equal(body.atBottom, false)
  Object.defineProperty(doc, "hidden", { configurable: true, get: () => false })
  Object.defineProperty(doc, "visibilityState", { configurable: true, get: () => "visible" })
  visibilityChange()
  respondWith(null)
})

test("zero-size layout skips commit without clearing pending input and retries once visible again", async () => {
  ownership.ensureOrigin()
  const clientId = ownership.getClientId()
  const server = positionPayload(clientId, 1)
  await prepareScene(server)
  resetRequests()
  const wheel = wireHandlers()
  wheel({ isTrusted: true, type: "wheel", deltaY: 120 })
  setTimeline(false)
  tick(460)
  const invalidPuts = requests.filter((call) => call.path.includes("/reading-position") && String(call.init.method).toUpperCase() === "PUT")
  assert.equal(invalidPuts.length, 0, "zero-size timeline never writes atBottom true or a null anchor")
  assert.equal(store.state.loaded, true)
  setTimeline(true)
  assert.equal(reading.flushReadingPositionNow(), true, "pending input survived the invalid capture")
  tick(1)
  const puts = requests.filter((call) => call.path.includes("/reading-position") && String(call.init.method).toUpperCase() === "PUT")
  assert.equal(puts.length, 1)
  const body = JSON.parse(String(puts[0].init.body))
  assert.deepEqual(body.anchor, { seq: 11, offsetRatio: 0.2 })
  assert.equal(body.atBottom, false)
  respondWith(null)
})
