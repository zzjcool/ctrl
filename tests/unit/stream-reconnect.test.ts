import assert from "node:assert/strict"
import { test } from "node:test"
import { POLL_CATCHUP_MS, POLL_IDLE_MS, POLL_RUNNING_MS } from "../../src/web/public/constants.js"
import { startStream, stopStream, wireStream } from "../../src/web/public/stream.js"

class FakeEventSource {
  static open: FakeEventSource[] = []
  onopen: (() => void) | null = null
  onerror: (() => void) | null = null
  closed = false
  constructor() {
    FakeEventSource.open.push(this)
  }
  addEventListener(): void {}
  close(): void {
    this.closed = true
  }
}

test("a reconnected stream polls immediately to clear connection errors and catch up missed events", () => {
  const scope = globalThis as unknown as Record<string, unknown>
  const previousWindow = scope.window
  const previousDocument = scope.document
  const calls: Array<{ delay: number; urgent: boolean | undefined }> = []
  const state = { streamLive: false, turn: { running: true }, errors: 2, partialEl: null }
  const timers: Array<() => void> = []
  const fakeDocument = {
    readyState: "complete",
    visibilityState: "visible",
    addEventListener: () => undefined,
  }
  FakeEventSource.open = []
  scope.window = {
    EventSource: FakeEventSource,
    setTimeout: (run: () => void) => {
      timers.push(run)
      return timers.length
    },
    clearTimeout: () => undefined,
  }
  scope.document = fakeDocument
  try {
    wireStream({
      state,
      setConnected: () => undefined,
      schedulePoll: (delay: number, urgent?: boolean) => calls.push({ delay, urgent }),
    })
    assert.notEqual(startStream(), null)
    const first = FakeEventSource.open[0]
    assert.ok(first)
    first.onopen?.()
    assert.deepEqual(calls.at(-1), { delay: POLL_CATCHUP_MS, urgent: true }, "connecting to the stream reconciles state without waiting for the safety floor")
    first.onerror?.()
    assert.deepEqual(calls.at(-1), { delay: POLL_RUNNING_MS, urgent: undefined }, "losing the stream falls back to running-speed polling")
    assert.equal(state.streamLive, false)
    timers.pop()?.()
    const resumed = FakeEventSource.open[1]
    assert.ok(resumed)
    resumed.onopen?.()
    assert.equal(state.streamLive, true)
    assert.deepEqual(calls.at(-1), { delay: POLL_CATCHUP_MS, urgent: true })
    assert.equal(POLL_IDLE_MS > POLL_CATCHUP_MS, true)
    stopStream()
    assert.equal(first.closed, true)
    assert.equal(resumed.closed, true)
  } finally {
    stopStream()
    if (previousWindow === undefined) delete scope.window
    else scope.window = previousWindow
    if (previousDocument === undefined) delete scope.document
    else scope.document = previousDocument
  }
})
