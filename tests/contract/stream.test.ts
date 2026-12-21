import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import type { IncomingMessage } from "node:http"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { SSE_PATH } from "../../src/server/event-bus.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { rmTree } from "../support/scratch.ts"

function silentLlm(): LlmClient {
  return {
    model: "fake-model",
    async complete(_request: LlmCompleteRequest): Promise<LlmResponse> {
      return {
        text: "ok",
        toolCalls: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: "stop",
      }
    },
  }
}

const scratch: string[] = []

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

after(async () => {
  for (const dir of scratch) await rmTree(dir)
})

async function boot(): Promise<RunningServer> {
  const root = await scratchDir("ctrl-stream-root-")
  const workspace = await scratchDir("ctrl-stream-work-")
  return await startServer({
    root,
    agent: "stream",
    workspace,
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    dream: false,
    closeTimeoutMs: 2_000,
    createLlm: () => silentLlm(),
  })
}

interface Stream {
  status: number
  headers: Record<string, string | string[] | undefined>
  text: () => string
  close: () => void
}

function openStream(running: RunningServer): Promise<Stream> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(`${running.url}${SSE_PATH}`, { method: "GET" }, (response: IncomingMessage) => {
      let body = ""
      response.setEncoding("utf8")
      response.on("data", (chunk: string) => {
        body += chunk
      })
      resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        text: () => body,
        close: () => {
          request.destroy()
          response.destroy()
        },
      })
    })
    request.on("error", reject)
    request.end()
  })
}

async function waitFor(read: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!read()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

test("GET /api/stream answers an event stream with the handshake headers", async () => {
  const running = await boot()
  const stream = await openStream(running)
  try {
    assert.equal(stream.status, 200)
    assert.match(String(stream.headers["content-type"]), /^text\/event-stream/)
    assert.equal(stream.headers["cache-control"], "no-cache")
    assert.equal(stream.headers.connection, "keep-alive")
    assert.equal(stream.headers["x-accel-buffering"], "no")
    await waitFor(() => stream.text().includes("event: hello"), "the hello frame")
    await waitFor(() => stream.text().includes("event: snapshot"), "the snapshot frame")
    const text = stream.text()
    assert.match(text, /^retry: \d+$/m, "the client is told how fast to come back")
    assert.match(text, /"topics":\["turn\.delta"/, "the hello names the topics the server pushes")
    assert.match(text, /"turn":\{"running":false\}/, "the snapshot carries the turn state")
    assert.match(text, /"speed":0/, "the snapshot carries the current idle speed")
  } finally {
    stream.close()
    await running.close()
  }
})

test("a mutation on the running server arrives on the open stream", async () => {
  const running = await boot()
  const stream = await openStream(running)
  try {
    await waitFor(() => stream.text().includes("event: hello"), "the hello frame")
    const created = await fetch(`${running.url}/api/focus`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "stream the focus change", title: "stream the focus change" }),
    })
    assert.equal(created.status, 200)
    await waitFor(() => stream.text().includes("event: focus.update"), "the focus frame")
    assert.match(stream.text(), /"state":"(open|blocked|done|review)"/)
  } finally {
    stream.close()
    await running.close()
  }
})

test("the http server still closes with a stream open, dropping the connection", async () => {
  const running = await boot()
  const stream = await openStream(running)
  await waitFor(() => stream.text().includes("event: hello"), "the hello frame")
  const started = Date.now()
  await running.close()
  assert.ok(Date.now() - started < 10_000, "an open SSE connection never hangs close()")
  assert.equal(running.ctx.streams?.size(), 0, "close() closed every live stream")
  stream.close()
})

test("a write method on the stream path is refused, and the path is not a static file", async () => {
  const running = await boot()
  try {
    const reply = await fetch(`${running.url}${SSE_PATH}`, { method: "POST", body: "{}" })
    assert.notEqual(reply.status, 200, "a write never opens a stream")
    assert.notEqual(String(reply.headers.get("content-type")), "text/event-stream; charset=utf-8")
    await reply.text()
  } finally {
    await running.close()
  }
})
