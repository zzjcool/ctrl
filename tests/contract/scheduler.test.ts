import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { rmTree } from "../support/scratch.ts"

interface ScriptedLlm {
  client: LlmClient
  calls: LlmCompleteRequest[]
}

function scriptedLlm(replies: string[]): ScriptedLlm {
  const queue = [...replies]
  const calls: LlmCompleteRequest[] = []
  return {
    calls,
    client: {
      model: "fake-model",
      async complete(request: LlmCompleteRequest): Promise<LlmResponse> {
        calls.push(request)
        return {
          text: queue.shift() ?? "nothing to add",
          toolCalls: [],
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          finishReason: "stop",
        }
      },
    },
  }
}

const scratch: string[] = []

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

interface Fixture {
  running: RunningServer
  llm: ScriptedLlm
}

async function startCtrl(llm: ScriptedLlm, triggers?: { enabled?: boolean }): Promise<Fixture> {
  const root = await scratchDir("ctrl-scheduler-root-")
  const workspace = await scratchDir("ctrl-scheduler-work-")
  const running = await startServer({
    root,
    agent: `scheduler-${Math.random().toString(36).slice(2, 8)}`,
    workspace,
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    dream: false,
    heartbeatIdleMinutes: 0,
    ...(triggers === undefined ? {} : { triggers }),
    createLlm: () => llm.client,
  })
  return { running, llm }
}

async function api(fixture: Fixture, method: string, requestPath: string, body?: unknown): Promise<{ status: number; json: any }> {
  const response = await fetch(`${fixture.running.url}${requestPath}`, {
    method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  })
  const text = await response.text()
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: response.status, json }
}

test("the trigger scheduler owns automatic work", async () => {
  const llm = scriptedLlm(["这一段对话不该被叫醒"])
  const fixture = await startCtrl(llm)
  try {
    assert.notEqual(fixture.running.ctx.triggerScheduler, undefined, "the trigger scheduler is installed")

    const detail = await api(fixture, "GET", "/api/agent")
    assert.equal(detail.status, 200, JSON.stringify(detail.json))
    const scheduler = detail.json.scheduler
    assert.equal(typeof scheduler.ticks, "number")
    assert.equal("pump" in scheduler, false)
    assert.equal("budget" in scheduler, false)
    assert.equal("paused" in scheduler, false)

    const created = await api(fixture, "POST", "/api/focus", {
      text: "把触发器接上",
      title: "把触发器接上",
      accept: "自动流程不碰旧调度器",
    })
    assert.equal(created.status, 200, JSON.stringify(created.json))
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(llm.calls.length, 0, "a focus change alone never calls the model")
  } finally {
    if (fixture.running.server.listening) await fixture.running.close()
  }
})

test("the trigger scheduler summary reports its tick clock and null dispatch before any trigger fires", async () => {
  const llm = scriptedLlm([])
  const fixture = await startCtrl(llm)
  try {
    const deadline = Date.now() + 5_000
    let snapshot: any
    for (;;) {
      const detail = await api(fixture, "GET", "/api/agent")
      assert.equal(detail.status, 200, JSON.stringify(detail.json))
      snapshot = detail.json.scheduler
      if (typeof snapshot.lastTickAt === "number") break
      if (Date.now() > deadline) throw new Error("the trigger scheduler never recorded a tick")
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.ok(snapshot.ticks >= 1)
    assert.equal(snapshot.processed, 0)
    assert.equal(snapshot.created, 0)
    assert.equal(snapshot.lastDispatchAt, null)
    assert.equal(typeof snapshot.lastSkipReason, "string")
  } finally {
    if (fixture.running.server.listening) await fixture.running.close()
  }
})

test("disabling triggers leaves no trigger scheduler and no agent scheduler field", async () => {
  const llm = scriptedLlm([])
  const fixture = await startCtrl(llm, { enabled: false })
  try {
    assert.equal(fixture.running.ctx.triggerScheduler, undefined)
    const detail = await api(fixture, "GET", "/api/agent")
    assert.equal(detail.status, 200, JSON.stringify(detail.json))
    assert.equal(detail.json.scheduler, undefined)
  } finally {
    if (fixture.running.server.listening) await fixture.running.close()
  }
})

after(async () => {
  for (const dir of scratch) await rmTree(dir)
})
