import assert from "node:assert/strict"
import { test } from "node:test"
const timeSync = (await import(new URL("../../src/web/public/time-sync.js", import.meta.url).href)) as Record<string, any>
const { createTimeSync, medianOf, parseServerMs } = timeSync as {
  createTimeSync: (options: Record<string, any>) => Record<string, any>
  medianOf: (values: number[]) => number
  parseServerMs: (value: unknown) => number
}

interface PendingFetch {
  path: string
  init: Record<string, unknown>
  resolve: (response: unknown) => void
  reject: (error: unknown) => void
}

function makeClock(wallStart = 1_700_000_000_000, monoStart = 1_000) {
  const clock = {
    wall: wallStart,
    mono: monoStart,
    advance(ms: number) {
      clock.wall += ms
      clock.mono += ms
    },
  }
  return clock
}

function makeTimers() {
  let next = 1
  const entries = new Map<number, { fn: () => void; ms: number }>()
  const api = {
    setTimeout(fn: () => void, ms: number) {
      const id = next
      next += 1
      entries.set(id, { fn, ms })
      return id
    },
    clearTimeout(id: number) {
      entries.delete(id)
    },
    entries,
    fire(id?: number) {
      const targets = id === undefined ? [...entries.keys()] : [id]
      for (const key of targets) {
        const entry = entries.get(key)
        if (!entry) continue
        entries.delete(key)
        entry.fn()
      }
    },
    delays() {
      return [...entries.values()].map((entry) => entry.ms)
    },
  }
  return api
}

function makeFetch() {
  const calls: PendingFetch[] = []
  const fetchFn = (path: string, init: Record<string, unknown>) =>
    new Promise((resolve, reject) => {
      calls.push({ path, init, resolve, reject })
    })
  return { calls, fetchFn }
}

function replyWith(serverMs: number) {
  return { ok: true, status: 200, json: async () => ({ serverNow: new Date(serverMs).toISOString(), nowMs: serverMs }) }
}

function fakeDocument() {
  const handlers = new Map<string, Set<() => void>>()
  const doc = {
    hidden: false,
    visibilityState: "visible",
    addEventListener(type: string, fn: () => void) {
      const set = handlers.get(type) ?? new Set()
      set.add(fn)
      handlers.set(type, set)
    },
    removeEventListener(type: string, fn: () => void) {
      handlers.get(type)?.delete(fn)
    },
    fire(type: string) {
      for (const fn of [...(handlers.get(type) ?? [])]) fn()
    },
    handlers,
  }
  return doc
}

function fakeWindow() {
  const handlers = new Map<string, Set<() => void>>()
  return {
    addEventListener(type: string, fn: () => void) {
      const set = handlers.get(type) ?? new Set()
      set.add(fn)
      handlers.set(type, set)
    },
    removeEventListener(type: string, fn: () => void) {
      handlers.get(type)?.delete(fn)
    },
    fire(type: string) {
      for (const fn of [...(handlers.get(type) ?? [])]) fn()
    },
  }
}

test("parseServerMs and medianOf cover ISO, millisecond fields and even samples", () => {
  assert.equal(parseServerMs({ nowMs: 123 }), 123)
  assert.equal(parseServerMs({ serverNow: "2026-01-01T00:00:00.000Z" }), Date.parse("2026-01-01T00:00:00.000Z"))
  assert.equal(parseServerMs({ now: "bad" }), null)
  assert.equal(parseServerMs(null), null)
  assert.equal(medianOf([1, 5, 3]), 3)
  assert.equal(medianOf([1, 2, 3, 4]), 2.5)
})

test("ntp formula stores half-rtt offset and uncertainty", async () => {
  const clock = makeClock()
  const fetch = makeFetch()
  const sync = createTimeSync({ now: () => clock.wall, mono: () => clock.mono, fetch: fetch.fetchFn, rotation: 0, jitterMs: 0, intervalMs: 30_000 })
  const skew = 500
  const rtt = 200
  const run = sync.syncNow({ force: true, reschedule: false })
  assert.equal(fetch.calls.length, 1)
  assert.equal(fetch.calls[0].path, "/api/v1/time")
  assert.equal(fetch.calls[0].init.cache, "no-store")
  const t0 = clock.wall
  clock.advance(rtt)
  fetch.calls[0].resolve(replyWith(t0 + rtt / 2 + skew))
  assert.equal(await run, true)
  const state = sync.state()
  assert.equal(state.synced, true)
  assert.equal(state.rttMs, rtt)
  assert.equal(state.uncertaintyMs, rtt / 2)
  assert.equal(state.targetOffsetMs, skew)
  assert.equal(state.monoLocked, true)
  assert.equal(state.ramp, null, "the first sync snaps to server time instead of ramping from the unsynced local clock")
  assert.ok(Math.abs(sync.state().offsetMs - skew) < 0.001)
  assert.ok(Math.abs(sync.now() - (clock.wall + skew)) < 0.001)
  clock.advance(2_000)
  assert.ok(Math.abs(sync.state().offsetMs - skew) < 0.001)
  assert.ok(Math.abs(sync.now() - (clock.wall + skew)) < 0.001)
})

test("a first sync with a large behind skew and RTT immediately reports authoritative server time", async () => {
  const clock = makeClock()
  const fetch = makeFetch()
  const sync = createTimeSync({ now: () => clock.wall, mono: () => clock.mono, fetch: fetch.fetchFn, jitterMs: 0, intervalMs: 30_000 })
  const run = sync.syncNow({ force: true, reschedule: false })
  const t0 = clock.wall
  clock.advance(160)
  fetch.calls[0].resolve(replyWith(t0 + 80 + 5_000))
  assert.equal(await run, true)
  const state = sync.state()
  assert.equal(state.ramp, null)
  assert.equal(state.rttMs, 160)
  assert.ok(Math.abs(state.targetOffsetMs - 5_000) < 0.001)
  assert.ok(Math.abs(state.offsetMs - 5_000) < 0.001)
  assert.ok(Math.abs(sync.now() - (clock.wall + 5_000)) < 0.001, "the server clock is already usable for elapsed timers")
  const before = sync.now()
  clock.advance(1_000)
  assert.ok(Math.abs(sync.now() - before - 1_000) < 0.001, "a synced clock advances at real time without a calibration jump")
})

test("a later sync ramps toward a changed offset without a jump and converges inside one calibration window", async () => {
  const clock = makeClock()
  const fetch = makeFetch()
  const sync = createTimeSync({
    now: () => clock.wall,
    mono: () => clock.mono,
    fetch: fetch.fetchFn,
    intervalMs: 30_000,
    jitterMs: 0,
    calibrationMs: 1_000,
  })
  const first = sync.syncNow({ force: true, reschedule: false })
  const t0 = clock.wall
  clock.advance(100)
  fetch.calls[0].resolve(replyWith(t0 + 50 + 200))
  await first
  clock.advance(1_500)
  const before = sync.now()
  const second = sync.syncNow({ force: true, reschedule: false })
  const t1 = clock.wall
  clock.advance(100)
  fetch.calls[1].resolve(replyWith(t1 + 50 + 1_000))
  await second
  const samples: number[] = []
  const offsets: number[] = []
  for (let step = 0; step <= 1_200; step += 20) {
    samples.push(sync.now())
    offsets.push(sync.state().offsetMs)
    clock.advance(20)
  }
  for (let index = 1; index < samples.length; index += 1) {
    assert.ok(samples[index] >= samples[index - 1], "synced time never moves backwards")
    assert.ok(samples[index] - samples[index - 1] <= 60, "offset ramp keeps each frame bounded")
  }
  assert.ok(offsets[0] < 1_000, "the new offset starts from the displayed offset")
  assert.ok(Math.abs(offsets.at(-1)! - 1_000) < 1)
  assert.ok(Math.abs(sync.now() - (clock.wall + 1_000)) < 1)
})

test("negative offset correction freezes progress instead of moving backwards", async () => {
  const clock = makeClock()
  const fetch = makeFetch()
  const sync = createTimeSync({ now: () => clock.wall, mono: () => clock.mono, fetch: fetch.fetchFn, jitterMs: 0, intervalMs: 30_000 })
  const run = sync.syncNow({ force: true, reschedule: false })
  const t0 = clock.wall
  clock.advance(40)
  fetch.calls[0].resolve(replyWith(t0 + 20 + 500))
  await run
  const next = sync.syncNow({ force: true, reschedule: false })
  const t1 = clock.wall
  clock.advance(40)
  fetch.calls[1].resolve(replyWith(t1 + 20 - 500))
  await next
  let previous = sync.now()
  for (let step = 0; step < 60; step += 1) {
    clock.advance(20)
    const current = sync.now()
    assert.ok(current >= previous - 0.001, "negative ramp stays monotonic")
    assert.ok(current - previous <= 20.001, "negative ramp slows rather than jumping")
    previous = current
  }
  clock.advance(500)
  assert.ok(Math.abs(sync.state().offsetMs - (-500)) < 1)
})

test("outliers with large offset gaps or slow rtt are rejected while stable samples smooth", async () => {
  const clock = makeClock()
  const fetch = makeFetch()
  const sync = createTimeSync({
    now: () => clock.wall,
    mono: () => clock.mono,
    fetch: fetch.fetchFn,
    jitterMs: 0,
    intervalMs: 30_000,
    maxRttMs: 5_000,
  })
  async function sample(offset: number, rtt: number) {
    const run = sync.syncNow({ force: true, reschedule: false })
    const call = fetch.calls.at(-1)!
    const t0 = clock.wall
    clock.advance(rtt)
    call.resolve(replyWith(t0 + rtt / 2 + offset))
    return await run
  }
  assert.equal(await sample(100, 40), true)
  assert.equal(sync.state().targetOffsetMs, 100)
  assert.equal(await sample(9_000, 50), false)
  assert.equal(sync.state().targetOffsetMs, 100)
  assert.equal(await sample(120, 60), true)
  assert.equal(sync.state().targetOffsetMs, 120)
  assert.equal(await sample(130, 9_000), false)
  assert.equal(sync.state().targetOffsetMs, 120)
})

test("concurrent sync calls share one in-flight request", async () => {
  const clock = makeClock()
  const fetch = makeFetch()
  const sync = createTimeSync({ now: () => clock.wall, mono: () => clock.mono, fetch: fetch.fetchFn, jitterMs: 0 })
  const first = sync.syncNow({ force: true, reschedule: false })
  const second = sync.syncNow({ force: true, reschedule: false })
  assert.equal(first, second)
  assert.equal(fetch.calls.length, 1)
  const t0 = clock.wall
  clock.advance(20)
  fetch.calls[0].resolve(replyWith(t0 + 10))
  const results = await Promise.all([first, second])
  assert.deepEqual(results, [true, true])
  assert.equal(sync.state().syncCount, 1)
})

test("hidden pages pause sync, visible pages resync before ticking and online resyncs", async () => {
  const clock = makeClock()
  const fetch = makeFetch()
  const timers = makeTimers()
  const doc = fakeDocument()
  const win = fakeWindow()
  const sync = createTimeSync({
    now: () => clock.wall,
    mono: () => clock.mono,
    fetch: fetch.fetchFn,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    window: win,
    document: doc,
    intervalMs: 30_000,
    jitterMs: 0,
  })
  let ticks = 0
  sync.subscribe(() => {
    ticks += 1
  })
  sync.start()
  assert.equal(fetch.calls.length, 1)
  const t0 = clock.wall
  clock.advance(20)
  fetch.calls[0].resolve(replyWith(t0 + 10))
  await new Promise((resolve) => setImmediate(resolve))
  assert.ok(timers.entries.size >= 1)
  doc.hidden = true
  doc.visibilityState = "hidden"
  doc.fire("visibilitychange")
  assert.equal(timers.entries.size, 1, "hidden clears the sync timer but keeps the shared tick timer")
  const callsBefore = fetch.calls.length
  win.fire("online")
  assert.equal(fetch.calls.length, callsBefore, "hidden online does not fire while hidden")
  doc.hidden = false
  doc.visibilityState = "visible"
  const beforeVisible = fetch.calls.length
  doc.fire("visibilitychange")
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(fetch.calls.length, beforeVisible + 1, "visible triggers an immediate resync")
  const resumeCall = fetch.calls.at(-1)!
  const t1 = clock.wall
  clock.advance(20)
  resumeCall.resolve(replyWith(t1 + 10))
  await new Promise((resolve) => setImmediate(resolve))
  assert.ok(ticks >= 1, "visible tick renders after resync settles")
  const beforeOnline = fetch.calls.length
  win.fire("online")
  assert.equal(fetch.calls.length, beforeOnline + 1, "online triggers resync")
  const onlineCall = fetch.calls.at(-1)!
  onlineCall.resolve(replyWith(clock.wall + 5))
  await new Promise((resolve) => setImmediate(resolve))
  sync.destroy()
})

test("a single shared ticker drives every subscriber and stays active while hidden", async () => {
  const clock = makeClock(1_700_000_000_000, 0)
  const fetch = makeFetch()
  const timers = makeTimers()
  const doc = fakeDocument()
  const sync = createTimeSync({
    now: () => clock.wall,
    mono: () => clock.mono,
    fetch: fetch.fetchFn,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    document: doc,
    jitterMs: 0,
    intervalMs: 30_000,
  })
  sync.start()
  const t0 = clock.wall
  clock.advance(20)
  fetch.calls[0].resolve(replyWith(t0 + 10))
  await new Promise((resolve) => setImmediate(resolve))
  let a = 0
  let b = 0
  const offA = sync.subscribe(() => {
    a += 1
  })
  const offB = sync.subscribe(() => {
    b += 1
  }, { fast: true })
  const timersNow = timers.entries.size
  assert.equal(timersNow, 2, "one sync timer plus one shared tick timer")
  const tickIds = [...timers.entries.entries()].filter(([, entry]) => entry.ms <= 1_000).map(([id]) => id)
  assert.equal(tickIds.length, 1)
  timers.fire(tickIds[0])
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(a, 1)
  assert.equal(b, 1)
  doc.hidden = true
  doc.visibilityState = "hidden"
  doc.fire("visibilitychange")
  const hiddenTickIds = [...timers.entries.entries()].filter(([, entry]) => entry.ms <= 1_000).map(([id]) => id)
  assert.equal(hiddenTickIds.length, 1)
  timers.fire(hiddenTickIds[0])
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(a, 2)
  assert.equal(b, 2)
  offA()
  offB()
  assert.equal(sync.state().subscribers, 0)
  sync.destroy()
})

test("reduced motion applies offsets immediately and failed fetches keep the old clock", async () => {
  const clock = makeClock()
  const fetch = makeFetch()
  const sync = createTimeSync({
    now: () => clock.wall,
    mono: () => clock.mono,
    fetch: fetch.fetchFn,
    reducedMotion: true,
    jitterMs: 0,
    intervalMs: 30_000,
  })
  const first = sync.syncNow({ force: true, reschedule: false })
  const t0 = clock.wall
  clock.advance(40)
  fetch.calls[0].resolve(replyWith(t0 + 20 + 700))
  await first
  assert.equal(sync.state().ramp, null)
  assert.equal(sync.state().offsetMs, 700)
  const before = sync.state().offsetMs
  const failing = sync.syncNow({ force: true, reschedule: false })
  fetch.calls[1].reject(new Error("offline"))
  assert.equal(await failing, false)
  assert.equal(sync.state().offsetMs, before)
  assert.ok(sync.state().failures >= 1)
  assert.ok(sync.now() >= clock.wall + 700)
})
