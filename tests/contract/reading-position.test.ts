import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import type { IncomingMessage } from "node:http"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { makeUserMessage, openSession } from "../../src/engine/durable.ts"
import type { LlmClient, LlmCompleteRequest, LlmResponse, SessionEvent } from "../../src/engine/durable.ts"
import { __resetAgentSessionCacheForTests } from "../../src/server/agent-routes.ts"
import { LOG_ID } from "../../src/server/agents.ts"
import { SSE_PATH } from "../../src/server/event-bus.ts"
import { READING_POSITION_PATH } from "../../src/server/reading-position-routes.ts"
import { migrateReadingPositionSeenAnchor } from "../../src/memory/store-read-position.ts"
import { startServer } from "../../src/server/server.ts"
import type { RunningServer } from "../../src/server/server.ts"
import { versionedPath } from "../../src/shared/protocol.ts"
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

async function boot(opts: { authToken?: string } = {}): Promise<RunningServer> {
  const root = await scratchDir("ctrl-readpos-root-")
  const workspace = await scratchDir("ctrl-readpos-work-")
  return await startServer({
    root,
    agent: "readpos",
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

interface Reply {
  status: number
  headers: Record<string, string | string[] | undefined>
  text: string
  json: any
}

function send(
  port: number,
  method: string,
  requestPath: string,
  opts: { body?: string | Buffer; headers?: Record<string, string> } = {},
): Promise<Reply> {
  const { body, headers = {} } = opts
  const declared: Record<string, string> = { ...headers }
  if (body !== undefined && declared["content-length"] === undefined) {
    declared["content-length"] = String(typeof body === "string" ? Buffer.byteLength(body) : body.byteLength)
  }
  return new Promise<Reply>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path: requestPath, headers: declared }, (response) => {
      const chunks: Buffer[] = []
      response.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8")
        let json: unknown
        try {
          json = JSON.parse(text)
        } catch {
          json = undefined
        }
        resolve({ status: response.statusCode ?? 0, headers: response.headers, text, json })
      })
    })
    req.on("error", reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

function call(
  running: RunningServer,
  method: string,
  requestPath: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Reply> {
  if (body === undefined) return send(running.port, method, requestPath, { headers })
  return send(running.port, method, requestPath, {
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", ...headers },
  })
}

function seedEvents(running: RunningServer, count: number): number[] {
  const session = openSession(LOG_ID, { home: running.ctx.agentHome })
  try {
    const seqs: number[] = []
    for (let index = 0; index < count; index += 1) {
      seqs.push(session.append(makeUserMessage(`seed ${index}`)).seq)
    }
    return seqs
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

function originOf(deviceId: string, tabId: string): { deviceId: string; tabId: string } {
  return { deviceId, tabId }
}

interface OpenStream {
  status: number
  headers: Record<string, string | string[] | undefined>
  text: () => string
  close: () => void
}

function openStream(running: RunningServer): Promise<OpenStream> {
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

function sseData(text: string, event: string): any {
  const marker = `event: ${event}\ndata: `
  const start = text.indexOf(marker)
  if (start === -1) return undefined
  const lineEnd = text.indexOf("\n", start + marker.length)
  if (lineEnd === -1) return undefined
  return JSON.parse(text.slice(start + marker.length, lineEnd))
}

async function waitFor(read: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!read()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

test("a gated server requires credentials and accepts a bearer token", async () => {
  const token = "reading-position-token"
  const running = await boot({ authToken: token })
  try {
    const origin = originOf("gated-dev", "gated-tab")
    const body = { anchor: { seq: 0, offsetRatio: 0.5 }, atBottom: false, scrollRatio: 0.25, origin }
    assert.equal((await call(running, "GET", READING_POSITION_PATH)).status, 401)
    assert.equal((await call(running, "PUT", READING_POSITION_PATH, body)).status, 401)
    const auth = { authorization: `Bearer ${token}` }
    const latestAt = latestEventAt(running)
    const initial = await call(running, "GET", READING_POSITION_PATH, undefined, auth)
    assert.equal(initial.status, 200, initial.text)
    assert.equal(initial.json.sessionId, LOG_ID)
    assert.equal(initial.json.revision, 0)
    assert.equal(initial.json.seenThroughSeq, null)
    assert.equal(initial.json.latestSeq, 0)
    const saved = await call(running, "PUT", versionedPath("/agent/reading-position"), body, auth)
    assert.equal(saved.status, 200, saved.text)
    assert.equal(saved.json.revision, 1)
    assert.equal(saved.json.seenThroughSeq, 0)
    assert.deepEqual(saved.json.origin, origin)
    const fetched = await call(running, "GET", versionedPath("/agent/reading-position"), undefined, auth)
    assert.equal(fetched.status, 200)
    assert.deepEqual(fetched.json, { ...saved.json, latestSeq: 0, latestAt })
  } finally {
    await running.close()
  }
})

test("GET returns the empty default and PUT saves the first revision with an ISO timestamp", async () => {
  const running = await boot()
  try {
    seedEvents(running, 2)
    const latestAt = latestEventAt(running)
    const initial = await call(running, "GET", READING_POSITION_PATH)
    assert.equal(initial.status, 200)
    assert.deepEqual(initial.json, {
      sessionId: LOG_ID,
      revision: 0,
      anchor: null,
      atBottom: true,
      scrollRatio: null,
      updatedAt: null,
      origin: { deviceId: "", tabId: "" },
      ownerId: "",
      ownerEpoch: 0,
      ownerSince: null,
      ownerHeartbeatAt: null,
      ownerLeaseExpiresAt: null,
      ownerActive: false,
      seenThroughSeq: null,
      latestSeq: 2,
      latestAt,
    })
    const origin = originOf("dev-life", "tab-life")
    const body = { anchor: { seq: 1, offsetRatio: 0.5 }, atBottom: false, scrollRatio: 0.25, origin, revision: 0 }
    const first = await call(running, "PUT", READING_POSITION_PATH, body)
    assert.equal(first.status, 200, first.text)
    assert.equal(first.json.revision, 1)
    assert.equal(first.json.sessionId, LOG_ID)
    assert.deepEqual(first.json.anchor, body.anchor)
    assert.equal(first.json.atBottom, false)
    assert.equal(first.json.scrollRatio, 0.25)
    assert.equal(first.json.seenThroughSeq, 1)
    assert.deepEqual(first.json.origin, origin)
    assert.equal(typeof first.json.updatedAt, "string")
    assert.equal(Number.isFinite(Date.parse(first.json.updatedAt)), true)
    const fetched = await call(running, "GET", READING_POSITION_PATH)
    assert.deepEqual(fetched.json, { ...first.json, latestSeq: 2, latestAt })
    const same = await call(running, "PUT", READING_POSITION_PATH, {
      ...body,
      revision: 1,
      origin: originOf("other-dev", "other-tab"),
    })
    assert.equal(same.status, 200)
    assert.equal(same.json.revision, 1)
    assert.equal(same.json.updatedAt, first.json.updatedAt)
    assert.deepEqual(same.json.origin, origin)
  } finally {
    await running.close()
  }
})

test("stale revisions conflict while matching and missing revisions advance or stay unchanged", async () => {
  const running = await boot()
  try {
    seedEvents(running, 2)
    const origin = originOf("dev-flow", "tab-flow")
    const base = { anchor: { seq: 1, offsetRatio: 0.5 }, atBottom: false, scrollRatio: 0.25 }
    const first = await call(running, "PUT", READING_POSITION_PATH, { ...base, origin, revision: 0 })
    assert.equal(first.status, 200, first.text)
    assert.equal(first.json.revision, 1)
    const stale = await call(running, "PUT", READING_POSITION_PATH, {
      ...base,
      anchor: { seq: 2, offsetRatio: 0.75 },
      origin: originOf("dev-flow", "tab-stale"),
      revision: 0,
    })
    assert.equal(stale.status, 409, stale.text)
    assert.equal(stale.json.error, "revision conflict")
    assert.equal(stale.json.position.revision, 1)
    assert.deepEqual(stale.json.position.origin, origin)
    assert.deepEqual(stale.json.position.anchor, base.anchor)
    const second = await call(running, "PUT", READING_POSITION_PATH, {
      ...base,
      anchor: { seq: 2, offsetRatio: 0.75 },
      origin: originOf("dev-flow", "tab-flow-2"),
      revision: 1,
    })
    assert.equal(second.status, 200, second.text)
    assert.equal(second.json.revision, 2)
    const lww = await call(running, "PUT", READING_POSITION_PATH, {
      ...base,
      anchor: { seq: 2, offsetRatio: 0.9 },
      origin: originOf("dev-flow", "tab-flow-3"),
    })
    assert.equal(lww.status, 200, lww.text)
    assert.equal(lww.json.revision, 3)
    const repeated = await call(running, "PUT", READING_POSITION_PATH, {
      ...base,
      anchor: { seq: 2, offsetRatio: 0.9 },
      origin: originOf("dev-flow", "tab-flow-4"),
    })
    assert.equal(repeated.status, 200, repeated.text)
    assert.equal(repeated.json.revision, 3)
    assert.equal(repeated.json.updatedAt, lww.json.updatedAt)
  } finally {
    await running.close()
  }
})

test("PUT rejects malformed anchors, booleans, ratios, revisions and out-of-range seqs", async () => {
  const running = await boot()
  try {
    seedEvents(running, 5)
    const valid = {
      anchor: { seq: 2, offsetRatio: 0.5 },
      atBottom: false,
      scrollRatio: 0.25,
      origin: originOf("dev-val", "tab-val"),
    }
    const check = async (body: unknown, label: string): Promise<void> => {
      const reply = await call(running, "PUT", READING_POSITION_PATH, body)
      assert.equal(reply.status, 400, `${label}: ${reply.text}`)
    }
    await check({ atBottom: false, scrollRatio: 0.25, origin: valid.origin }, "missing anchor")
    await check({ ...valid, anchor: { seq: "1", offsetRatio: 0.5 } }, "string seq")
    await check({ ...valid, anchor: { seq: 1.5, offsetRatio: 0.5 } }, "float seq")
    await check({ ...valid, anchor: { seq: -1, offsetRatio: 0.5 } }, "negative seq")
    await check({ ...valid, anchor: { seq: 6, offsetRatio: 0.5 } }, "seq past lastSeq")
    await check({ ...valid, anchor: { seq: 1, offsetRatio: 1.2 } }, "offset too high")
    await check({ ...valid, anchor: { seq: 1, offsetRatio: -0.1 } }, "offset negative")
    await check({ ...valid, anchor: { seq: 1, offsetRatio: "0.5" } }, "string offset")
    await check({ ...valid, scrollRatio: 1.1 }, "scroll too high")
    await check({ ...valid, scrollRatio: -0.2 }, "scroll negative")
    await check({ ...valid, scrollRatio: "0.5" }, "string scroll")
    await check({ ...valid, atBottom: "false" }, "string atBottom")
    await check({ ...valid, atBottom: 1 }, "number atBottom")
    await check({ ...valid, revision: 1.5 }, "float revision")
    await check({ ...valid, revision: -1 }, "negative revision")
    await check({ ...valid, revision: "1" }, "string revision")
    await check({ ...valid, revision: null }, "null revision")
    await check({ ...valid, seenThroughSeq: -1 }, "negative seenThroughSeq")
    await check({ ...valid, seenThroughSeq: 1.5 }, "float seenThroughSeq")
    await check({ ...valid, seenThroughSeq: "2" }, "string seenThroughSeq")
    await check({ ...valid, seenThroughSeq: true }, "boolean seenThroughSeq")
    await check({ ...valid, seenThroughSeq: 6 }, "seenThroughSeq past lastSeq")
    const unchanged = await call(running, "GET", READING_POSITION_PATH)
    assert.equal(unchanged.json.revision, 0)
  } finally {
    await running.close()
  }
})

test("PUT rejects missing or malformed origin identities", async () => {
  const running = await boot()
  try {
    const base = { anchor: { seq: 0, offsetRatio: 0.5 }, atBottom: false, scrollRatio: 0.25 }
    const check = async (body: unknown, label: string): Promise<void> => {
      const reply = await call(running, "PUT", READING_POSITION_PATH, body)
      assert.equal(reply.status, 400, `${label}: ${reply.text}`)
    }
    await check(base, "missing origin")
    await check({ ...base, origin: null }, "null origin")
    await check({ ...base, origin: [] }, "array origin")
    await check({ ...base, origin: { tabId: "t" } }, "missing deviceId")
    await check({ ...base, origin: { deviceId: "d" } }, "missing tabId")
    await check({ ...base, origin: { deviceId: "", tabId: "t" } }, "empty deviceId")
    await check({ ...base, origin: { deviceId: "   ", tabId: "t" } }, "blank deviceId")
    await check({ ...base, origin: { deviceId: "d", tabId: "" } }, "empty tabId")
    await check({ ...base, origin: { deviceId: "x".repeat(65), tabId: "t" } }, "long deviceId")
    await check({ ...base, origin: { deviceId: "d", tabId: "x".repeat(65) } }, "long tabId")
    const ok = await call(running, "PUT", READING_POSITION_PATH, {
      ...base,
      origin: { deviceId: "x".repeat(64), tabId: "t" },
    })
    assert.equal(ok.status, 200, ok.text)
    assert.equal(ok.json.origin.deviceId.length, 64)
  } finally {
    await running.close()
  }
})

test("PUT accepts a null anchor and refuses non-json, cross-origin and malformed bodies", async () => {
  const running = await boot()
  try {
    const origin = originOf("dev-raw", "tab-raw")
    const saved = await call(running, "PUT", READING_POSITION_PATH, {
      anchor: null,
      atBottom: true,
      scrollRatio: null,
      origin,
    })
    assert.equal(saved.status, 200, saved.text)
    assert.equal(saved.json.anchor, null)
    assert.equal(saved.json.scrollRatio, null)
    assert.equal(saved.json.atBottom, true)
    const payload = JSON.stringify({ anchor: null, atBottom: true, scrollRatio: 0, origin })
    const plain = await send(running.port, "PUT", READING_POSITION_PATH, {
      body: payload,
      headers: { "content-type": "text/plain" },
    })
    assert.equal(plain.status, 415)
    const evil = await send(running.port, "PUT", READING_POSITION_PATH, {
      body: payload,
      headers: { "content-type": "application/json", origin: "https://evil.example" },
    })
    assert.equal(evil.status, 403)
    for (const body of ["{", "[]"]) {
      const broken = await send(running.port, "PUT", READING_POSITION_PATH, {
        body,
        headers: { "content-type": "application/json" },
      })
      assert.equal(broken.status, 400)
    }
    const empty = await send(running.port, "PUT", READING_POSITION_PATH, {
      headers: { "content-type": "application/json" },
    })
    assert.equal(empty.status, 400)
  } finally {
    await running.close()
  }
})

test("changed writes are rate limited per origin while unchanged writes still answer", async () => {
  const running = await boot()
  try {
    const origin = originOf("dev-rate", "tab-rate")
    let last: Reply | undefined
    for (let index = 1; index <= 8; index += 1) {
      const reply = await call(running, "PUT", READING_POSITION_PATH, {
        anchor: { seq: 0, offsetRatio: index / 10 },
        atBottom: false,
        scrollRatio: 0.5,
        origin,
      })
      assert.equal(reply.status, 200, reply.text)
      assert.equal(reply.json.revision, index)
      last = reply
    }
    const limited = await call(running, "PUT", READING_POSITION_PATH, {
      anchor: { seq: 0, offsetRatio: 0.95 },
      atBottom: false,
      scrollRatio: 0.5,
      origin,
    })
    assert.equal(limited.status, 429, limited.text)
    assert.equal(limited.json.error, "reading position updates are too frequent")
    assert.equal(typeof limited.json.retryAfterMs, "number")
    assert.ok(last !== undefined)
    const same = await call(running, "PUT", READING_POSITION_PATH, {
      anchor: { seq: 0, offsetRatio: 0.8 },
      atBottom: false,
      scrollRatio: 0.5,
      origin,
    })
    assert.equal(same.status, 200, same.text)
    assert.equal(same.json.revision, 8)
    assert.equal(same.json.updatedAt, last.json.updatedAt)
    const fetched = await call(running, "GET", READING_POSITION_PATH)
    assert.equal(fetched.json.revision, 8)
    assert.equal(fetched.json.anchor.offsetRatio, 0.8)
    assert.equal(limited.json.position, undefined)
  } finally {
    await running.close()
  }
})

test("a saved reading position publishes on the stream and appears in later snapshots", async () => {
  const running = await boot()
  const stream = await openStream(running)
  try {
    await waitFor(() => sseData(stream.text(), "snapshot") !== undefined, "initial snapshot")
    assert.equal(sseData(stream.text(), "snapshot").readingPosition, null)
    const origin = originOf("dev-sse", "tab-sse")
    const reply = await call(running, "PUT", READING_POSITION_PATH, {
      anchor: { seq: 0, offsetRatio: 0.25 },
      atBottom: false,
      scrollRatio: 0.5,
      origin,
      revision: 0,
    })
    assert.equal(reply.status, 200, reply.text)
    await waitFor(() => sseData(stream.text(), "reading.position") !== undefined, "reading.position frame")
    const frame = sseData(stream.text(), "reading.position")
    assert.equal(frame.topic, "reading.position")
    assert.equal(frame.data.revision, 1)
    assert.deepEqual(frame.data.origin, origin)
    assert.deepEqual(sseData(stream.text(), "snapshot").readingPosition, null)
    const later = await openStream(running)
    try {
      await waitFor(() => sseData(later.text(), "snapshot") !== undefined, "later snapshot")
      const snapshot = sseData(later.text(), "snapshot")
      assert.deepEqual(snapshot.readingPosition, reply.json)
    } finally {
      later.close()
    }
  } finally {
    stream.close()
    await running.close()
  }
})

test("events around returns a contiguous window including the anchor and falls back to the tail", async () => {
  const running = await boot()
  try {
    const seeded = seedEvents(running, 30)
    const totalExpected = seeded.length + 1
    const tailReply = await call(running, "GET", "/api/v1/agent/events?tail=10&view=conversation")
    assert.equal(tailReply.status, 200, tailReply.text)
    const tailSeqs = tailReply.json.events.map((event: SessionEvent) => event.seq)
    const around = seeded[15] as number
    const midReply = await call(running, "GET", `/api/v1/agent/events?around=${around}&tail=10&view=conversation`)
    assert.equal(midReply.status, 200, midReply.text)
    assert.equal(midReply.json.total, totalExpected)
    const midSeqs = midReply.json.events.map((event: SessionEvent) => event.seq)
    assert.equal(midSeqs.length, 10)
    assert.equal(midSeqs.includes(around), true)
    for (let index = 1; index < midSeqs.length; index += 1) {
      assert.equal(midSeqs[index], (midSeqs[index - 1] as number) + 1)
    }
    const nearEnd = await call(running, "GET", `/api/agent/events?around=${seeded.at(-1)}&tail=10&view=conversation`)
    assert.equal(nearEnd.status, 200, nearEnd.text)
    assert.deepEqual(
      nearEnd.json.events.map((event: SessionEvent) => event.seq),
      tailSeqs,
    )
    const beyond = await call(running, "GET", "/api/v1/agent/events?around=999999&tail=10&view=conversation")
    assert.equal(beyond.status, 200, beyond.text)
    assert.deepEqual(
      beyond.json.events.map((event: SessionEvent) => event.seq),
      tailSeqs,
    )
  } finally {
    await running.close()
  }
})

test("versioned and unversioned reading position routes share state and refuse other methods", async () => {
  const running = await boot()
  try {
    const origin = originOf("dev-path", "tab-path")
    const first = await call(running, "PUT", "/api/agent/reading-position", {
      anchor: { seq: 0, offsetRatio: 0.1 },
      atBottom: true,
      scrollRatio: 0.1,
      origin,
    })
    assert.equal(first.status, 200, first.text)
    assert.equal(first.json.revision, 1)
    const latestAt = latestEventAt(running)
    const viaVersion = await call(running, "GET", versionedPath("/agent/reading-position"))
    assert.equal(viaVersion.status, 200)
    assert.deepEqual(viaVersion.json, { ...first.json, latestSeq: 0, latestAt })
    const second = await call(running, "PUT", versionedPath("/agent/reading-position"), {
      anchor: { seq: 0, offsetRatio: 0.2 },
      atBottom: true,
      scrollRatio: 0.2,
      origin,
      revision: 1,
    })
    assert.equal(second.status, 200, second.text)
    assert.equal(second.json.revision, 2)
    assert.equal(second.json.seenThroughSeq, 0)
    const viaPlain = await call(running, "GET", "/api/agent/reading-position")
    assert.deepEqual(viaPlain.json, { ...second.json, latestSeq: 0, latestAt })
    const missingAction = await call(running, "POST", "/api/agent/reading-position", {})
    assert.equal(missingAction.status, 400)
    const method = await call(running, "DELETE", "/api/agent/reading-position")
    assert.equal(method.status, 405)
  } finally {
    await running.close()
  }
})

test("GET serves legacy rows and migration backfills seenThroughSeq from anchor", async () => {
  const running = await boot()
  try {
    seedEvents(running, 3)
    const db = running.ctx.memory.handle()
    assert.ok(db !== undefined)
    const insert = db.prepare(
      "INSERT INTO session_read_position(session_id, anchor_seq, seen_through_seq, offset_ratio, scroll_ratio, " +
        "at_bottom, revision, origin_device, origin_tab, updated_at) VALUES (?, ?, NULL, 0, NULL, 0, ?, '', '', ?)",
    )
    insert.run(LOG_ID, null, 2, "2026-01-01T00:00:00.000Z")
    const legacyEmpty = await call(running, "GET", READING_POSITION_PATH)
    assert.equal(legacyEmpty.status, 200, legacyEmpty.text)
    assert.equal(legacyEmpty.json.anchor, null)
    assert.equal(legacyEmpty.json.seenThroughSeq, null)
    assert.equal(legacyEmpty.json.revision, 2)
    assert.equal(legacyEmpty.json.latestSeq, 3)
    db.prepare(
      "UPDATE session_read_position SET anchor_seq = 2, offset_ratio = 0.5, revision = 4, " +
        "updated_at = '2026-01-02T00:00:00.000Z' WHERE session_id = ?",
    ).run(LOG_ID)
    migrateReadingPositionSeenAnchor(db)
    const migrated = await call(running, "GET", READING_POSITION_PATH)
    assert.equal(migrated.status, 200, migrated.text)
    assert.equal(migrated.json.anchor?.seq, 2)
    assert.equal(migrated.json.seenThroughSeq, 2)
    assert.equal(migrated.json.revision, 4)
    assert.equal(migrated.json.latestSeq, 3)
  } finally {
    await running.close()
  }
})

test("at-bottom writes with concrete anchor and seenThroughSeq persist to GET and SSE", async () => {
  const running = await boot()
  const stream = await openStream(running)
  try {
    seedEvents(running, 4)
    const latestAt = latestEventAt(running)
    await waitFor(() => sseData(stream.text(), "snapshot") !== undefined, "initial snapshot")
    const origin = originOf("dev-bottom", "tab-bottom")
    const saved = await call(running, "PUT", READING_POSITION_PATH, {
      anchor: { seq: 3, offsetRatio: 0.5 },
      atBottom: true,
      scrollRatio: null,
      origin,
      seenThroughSeq: 3,
      revision: 0,
    })
    assert.equal(saved.status, 200, saved.text)
    assert.equal(saved.json.revision, 1)
    assert.equal(saved.json.atBottom, true)
    assert.deepEqual(saved.json.anchor, { seq: 3, offsetRatio: 0.5 })
    assert.equal(saved.json.seenThroughSeq, 3)
    assert.equal("latestSeq" in saved.json, false)
    await waitFor(() => sseData(stream.text(), "reading.position") !== undefined, "reading.position frame")
    const frame = sseData(stream.text(), "reading.position")
    assert.equal(frame.data.seenThroughSeq, 3)
    assert.equal(frame.data.atBottom, true)
    assert.deepEqual(frame.data, saved.json)
    const fetched = await call(running, "GET", READING_POSITION_PATH)
    assert.equal(fetched.status, 200, fetched.text)
    assert.deepEqual(fetched.json, { ...saved.json, latestSeq: 4, latestAt })
    assert.equal(fetched.json.seenThroughSeq, 3)
  } finally {
    stream.close()
    await running.close()
  }
})

test("offline appends grow latestSeq without advancing seenThroughSeq or revision", async () => {
  const running = await boot()
  try {
    seedEvents(running, 3)
    const saved = await call(running, "PUT", READING_POSITION_PATH, {
      anchor: { seq: 3, offsetRatio: 0.5 },
      atBottom: true,
      scrollRatio: null,
      seenThroughSeq: 3,
      origin: originOf("dev-offline", "tab-offline"),
    })
    assert.equal(saved.status, 200, saved.text)
    assert.equal(saved.json.seenThroughSeq, 3)
    const before = await call(running, "GET", READING_POSITION_PATH)
    assert.equal(before.json.latestSeq, 3)
    assert.equal(before.json.seenThroughSeq, 3)
    assert.equal(before.json.revision, 1)
    seedEvents(running, 4)
    const after = await call(running, "GET", READING_POSITION_PATH)
    assert.equal(after.status, 200, after.text)
    assert.equal(after.json.latestSeq, 7)
    assert.equal(after.json.seenThroughSeq, 3)
    assert.equal(after.json.revision, 1)
    assert.equal(after.json.updatedAt, before.json.updatedAt)
    assert.deepEqual(after.json.anchor, before.json.anchor)
  } finally {
    await running.close()
  }
})

test("progressive non-bottom seen writes keep the anchor, bump revisions and reject follower overwrite", async () => {
  const running = await boot()
  const stream = await openStream(running)
  try {
    seedEvents(running, 5)
    await waitFor(() => sseData(stream.text(), "snapshot") !== undefined, "initial snapshot")
    const origin = originOf("dev-progress", "tab-progress")
    const anchor = { seq: 1, offsetRatio: 0.5 }
    const claimed = await call(running, "POST", READING_POSITION_PATH, {
      action: "claim",
      ownerId: "owner-progress",
      anchor,
      atBottom: false,
      scrollRatio: 0.2,
      seenThroughSeq: 1,
      origin,
    })
    assert.equal(claimed.status, 200, claimed.text)
    let revision = claimed.json.revision
    for (const seq of [2, 3, 4]) {
      const written = await call(running, "PUT", READING_POSITION_PATH, {
        ownerId: "owner-progress",
        ownerEpoch: claimed.json.ownerEpoch,
        revision,
        anchor,
        atBottom: false,
        scrollRatio: 0.2,
        seenThroughSeq: seq,
        origin,
      })
      assert.equal(written.status, 200, written.text)
      assert.equal(written.json.seenThroughSeq, seq)
      assert.deepEqual(written.json.anchor, anchor)
      assert.equal(written.json.atBottom, false)
      assert.equal(written.json.revision, revision + 1)
      revision = written.json.revision
      await waitFor(() => stream.text().includes(`"seenThroughSeq":${seq}`), `reading.position seen ${seq}`)
      const fetched = await call(running, "GET", READING_POSITION_PATH)
      assert.equal(fetched.json.seenThroughSeq, seq)
      assert.deepEqual(fetched.json.anchor, anchor)
      assert.equal(fetched.json.latestSeq, 5)
    }
    const follower = await call(running, "PUT", READING_POSITION_PATH, {
      ownerId: "follower-attempt",
      ownerEpoch: claimed.json.ownerEpoch,
      anchor,
      atBottom: false,
      scrollRatio: 0.2,
      seenThroughSeq: 1,
      revision,
      origin: originOf("dev-follower", "tab-follower"),
    })
    assert.equal(follower.status, 409, follower.text)
    const final = await call(running, "GET", READING_POSITION_PATH)
    assert.equal(final.json.seenThroughSeq, 4)
    assert.equal(final.json.ownerId, "owner-progress")
    assert.deepEqual(final.json.anchor, anchor)
  } finally {
    stream.close()
    await running.close()
  }
})
