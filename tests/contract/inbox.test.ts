import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { openSession } from "../../src/engine/durable.ts"
import { openDurableHost } from "../../src/engine/durable/host.ts"
import type { LlmClient, LlmCompleteRequest, LlmMessage, LlmResponse, SessionEvent } from "../../src/engine/durable.ts"
import { LOG_ID } from "../../src/server/agents.ts"
import type { BusFrame } from "../../src/server/event-bus.ts"
import { startServer } from "../../src/server/server.ts"
import type { RunningServer } from "../../src/server/server.ts"
import { rmTree } from "../support/scratch.ts"

interface Reply {
  status: number
  text: string
  json: any
}

function request(port: number, method: string, requestPath: string, body?: unknown): Promise<Reply> {
  return new Promise<Reply>((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method,
        path: requestPath,
        headers:
          payload === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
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
          resolve({ status: response.statusCode ?? 0, text, json })
        })
      },
    )
    req.on("error", reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

class Model implements LlmClient {
  readonly model: string

  readonly calls: LlmMessage[][] = []

  private gate: (() => void) | undefined

  private holding = false

  constructor(model = "fake-model") {
    this.model = model
  }

  holdNext(): void {
    this.holding = true
  }

  release(): void {
    this.holding = false
    this.gate?.()
    this.gate = undefined
  }

  async complete(request: LlmCompleteRequest): Promise<LlmResponse> {
    this.calls.push(request.messages)
    if (this.holding) {
      await new Promise<void>((resolve) => {
        this.gate = resolve
      })
    }
    return {
      text: `answer ${this.calls.length}`,
      toolCalls: [],
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: "stop",
    }
  }

  prompts(): string[] {
    return this.calls.map((messages) => messages.map((message) => String(message.content)).join("\n---\n"))
  }
}

interface Fixture {
  running: RunningServer
  model: Model
  root: string
  workspace: string
}

let fixture: Fixture

async function boot(root?: string, workspace?: string): Promise<Fixture> {
  const model = new Model()
  const running = await startServer({
    root: root ?? (await mkdtemp(path.join(tmpdir(), "ctrl-inbox-root-"))),
    agent: "inbox",
    workspace: workspace ?? (await mkdtemp(path.join(tmpdir(), "ctrl-inbox-work-"))),
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    dream: false,
    closeTimeoutMs: 2_000,
    scheduler: { debounceMs: 60_000 },
    createLlm: () => model,
  })
  return { running, model, root: running.ctx.root, workspace: running.ctx.workspace }
}

before(async () => {
  fixture = await boot()
})

after(async () => {
  await fixture.running.close()
  await rmTree(fixture.root)
  await rmTree(fixture.workspace)
})

const api = (method: string, requestPath: string, body?: unknown): Promise<Reply> =>
  request(fixture.running.port, method, requestPath, body)

const post = (text: string, idempotencyKey?: string): Promise<Reply> =>
  api("POST", "/api/v1/agent/messages", idempotencyKey === undefined ? { text } : { text, idempotencyKey })

async function inbox(): Promise<{ consumedSeq: number; pending: number; limit: number; items: Array<{ seq: number; ts: string; text: string }> }> {
  const reply = await api("GET", "/api/v1/agent/inbox")
  assert.equal(reply.status, 200, reply.text)
  return reply.json
}

function events(): SessionEvent[] {
  const session = openSession(LOG_ID, { home: fixture.running.ctx.agentHome })
  try {
    return session.events()
  } finally {
    session.close()
  }
}

function humanTexts(): string[] {
  return events().flatMap((event) =>
    event.type === "user_message" && !event.data.text.startsWith("[ctrl]") ? [event.data.text] : [],
  )
}

async function waitFor(what: string, probe: () => Promise<boolean> | boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await probe()) return
    if (Date.now() > deadline) throw new Error(`the inbox never settled: ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

async function waitRunning(): Promise<void> {
  await waitFor("a turn to start", () => fixture.running.ctx.turns.isRunning(LOG_ID))
}

async function waitIdle(): Promise<void> {
  await waitFor("no turn running and nothing pending", async () => {
    const box = await inbox()
    return !fixture.running.ctx.turns.isRunning(LOG_ID) && box.pending === 0
  })
}

async function seedCompactionHistory(home: string, model: LlmClient, summarized: string, kept: string): Promise<void> {
  const host = await openDurableHost({ home, llm: model, model: "gpt-4o", contextWindow: 128_000, maxTokens: 1_024 })
  const entry = (text: string, timestamp: number) => ({
    kind: "pi.assistant",
    model: [
      {
        role: "assistant" as const,
        content: [{ type: "text" as const, text }],
        api: "ctrl",
        provider: "ctrl",
        model: "ctrl",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop" as const,
        timestamp,
      },
    ],
  })
  try {
    await host.append([entry(summarized, 1), entry(kept, 2)])
  } finally {
    await host.close()
  }
}

test("a message lands on the log once and the turn consumes it", async () => {
  await waitIdle()
  const before = humanTexts().length
  const accepted = await post("hello inbox")
  assert.equal(accepted.status, 202, accepted.text)
  assert.deepEqual(Object.keys(accepted.json).sort(), ["accepted", "deduped", "pending", "running", "seq"])
  assert.equal(accepted.json.accepted, true)
  assert.equal(accepted.json.deduped, false)
  assert.equal(typeof accepted.json.seq, "number")

  await waitIdle()
  const texts = humanTexts()
  assert.equal(texts.length, before + 1, "one message, one row")
  assert.equal(texts.at(-1), "hello inbox")
  const state = await inbox()
  assert.equal(state.pending, 0)
  assert.equal(state.consumedSeq >= accepted.json.seq, true, "the cursor passed the message it consumed")
  assert.equal(fixture.model.prompts().at(-1)?.includes("hello inbox"), true, "the model saw it")
})

test("ten messages sent while a turn runs are all 202, in order, and none of them is a 409", async () => {
  await waitIdle()
  const model = fixture.model
  model.holdNext()
  const first = await post("the running one")
  assert.equal(first.status, 202, first.text)
  await waitRunning()
  const runningBox = await inbox()
  assert.equal(runningBox.pending, 0, "a message consumed by the running turn leaves the inbox")
  assert.deepEqual(runningBox.items, [])

  const sent = await Promise.all(Array.from({ length: 10 }, (_, index) => post(`burst ${index}`)))
  assert.deepEqual(
    sent.map((reply) => reply.status),
    Array.from({ length: 10 }, () => 202),
    "a message is never refused because a turn is running",
  )
  assert.deepEqual(
    sent.filter((reply) => reply.json.error !== undefined),
    [],
    "no reply carries an error",
  )
  const seqs = sent.map((reply) => reply.json.seq as number)
  assert.deepEqual(
    seqs,
    [...seqs].sort((left, right) => left - right),
    "the burst lands in the order it was sent",
  )
  assert.equal(new Set(seqs).size, 10, "every message owns its own seq")
  assert.equal(seqs[0], first.json.seq + 2, "the running one's visible conversation row sits between the queue rows")

  model.release()
  await waitIdle()

  const texts = humanTexts()
  assert.deepEqual(
    texts.slice(-11),
    ["the running one", ...Array.from({ length: 10 }, (_, index) => `burst ${index}`)],
    "every one of the eleven messages keeps exactly one row",
  )
  assert.equal(texts.filter((text) => text === "burst 0").length, 1)
})

test("queued messages stay out of the conversation view until the turn takes them, in order, once", async () => {
  await waitIdle()
  fixture.model.holdNext()
  try {
    assert.equal((await post("turn one")).status, 202)
    await waitRunning()
    assert.equal((await post("queued one")).status, 202)
    assert.equal((await post("queued two")).status, 202)
    const queued = await inbox()
    assert.deepEqual(queued.items.map((item) => item.text), ["queued one", "queued two"])
    const before = await api("GET", "/api/v1/agent/events?since=0&view=conversation")
    assert.equal(before.status, 200, before.text)
    const visibleBefore = before.json.events.filter((event: any) => event.type === "user_message").map((event: any) => event.data.text)
    assert.deepEqual(visibleBefore.slice(-1), ["turn one"], "a queued message never enters the conversation view early")
    const raw = await api("GET", "/api/v1/agent/events?since=0")
    assert.equal(raw.json.events.some((event: any) => event.type === "queued_message" && event.data.text === "queued one"), true)
  } finally {
    fixture.model.release()
  }
  await waitIdle()
  const after = await api("GET", "/api/v1/agent/events?since=0&view=conversation")
  const events = after.json.events as SessionEvent[]
  const users = events.filter((event) => event.type === "user_message" && !String(event.data.text).startsWith("[ctrl]"))
  assert.deepEqual(users.slice(-3).map((event) => (event.type === "user_message" ? event.data.text : "")), ["turn one", "queued one", "queued two"])
  const assistant = events.findIndex((event) => event.type === "assistant_message")
  const queuedAt = events.findIndex((event) => event.type === "user_message" && event.data.text === "queued one")
  assert.ok(assistant >= 0 && assistant < queuedAt, "the queued rows land after the running turn's answer")
  assert.equal(events.some((event) => event.type === "queued_message"), false, "queued bookkeeping events never render")
})

test("a cancelled queued message leaves the queue and never enters the conversation", async () => {
  await waitIdle()
  fixture.model.holdNext()
  try {
    assert.equal((await post("cancel turn")).status, 202)
    await waitRunning()
    const dropped = await post("drop this queued line")
    assert.equal(dropped.status, 202)
    const cancelled = await api("DELETE", `/api/v1/agent/inbox/${dropped.json.seq}`)
    assert.equal(cancelled.status, 200, cancelled.text)
    assert.equal((await inbox()).items.some((item) => item.text === "drop this queued line"), false)
  } finally {
    fixture.model.release()
  }
  await waitIdle()
  const conversation = await api("GET", "/api/v1/agent/events?since=0&view=conversation")
  const texts = conversation.json.events.filter((event: any) => event.type === "user_message").map((event: any) => event.data.text)
  assert.equal(texts.includes("drop this queued line"), false)
  assert.deepEqual(humanTexts().filter((text) => text === "drop this queued line"), [])
})

test("a repeated idempotency key lands on the seq it already queued", async () => {
  await waitIdle()
  const first = await post("only once", "resend-1")
  const again = await post("only once", "resend-1")
  assert.equal(first.status, 202, first.text)
  assert.equal(again.status, 202, again.text)
  assert.equal(again.json.seq, first.json.seq)
  assert.equal(again.json.deduped, true)
  await waitIdle()
  assert.equal(humanTexts().filter((text) => text === "only once").length, 1, "a resend never doubles the log")
})

test("a repeated idempotency key after the turn consumed it stays deduped and never writes a second row", async () => {
  await waitIdle()
  const first = await post("after consume once", "resend-after-consume")
  assert.equal(first.status, 202, first.text)
  await waitIdle()
  const consumed = humanTexts().filter((text) => text === "after consume once")
  assert.equal(consumed.length, 1)
  const again = await post("after consume once", "resend-after-consume")
  assert.equal(again.status, 202, again.text)
  assert.equal(again.json.deduped, true)
  assert.equal(again.json.seq, first.json.seq)
  await waitIdle()
  assert.equal(humanTexts().filter((text) => text === "after consume once").length, 1)
  const raw = await api("GET", "/api/v1/agent/events?since=0")
  const users = raw.json.events.filter((event: any) => event.type === "user_message" && event.data.text === "after consume once")
  const queued = raw.json.events.filter((event: any) => event.type === "queued_message" && event.data.text === "after consume once")
  assert.equal(users.length, 1)
  assert.equal(queued.length, 1)
  assert.equal(users[0].data.clientMessageId, "resend-after-consume")
  assert.equal(queued[0].data.clientMessageId, "resend-after-consume")
})

test("two deliberate identical messages with different keys stay two rows", async () => {
  await waitIdle()
  const before = humanTexts().filter((text) => text === "same on purpose").length
  assert.equal((await post("same on purpose", "same-1")).status, 202)
  await waitIdle()
  assert.equal((await post("same on purpose", "same-2")).status, 202)
  await waitIdle()
  assert.equal(humanTexts().filter((text) => text === "same on purpose").length, before + 2)
})

test("the inbox refuses past its limit with the depth and the limit in the body", async () => {
  await waitIdle()
  const applied = await api("POST", "/api/settings", { values: { maxInboxPending: 2 } })
  assert.equal(applied.status, 200, applied.text)
  fixture.model.holdNext()
  try {
    assert.equal((await inbox()).limit, 2, "the setting reaches the inbox")
    assert.equal((await post("fills the queue")).status, 202)
    await waitRunning()
    assert.equal((await post("one")).status, 202, "the running message counts against the limit")
    const refused = await post("two")
    assert.equal(refused.status, 429, refused.text)
    assert.equal(refused.json.pending, 2)
    assert.equal(refused.json.limit, 2)
    assert.match(refused.json.error, /limit is 2/u)
  } finally {
    fixture.model.release()
    await waitIdle()
    await api("POST", "/api/settings", { values: { maxInboxPending: 32 } })
  }
})

test("three messages that arrived mid-turn merge into one input without a fourth log row", async () => {
  await waitIdle()
  const before = humanTexts().length
  const burst = ["first with [image:/tmp/a.png]", "second", "third with [file:/tmp/b.txt]"]
  fixture.model.holdNext()
  try {
    assert.equal((await post("start the turn")).status, 202)
    await waitRunning()
    for (const text of burst) assert.equal((await post(text)).status, 202)
    const queued = await inbox()
    assert.equal(queued.pending, 3, "the three behind the running turn are queued, the running one is not")
    assert.deepEqual(
      queued.items.map((item) => item.text),
      burst,
      "only the messages still waiting for a turn stay in the inbox",
    )
  } finally {
    fixture.model.release()
  }
  await waitIdle()

  const texts = humanTexts()
  assert.equal(texts.length, before + 4, "four messages, four rows, no merged fifth row")
  assert.deepEqual(texts.slice(-4), ["start the turn", ...burst])

  const prompt = fixture.model.prompts().at(-1) ?? ""
  for (const text of burst) assert.ok(prompt.includes(text), `the merged input carries ${text}`)
  assert.match(prompt, /3 messages arrived while the previous turn was running/u)
  for (const marker of ["[image:/tmp/a.png]", "[file:/tmp/b.txt]"]) {
    assert.ok(prompt.includes(marker), `${marker} survives the merge`)
  }
})

test("abort consumes the running batch and leaves the messages behind it, and a cancel drops exactly one", async () => {
  await waitIdle()
  fixture.model.holdNext()
  const running = await post("the one that runs")
  assert.equal((await post("keep me")).status, 202)
  const dropped = await post("drop me")
  try {
    await waitRunning()
    const aborted = await api("POST", "/api/v1/agent/abort")
    assert.equal(aborted.status, 200, aborted.text)
    assert.equal(aborted.json.aborted, true)
    assert.equal(typeof aborted.json.pending, "number")
  } finally {
    fixture.model.release()
  }
  await waitFor("the aborted batch to be consumed", async () => (await inbox()).pending === 2)
  assert.equal((await inbox()).consumedSeq >= running.json.seq, true, "the aborted batch counts as consumed")

  const cancelled = await api("DELETE", `/api/v1/agent/inbox/${dropped.json.seq}`)
  assert.equal(cancelled.status, 200, cancelled.text)
  assert.deepEqual(cancelled.json, { cancelled: true, seq: dropped.json.seq, pending: 1 })
  assert.deepEqual(
    (await inbox()).items.map((item) => item.text),
    ["keep me"],
  )
  assert.equal((await api("DELETE", "/api/v1/agent/inbox/9999")).status, 404, "an unknown seq is not a row")
  assert.equal((await api("DELETE", `/api/v1/agent/inbox/${running.json.seq}`)).status, 409, "a consumed row cannot be dropped")

  assert.equal((await post("and one more")).status, 202)
  await waitIdle()
  assert.equal(fixture.model.prompts().at(-1)?.includes("keep me"), true, "the message behind the abort runs")
  assert.equal(fixture.model.prompts().at(-1)?.includes("and one more"), true)
  assert.equal(fixture.model.prompts().at(-1)?.includes("drop me"), false, "a withdrawn row never reaches the model")
  assert.deepEqual(humanTexts().slice(-3), ["the one that runs", "keep me", "and one more"], "a withdrawn row never enters the conversation log")
})

test("the inbox update reaches the event stream", async () => {
  await waitIdle()
  const frames: BusFrame[] = []
  const detach = fixture.running.ctx.eventBus?.subscribe((frame) => frames.push(frame))
  try {
    assert.equal((await post("stream me the depth")).status, 202)
    await waitIdle()
    const update = frames.find((frame) => frame.topic === "inbox.update")
    assert.ok(update !== undefined, "an inbox.update frame is published")
    assert.deepEqual(Object.keys(update.data as Record<string, unknown>).sort(), ["consumedSeq", "limit", "pending"])
    assert.equal(frames.some((frame) => frame.topic === "events.append"), true, "the log row is announced too")
  } finally {
    detach?.()
  }
})

test("a message sent while a compaction runs waits in the inbox and the compaction runs once", async () => {
  const model = new Model("gpt-4o")
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-inbox-compact-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-inbox-compact-work-"))
  const running = await startServer({
    root,
    agent: "inbox",
    workspace,
    port: 0,
    host: "127.0.0.1",
    model: "gpt-4o",
    dream: false,
    closeTimeoutMs: 2_000,
    scheduler: { debounceMs: 60_000 },
    createLlm: () => model,
  })
  const api2 = (method: string, requestPath: string, body?: unknown): Promise<Reply> =>
    request(running.port, method, requestPath, body)
  try {
    const summarized = "the summarized earlier conversation ".repeat(3500)
    const kept = "the kept recent conversation ".repeat(3500)
    await seedCompactionHistory(running.ctx.agentHome, model, summarized, kept)
    model.holdNext()
    const first = await api2("POST", "/api/v1/agent/messages", { text: "the first question" })
    assert.equal(first.status, 202, first.text)
    await waitFor("the compaction summary request", () => model.calls.length >= 1 && running.ctx.turns.isRunning(LOG_ID))
    assert.equal(model.calls.length, 1, "the turn waits on the compaction summary request")

    const second = await api2("POST", "/api/v1/agent/messages", { text: "the message during compaction" })
    assert.equal(second.status, 202, second.text)
    const pending = await api2("GET", "/api/v1/agent/inbox")
    assert.equal(pending.status, 200, pending.text)
    assert.equal(pending.json.pending, 1, "the new message waits in the inbox while compaction runs")
    assert.equal(model.calls.length, 1, "no second turn or second compaction starts while compacting")

    model.release()
    await waitFor("the compaction turn and the queued message to settle", async () => {
      const box = await api2("GET", "/api/v1/agent/inbox")
      return !running.ctx.turns.isRunning(LOG_ID) && box.json.pending === 0
    })
    const summaryCalls = model.calls.filter((messages) =>
      JSON.stringify(messages[0]?.content ?? "").includes("context summarization assistant"),
    )
    assert.equal(summaryCalls.length, 1, "the compaction ran once")
    const session = openSession(LOG_ID, { home: running.ctx.agentHome })
    try {
      const events = session.events()
      assert.equal(events.filter((event) => event.type === "compaction").length, 1, "one compaction event is projected")
      const human = events.flatMap((event) =>
        event.type === "user_message" && !event.data.text.startsWith("[ctrl]") && event.data.text !== summarized && event.data.text !== kept
          ? [event.data.text]
          : [],
      )
      assert.deepEqual(human.slice(-2), ["the first question", "the message during compaction"])
      assert.equal(human.filter((text) => text === "the message during compaction").length, 1, "the queued message is answered once")
    } finally {
      session.close()
    }
    const lastPrompt = model.calls.map((messages) => messages.map((message) => String(message.content)).join("\n---\n")).at(-1) ?? ""
    assert.ok(lastPrompt.includes("the message during compaction"), "the queued message reaches the model after compaction")
  } finally {
    await running.close()
    await rmTree(root)
    await rmTree(workspace)
  }
})

test("a restart answers what the crash left behind, once", async () => {
  await waitIdle()
  const spec = { root: fixture.root, workspace: fixture.workspace }
  const before = humanTexts().length
  await fixture.running.close()
  const log = openSession(LOG_ID, { home: path.join(fixture.root, "agents", "inbox") })
  const left = log.appendUserMessage("the message a crash left behind")
  log.close()

  fixture = await boot(spec.root, spec.workspace)
  await waitIdle()
  const texts = humanTexts()
  assert.equal(texts.length, before + 1, "the recovered message is not written twice")
  assert.equal(texts.at(-1), "the message a crash left behind")
  assert.equal(fixture.model.prompts().at(-1)?.includes("the message a crash left behind"), true, "the recovered message reaches the model")
  assert.equal((await inbox()).consumedSeq >= left.seq, true, "the cursor caught up to it")
})
