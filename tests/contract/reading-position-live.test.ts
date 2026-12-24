import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import type { IncomingMessage } from "node:http"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { SSE_PATH } from "../../src/server/event-bus.ts"
import { READING_POSITION_PATH } from "../../src/server/reading-position-routes.ts"
import { startServer } from "../../src/server/server.ts"
import type { RunningServer } from "../../src/server/server.ts"
import { rmTree } from "../support/scratch.ts"

const scratch: string[] = []

after(async () => {
  for (const dir of scratch.splice(0)) await rmTree(dir)
})

function idleLlm(): LlmClient {
  return {
    model: "fake-model",
    async complete(_request: LlmCompleteRequest): Promise<LlmResponse> {
      return {
        text: "(nothing to do)",
        toolCalls: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: "stop",
      }
    },
  }
}

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

async function boot(opts: { authToken?: string } = {}): Promise<RunningServer> {
  const root = await scratchDir("ctrl-readpos-live-root-")
  const workspace = await scratchDir("ctrl-readpos-live-work-")
  return await startServer({
    root,
    agent: "readposlive",
    workspace,
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    dream: false,
    closeTimeoutMs: 2_000,
    createLlm: () => idleLlm(),
    ...(opts.authToken === undefined ? {} : { authToken: opts.authToken }),
  })
}

function positionBody(scrollRatio: number, revision?: number): Record<string, unknown> {
  return {
    anchor: null,
    atBottom: false,
    scrollRatio,
    origin: { deviceId: "dev-live", tabId: "tab-live" },
    ...(revision === undefined ? {} : { revision }),
  }
}

async function putPosition(running: RunningServer, body: unknown, token?: string): Promise<any> {
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (token !== undefined) headers.authorization = `Bearer ${token}`
  const response = await fetch(`${running.url}${READING_POSITION_PATH}`, {
    method: "PUT",
    headers,
    body: JSON.stringify(body),
  })
  const json = await response.json()
  assert.equal(response.status, 200, JSON.stringify(json))
  return json
}

interface OpenStream {
  status: number
  text: () => string
  close: () => void
}

interface OpenStreamOptions {
  headers?: Record<string, string>
  query?: string
}

function openStream(running: RunningServer, opts: OpenStreamOptions = {}): Promise<OpenStream> {
  const suffix = opts.query === undefined ? "" : `?${opts.query}`
  const options = opts.headers === undefined ? { method: "GET" } : { method: "GET", headers: opts.headers }
  return new Promise((resolve, reject) => {
    const request = httpRequest(`${running.url}${SSE_PATH}${suffix}`, options, (response: IncomingMessage) => {
      let body = ""
      response.setEncoding("utf8")
      response.on("data", (chunk: string) => {
        body += chunk
      })
      resolve({
        status: response.statusCode ?? 0,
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

function blocksOf(text: string): string[] {
  return text
    .split("\n\n")
    .map((block) => block.trim())
    .filter((block) => block !== "")
}

function dataOfBlock(block: string): any {
  const line = block.split("\n").find((entry) => entry.startsWith("data: "))
  return line === undefined ? undefined : JSON.parse(line.slice("data: ".length))
}

function eventBlocks(text: string, event: string): string[] {
  return blocksOf(text).filter((block) => block.split("\n").includes(`event: ${event}`))
}

function sseData(text: string, event: string): any {
  const block = eventBlocks(text, event)[0]
  return block === undefined ? undefined : dataOfBlock(block)
}

function readingFrames(text: string): { lines: string[]; id: string | undefined; data: any }[] {
  return eventBlocks(text, "reading.position").map((block) => {
    const lines = block.split("\n")
    const idLine = lines.find((line) => line.startsWith("id: "))
    return { lines, id: idLine === undefined ? undefined : idLine.slice("id: ".length), data: dataOfBlock(block) }
  })
}

async function waitFor(read: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!read()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

test("live reading.position frames carry id before event and keep the envelope", async () => {
  const running = await boot()
  const stream = await openStream(running)
  try {
    await waitFor(() => sseData(stream.text(), "snapshot") !== undefined, "initial snapshot")
    assert.equal(sseData(stream.text(), "snapshot").readingPosition, null)
    const saved = await putPosition(running, positionBody(0.25, 0))
    assert.equal(saved.revision, 1)
    await waitFor(() => eventBlocks(stream.text(), "reading.position").length === 1, "reading frame")
    const block = eventBlocks(stream.text(), "reading.position")[0] ?? ""
    const lines = block.split("\n")
    assert.deepEqual(lines.slice(0, 2), ["id: 1", "event: reading.position"])
    assert.match(lines[2] ?? "", /^data: /)
    assert.equal(lines.length, 3)
    const frame = dataOfBlock(block)
    assert.equal(frame.topic, "reading.position")
    assert.equal(Number.isFinite(Date.parse(frame.at)), true)
    assert.deepEqual(frame.data, saved)
  } finally {
    stream.close()
    await running.close()
  }
})

test("unchanged writes do not rebroadcast while each changed save broadcasts once", async () => {
  const running = await boot()
  const stream = await openStream(running)
  try {
    await waitFor(() => sseData(stream.text(), "snapshot") !== undefined, "initial snapshot")
    const first = await putPosition(running, positionBody(0.25))
    assert.equal(first.revision, 1)
    await waitFor(() => readingFrames(stream.text()).length === 1, "first frame")
    const same = await putPosition(running, positionBody(0.25))
    assert.equal(same.revision, 1)
    assert.equal(same.updatedAt, first.updatedAt)
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(readingFrames(stream.text()).length, 1)
    const second = await putPosition(running, positionBody(0.5, 1))
    assert.equal(second.revision, 2)
    await waitFor(() => readingFrames(stream.text()).length === 2, "second frame")
    await new Promise((resolve) => setTimeout(resolve, 100))
    const frames = readingFrames(stream.text())
    assert.equal(frames.length, 2)
    assert.deepEqual(frames.map((frame) => frame.id), ["1", "2"])
    assert.deepEqual(frames.map((frame) => frame.data?.data?.revision), [1, 2])
  } finally {
    stream.close()
    await running.close()
  }
})

test("Last-Event-ID header and lastEventId query replay a newer snapshot position", async () => {
  const running = await boot()
  const streams: OpenStream[] = []
  try {
    const first = await putPosition(running, positionBody(0.1))
    const second = await putPosition(running, positionBody(0.2, 1))
    assert.equal(first.revision, 1)
    assert.equal(second.revision, 2)
    const viaHeader = await openStream(running, { headers: { "Last-Event-ID": "1" } })
    streams.push(viaHeader)
    await waitFor(() => readingFrames(viaHeader.text()).length >= 1, "header replay")
    const all = blocksOf(viaHeader.text())
    const snapshotIndex = all.findIndex((block) => block.includes("event: snapshot"))
    const replayIndex = all.findIndex((block) => block.includes("event: reading.position"))
    assert.ok(snapshotIndex >= 0 && replayIndex > snapshotIndex)
    const headerReplay = readingFrames(viaHeader.text())[0]
    assert.equal(headerReplay?.id, "2")
    assert.deepEqual(headerReplay?.data, { topic: "reading.position", at: second.updatedAt, data: second })
    assert.deepEqual(sseData(viaHeader.text(), "snapshot").readingPosition, second)
    const viaQuery = await openStream(running, { query: "lastEventId=1" })
    streams.push(viaQuery)
    await waitFor(() => readingFrames(viaQuery.text()).length >= 1, "query replay")
    const queryReplay = readingFrames(viaQuery.text())[0]
    assert.equal(queryReplay?.id, "2")
    assert.deepEqual(queryReplay?.data?.data, second)
    const current = await openStream(running, { headers: { "Last-Event-ID": "2" } })
    streams.push(current)
    await waitFor(() => sseData(current.text(), "snapshot") !== undefined, "current snapshot")
    const invalid = await openStream(running, { headers: { "Last-Event-ID": "bogus" } })
    streams.push(invalid)
    await waitFor(() => sseData(invalid.text(), "snapshot") !== undefined, "invalid snapshot")
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(readingFrames(current.text()).length, 0)
    assert.equal(readingFrames(invalid.text()).length, 0)
  } finally {
    for (const stream of streams) stream.close()
    await running.close()
  }
})

test("a stream replayed from Last-Event-ID still receives later live updates with ids", async () => {
  const running = await boot()
  const streams: OpenStream[] = []
  try {
    const first = await putPosition(running, positionBody(0.1))
    const stream = await openStream(running, { headers: { "Last-Event-ID": "0" } })
    streams.push(stream)
    await waitFor(() => readingFrames(stream.text()).length >= 1, "initial replay")
    assert.equal(readingFrames(stream.text())[0]?.id, "1")
    assert.deepEqual(readingFrames(stream.text())[0]?.data?.data, first)
    const second = await putPosition(running, positionBody(0.4, first.revision))
    assert.equal(second.revision, 2)
    await waitFor(() => readingFrames(stream.text()).length === 2, "live update after replay")
    const frames = readingFrames(stream.text())
    assert.deepEqual(frames.map((frame) => frame.id), ["1", "2"])
    assert.deepEqual(frames[1]?.data?.data, second)
    assert.equal(Number.isFinite(Date.parse(frames[1]?.data?.at)), true)
  } finally {
    for (const stream of streams) stream.close()
    await running.close()
  }
})

test("replay stays behind the existing stream authentication", async () => {
  const token = "reading-position-live-token"
  const running = await boot({ authToken: token })
  const streams: OpenStream[] = []
  try {
    const denied = await fetch(`${running.url}${SSE_PATH}?lastEventId=0`, {
      headers: { "Last-Event-ID": "0" },
    })
    assert.equal(denied.status, 401)
    await denied.text()
    const saved = await putPosition(running, positionBody(0.3), token)
    assert.equal(saved.revision, 1)
    const stream = await openStream(running, {
      headers: { Authorization: `Bearer ${token}`, "Last-Event-ID": "0" },
    })
    streams.push(stream)
    assert.equal(stream.status, 200)
    await waitFor(() => readingFrames(stream.text()).length >= 1, "authorized replay")
    assert.equal(readingFrames(stream.text())[0]?.id, "1")
    assert.deepEqual(readingFrames(stream.text())[0]?.data?.data, saved)
  } finally {
    for (const stream of streams) stream.close()
    await running.close()
  }
})
