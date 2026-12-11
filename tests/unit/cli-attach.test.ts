import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { test } from "node:test"
import { parseArgs, runCommand } from "../../src/cli/index.ts"
import { parseSseBlock, splitSse } from "../../src/cli/commands/attach.ts"
import { SSE_PATH, sseFrame } from "../../src/server/event-bus.ts"
import { API_ROOT } from "../../src/shared/protocol.ts"

const EVENTS_PATH = `${API_ROOT}/agent/events`

interface Recorded {
  method: string
  url: string
  path: string
}

interface SseServer {
  host: string
  port: number
  requests: Recorded[]
  connections: () => number
  write: (chunk: string) => void
  drop: () => void
  kill: () => void
  close: () => Promise<void>
}

interface SseOptions {
  events?: (url: URL) => unknown
  onConnect?: (count: number) => string[]
}

async function startSse(options: SseOptions = {}): Promise<SseServer> {
  const open = new Set<ServerResponse>()
  const requests: Recorded[] = []
  let connections = 0
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1")
    requests.push({ method: request.method ?? "GET", url: `${url.pathname}${url.search}`, path: url.pathname })
    response.on("error", () => open.delete(response))
    if (url.pathname === SSE_PATH) {
      connections += 1
      open.add(response)
      response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" })
      response.flushHeaders()
      for (const chunk of options.onConnect?.(connections) ?? []) response.write(chunk)
      return
    }
    const body = options.events?.(url) ?? { events: [], total: 0, since: 0, read: "full" }
    response.writeHead(200, { "content-type": "application/json; charset=utf-8" })
    response.end(JSON.stringify(body))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  const address = server.address() as AddressInfo
  return {
    host: "127.0.0.1",
    port: address.port,
    requests,
    connections: () => connections,
    write: (chunk: string) => {
      for (const response of [...open]) response.write(chunk)
    },
    drop: () => {
      for (const response of [...open]) response.end()
      open.clear()
    },
    kill: () => {
      for (const response of [...open]) response.destroy()
      open.clear()
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

interface Run {
  code: Promise<number>
  out: string[]
  err: string[]
  abort: () => void
}

function attach(argv: readonly string[], server: { host: string; port: number }, installSignals = false): Run {
  const out: string[] = []
  const err: string[] = []
  const abort = new AbortController()
  const flags = { ...parseArgs([...argv]), host: server.host, port: server.port }
  const io: { out: (line: string) => void; err: (line: string) => void; env: NodeJS.ProcessEnv; token: null; signal?: AbortSignal } = {
    out: (line: string) => out.push(line),
    err: (line: string) => err.push(line),
    env: {},
    token: null,
  }
  if (!installSignals) io.signal = abort.signal
  const code = runCommand(flags, io)
  return { code, out, err, abort: () => abort.abort() }
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

const HELLO = { ok: true, logId: "cli", heartbeatMs: 25_000, topics: ["events.append"] }

function helloFrames(): string[] {
  return [sseFrame("hello", HELLO), sseFrame("snapshot", { turn: { running: false }, jobs: [] })]
}

function conversational(seq: number, text: string): Record<string, unknown> {
  return { seq, ts: "2026-01-01T00:00:00.000Z", type: "user_message", data: { text } }
}

test("attach prints the conversation events the stream announces", async () => {
  const server = await startSse({
    onConnect: helloFrames,
    events: () => ({ events: [conversational(7, "hello from the stream")], total: 7, since: 7, read: "full" }),
  })
  try {
    const run = attach(["attach"], server)
    await waitFor(() => server.connections() === 1, "the stream")
    server.write(sseFrame("events.append", { topic: "events.append", at: "2026-01-01T00:00:00.000Z", data: { seq: 6 } }))
    await waitFor(() => run.out.length >= 2, "the new event")
    run.abort()
    assert.equal(await run.code, 0)
    assert.deepEqual(run.out, ["attached — agent cli, heartbeat 25s", "7 user: hello from the stream"])
    assert.deepEqual(run.err, [])
    assert.equal(server.requests.at(-1)?.url, `${EVENTS_PATH}?view=conversation&since=1`)
  } finally {
    await server.close()
  }
})

test("attach --tail pulls the recent events first and then asks for what is new", async () => {
  const server = await startSse({
    onConnect: helloFrames,
    events: (url) => {
      if (url.searchParams.get("tail") === "2") {
        return { events: [conversational(5, "first"), conversational(6, "second")], total: 6, since: 5, read: "full" }
      }
      return { events: [conversational(7, "third")], total: 7, since: 7, read: "full" }
    },
  })
  try {
    const run = attach(["attach", "--tail", "2"], server)
    await waitFor(() => run.out.length === 3, "the tail and the hello")
    assert.deepEqual(run.out, ["5 user: first", "6 user: second", "attached — agent cli, heartbeat 25s"])
    server.write(sseFrame("events.append", { topic: "events.append", at: "2026-01-01T00:00:00.000Z", data: { seq: 6 } }))
    await waitFor(() => run.out.length === 4, "the event after the tail")
    run.abort()
    assert.equal(await run.code, 0)
    assert.equal(server.requests[0]?.url, `${EVENTS_PATH}?view=conversation&tail=2`)
    assert.equal(server.requests.at(-1)?.url, `${EVENTS_PATH}?view=conversation&since=7`)
    assert.equal(run.out[3], "7 user: third")
  } finally {
    await server.close()
  }
})

test("attach --json writes one JSON object per line", async () => {
  const server = await startSse({
    onConnect: helloFrames,
    events: () => ({ events: [conversational(7, "hello from the stream")], total: 7, since: 7, read: "full" }),
  })
  try {
    const run = attach(["attach", "--json"], server)
    await waitFor(() => server.connections() === 1, "the stream")
    server.write(sseFrame("events.append", { topic: "events.append", at: "2026-01-01T00:00:00.000Z", data: { seq: 6 } }))
    await waitFor(() => run.out.length >= 3, "the frames")
    run.abort()
    assert.equal(await run.code, 0)
    const lines = run.out.map((line) => JSON.parse(line) as Record<string, unknown>)
    assert.deepEqual(lines[0], { kind: "frame", topic: "hello", payload: HELLO })
    assert.deepEqual(lines[1], {
      kind: "frame",
      topic: "events.append",
      payload: { topic: "events.append", at: "2026-01-01T00:00:00.000Z", data: { seq: 6 } },
    })
    assert.deepEqual(lines[2], { kind: "event", event: conversational(7, "hello from the stream") })
  } finally {
    await server.close()
  }
})

test("a dropped stream is reported, retried after the retry hint, and keeps printing", async () => {
  const server = await startSse({ onConnect: () => [`retry: 10\n\n`, ...helloFrames()] })
  try {
    const run = attach(["attach"], server)
    await waitFor(() => server.connections() === 1, "the first stream")
    server.drop()
    await waitFor(() => server.connections() === 2, "the reconnection")
    server.write(sseFrame("job.update", { topic: "job.update", at: "2026-01-01T00:00:00.000Z", data: { id: "j-1" } }))
    await waitFor(() => run.out.some((line) => line.startsWith("job.update: ")), "the job frame")
    run.abort()
    assert.equal(await run.code, 0)
    assert.match(run.err[0] ?? "", /the stream closed — reconnecting in 10ms/u)
    assert.ok(run.out.includes("attached — agent cli, heartbeat 25s"))
  } finally {
    await server.close()
  }
})

test("a stream that dies mid-frame reconnects with the retry hint it was given", async () => {
  const server = await startSse({ onConnect: () => [`retry: 10\n\n`, ...helloFrames()] })
  try {
    const run = attach(["attach"], server)
    await waitFor(() => server.connections() === 1, "the first stream")
    server.kill()
    await waitFor(() => server.connections() === 2, "the reconnection")
    server.write(sseFrame("job.update", { topic: "job.update", at: "2026-01-01T00:00:00.000Z", data: { id: "j-1" } }))
    await waitFor(() => run.out.some((line) => line.startsWith("job.update: ")), "the frame after the retry")
    run.abort()
    assert.equal(await run.code, 0)
    assert.match(run.err[0] ?? "", / — reconnecting in 10ms$/u)
  } finally {
    await server.close()
  }
})

test("the first connection is not retried: an unreachable server exits 1", async () => {
  const dead = await startSse()
  await dead.close()
  const run = attach(["attach"], dead)
  assert.equal(await run.code, 1)
  assert.equal(run.out.length, 0)
  assert.match(run.err[0] ?? "", /GET \/api\/stream failed/u)
})

test("ctrl-c ends attach with exit code 0 and leaves no signal handler behind", async () => {
  const server = await startSse({ onConnect: helloFrames })
  const listeners = process.listenerCount("SIGINT")
  try {
    const run = attach(["attach"], server, true)
    await waitFor(() => server.connections() === 1, "the stream")
    assert.equal(process.listenerCount("SIGINT"), listeners + 1)
    process.emit("SIGINT")
    assert.equal(await run.code, 0)
    assert.equal(process.listenerCount("SIGINT"), listeners)
    assert.deepEqual(run.err, [])
  } finally {
    await server.close()
  }
})

test("a frame split across two chunks is printed once", async () => {
  const server = await startSse({ onConnect: helloFrames })
  try {
    const run = attach(["attach"], server)
    await waitFor(() => server.connections() === 1, "the stream")
    const frame = sseFrame("job.update", { topic: "job.update", at: "2026-01-01T00:00:00.000Z", data: { id: "j-1" } })
    server.write(frame.slice(0, 12))
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.deepEqual(run.out, ["attached — agent cli, heartbeat 25s"])
    server.write(frame.slice(12))
    await waitFor(() => run.out.length === 2, "the reassembled frame")
    run.abort()
    assert.equal(await run.code, 0)
    assert.equal(run.out[1], 'job.update: {"id":"j-1"}')
  } finally {
    await server.close()
  }
})

test("the sse parser buffers a frame until its blank line arrives", () => {
  const split = splitSse('retry: 10\n\nevent: hello\ndata: {"ok"')
  assert.deepEqual(split.blocks, ["retry: 10"])
  assert.equal(split.rest, 'event: hello\ndata: {"ok"')
  assert.deepEqual(parseSseBlock(split.blocks[0] ?? ""), { retry: 10 })
  assert.deepEqual(parseSseBlock(`${split.rest}:true}\n\n`), { event: "hello", data: '{"ok":true}' })
})

test("comments and unknown fields are dropped, and data may span lines", () => {
  assert.equal(parseSseBlock(": heartbeat"), undefined)
  assert.equal(parseSseBlock(""), undefined)
  assert.deepEqual(parseSseBlock("event: x\ndata: {\ndata: }\nid: 4"), { event: "x", data: "{\n}" })
  assert.deepEqual(parseSseBlock("data: plain"), { data: "plain" })
  assert.deepEqual(splitSse("a\n\nb\n\nc").blocks, ["a", "b"])
  assert.equal(splitSse("a\n\nb\n\nc").rest, "c")
})
