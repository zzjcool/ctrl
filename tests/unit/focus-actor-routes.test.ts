import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { rmTree } from "../support/scratch.ts"

const AGENT = "focus-routes"

interface Reply {
  status: number
  headers: Record<string, string | string[] | undefined>
  text: string
  json: any
}

interface Fixture {
  running: RunningServer
  runtime: FakeFocusActorRuntime
  root: string
  workspace: string
}

let fixture: Fixture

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

before(async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-focus-routes-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-focus-routes-work-"))
  const runtime = new FakeFocusActorRuntime()
  const running = await startServer({
    root,
    agent: AGENT,
    workspace,
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    dream: false,
    scheduler: { debounceMs: 60_000 },
    createLlm: () => idleLlm(),
    focusRuntime: runtime,
  })
  fixture = { running, runtime, root, workspace }
})

after(async () => {
  await fixture.running.close()
  await rmTree(fixture.root)
  await rmTree(fixture.workspace)
})

function send(method: string, requestPath: string, body?: unknown): Promise<Reply> {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  return new Promise<Reply>((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: fixture.running.port,
        method,
        path: requestPath,
        headers:
          payload === undefined
            ? {}
            : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
      },
      (response) => {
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
      },
    )
    req.on("error", reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

interface OpenStream {
  status: number
  headers: Record<string, string | string[] | undefined>
  text: () => string
  close: () => void
}

function openStream(requestPath: string): Promise<OpenStream> {
  return new Promise<OpenStream>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port: fixture.running.port, method: "GET", path: requestPath }, (response) => {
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
          req.destroy()
          response.destroy()
        },
      })
    })
    req.on("error", reject)
    req.end()
  })
}

async function waitFor(read: () => boolean, what: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!read()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

async function openFocus(extra: Record<string, unknown> = {}): Promise<string> {
  const service = fixture.running.ctx.focusActors
  assert.ok(service, "the server wires FocusActorService")
  const focus = await service.openFocus({
    title: "ship the api",
    goal: "make the workbench live",
    repo: "ctrl",
    checks: [{ kind: "command", run: "npm test" }],
    ...extra,
  })
  return focus.id
}

test("messages accept normal and redirect, reject bad input and report missing or settled focuses", async () => {
  const id = await openFocus()
  const versioned = await send("POST", `/api/v1/focus/${id}/messages`, { text: "hello there" })
  assert.equal(versioned.status, 200, versioned.text)
  assert.equal(versioned.json.ok, true)
  assert.equal(versioned.json.focusId, id)
  assert.equal(versioned.json.item.id, id)
  assert.ok(versioned.json.ack)
  const redirected = await send("POST", `/api/v1/focus/${id}/messages`, { text: "new direction", mode: "redirect" })
  assert.equal(redirected.status, 200, redirected.text)
  assert.equal(redirected.json.message.mode, "redirect")
  const legacy = await send("POST", `/api/focus/${id}/messages`, { text: "legacy path", mode: "normal" })
  assert.equal(legacy.status, 200, legacy.text)
  const invalidMode = await send("POST", `/api/v1/focus/${id}/messages`, { text: "hi", mode: "shout" })
  assert.equal(invalidMode.status, 400)
  const blank = await send("POST", `/api/v1/focus/${id}/messages`, { text: "   " })
  assert.equal(blank.status, 400)
  const missing = await send("POST", "/api/v1/focus/foc-nope/messages", { text: "hi" })
  assert.equal(missing.status, 404)
  const done = await send("POST", `/api/v1/focus/${id}/complete`, { summary: "finished" })
  assert.equal(done.status, 200, done.text)
  const settled = await send("POST", `/api/v1/focus/${id}/messages`, { text: "too late" })
  assert.equal(settled.status, 409)
})

test("events return the actor view with persisted messages and a bounded limit", async () => {
  const id = await openFocus({ maxSteps: 8, tokenBudget: 4000, deployRequired: true })
  await send("POST", `/api/v1/focus/${id}/messages`, { text: "first" })
  await send("POST", `/api/v1/focus/${id}/messages`, { text: "second" })
  const reply = await send("GET", `/api/v1/focus/${id}/events`)
  assert.equal(reply.status, 200, reply.text)
  for (const key of ["id", "actorState", "actorStatus", "stageSummary", "repo", "checks", "deployRequired", "activeSubagents", "usage", "messages"]) {
    assert.ok(Object.hasOwn(reply.json, key), `events view names ${key}`)
  }
  assert.equal(reply.json.id, id)
  assert.equal(reply.json.repo, "ctrl")
  assert.deepEqual(reply.json.checks, [{ kind: "command", run: "npm test" }])
  assert.equal(reply.json.deployRequired, true)
  assert.ok(reply.json.messages.some((message: Record<string, unknown>) => message.text === "second"))
  const legacy = await send("GET", `/api/focus/${id}/events`)
  assert.equal(legacy.status, 200)
  assert.deepEqual(legacy.json, reply.json)
  const limited = await send("GET", `/api/v1/focus/${id}/events?limit=1`)
  assert.equal(limited.status, 200)
  assert.equal(limited.json.messages.length, 1)
  const tooMany = await send("GET", `/api/v1/focus/${id}/events?limit=999`)
  assert.equal(tooMany.status, 200)
  assert.ok(tooMany.json.messages.length <= 200)
  const badLimit = await send("GET", `/api/v1/focus/${id}/events?limit=nope`)
  assert.equal(badLimit.status, 400)
  const missing = await send("GET", "/api/v1/focus/foc-nope/events")
  assert.equal(missing.status, 404)
})

test("stream relays only frames for its focus and detaches on close", async () => {
  const id = await openFocus()
  const stream = await openStream(`/api/v1/focus/${id}/stream`)
  assert.equal(stream.status, 200)
  assert.match(String(stream.headers["content-type"]), /^text\/event-stream/)
  assert.equal(stream.headers["cache-control"], "no-cache")
  assert.equal(stream.headers.connection, "keep-alive")
  fixture.running.ctx.eventBus?.publish("focus.actor.event", { focusId: "other", kind: "progress" })
  fixture.running.ctx.eventBus?.publish("focus.actor.event", { focusId: id, kind: "progress", data: { text: "for-this" } })
  fixture.running.ctx.eventBus?.publish("focus.update", { id, actorStatus: "running" })
  await waitFor(() => stream.text().includes("for-this") && stream.text().includes('"actorStatus":"running"'), "focus stream frames")
  assert.match(stream.text(), /event: focus\.actor\.event/u)
  assert.match(stream.text(), /event: focus\.update/u)
  assert.equal(stream.text().includes("other"), false, "another focus's frame never reaches this stream")
  stream.close()
  await new Promise((resolve) => setTimeout(resolve, 30))
  const before = stream.text()
  fixture.running.ctx.eventBus?.publish("focus.actor.event", { focusId: id, kind: "progress", data: { text: "after-close" } })
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(stream.text(), before, "a closed stream receives nothing more")
  const missing = await send("GET", "/api/v1/focus/foc-nope/stream")
  assert.equal(missing.status, 404)
})

test("drop, complete and reopen settle and revive a focus through the human routes", async () => {
  const droppedId = await openFocus()
  const missingReason = await send("POST", `/api/v1/focus/${droppedId}/drop`, { reason: "  " })
  assert.equal(missingReason.status, 400)
  const dropped = await send("POST", `/api/v1/focus/${droppedId}/drop`, { reason: "not needed" })
  assert.equal(dropped.status, 200, dropped.text)
  assert.equal(dropped.json.ok, true)
  assert.equal(dropped.json.item.actorState, "dropped")
  const completedId = await openFocus()
  const completed = await send("POST", `/api/v1/focus/${completedId}/complete`, { summary: "landed" })
  assert.equal(completed.status, 200, completed.text)
  assert.equal(completed.json.item.actorState, "done")
  const badSummary = await send("POST", `/api/v1/focus/${completedId}/complete`, { summary: 42 })
  assert.equal(badSummary.status, 400)
  const reopened = await send("POST", `/api/v1/focus/${completedId}/reopen`, { note: "one more pass" })
  assert.equal(reopened.status, 200, reopened.text)
  assert.equal(reopened.json.item.actorState, "active")
  const legacy = await send("POST", `/api/focus/${droppedId}/reopen`)
  assert.equal(legacy.status, 200, legacy.text)
  assert.equal(legacy.json.item.actorState, "active")
  const missing = await send("POST", "/api/v1/focus/foc-nope/reopen")
  assert.equal(missing.status, 404)
  const missingDrop = await send("POST", "/api/v1/focus/foc-nope/drop", { reason: "gone" })
  assert.equal(missingDrop.status, 404)
  const missingComplete = await send("POST", "/api/v1/focus/foc-nope/complete", {})
  assert.equal(missingComplete.status, 404)
})
