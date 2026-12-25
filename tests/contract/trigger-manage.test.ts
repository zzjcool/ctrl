import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { startServer } from "../../src/server/server.ts"
import type { RunningServer } from "../../src/server/server.ts"
import { CONTROL_PLANE_TOOL_NAMES } from "../../src/tools/index.ts"
import { rmTree } from "../support/scratch.ts"

interface ScriptStep {
  text?: string
  toolCalls?: Array<{ name: string; args: Record<string, unknown> }>
}

interface ApiReply {
  status: number
  json: any
  text: string
}

class ScriptedLlm implements LlmClient {
  readonly model = "fake-model"
  readonly requests: LlmCompleteRequest[] = []
  readonly queue: ScriptStep[] = []
  private calls = 0

  async complete(request: LlmCompleteRequest): Promise<LlmResponse> {
    this.requests.push(request)
    const step = this.queue.shift() ?? { text: "(no further script)" }
    const toolCalls = (step.toolCalls ?? []).map((call) => ({
      callId: `call-${++this.calls}`,
      name: call.name,
      args: call.args,
    }))
    return {
      text: step.text ?? "",
      toolCalls,
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: toolCalls.length > 0 ? "tool_calls" : "stop",
    }
  }
}

async function request(url: string, method: string, target: string, body?: unknown): Promise<ApiReply> {
  const response = await fetch(`${url}${target}`, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  let json: any
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: response.status, json, text }
}

async function waitFor(predicate: () => Promise<boolean> | boolean, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await predicate()) return
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

async function idle(url: string): Promise<void> {
  const deadline = Date.now() + 15_000
  for (;;) {
    const state = await request(url, "GET", "/api/agent")
    if (state.status === 200 && state.json?.turn?.running === false) return
    if (Date.now() > deadline) throw new Error("main turn never settled")
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

interface Harness {
  running: RunningServer
  llm: ScriptedLlm
  root: string
  workspace: string
  close(): Promise<void>
}

async function startHarness(): Promise<Harness> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-trigger-manage-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-trigger-manage-work-"))
  const llm = new ScriptedLlm()
  const running = await startServer({
    root,
    agent: "trigger-manage-contract",
    workspace,
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    dream: false,
    triggers: { enabled: false },
    createLlm: () => llm,
    focusRuntime: new FakeFocusActorRuntime(),
  })
  return {
    running,
    llm,
    root,
    workspace,
    async close(): Promise<void> {
      await running.close()
      await rmTree(root)
      await rmTree(workspace)
    },
  }
}

async function createTurn(h: Harness): Promise<{ id: string; trigger: any; tools: string[]; promptText: string }> {
  h.llm.queue.push(
    { toolCalls: [{ name: "tool_help", args: { names: ["trigger_manage"] } }] },
    {
      toolCalls: [
        {
          name: "trigger_manage",
          args: {
            action: "create",
            name: "contract trigger manage temp",
            schedule: { kind: "every", expr: "every 1h" },
            timezone: "UTC",
            template: { title: "临时触发器", goal: "验证 trigger_manage 工具", stages: ["准备", "收尾"] },
          },
        },
      ],
    },
    { text: "temp trigger created" },
  )
  const sent = await request(h.running.url, "POST", "/api/agent/messages", { text: "创建一个临时触发器" })
  assert.equal(sent.status, 202, sent.text)
  await waitFor(() => h.llm.requests.length >= 3, "first turn scripted responses")
  await idle(h.running.url)
  assert.equal(h.llm.queue.length, 0, "all first-turn steps ran")
  const first = h.llm.requests[0]
  const tools = (first?.tools ?? []).map((tool) => tool.name)
  assert.equal(tools.length, CONTROL_PLANE_TOOL_NAMES.length)
  assert.deepEqual(tools.slice().sort(), [...CONTROL_PLANE_TOOL_NAMES].sort())
  assert.equal(tools.filter((name) => name.startsWith("trigger")).join(","), "trigger_manage")
  const promptText = first?.messages.map((message) => JSON.stringify(message)).join("\n") ?? ""
  assert.match(promptText, /Scheduled Focus triggers are managed directly with trigger_manage/u)
  assert.match(promptText, /one control-plane tool/u)
  const trigger = h.running.ctx.triggers?.listTriggers().find((item) => item.name === "contract trigger manage temp")
  assert.ok(trigger !== undefined, "trigger_manage create created the temp trigger in the live service")
  assert.equal(trigger.template.stages.join(","), "准备,收尾")
  return { id: trigger.id, trigger, tools, promptText }
}

async function manageTurn(h: Harness, id: string): Promise<void> {
  h.llm.queue.push(
    { toolCalls: [{ name: "trigger_manage", args: { action: "update", id, name: "contract temp renamed", schedule: { expr: "every 2h" } } }] },
    { toolCalls: [{ name: "trigger_manage", args: { action: "pause", id } }] },
    { toolCalls: [{ name: "trigger_manage", args: { action: "resume", id } }] },
    { toolCalls: [{ name: "trigger_manage", args: { action: "runs", id, limit: 5 } }] },
    { toolCalls: [{ name: "trigger_manage", args: { action: "delete", id } }] },
    { text: "temp trigger cleaned up" },
  )
  const sent = await request(h.running.url, "POST", "/api/agent/messages", { text: "更新、暂停、恢复、看历史并删除临时触发器" })
  assert.equal(sent.status, 202, sent.text)
  await waitFor(() => h.llm.requests.length >= 9, "second turn scripted responses")
  await idle(h.running.url)
  await waitFor(async () => (await h.running.ctx.triggers?.listTriggers().some((item) => item.id === id)) === false, "temp trigger deleted")
  assert.equal(h.running.ctx.triggers?.listTriggers().some((item) => item.id === id), false)
  assert.equal(h.running.ctx.triggers?.listTriggers().some((item) => item.name === "contract temp renamed"), false)
}

function assertEvents(events: any): void {
  const toolEvents = (events.events as Array<{ type: string; data: Record<string, unknown> }>)
  const names = toolEvents
    .filter((event) => event.type === "tool_call")
    .map((event) => String((event.data as { name?: unknown }).name ?? (event.data as { tool?: unknown }).tool ?? ""))
  assert.equal(names.filter((name) => name === "tool_help").length, 1)
  assert.equal(names.filter((name) => name === "trigger_manage").length, 6)
  const results = toolEvents
    .filter((event) => event.type === "tool_result")
    .map((event) => String((event.data as { output?: unknown }).output ?? ""))
  assert.ok(results.some((output) => output.includes("trigger_manage —") && output.includes("parameters:")), "tool_help manual returned trigger_manage schema")
  assert.ok(results.some((output) => output.includes("\"created\":true")), "create tool result returned structured JSON")
  assert.ok(results.some((output) => output.includes("\"deleted\":true")), "delete tool result returned structured JSON")
}

test("main receives trigger_manage in its tool list and prompt, and manages a temp trigger through real turns", async () => {
  const h = await startHarness()
  try {
    const created = await createTurn(h)
    assert.ok(created.trigger.nextRunAt !== null)
    await manageTurn(h, created.id)
    const events = await request(h.running.url, "GET", "/api/agent/events?since=0")
    assert.equal(events.status, 200, events.text)
    assertEvents(events.json)
  } finally {
    await h.close()
  }
})
