import assert from "node:assert/strict"
import { test } from "node:test"
import { StreamClient, startStream, stopStream, wireStream } from "../../src/web/public/stream.js"

const followModule = (await import(new URL("../../src/web/public/reading-follow.js", import.meta.url).href)) as Record<string, any>
const {
  BROADCAST_CHANNEL,
  BROADCAST_TYPE,
  LEADER_HOLD_MS,
  classifyRemotePosition,
  createBroadcastBridge,
  extendLeaderUntil,
  followBlockedReason,
  followInterruptedReason,
  followReady,
  parseBroadcastMessage,
  previewSurfaceOpen,
  overlaySurfaceOpen,
}: Record<string, any> = followModule

const selfOrigin = { deviceId: "dev-self", tabId: "tab-self" }

function position(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: "main",
    revision: 3,
    anchor: { seq: 12, offsetRatio: 0.5 },
    atBottom: false,
    scrollRatio: 0.4,
    updatedAt: "2026-01-01T00:00:00.000Z",
    origin: { deviceId: "dev-other", tabId: "tab-other" },
    ...overrides,
  }
}

test("classifyRemotePosition ignores self echoes, stale revisions, duplicates and wrong sessions", () => {
  const base = { selfOrigin, sessionId: "main", knownRevision: 3, appliedKey: "", baselineKey: "" }
  assert.equal(classifyRemotePosition(null, base).kind, "invalid")
  assert.equal(classifyRemotePosition(position({ origin: selfOrigin }), base).kind, "self")
  assert.equal(classifyRemotePosition(position({ sessionId: "other" }), base).kind, "wrong-session")
  assert.equal(classifyRemotePosition(position({ revision: 2 }), base).kind, "stale")
  assert.equal(classifyRemotePosition(position({ revision: 3 }), { ...base, source: "sse" }).kind, "duplicate")
  assert.equal(classifyRemotePosition(position({ revision: 0 }), { ...base, knownRevision: 0 }).kind, "invalid")
  assert.equal(classifyRemotePosition(position({ revision: 4 }), base).kind, "accept")
})

test("classifyRemotePosition accepts a different same-device tab as provisional broadcast with ordering", () => {
  const base = {
    selfOrigin,
    sessionId: "main",
    knownRevision: 3,
    appliedKey: "12:0.5:0:0.4:12",
    baselineKey: "12:0.5:0:0.4:12",
    source: "broadcast",
  }
  const sameTab = position({ origin: selfOrigin })
  assert.equal(classifyRemotePosition(sameTab, base).kind, "self")
  const otherTab = position({ origin: { deviceId: "dev-self", tabId: "tab-other" }, anchor: { seq: 15, offsetRatio: 0.25 }, broadcastAt: 10 })
  const accepted = classifyRemotePosition(otherTab, { ...base, broadcastAt: 10 })
  assert.equal(accepted.kind, "provisional")
  assert.equal(accepted.broadcast, true)
  assert.equal(classifyRemotePosition(otherTab, { ...base, broadcastAt: 10, lastBroadcastAt: 20 }).kind, "stale")
  const next = position({ origin: { deviceId: "dev-self", tabId: "tab-other" }, anchor: { seq: 16, offsetRatio: 0.25 } })
  assert.equal(classifyRemotePosition(next, { ...base, broadcastAt: 30, lastBroadcastAt: 20 }).kind, "provisional")
  const sameKey = position({ origin: { deviceId: "dev-self", tabId: "tab-other" }, anchor: { seq: 12, offsetRatio: 0.5 } })
  assert.equal(classifyRemotePosition(sameKey, { ...base, broadcastAt: 30, lastBroadcastAt: 20 }).kind, "duplicate")
  const storage = classifyRemotePosition(next, { ...base, source: "storage", broadcastAt: 30 })
  assert.equal(storage.kind, "provisional")
})

test("followBlockedReason pauses remote follow for interaction and resumes once idle or visible", () => {
  const ready = {
    prepared: true,
    loaded: true,
    locked: false,
    hidden: false,
    hasTimeline: true,
    localOverride: false,
    restoring: false,
    desired: false,
    sendInFlight: false,
    editing: false,
    selecting: false,
    pointerDown: false,
    previewOpen: false,
    overlayOpen: false,
    now: 1000,
    leaderUntil: 0,
  }
  assert.equal(followBlockedReason(ready), "")
  assert.equal(followReady(ready), true)
  assert.equal(followBlockedReason({ ...ready, prepared: false }), "unprepared")
  assert.equal(followBlockedReason({ ...ready, loaded: false }), "unloaded")
  assert.equal(followBlockedReason({ ...ready, locked: true }), "locked")
  assert.equal(followBlockedReason({ ...ready, hidden: true }), "hidden")
  assert.equal(followBlockedReason({ ...ready, hasTimeline: false }), "timeline")
  assert.equal(followBlockedReason({ ...ready, localOverride: true }), "local")
  assert.equal(followBlockedReason({ ...ready, restoring: true }), "restoring")
  assert.equal(followBlockedReason({ ...ready, desired: true }), "desired")
  assert.equal(followBlockedReason({ ...ready, sendInFlight: true }), "sending")
  assert.equal(followBlockedReason({ ...ready, editing: true }), "editing")
  assert.equal(followBlockedReason({ ...ready, selecting: true }), "selection")
  assert.equal(followBlockedReason({ ...ready, pointerDown: true }), "pointer")
  assert.equal(followBlockedReason({ ...ready, previewOpen: true }), "preview")
  assert.equal(followBlockedReason({ ...ready, overlayOpen: true }), "overlay")
  const afterInput = extendLeaderUntil(1000, 0)
  assert.equal(afterInput, 1000 + LEADER_HOLD_MS)
  assert.equal(followBlockedReason({ ...ready, now: 1500, leaderUntil: afterInput }), "leader")
  assert.equal(followBlockedReason({ ...ready, now: afterInput, leaderUntil: afterInput }), "")
  assert.equal(followReady({ ...ready, hidden: true }), false)
  assert.equal(followReady({ ...ready, hidden: false, now: afterInput + 1, leaderUntil: afterInput }), true)
})

test("extendLeaderUntil never shortens an existing leader window", () => {
  assert.equal(extendLeaderUntil(1000, 0), 1000 + LEADER_HOLD_MS)
  assert.equal(extendLeaderUntil(1000, 5000), 5000)
  assert.equal(extendLeaderUntil(4000, 1000), 4000 + LEADER_HOLD_MS)
  assert.equal(extendLeaderUntil(4000, 5000), 5000)
})

test("preview and overlay surfaces block follow while open and release when closed", () => {
  const preview = { hidden: false, classList: { contains: (name: string) => name === "is-open" } }
  const doc = {
    body: { classList: { contains: () => false } },
    getElementById: (id: string) => (id === "preview-panel" ? preview : null),
    querySelector: () => null,
  }
  assert.equal(previewSurfaceOpen(doc), true)
  assert.equal(overlaySurfaceOpen(doc), false)
  preview.hidden = true
  assert.equal(previewSurfaceOpen(doc), false)
  const sheetDoc = {
    body: { classList: { contains: (name: string) => name === "sheet-open" } },
    getElementById: () => null,
    querySelector: () => null,
  }
  assert.equal(overlaySurfaceOpen(sheetDoc), true)
  const dialogDoc = {
    body: { classList: { contains: () => false } },
    getElementById: () => null,
    querySelector: (selector: string) => (selector.includes("aria-modal") ? {} : null),
  }
  assert.equal(overlaySurfaceOpen(dialogDoc), true)
  assert.equal(overlaySurfaceOpen(null), false)
})

test("followInterruptedReason finishes hidden tabs, cancels user interactions and continues idle followers", () => {
  const ready = {
    prepared: true,
    loaded: true,
    locked: false,
    hidden: false,
    hasTimeline: true,
    localOverride: false,
    restoring: false,
    desired: false,
    sendInFlight: false,
    editing: false,
    selecting: false,
    pointerDown: false,
    previewOpen: false,
    overlayOpen: false,
    now: 100,
    leaderUntil: 0,
  }
  assert.equal(followInterruptedReason(ready), "continue")
  assert.equal(followInterruptedReason({ ...ready, hidden: true }), "finish")
  assert.equal(followInterruptedReason({ ...ready, localOverride: true }), "cancel")
  assert.equal(followInterruptedReason({ ...ready, selecting: true }), "cancel")
  assert.equal(followInterruptedReason({ ...ready, pointerDown: true }), "cancel")
  assert.equal(followInterruptedReason({ ...ready, previewOpen: true }), "cancel")
  assert.equal(followInterruptedReason({ ...ready, overlayOpen: true }), "cancel")
  assert.equal(followInterruptedReason({ ...ready, leaderUntil: 200 }), "cancel")
  assert.equal(followInterruptedReason({ ...ready, prepared: false }), "cancel")
})

test("parseBroadcastMessage accepts only reading position records and keeps their stamp", () => {
  const raw = JSON.stringify({ type: BROADCAST_TYPE, position: position(), broadcastAt: 1234 })
  const parsed = parseBroadcastMessage(raw)
  assert.equal(parsed?.position.revision, 3)
  assert.equal(parsed?.broadcastAt, 1234)
  assert.equal(parseBroadcastMessage("not json"), null)
  assert.equal(parseBroadcastMessage(JSON.stringify({ type: "other", position: position() })), null)
  assert.equal(parseBroadcastMessage(JSON.stringify({ type: BROADCAST_TYPE, position: null })), null)
  assert.equal(parseBroadcastMessage({ type: BROADCAST_TYPE, position: position() })?.broadcastAt, 0)
})

test("BroadcastChannel bridge delivers normalized positions between tabs and ignores its own tab", () => {
  const instances: FakeChannel[] = []
  let closed = 0
  class FakeChannel {
    name: string
    onmessage: ((event: { data: unknown }) => void) | null = null
    constructor(name: string) {
      this.name = name
      instances.push(this)
    }
    unref(): void {}
    postMessage(data: unknown): void {
      for (const instance of instances) {
        if (instance !== this && instance.name === this.name) instance.onmessage?.({ data })
      }
    }
    close(): void {
      closed += 1
    }
  }
  const seen: Array<{ position: Record<string, any>; meta: Record<string, any> }> = []
  const first = createBroadcastBridge({ Channel: FakeChannel, onPosition: (p: Record<string, any>, meta: Record<string, any>) => seen.push({ position: p, meta }) })
  const second = createBroadcastBridge({ Channel: FakeChannel, onPosition: (p: Record<string, any>, meta: Record<string, any>) => seen.push({ position: p, meta }) })
  assert.equal(first.supported, true)
  assert.equal(first.open(), true)
  assert.equal(second.open(), true)
  assert.equal(first.active(), true)
  assert.equal(second.post(position({ anchor: { seq: 20, offsetRatio: 0.75 } }), { broadcastAt: 500 }), true)
  assert.equal(seen.length, 1)
  assert.equal(seen[0]?.position.anchor.seq, 20)
  assert.equal(seen[0]?.meta.source, "broadcast")
  assert.equal(seen[0]?.meta.broadcastAt, 500)
  assert.equal(first.post(null), false)
  first.close()
  assert.equal(closed, 1)
  assert.equal(first.active(), false)
  second.close()
})

test("createBroadcastBridge degrades cleanly without BroadcastChannel", () => {
  const bridge = createBroadcastBridge({ Channel: null })
  assert.equal(bridge.supported, false)
  assert.equal(bridge.open(), false)
  assert.equal(bridge.post(position()), false)
  assert.equal(bridge.close(), undefined)
})

class FakeIdEventSource {
  static open: FakeIdEventSource[] = []
  url: string
  onopen: (() => void) | null = null
  onerror: (() => void) | null = null
  closed = false
  listeners = new Map<string, Array<(event: { data: string; lastEventId?: string }) => void>>()
  constructor(url: string) {
    this.url = url
    FakeIdEventSource.open.push(this)
  }
  addEventListener(topic: string, listener: (event: { data: string; lastEventId?: string }) => void): void {
    const bucket = this.listeners.get(topic) ?? []
    bucket.push(listener)
    this.listeners.set(topic, bucket)
  }
  emit(topic: string, data: unknown, lastEventId?: string): void {
    for (const listener of this.listeners.get(topic) ?? []) listener({ data: JSON.stringify(data), lastEventId })
  }
  close(): void {
    this.closed = true
  }
}

test("StreamClient remembers the last SSE event id and sends it when reconnecting", () => {
  FakeIdEventSource.open = []
  const scheduled: Array<() => void> = []
  const frames: Array<Record<string, any>> = []
  const client = new StreamClient({
    url: "/api/v1/stream",
    create: (url: string) => new FakeIdEventSource(url) as unknown as EventSource,
    onFrame: (frame: Record<string, any>) => frames.push(frame),
    timers: {
      setTimeout: (run: () => void) => {
        scheduled.push(run)
        return scheduled.length
      },
      clearTimeout: () => undefined,
    },
  })
  client.open()
  const first = FakeIdEventSource.open[0]
  assert.equal(first?.url, "/api/v1/stream")
  first?.onopen?.()
  first?.emit("reading.position", { topic: "reading.position", at: "2026-01-01T00:00:00.000Z", data: position({ revision: 7 }) }, "7")
  assert.equal(frames.length, 1)
  assert.equal(frames[0]?.lastEventId, "7")
  first?.onerror?.()
  scheduled.shift()?.()
  assert.equal(FakeIdEventSource.open.length, 2)
  assert.equal(FakeIdEventSource.open[1]?.url, "/api/v1/stream?lastEventId=7")
  FakeIdEventSource.open[1]?.onopen?.()
  FakeIdEventSource.open[1]?.emit("reading.position", { topic: "reading.position", at: "2026-01-01T00:00:00.000Z", data: position({ revision: 8 }) }, "8")
  FakeIdEventSource.open[1]?.onerror?.()
  scheduled.shift()?.()
  assert.equal(FakeIdEventSource.open[2]?.url, "/api/v1/stream?lastEventId=8")
  client.close()
  assert.equal(BROADCAST_CHANNEL, "ctrl.reading.position")
})

test("wireStream invokes onStreamLive when the event stream goes live for resync", () => {
  const scope = globalThis as unknown as Record<string, unknown>
  const previousWindow = scope.window
  const previousDocument = scope.document
  const timers: Array<() => void> = []
  FakeIdEventSource.open = []
  let liveCalls = 0
  scope.window = {
    EventSource: FakeIdEventSource,
    setTimeout: (run: () => void) => {
      timers.push(run)
      return timers.length
    },
    clearTimeout: () => undefined,
  }
  scope.document = { readyState: "complete", visibilityState: "visible", addEventListener: () => undefined }
  try {
    wireStream({
      state: { streamLive: false, turn: null, errors: 0 },
      setConnected: () => undefined,
      schedulePoll: () => undefined,
      onStreamLive: () => {
        liveCalls += 1
      },
    })
    assert.notEqual(startStream(), null)
    while (timers.length > 0) timers.shift()?.()
    const source = FakeIdEventSource.open[0]
    assert.ok(source)
    source.onopen?.()
    assert.equal(liveCalls, 1)
    source.onerror?.()
    assert.equal(liveCalls, 1, "losing the stream never triggers a resync")
  } finally {
    stopStream()
    if (previousWindow === undefined) delete scope.window
    else scope.window = previousWindow
    if (previousDocument === undefined) delete scope.document
    else scope.document = previousDocument
  }
})


test("classifyRemotePosition rejects older timestamps at the same revision and accepts newer ones", () => {
  const base = {
    selfOrigin,
    sessionId: "main",
    knownRevision: 3,
    knownUpdatedAt: "2026-01-01T00:00:10.000Z",
    appliedKey: "12:0.5:0:0.4:12",
    baselineKey: "12:0.5:0:0.4:12",
    source: "broadcast",
  }
  const oldStamp = position({ origin: { deviceId: "dev-self", tabId: "tab-other" }, updatedAt: "2026-01-01T00:00:05.000Z", anchor: { seq: 14, offsetRatio: 0.2 }, broadcastAt: 10 })
  assert.equal(classifyRemotePosition(oldStamp, base).kind, "stale")
  const newStamp = position({ origin: { deviceId: "dev-self", tabId: "tab-other" }, updatedAt: "2026-01-01T00:00:15.000Z", anchor: { seq: 15, offsetRatio: 0.2 }, broadcastAt: 20 })
  assert.equal(classifyRemotePosition(newStamp, base).kind, "provisional")
  assert.equal(classifyRemotePosition(position({ revision: 2, updatedAt: "2026-01-01T00:00:00.000Z" }), base).kind, "stale")
  assert.equal(classifyRemotePosition(position({ revision: 4, updatedAt: "2026-01-01T00:00:00.000Z" }), base).kind, "accept")
})
