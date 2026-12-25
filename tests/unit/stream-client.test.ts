import assert from "node:assert/strict"
import { test } from "node:test"
import {
  STREAM_RETRY_BASE_MS,
  STREAM_RETRY_MAX_MS,
  STREAM_TOPICS,
  StreamClient,
  parseFrameData,
  retryDelay,
} from "../../src/web/public/stream.js"

interface FakeEvent {
  data: string
}

class FakeEventSource {
  readonly url: string

  onopen: (() => void) | null = null

  onerror: (() => void) | null = null

  closed = false

  private readonly listeners = new Map<string, Array<(event: FakeEvent) => void>>()

  constructor(url: string) {
    this.url = url
  }

  addEventListener(topic: string, listener: (event: FakeEvent) => void): void {
    const bucket = this.listeners.get(topic) ?? []
    bucket.push(listener)
    this.listeners.set(topic, bucket)
  }

  emit(topic: string, raw: string): void {
    for (const listener of this.listeners.get(topic) ?? []) {
      listener({ data: raw })
    }
  }

  close(): void {
    this.closed = true
  }
}

test("retryDelay grows exponentially and caps at max", () => {
  assert.equal(retryDelay(0), STREAM_RETRY_BASE_MS)
  assert.equal(retryDelay(1), STREAM_RETRY_BASE_MS * 2)
  assert.equal(retryDelay(2), STREAM_RETRY_BASE_MS * 4)
  assert.equal(retryDelay(20), STREAM_RETRY_MAX_MS)
  assert.equal(retryDelay(-3, 500, 2000), 500)
})

test("parseFrameData handles json, empty strings and invalid json safely", () => {
  assert.deepEqual(parseFrameData('{"ok":true}'), { ok: true })
  assert.equal(parseFrameData(""), null)
  assert.equal(parseFrameData("{not json"), null)
})

test("StreamClient tracks open/error lifecycle, closes broken EventSource before retry, and supports suspend/resume", () => {
  const sources: FakeEventSource[] = []
  const frames: Array<{ topic: string; data: unknown }> = []
  const states: boolean[] = []
  const scheduled: Array<{ id: number; wait: number; run: () => void; cleared: boolean }> = []
  let nextId = 1

  const client = new StreamClient({
    create: (url) => {
      const source = new FakeEventSource(url)
      sources.push(source)
      return source as unknown as EventSource
    },
    onFrame: (frame) => frames.push({ topic: frame.topic, data: frame.data }),
    onState: (live) => states.push(live),
    timers: {
      setTimeout: (run, ms) => {
        const entry = { id: nextId++, wait: ms, run, cleared: false }
        scheduled.push(entry)
        return entry.id
      },
      clearTimeout: (id) => {
        const match = scheduled.find((entry) => entry.id === id)
        if (match) match.cleared = true
      },
    },
  })

  client.open()
  assert.equal(sources.length, 1)
  assert.equal(client.live(), false)

  sources[0]?.onopen?.()
  assert.equal(client.live(), true)
  assert.deepEqual(states, [true])

  sources[0]?.emit("focus.update", JSON.stringify({ id: "foc-1" }))
  assert.equal(frames.length, 1)
  assert.equal(frames[0]?.topic, "focus.update")
  assert.deepEqual(frames[0]?.data, { id: "foc-1" })

  sources[0]?.onerror?.()
  assert.equal(client.live(), false)
  assert.equal(sources[0]?.closed, true, "onerror drops the broken EventSource immediately to prevent native reconnect churn")
  assert.deepEqual(states, [true, false])
  assert.equal(scheduled.length, 1)
  assert.equal(scheduled[0]?.wait, STREAM_RETRY_BASE_MS)

  scheduled[0]?.run()
  assert.equal(sources.length, 2)
  sources[1]?.onopen?.()
  assert.equal(client.live(), true)

  client.suspend()
  assert.equal(client.live(), false)
  assert.equal(sources[1]?.closed, true)

  client.resume()
  assert.equal(sources.length, 3)

  client.close()
  assert.equal(sources[2]?.closed, true)
  client.open()
  assert.equal(sources.length, 3, "a closed client never reopens")
  assert.equal(STREAM_TOPICS.length, 13, "reading.position, reading.owner and tool.execution joined the topics so ownership and the reading cursor follow the server")
  assert.equal(STREAM_TOPICS.includes("tool.execution"), true)
  assert.equal(STREAM_TOPICS.includes("inbox.update"), true)
  assert.equal(STREAM_TOPICS.includes("speed.update"), true)
  assert.equal(STREAM_TOPICS.includes("reading.position"), true)
  assert.equal(STREAM_TOPICS.includes("reading.owner"), true)
  assert.equal(STREAM_TOPICS.includes("snapshot"), true)
})

test("StreamClient opens only after the page load has finished and a task has run, and cancels pending opens", () => {
  const scope = globalThis as unknown as Record<string, unknown>
  const previousWindow = scope.window
  const previousDocument = scope.document
  const loadListeners: Array<() => void> = []
  const timers: Array<() => void> = []
  const fakeDocument = { readyState: "loading" }
  const fakeWindow = {
    addEventListener: (type: string, handler: () => void) => {
      if (type === "load") loadListeners.push(handler)
    },
    removeEventListener: () => undefined,
    setTimeout: (run: () => void) => {
      timers.push(run)
      return timers.length
    },
    clearTimeout: () => undefined,
  }
  const opened: FakeEventSource[] = []
  const create = (url: string): EventSource => {
    const source = new FakeEventSource(url)
    opened.push(source)
    return source as unknown as EventSource
  }
  scope.window = fakeWindow
  scope.document = fakeDocument
  try {
    const live = new StreamClient({ create })
    const closed = new StreamClient({ create })
    live.open()
    closed.open()
    assert.equal(opened.length, 0, "no stream opens while the main document is still loading")
    closed.close()
    for (const handler of loadListeners) handler()
    assert.equal(opened.length, 0, "the open waits one task after load so WebKit finishes main-frame progress first")
    assert.equal(timers.length, 1, "a closed client's pending open is cancelled")
    timers.shift()?.()
    assert.equal(opened.length, 1)
    assert.equal(opened[0]?.url, "/api/v1/stream")
    live.close()
  } finally {
    if (previousWindow === undefined) delete scope.window
    else scope.window = previousWindow
    if (previousDocument === undefined) delete scope.document
    else scope.document = previousDocument
  }
})
