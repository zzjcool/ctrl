import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import type { IncomingMessage, ServerResponse } from "node:http"
import { test } from "node:test"
import { EventBus, StreamHub, sseFrame } from "../../src/server/event-bus.ts"

class FakeResponse extends EventEmitter {
  status = 0

  headers: Record<string, string> = {}

  chunks: string[] = []

  writableEnded = false

  destroyed = false

  writeHead(status: number, headers: Record<string, string>): this {
    this.status = status
    this.headers = { ...headers }
    return this
  }

  flushHeaders(): void {}

  write(chunk: string): boolean {
    this.chunks.push(chunk)
    return true
  }

  end(): this {
    if (this.writableEnded) return this
    this.writableEnded = true
    this.emit("close")
    return this
  }

  text(): string {
    return this.chunks.join("")
  }
}

interface ConnectOptions {
  snapshot?: unknown
  headers?: Record<string, string | string[]>
  url?: string
}

function connect(hub: StreamHub, opts: ConnectOptions = {}): { request: IncomingMessage; response: FakeResponse } {
  const request = new EventEmitter() as unknown as IncomingMessage
  const raw = request as unknown as { headers?: Record<string, string | string[]>; url?: string }
  raw.headers = opts.headers ?? {}
  raw.url = opts.url ?? "/api/stream"
  const response = new FakeResponse()
  const snapshot =
    opts.snapshot === undefined
      ? { hello: { ok: true }, snapshot: { readingPosition: null } }
      : { hello: { ok: true }, snapshot: opts.snapshot }
  hub.open(request, response as unknown as ServerResponse, () => snapshot)
  return { request, response }
}

function blocksOf(text: string): string[] {
  return text
    .split("\n\n")
    .map((block) => block.trim())
    .filter((block) => block !== "")
}

function position(revision: number, updatedAt: string | null = "2026-01-02T03:04:05.000Z"): Record<string, unknown> {
  return {
    sessionId: "s1",
    revision,
    anchor: { seq: 1, offsetRatio: 0.5 },
    atBottom: false,
    scrollRatio: 0.25,
    updatedAt,
    origin: { deviceId: "d", tabId: "t" },
  }
}

function dataOf(block: string): any {
  const line = block.split("\n").find((entry) => entry.startsWith("data: "))
  return line === undefined ? undefined : JSON.parse(line.slice("data: ".length))
}

test("sseFrame adds an id line before the event only when supplied", () => {
  assert.equal(sseFrame("focus.update", { id: "f1" }), 'event: focus.update\ndata: {"id":"f1"}\n\n')
  assert.equal(
    sseFrame("reading.position", { revision: 4 }, "4"),
    'id: 4\nevent: reading.position\ndata: {"revision":4}\n\n',
  )
  assert.equal(sseFrame("reading.position", { revision: 4 }, 4), 'id: 4\nevent: reading.position\ndata: {"revision":4}\n\n')
})

test("live reading.position frames carry the revision id and keep the envelope", () => {
  const bus = new EventBus()
  const hub = new StreamHub(bus)
  const { response } = connect(hub)
  response.chunks.length = 0
  bus.publish("focus.update", { id: "f1" })
  bus.publish("reading.position", position(7))
  const blocks = blocksOf(response.text())
  assert.equal(blocks.length, 2)
  assert.equal(blocks[0]?.includes("id:"), false)
  assert.match(blocks[0] ?? "", /^event: focus\.update\ndata: /)
  const lines = (blocks[1] ?? "").split("\n")
  assert.deepEqual(lines.slice(0, 2), ["id: 7", "event: reading.position"])
  const envelope = dataOf(blocks[1] ?? "")
  assert.equal(envelope.topic, "reading.position")
  assert.equal(typeof envelope.at, "string")
  assert.deepEqual(envelope.data, position(7))
  assert.equal(lines.length, 3)
})

test("Last-Event-ID header replays a newer snapshot position right after snapshot", () => {
  const bus = new EventBus()
  const hub = new StreamHub(bus)
  const snapshot = { turn: { running: false }, readingPosition: position(5) }
  const { response } = connect(hub, { snapshot, headers: { "Last-Event-ID": "3" } })
  const blocks = blocksOf(response.text())
  assert.equal(blocks.length, 4)
  assert.match(blocks[2] ?? "", /^event: snapshot$/m)
  assert.deepEqual((blocks[3] ?? "").split("\n").slice(0, 2), ["id: 5", "event: reading.position"])
  assert.match(blocks[3] ?? "", /^event: reading\.position\ndata: /m)
  assert.deepEqual(dataOf(blocks[3] ?? ""), {
    topic: "reading.position",
    at: "2026-01-02T03:04:05.000Z",
    data: position(5),
  })
  assert.equal(bus.size(), 1)
})

test("lowercase last-event-id header also replays", () => {
  const bus = new EventBus()
  const hub = new StreamHub(bus)
  const { response } = connect(hub, {
    snapshot: { readingPosition: position(2) },
    headers: { "last-event-id": "0" },
  })
  const blocks = blocksOf(response.text())
  assert.equal(blocks.length, 4)
  assert.deepEqual((blocks[3] ?? "").split("\n").slice(0, 2), ["id: 2", "event: reading.position"])
})

test("equal, older, missing or invalid cursors and unusable snapshots do not replay", () => {
  const cases: { label: string; snapshot: unknown; headers?: Record<string, string> }[] = [
    { label: "equal", snapshot: { readingPosition: position(5) }, headers: { "last-event-id": "5" } },
    { label: "older", snapshot: { readingPosition: position(5) }, headers: { "last-event-id": "9" } },
    { label: "null position", snapshot: { readingPosition: null }, headers: { "last-event-id": "0" } },
    { label: "missing position", snapshot: {}, headers: { "last-event-id": "0" } },
    { label: "null snapshot", snapshot: null, headers: { "last-event-id": "0" } },
    { label: "string snapshot", snapshot: "wrong", headers: { "last-event-id": "0" } },
    { label: "string revision", snapshot: { readingPosition: { revision: "5" } }, headers: { "last-event-id": "0" } },
    { label: "negative", snapshot: { readingPosition: position(5) }, headers: { "last-event-id": "-1" } },
    { label: "not numeric", snapshot: { readingPosition: position(5) }, headers: { "last-event-id": "abc" } },
    { label: "float", snapshot: { readingPosition: position(5) }, headers: { "last-event-id": "1.5" } },
    { label: "empty", snapshot: { readingPosition: position(5) }, headers: { "last-event-id": "" } },
    { label: "missing header", snapshot: { readingPosition: position(5) } },
  ]
  for (const item of cases) {
    const hub = new StreamHub(new EventBus())
    const { response } = connect(hub, { snapshot: item.snapshot, headers: item.headers })
    assert.equal(blocksOf(response.text()).length, 3, item.label)
    hub.closeAll()
  }
})

test("query lastEventId triggers replay while a valid header takes precedence", () => {
  const viaQuery = connect(new StreamHub(new EventBus()), {
    snapshot: { readingPosition: position(4) },
    url: "/api/stream?lastEventId=2",
  })
  const queryBlocks = blocksOf(viaQuery.response.text())
  assert.equal(queryBlocks.length, 4)
  assert.deepEqual((queryBlocks[3] ?? "").split("\n").slice(0, 2), ["id: 4", "event: reading.position"])
  const viaHeader = connect(new StreamHub(new EventBus()), {
    snapshot: { readingPosition: position(4) },
    headers: { "last-event-id": "3" },
    url: "/api/stream?lastEventId=9",
  })
  const headerBlocks = blocksOf(viaHeader.response.text())
  assert.equal(headerBlocks.length, 4)
  assert.deepEqual((headerBlocks[3] ?? "").split("\n").slice(0, 2), ["id: 4", "event: reading.position"])
  const notNewer = connect(new StreamHub(new EventBus()), {
    snapshot: { readingPosition: position(4) },
    url: "/api/stream?lastEventId=4",
  })
  assert.equal(blocksOf(notNewer.response.text()).length, 3)
  const invalidQuery = connect(new StreamHub(new EventBus()), {
    snapshot: { readingPosition: position(4) },
    url: "/api/stream?lastEventId=nope",
  })
  assert.equal(blocksOf(invalidQuery.response.text()).length, 3)
})

test("replay falls back to now without updatedAt and live frames after it keep ids", () => {
  const bus = new EventBus()
  const hub = new StreamHub(bus)
  const { response } = connect(hub, {
    snapshot: { readingPosition: position(2, null) },
    headers: { "last-event-id": "1" },
  })
  const replay = blocksOf(response.text())[3] ?? ""
  const envelope = dataOf(replay)
  assert.equal(Number.isFinite(Date.parse(envelope.at)), true)
  assert.deepEqual(envelope.data, position(2, null))
  response.chunks.length = 0
  bus.publish("reading.position", position(3))
  const live = blocksOf(response.text())[0] ?? ""
  assert.deepEqual(live.split("\n").slice(0, 2), ["id: 3", "event: reading.position"])
})
