import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { getFocus, markFocusDelivered, transitionFocus, unreadFocusCount, upsertFocus } from "../../src/memory/focus.ts"
import type { MemoryDb } from "../../src/memory/store-sqlite.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { rmTree } from "../support/scratch.ts"

const TOKEN = "focus-sender-test-token"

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
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-focus-sender-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-focus-sender-work-"))
  const runtime = new FakeFocusActorRuntime()
  const running = await startServer({
    root,
    agent: "focus-sender",
    workspace,
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    authToken: TOKEN,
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

function call(
  method: string,
  requestPath: string,
  options: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<Reply> {
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body)
  const headers: Record<string, string> = { ...(options.headers ?? {}) }
  if (payload !== undefined) {
    headers["content-type"] = "application/json"
    headers["content-length"] = String(Buffer.byteLength(payload))
  }
  return new Promise<Reply>((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port: fixture.running.port, method, path: requestPath, headers },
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

async function loginCookie(): Promise<string> {
  const reply = await call("POST", "/api/v1/auth/login", { body: { token: TOKEN } })
  assert.equal(reply.status, 200, reply.text)
  const raw = reply.headers["set-cookie"]
  const line = Array.isArray(raw) ? raw[0] : raw
  assert.ok(typeof line === "string" && line.startsWith("ctrl_session="), reply.text)
  return line.split(";")[0] ?? ""
}

async function openFocus(): Promise<string> {
  const service = fixture.running.ctx.focusActors
  assert.ok(service, "the server wires FocusActorService")
  const focus = await service.openFocus({ title: "sender boundary", goal: "listen safely", stages: ["计划", "实现", "验收"] })
  return focus.id
}

function messagesOf(focusId: string): Array<{ sender: string; text: string }> {
  const view = fixture.running.ctx.focusActors?.inspectFocus(focusId)
  assert.ok(view, `focus ${focusId} is inspectable`)
  return view.messages.map((message) => ({ sender: message.sender, text: message.text }))
}

test("a bearer credential sends as main by default and cannot forge human", async () => {
  const id = await openFocus()
  const agent = { authorization: `Bearer ${TOKEN}` }
  const sent = await call("POST", `/api/v1/focus/${id}/messages`, { body: { text: "agent note" }, headers: agent })
  assert.equal(sent.status, 200, sent.text)
  assert.equal(sent.json.message.sender, "main")
  const forged = await call("POST", `/api/v1/focus/${id}/messages`, {
    body: { text: "forged human", sender: "human" },
    headers: agent,
  })
  assert.equal(forged.status, 403, forged.text)
  assert.match(String(forged.json.error), /cannot send as human/u)
  const subagent = await call("POST", `/api/v1/focus/${id}/messages`, {
    body: { text: "forged subagent", sender: "subagent" },
    headers: agent,
  })
  assert.equal(subagent.status, 403, subagent.text)
  const system = await call("POST", `/api/v1/focus/${id}/messages`, {
    body: { text: "system note", sender: "system" },
    headers: agent,
  })
  assert.equal(system.status, 200, system.text)
  assert.equal(system.json.message.sender, "system")
  const stored = messagesOf(id)
  assert.equal(stored.filter((message) => message.text === "agent note")[0]?.sender, "main")
  assert.equal(stored.filter((message) => message.text === "system note")[0]?.sender, "system")
  assert.equal(stored.some((message) => message.text === "forged human" || message.text === "forged subagent"), false)
})

test("the browser session sends as human and may state it explicitly", async () => {
  const id = await openFocus()
  const cookie = await loginCookie()
  const sent = await call("POST", `/api/v1/focus/${id}/messages`, {
    body: { text: "human ui note" },
    headers: { cookie },
  })
  assert.equal(sent.status, 200, sent.text)
  assert.equal(sent.json.message.sender, "human")
  const explicit = await call("POST", `/api/v1/focus/${id}/messages`, {
    body: { text: "human explicit", sender: "human" },
    headers: { cookie },
  })
  assert.equal(explicit.status, 200, explicit.text)
  assert.equal(explicit.json.message.sender, "human")
  const stored = messagesOf(id)
  assert.equal(stored.filter((message) => message.text === "human ui note")[0]?.sender, "human")
  assert.equal(stored.filter((message) => message.text === "human explicit")[0]?.sender, "human")
})

test("update notes, reopen notes and question answers follow the caller credential", async () => {
  const id = await openFocus()
  const agent = { authorization: `Bearer ${TOKEN}` }
  const cookie = await loginCookie()
  const updated = await call("POST", `/api/v1/focus/${id}/update`, {
    body: { title: "renamed by agent", note: "agent update note" },
    headers: agent,
  })
  assert.equal(updated.status, 200, updated.text)
  assert.equal(updated.json.message.sender, "main")
  const humanUpdate = await call("POST", `/api/v1/focus/${id}/update`, {
    body: { title: "renamed by human", note: "human update note" },
    headers: { cookie },
  })
  assert.equal(humanUpdate.status, 200, humanUpdate.text)
  assert.equal(humanUpdate.json.message.sender, "human")
  const done = await call("POST", `/api/v1/focus/${id}/complete`, { body: { summary: "finished" }, headers: { cookie } })
  assert.equal(done.status, 200, done.text)
  const bearerReopen = await call("POST", `/api/v1/focus/${id}/reopen`, {
    body: { note: "agent reopen note" },
    headers: agent,
  })
  assert.equal(bearerReopen.status, 200, bearerReopen.text)
  assert.equal(messagesOf(id).filter((message) => message.text === "agent reopen note")[0]?.sender, "main")
  const forgedReopen = await call("POST", `/api/v1/focus/${id}/reopen`, {
    body: { note: "forged reopen human", sender: "human" },
    headers: agent,
  })
  assert.equal(forgedReopen.status, 403, forgedReopen.text)
})

function deliverUnread(db: MemoryDb, id: string): void {
  const at = new Date("2026-12-01T00:00:00.000Z")
  upsertFocus(db, { id, text: `活 ${id}`, state: "open", accept: "做完了", now: at })
  transitionFocus(db, {
    id,
    state: "done",
    evidence: ["落地了"],
    system: true,
    systemKind: "internal-migration",
    systemReason: "test",
    now: at,
  })
  markFocusDelivered(db, {
    focusId: id,
    deliveredAt: "2026-12-02T00:00:00.000Z",
    noticeSeq: 3,
    noticeSummary: "交付",
  })
}

test("an agent bearer cannot acknowledge a delivery on either ack route", async () => {
  const db = fixture.running.ctx.memory.handle()
  assert.ok(db, "the running server exposes its memory db")
  deliverUnread(db, "foc-ack-agent-1")
  deliverUnread(db, "foc-ack-agent-2")
  const agent = { authorization: `Bearer ${TOKEN}` }
  const before = unreadFocusCount(db)
  const single = await call("POST", "/api/v1/focus/foc-ack-agent-1/ack", { headers: agent })
  assert.equal(single.status, 403, single.text)
  assert.match(String(single.json.error), /agent credential cannot acknowledge/u)
  const all = await call("POST", "/api/v1/focus/ack", { headers: agent })
  assert.equal(all.status, 403, all.text)
  assert.match(String(all.json.error), /agent credential cannot acknowledge/u)
  const cookie = await loginCookie()
  const both = await call("POST", "/api/v1/focus/ack", { headers: { ...agent, cookie } })
  assert.equal(both.status, 403, both.text)
  assert.equal(getFocus(db, "foc-ack-agent-1")?.ackedAt, undefined)
  assert.equal(getFocus(db, "foc-ack-agent-2")?.ackedAt, undefined)
  assert.equal(unreadFocusCount(db), before, "a refused request never clears the unread ledger")
})

test("the browser session acknowledges deliveries and records the human actor", async () => {
  const db = fixture.running.ctx.memory.handle()
  assert.ok(db, "the running server exposes its memory db")
  deliverUnread(db, "foc-ack-human-1")
  deliverUnread(db, "foc-ack-human-2")
  const cookie = await loginCookie()
  const before = unreadFocusCount(db)
  const single = await call("POST", "/api/v1/focus/foc-ack-human-1/ack", { headers: { cookie } })
  assert.equal(single.status, 200, single.text)
  assert.equal(typeof single.json.item.ackedAt, "string")
  assert.equal(single.json.item.ackedBy, "human")
  const row = db.prepare("SELECT acked_at, acked_by FROM focus WHERE id = ?").get("foc-ack-human-1") as Record<string, unknown>
  assert.equal(typeof row.acked_at, "string")
  assert.equal(row.acked_by, "human")
  assert.equal(unreadFocusCount(db), before - 1)
  assert.equal(getFocus(db, "foc-ack-human-2")?.ackedAt, undefined)
  const all = await call("POST", "/api/v1/focus/ack", { headers: { cookie } })
  assert.equal(all.status, 200, all.text)
  assert.ok(all.json.acked >= 1)
  assert.equal(all.json.unreadCount, 0)
  const bulk = db.prepare("SELECT acked_by FROM focus WHERE id = ?").get("foc-ack-human-2") as Record<string, unknown>
  assert.equal(bulk.acked_by, "human")
  assert.equal(unreadFocusCount(db), 0)
})
