import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { EventEmitter } from "node:events"
import type { IncomingMessage, ServerResponse } from "node:http"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { EventBus, SSE_HEARTBEAT_MS, SSE_PATH, StreamHub, sseFrame } from "../../src/server/event-bus.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

function serverSource(): string {
  return readFileSync(path.join(repoRoot, "src/server/server.ts"), "utf8")
}

function routesSource(): string {
  return readFileSync(path.join(repoRoot, "src/server/routes.ts"), "utf8")
}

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

interface Connection {
  request: IncomingMessage
  response: FakeResponse
}

function connect(hub: StreamHub, snapshot = { hello: { ok: true }, snapshot: { turn: { running: false } } }): Connection {
  const request = new EventEmitter() as unknown as IncomingMessage
  const response = new FakeResponse()
  hub.open(request, response as unknown as ServerResponse, () => snapshot)
  return { request, response }
}

function close(request: IncomingMessage): void {
  ;(request as unknown as EventEmitter).emit("close")
}

function frames(text: string): string[] {
  return text
    .split("\n\n")
    .map((block) => block.trim())
    .filter((block) => block !== "")
}

test("the stream answers with the headers a proxy must not buffer", () => {
  const hub = new StreamHub(new EventBus())
  const { response } = connect(hub)
  assert.equal(response.status, 200)
  assert.match(String(response.headers["content-type"]), /^text\/event-stream/)
  assert.equal(response.headers["cache-control"], "no-cache")
  assert.equal(response.headers.connection, "keep-alive")
  assert.equal(response.headers["x-accel-buffering"], "no")
})

test("a fresh connection gets a retry hint, then hello and a snapshot before anything is published", () => {
  const bus = new EventBus()
  const hub = new StreamHub(bus)
  const { response } = connect(hub)
  const blocks = frames(response.text())
  assert.match(blocks[0] ?? "", /^retry: \d+$/)
  assert.match(blocks[1] ?? "", /^event: hello$/m)
  assert.match(blocks[1] ?? "", /"ok":true/)
  assert.match(blocks[2] ?? "", /^event: snapshot$/m)
  assert.match(blocks[2] ?? "", /"running":false/)
  assert.equal(bus.size(), 1, "the connection subscribed to the bus")
})

test("a published frame reaches the connection with its topic on the event line", () => {
  const bus = new EventBus()
  const hub = new StreamHub(bus)
  const { response } = connect(hub)
  response.chunks.length = 0
  bus.publish("turn.delta", { text: "半句" })
  const blocks = frames(response.text())
  assert.equal(blocks.length, 1)
  assert.match(blocks[0] ?? "", /^event: turn\.delta$/m)
  assert.match(blocks[0] ?? "", /数据|"text":"半句"/)
})

test("a closed connection leaves nothing behind on the bus", () => {
  const bus = new EventBus()
  const hub = new StreamHub(bus)
  const { request, response } = connect(hub)
  assert.equal(hub.size(), 1)
  close(request)
  assert.equal(hub.size(), 0)
  assert.equal(bus.size(), 0, "the bus listener was dropped, not just the connection")
  response.chunks.length = 0
  bus.publish("job.update", { id: "j1" })
  assert.equal(response.text(), "", "a detached connection is never written to")
})

test("the connection stays alive on a comment heartbeat", async () => {
  const hub = new StreamHub(new EventBus(), 10)
  const { request, response } = connect(hub)
  response.chunks.length = 0
  await new Promise((resolve) => setTimeout(resolve, 45))
  const beats = response.text().split("\n\n").filter((block) => block.trim().startsWith(":"))
  assert.ok(beats.length >= 1, `expected a heartbeat, got ${JSON.stringify(response.text())}`)
  close(request)
  const after = response.chunks.length
  await new Promise((resolve) => setTimeout(resolve, 45))
  assert.equal(response.chunks.length, after, "the heartbeat timer is cleared on close")
})

test("closing the hub ends every live connection so the http server can close", () => {
  const bus = new EventBus()
  const hub = new StreamHub(bus)
  const first = connect(hub)
  const second = connect(hub)
  assert.equal(hub.size(), 2)
  hub.closeAll()
  assert.equal(hub.size(), 0)
  assert.equal(bus.size(), 0)
  assert.equal(first.response.writableEnded, true)
  assert.equal(second.response.writableEnded, true)
  assert.throws(() => connect(hub), /closed/)
})

test("the route only serves GET and the server closes the hub on shutdown", () => {
  const routes = routesSource()
  const at = routes.indexOf(`url.pathname === SSE_PATH`)
  assert.ok(at > 0, "routes.ts serves the SSE path")
  const block = routes.slice(at, at + 400)
  assert.match(block, /method !== "GET"/, "a write method on the stream path is refused")
  assert.match(routes, /streams\.open\(request, response,/, "the route hands the response to the hub")
  assert.match(routes, /"text\/event-stream|EventBus|streams/, "the route never hand-rolls the stream headers")
  const server = serverSource()
  assert.match(server, /ctx\.streams\?\.closeAll\(\)/, "close() ends the live streams")
  assert.equal(SSE_PATH, "/api/stream")
  assert.equal(SSE_HEARTBEAT_MS, 25_000)
})

test("a frame is one event block with json data", () => {
  assert.equal(sseFrame("focus.update", { id: "f1" }), 'event: focus.update\ndata: {"id":"f1"}\n\n')
})

test("the hub reports how many connections are live", () => {
  const hub = new StreamHub(new EventBus(), 10)
  assert.deepEqual(hub.stats(), { active: 0 }, "an empty hub reports nobody")
  const { request } = connect(hub)
  assert.deepEqual(hub.stats(), { active: 1 })
  close(request)
  assert.deepEqual(hub.stats(), { active: 0 }, "a closed connection leaves the count empty again")
})

test("StreamHub rejects excess subscribers and throws before writing headers if snapshot fails", () => {
  const bus = new EventBus()
  const hub = new StreamHub(bus, 25_000, 1)
  const badReq = Object.assign(new EventEmitter(), { destroy() {} })
  const badRes = new FakeResponse()
  assert.throws(
    () =>
      hub.open(badReq as unknown as IncomingMessage, badRes as unknown as ServerResponse, () => {
        throw new Error("snapshot boom")
      }),
    /snapshot boom/,
  )
  assert.equal(badRes.status, 0, "snapshot failure happens before writeHead")
  assert.equal(hub.size(), 0)

  const live = connect(hub)
  assert.equal(hub.size(), 1)
  assert.throws(() => connect(hub), /too many active event streams/)
  live.response.emit("error", new Error("pipe broken"))
  assert.equal(hub.size(), 0, "response error releases connection and listener")
  assert.equal(bus.size(), 0)
})
