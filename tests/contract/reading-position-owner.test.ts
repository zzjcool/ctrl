import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import type { IncomingMessage } from "node:http"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { makeUserMessage, openSession } from "../../src/engine/durable.ts"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { __resetAgentSessionCacheForTests } from "../../src/server/agent-routes.ts"
import { LOG_ID } from "../../src/server/agents.ts"
import { SSE_PATH } from "../../src/server/event-bus.ts"
import { READING_POSITION_PATH } from "../../src/server/reading-position-routes.ts"
import { startServer } from "../../src/server/server.ts"
import type { RunningServer } from "../../src/server/server.ts"
import { rmTree } from "../support/scratch.ts"

const scratch: string[] = []

after(async () => {
  __resetAgentSessionCacheForTests()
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

async function bootAt(root: string, workspace: string): Promise<RunningServer> {
  return await startServer({
    root,
    agent: "readposowner",
    workspace,
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    dream: false,
    closeTimeoutMs: 2_000,
    createLlm: () => idleLlm(),
  })
}

async function boot(): Promise<RunningServer> {
  const root = await scratchDir("ctrl-readpos-owner-root-")
  const workspace = await scratchDir("ctrl-readpos-owner-work-")
  return await bootAt(root, workspace)
}

interface Reply {
  status: number
  json: any
  text: string
}

async function call(
  running: RunningServer,
  method: string,
  requestPath: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Reply> {
  const init: { method: string; headers: Record<string, string>; body?: string } = {
    method,
    headers: { ...headers },
  }
  if (body !== undefined) {
    init.headers["content-type"] = "application/json"
    init.body = JSON.stringify(body)
  }
  const response = await fetch(`${running.url}${requestPath}`, init)
  const text = await response.text()
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: response.status, json, text }
}

function originOf(deviceId: string, tabId: string): { deviceId: string; tabId: string } {
  return { deviceId, tabId }
}

function block(seq: number, scrollRatio: number, origin = originOf("dev-owner", "tab-owner")): Record<string, unknown> {
  return { anchor: { seq, offsetRatio: 0.5 }, atBottom: false, scrollRatio, origin }
}

function seedEvents(running: RunningServer, count: number): void {
  const session = openSession(LOG_ID, { home: running.ctx.agentHome })
  try {
    for (let index = 0; index < count; index += 1) session.append(makeUserMessage(`seed ${index}`))
  } finally {
    session.close()
    __resetAgentSessionCacheForTests()
  }
}

function latestEventAt(running: RunningServer): string | null {
  const session = openSession(LOG_ID, { home: running.ctx.agentHome })
  try {
    const events = session.events()
    const last = events.at(-1)
    return last && typeof last.ts === "string" ? last.ts : null
  } finally {
    session.close()
    __resetAgentSessionCacheForTests()
  }
}

interface OpenStream {
  status: number
  text: () => string
  close: () => void
}

function openStream(running: RunningServer, headers: Record<string, string> = {}): Promise<OpenStream> {
  const options = Object.keys(headers).length === 0 ? { method: "GET" } : { method: "GET", headers }
  return new Promise((resolve, reject) => {
    const request = httpRequest(`${running.url}${SSE_PATH}`, options, (response: IncomingMessage) => {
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
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
}

function dataOfBlock(blockText: string): any {
  const line = blockText.split("\n").find((entry) => entry.startsWith("data: "))
  return line === undefined ? undefined : JSON.parse(line.slice("data: ".length))
}

function frames(text: string, event: string): { lines: string[]; id: string | undefined; data: any }[] {
  return blocksOf(text)
    .filter((entry) => entry.split("\n").includes(`event: ${event}`))
    .map((entry) => {
      const lines = entry.split("\n")
      const idLine = lines.find((line) => line.startsWith("id: "))
      return { lines, id: idLine === undefined ? undefined : idLine.slice("id: ".length), data: dataOfBlock(entry) }
    })
}

function sseData(text: string, event: string): any {
  return frames(text, event)[0]?.data
}

async function waitFor(read: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!read()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

test("POST actions return saved, ownership and denied outcomes with precise shapes", async () => {
  const running = await boot()
  try {
    seedEvents(running, 3)
    const origin = originOf("dev-post", "tab-post")
    const claimed = await call(running, "POST", READING_POSITION_PATH, { action: "claim", ownerId: "owner-a", ...block(1, 0.2, origin) })
    assert.equal(claimed.status, 200, claimed.text)
    assert.equal(claimed.json.revision, 1)
    assert.equal(claimed.json.ownerId, "owner-a")
    assert.equal(claimed.json.ownerEpoch, 1)
    assert.equal(claimed.json.ownerActive, true)
    assert.equal(typeof claimed.json.ownerSince, "string")
    assert.equal(typeof claimed.json.ownerLeaseExpiresAt, "string")
    const denied = await call(running, "POST", READING_POSITION_PATH, { action: "acquire", ownerId: "owner-b" })
    assert.equal(denied.status, 200, denied.text)
    assert.equal(denied.json.reason, "owner-active")
    assert.equal(denied.json.ownerId, "owner-a")
    const steal = await call(running, "POST", READING_POSITION_PATH, { action: "claim", ownerId: "owner-b", ...block(1, 0.2, origin) })
    assert.equal(steal.status, 200, steal.text)
    assert.equal(steal.json.revision, 1)
    assert.equal(steal.json.updatedAt, claimed.json.updatedAt)
    assert.equal(steal.json.ownerId, "owner-b")
    assert.equal(steal.json.ownerEpoch, 2)
    const stale = await call(running, "PUT", READING_POSITION_PATH, {
      ownerId: "owner-a",
      ownerEpoch: 1,
      revision: 1,
      ...block(2, 0.3, origin),
    })
    assert.equal(stale.status, 409, stale.text)
    assert.equal(stale.json.error, "stale owner")
    assert.equal(stale.json.reason, "stale-owner")
    assert.equal(stale.json.position.ownerId, "owner-b")
    const renewed = await call(running, "POST", READING_POSITION_PATH, {
      action: "renew",
      ownerId: "owner-b",
      ownerEpoch: 2,
      revision: 1,
      ...block(1, 0.2, origin),
    })
    assert.equal(renewed.status, 200, renewed.text)
    assert.equal(renewed.json.revision, 1)
    assert.equal(renewed.json.updatedAt, steal.json.updatedAt)
    assert.ok(Date.parse(renewed.json.ownerLeaseExpiresAt) >= Date.parse(steal.json.ownerLeaseExpiresAt))
    const released = await call(running, "POST", READING_POSITION_PATH, {
      action: "release",
      ownerId: "owner-b",
      ownerEpoch: 2,
    })
    assert.equal(released.status, 200, released.text)
    assert.equal(released.json.ownerId, "")
    assert.equal(released.json.ownerEpoch, 2)
    assert.equal(released.json.ownerSince, null)
    assert.equal(released.json.ownerActive, false)
    assert.equal(released.json.revision, 1)
  } finally {
    await running.close()
  }
})

test("POST validates action payloads and accepts PUT action dispatch without write throttling", async () => {
  const running = await boot()
  try {
    seedEvents(running, 3)
    const missing = await call(running, "POST", READING_POSITION_PATH, { ownerId: "owner-a" })
    assert.equal(missing.status, 400)
    const unknown = await call(running, "POST", READING_POSITION_PATH, { action: "steal", ownerId: "owner-a" })
    assert.equal(unknown.status, 400)
    const partial = await call(running, "POST", READING_POSITION_PATH, {
      action: "claim",
      ownerId: "owner-a",
      anchor: null,
    })
    assert.equal(partial.status, 400)
    const longOwner = await call(running, "POST", READING_POSITION_PATH, {
      action: "claim",
      ownerId: "x".repeat(161),
    })
    assert.equal(longOwner.status, 400)
    const beyond = await call(running, "POST", READING_POSITION_PATH, {
      action: "claim",
      ownerId: "owner-a",
      ...block(99, 0.2),
    })
    assert.equal(beyond.status, 400)
    const viaPut = await call(running, "PUT", READING_POSITION_PATH, {
      action: "claim",
      ownerId: "owner-a",
      ...block(1, 0.01),
    })
    assert.equal(viaPut.status, 200, viaPut.text)
    assert.equal(viaPut.json.ownerId, "owner-a")
    for (let index = 2; index <= 10; index += 1) {
      const renewed = await call(running, "POST", READING_POSITION_PATH, {
        action: "renew",
        ownerId: "owner-a",
        ownerEpoch: 1,
        ...block(1, index / 10),
      })
      assert.equal(renewed.status, 200, renewed.text)
      assert.equal(renewed.json.revision, index)
    }
    const forbidden = await call(running, "POST", READING_POSITION_PATH, {
      action: "renew",
      ownerId: "owner-a",
      ownerEpoch: 1,
      ...block(1, 0.5),
    })
    assert.equal(forbidden.status, 200, forbidden.text)
    assert.equal(forbidden.json.revision, 11)
  } finally {
    await running.close()
  }
})

test("two concurrent HTTP claims stay ordered with a single final owner", async () => {
  const running = await boot()
  try {
    seedEvents(running, 3)
    const [first, second] = await Promise.all([
      call(running, "POST", READING_POSITION_PATH, {
        action: "claim",
        ownerId: "owner-a",
        ...block(1, 0.2),
      }),
      call(running, "POST", READING_POSITION_PATH, {
        action: "claim",
        ownerId: "owner-b",
        ...block(2, 0.3),
      }),
    ])
    assert.equal(first.status, 200, first.text)
    assert.equal(second.status, 200, second.text)
    const ordered = [first.json, second.json].sort((left, right) => left.revision - right.revision)
    assert.equal(ordered[0].revision, 1)
    assert.equal(ordered[1].revision, 2)
    assert.equal(ordered[1].ownerEpoch, 2)
    const fetched = await call(running, "GET", READING_POSITION_PATH)
    assert.equal(fetched.status, 200)
    assert.equal(fetched.json.revision, 2)
    assert.equal(fetched.json.ownerEpoch, 2)
    assert.equal(fetched.json.ownerId, ordered[1].ownerId)
    assert.deepEqual(fetched.json.anchor, ordered[1].anchor)
    assert.equal(fetched.json.ownerId === "owner-a" || fetched.json.ownerId === "owner-b", true)
    const late = await call(running, "POST", READING_POSITION_PATH, {
      action: "acquire",
      ownerId: fetched.json.ownerId === "owner-a" ? "owner-b" : "owner-a",
    })
    assert.equal(late.status, 200)
    assert.equal(late.json.reason, "owner-active")
    assert.equal(late.json.ownerId, fetched.json.ownerId)
  } finally {
    await running.close()
  }
})

test("a server restart on the same root restores owner, epoch, lease and position", async () => {
  const root = await scratchDir("ctrl-readpos-restart-root-")
  const workspace = await scratchDir("ctrl-readpos-restart-work-")
  let running = await bootAt(root, workspace)
  let claimed: Reply | undefined
  try {
    seedEvents(running, 2)
    const latestAt = latestEventAt(running)
    claimed = await call(running, "POST", READING_POSITION_PATH, {
      action: "claim",
      ownerId: "owner-restart",
      ...block(1, 0.4),
      seenThroughSeq: 1,
    })
    assert.equal(claimed.status, 200, claimed.text)
    assert.equal(claimed.json.ownerEpoch, 1)
    assert.equal(claimed.json.seenThroughSeq, 1)
    await running.close()
    running = await bootAt(root, workspace)
    const fetched = await call(running, "GET", READING_POSITION_PATH)
    assert.equal(fetched.status, 200)
    assert.deepEqual(fetched.json, { ...claimed.json, latestSeq: 2, latestAt })
    assert.equal(fetched.json.seenThroughSeq, 1)
    assert.equal(fetched.json.latestSeq, 2)
    const written = await call(running, "PUT", READING_POSITION_PATH, {
      ownerId: fetched.json.ownerId,
      ownerEpoch: fetched.json.ownerEpoch,
      revision: fetched.json.revision,
      ...block(2, 0.6),
    })
    assert.equal(written.status, 200, written.text)
    assert.equal(written.json.revision, 2)
    assert.equal(written.json.seenThroughSeq, 2)
    assert.equal(written.json.ownerId, "owner-restart")
    assert.equal(written.json.ownerEpoch, 1)
  } finally {
    await running.close()
  }
})

test("SSE reading.owner frames have no id and stale epochs never overwrite live position", async () => {
  const running = await boot()
  const stream = await openStream(running)
  try {
    seedEvents(running, 3)
    await waitFor(() => sseData(stream.text(), "snapshot") !== undefined, "initial snapshot")
    const origin = originOf("dev-sse-owner", "tab-sse-owner")
    const claimed = await call(running, "POST", READING_POSITION_PATH, { action: "claim", ownerId: "owner-a", ...block(1, 0.2, origin) })
    assert.equal(claimed.status, 200, claimed.text)
    await waitFor(() => frames(stream.text(), "reading.position").length === 1, "position frame")
    const positionFrame = frames(stream.text(), "reading.position")[0]
    assert.equal(positionFrame?.id, "1")
    assert.equal(positionFrame?.data.data.ownerId, "owner-a")
    assert.equal(positionFrame?.data.data.ownerEpoch, 1)
    assert.equal(positionFrame?.data.data.ownerLeaseExpiresAt, claimed.json.ownerLeaseExpiresAt)
    const steal = await call(running, "POST", READING_POSITION_PATH, { action: "claim", ownerId: "owner-b", ...block(1, 0.2, origin) })
    assert.equal(steal.status, 200, steal.text)
    await waitFor(() => frames(stream.text(), "reading.owner").length === 1, "owner frame")
    const ownerFrame = frames(stream.text(), "reading.owner")[0]
    assert.equal(ownerFrame?.id, undefined)
    assert.equal(ownerFrame?.lines[0], "event: reading.owner")
    assert.equal(ownerFrame?.lines.some((line) => line.startsWith("id: ")), false)
    assert.equal(ownerFrame?.data.topic, "reading.owner")
    assert.equal(ownerFrame?.data.data.ownerId, "owner-b")
    assert.equal(ownerFrame?.data.data.ownerEpoch, 2)
    assert.equal(ownerFrame?.data.data.revision, 1)
    const stale = await call(running, "PUT", READING_POSITION_PATH, {
      ownerId: "owner-a",
      ownerEpoch: 1,
      ...block(2, 0.4, origin),
    })
    assert.equal(stale.status, 409, stale.text)
    assert.equal(stale.json.reason, "stale-owner")
    const saved = await call(running, "PUT", READING_POSITION_PATH, {
      ownerId: "owner-b",
      ownerEpoch: 2,
      revision: 1,
      ...block(2, 0.4, origin),
    })
    assert.equal(saved.status, 200, saved.text)
    assert.equal(saved.json.revision, 2)
    await waitFor(() => frames(stream.text(), "reading.position").length === 2, "second position frame")
    const nextFrame = frames(stream.text(), "reading.position")[1]
    assert.equal(nextFrame?.id, "2")
    assert.equal(nextFrame?.data.data.ownerId, "owner-b")
    assert.equal(nextFrame?.data.data.ownerEpoch, 2)
    assert.equal(nextFrame?.data.data.ownerLeaseExpiresAt, saved.json.ownerLeaseExpiresAt)
    const renew = await call(running, "POST", READING_POSITION_PATH, {
      action: "renew",
      ownerId: "owner-b",
      ownerEpoch: 2,
      ...block(2, 0.4, origin),
    })
    assert.equal(renew.status, 200, renew.text)
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(frames(stream.text(), "reading.position").length, 2)
    assert.equal(frames(stream.text(), "reading.owner").length, 1)
    const released = await call(running, "POST", READING_POSITION_PATH, {
      action: "release",
      ownerId: "owner-b",
      ownerEpoch: 2,
    })
    assert.equal(released.status, 200, released.text)
    await waitFor(() => frames(stream.text(), "reading.owner").length === 2, "release frame")
    const releaseFrame = frames(stream.text(), "reading.owner")[1]
    assert.equal(releaseFrame?.id, undefined)
    assert.equal(releaseFrame?.data.data.ownerId, "")
    assert.equal(releaseFrame?.data.data.ownerEpoch, 2)
    assert.equal(releaseFrame?.data.data.revision, 2)
  } finally {
    stream.close()
    await running.close()
  }
})

test("Last-Event-ID replay returns the latest position together with its owner", async () => {
  const running = await boot()
  let stream: OpenStream | undefined
  try {
    seedEvents(running, 3)
    await call(running, "POST", READING_POSITION_PATH, {
      action: "claim",
      ownerId: "owner-a",
      ...block(1, 0.2),
    })
    await call(running, "POST", READING_POSITION_PATH, {
      action: "claim",
      ownerId: "owner-b",
      ...block(1, 0.2),
    })
    const saved = await call(running, "PUT", READING_POSITION_PATH, {
      ownerId: "owner-b",
      ownerEpoch: 2,
      revision: 1,
      ...block(2, 0.5),
    })
    assert.equal(saved.status, 200, saved.text)
    stream = await openStream(running, { "Last-Event-ID": "1" })
    await waitFor(() => frames(stream?.text() ?? "", "reading.position").length >= 1, "replayed position")
    const text = stream.text()
    const snapshot = sseData(text, "snapshot")
    assert.equal(snapshot.readingPosition.revision, 2)
    assert.equal(snapshot.readingPosition.ownerId, "owner-b")
    assert.equal(snapshot.readingPosition.ownerEpoch, 2)
    const replay = frames(text, "reading.position")[0]
    assert.equal(replay?.id, "2")
    assert.equal(replay?.data.topic, "reading.position")
    assert.equal(replay?.data.at, saved.json.updatedAt)
    assert.deepEqual(replay?.data.data, saved.json)
    assert.deepEqual(snapshot.readingPosition, saved.json)
    assert.equal(frames(text, "reading.owner").length, 0)
  } finally {
    stream?.close()
    await running.close()
  }
})
