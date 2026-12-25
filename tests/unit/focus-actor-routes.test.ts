import assert from "node:assert/strict"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { FOCUS_STAGE_MAX_NAME_HARD, FOCUS_STAGE_MAX_NAME_LENGTH } from "../../src/focus/stage.ts"
import { MAX_FOCUS_TITLE, MAX_FOCUS_TITLE_HARD } from "../../src/kernel/focus/state.ts"
import { createActorFocus, updateActorFocusState } from "../../src/memory/focus-actor-ledger.ts"
import { actorViewPatch } from "../../src/server/focus-actor-routes.ts"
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

function diskSessionLines(): unknown[] {
  return [
    { type: "session", version: 3, id: "s1", timestamp: "2026-12-14T16:21:21.347Z", cwd: "/work" },
    {
      type: "message",
      id: "e1",
      parentId: null,
      timestamp: "2026-12-14T16:21:44.000Z",
      message: { role: "user", content: [{ type: "text", text: "开始干活" }], timestamp: 1 },
    },
    {
      type: "message",
      id: "e2",
      parentId: "e1",
      timestamp: "2026-12-14T16:21:50.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "先看现状" },
          { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "npm test" } },
        ],
        model: "workbuddy/deepseek-v4.1-flash",
        usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 0 },
        stopReason: "toolUse",
        timestamp: 1,
      },
    },
    {
      type: "message",
      id: "e3",
      parentId: null,
      timestamp: "2026-12-14T16:21:51.000Z",
      message: {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "bash",
        content: [{ type: "text", text: "测试通过" }],
        isError: false,
        timestamp: 1,
      },
    },
  ]
}

function diskFallbackUsage(model: string): Record<string, unknown> {
  return {
    calls: 1,
    promptTokens: 100,
    completionTokens: 20,
    cachedTokens: 30,
    steps: 1,
    cacheRate: 0.3,
    thoughtTokens: 0,
    totalTokens: 120,
    durationMs: 0,
    avgMs: 0,
    ttftMs: null,
    okCalls: 1,
    errorCalls: 0,
    byAgent: [
      {
        agentKind: "focus",
        calls: 1,
        promptTokens: 100,
        completionTokens: 20,
        cachedTokens: 30,
        cacheRate: 0.3,
        thoughtTokens: 0,
        totalTokens: 120,
        durationMs: 0,
        avgMs: 0,
        ttftMs: null,
        ttftSamples: 0,
        okCalls: 1,
        errorCalls: 0,
      },
    ],
    models: [
      {
        model,
        calls: 1,
        promptTokens: 100,
        completionTokens: 20,
        cachedTokens: 30,
        cacheRate: 0.3,
        durationMs: 0,
        avgMs: 0,
      },
    ],
  }
}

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
    stages: ["调研", "实现", "验收"],
    repo: "ctrl",
    checks: [{ kind: "command", run: "npm test" }],
    ...extra,
  })
  return focus.id
}

test("the panel attaches blocker summaries to a queued focus waiting on prerequisites", async () => {
  const prerequisite = await openFocus({ title: "修 Runnel Mac 红绿灯越界", stages: ["调研", "修复"] })
  const queued = await openFocus({
    title: "Runnel Liquid Glass 重构",
    goal: "wait for the shell fix",
    stages: ["调研", "重构"],
    dependsOn: [prerequisite],
  })
  try {
    const panel = await send("GET", "/api/v1/focus?view=panel&finished=0")
    assert.equal(panel.status, 200, panel.text)
    const row = (panel.json.items as Array<Record<string, any>>).find((entry) => entry.id === queued)
    assert.ok(row !== undefined, "the queued focus stays in the panel")
    assert.equal(row.state, "queued")
    assert.deepEqual(row.dependsOn, [prerequisite])
    assert.deepEqual(row.waitingOn, [prerequisite])
    assert.deepEqual(row.waitingOnFocus, [{ id: prerequisite, title: "修 Runnel Mac 红绿灯越界", state: "waiting" }])
  } finally {
    await send("POST", `/api/v1/focus/${queued}/drop`, { reason: "test cleanup" })
    await send("POST", `/api/v1/focus/${prerequisite}/drop`, { reason: "test cleanup" })
  }
})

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

test("amend routes append as steer and redirect as redirect while validating input and focus", async () => {
  const id = await openFocus()
  const appended = await send("POST", `/api/v1/focus/${id}/amend`, { text: "  add tests  " })
  assert.equal(appended.status, 200, appended.text)
  assert.equal(appended.json.ok, true)
  assert.equal(appended.json.focusId, id)
  assert.equal(appended.json.item.id, id)
  assert.equal(appended.json.message.text, "add tests")
  assert.equal(appended.json.message.mode, "steer")
  assert.equal(fixture.runtime.messagesOf(id).at(-1)?.mode, "steer")
  const redirected = await send("POST", `/api/v1/focus/${id}/amend`, { text: "new direction", mode: "redirect" })
  assert.equal(redirected.status, 200, redirected.text)
  assert.equal(redirected.json.focusId, id)
  assert.equal(redirected.json.message.mode, "redirect")
  assert.equal(fixture.runtime.messagesOf(id).at(-1)?.mode, "redirect")
  const legacy = await send("POST", `/api/focus/${id}/amend`, { text: "legacy path", mode: "append" })
  assert.equal(legacy.status, 200, legacy.text)
  assert.equal(legacy.json.message.mode, "steer")
  const empty = await send("POST", `/api/v1/focus/${id}/amend`, { text: "   " })
  assert.equal(empty.status, 400)
  const badMode = await send("POST", `/api/v1/focus/${id}/amend`, { text: "hi", mode: "shout" })
  assert.equal(badMode.status, 400)
  const missing = await send("POST", "/api/v1/focus/foc-nope/amend", { text: "hi" })
  assert.equal(missing.status, 404)
  const wrongMethod = await send("GET", `/api/v1/focus/${id}/amend`)
  assert.equal(wrongMethod.status, 405)
  const dropped = await send("POST", `/api/v1/focus/${id}/drop`, { reason: "test cleanup" })
  assert.equal(dropped.status, 200, dropped.text)
})

test("events return the actor view with persisted messages and a bounded limit", async () => {
  const id = await openFocus({ maxSteps: 8, tokenBudget: 4000, deployRequired: true })
  await send("POST", `/api/v1/focus/${id}/messages`, { text: "first" })
  await send("POST", `/api/v1/focus/${id}/messages`, { text: "second" })
  const reply = await send("GET", `/api/v1/focus/${id}/events`)
  assert.equal(reply.status, 200, reply.text)
  for (const key of ["id", "actorState", "actorStatus", "stageSummary", "deliverable", "repo", "checks", "deployRequired", "activeSubagents", "usage", "messages"]) {
    assert.ok(Object.hasOwn(reply.json, key), `events view names ${key}`)
  }
  assert.equal(reply.json.deliverable, "")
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

test("a done focus exposes its deliverable on events and the focus list while an old done focus stays empty", async () => {
  const db = fixture.running.ctx.memory.handle()
  assert.ok(db, "the server wires the memory database")
  const id = "foc-deliverable-routes"
  const deliverable = "## 做了什么\n- 加了交付产物\n\n产物：`src/web/public/focus-detail.js`"
  createActorFocus(db, {
    id,
    title: "deliverable focus",
    goal: "show what was delivered",
    cwd: fixture.workspace,
    sessionDir: path.join(fixture.root, "focus-deliverable", id, "pi"),
    checks: [],
    deployRequired: false,
  })
  updateActorFocusState(db, id, "done", { evidence: [], deliverable, now: "2026-12-15T10:00:00.000Z" })
  const oldId = "foc-deliverable-legacy"
  createActorFocus(db, {
    id: oldId,
    title: "legacy done focus",
    goal: "done before deliverable existed",
    cwd: fixture.workspace,
    sessionDir: path.join(fixture.root, "focus-deliverable", oldId, "pi"),
    checks: [],
    deployRequired: false,
  })
  updateActorFocusState(db, oldId, "done", { evidence: [], now: "2026-12-15T10:01:00.000Z" })
  const events = await send("GET", `/api/v1/focus/${id}/events`)
  assert.equal(events.status, 200, events.text)
  assert.equal(events.json.deliverable, deliverable)
  const legacyEvents = await send("GET", `/api/v1/focus/${oldId}/events`)
  assert.equal(legacyEvents.status, 200, legacyEvents.text)
  assert.equal(legacyEvents.json.deliverable, "")
  const list = await send("GET", "/api/v1/focus?all=1&limit=all")
  assert.equal(list.status, 200, list.text)
  const item = (list.json.items as Array<Record<string, unknown>>).find((entry) => entry.id === id)
  assert.equal(item?.deliverable, deliverable)
  const legacyItem = (list.json.items as Array<Record<string, unknown>>).find((entry) => entry.id === oldId)
  assert.equal(Object.hasOwn(legacyItem ?? {}, "deliverable"), false)
})

test("events surface the disk session activity, model and usage fallback", async () => {
  const db = fixture.running.ctx.memory.handle()
  assert.ok(db, "the server wires the memory database")
  const id = "foc-disk-session"
  const sessionDir = path.join(fixture.root, "focus-disk", id, "pi")
  createActorFocus(db, {
    id,
    title: "disk session",
    goal: "read the pi session log",
    cwd: fixture.workspace,
    sessionDir,
    checks: [],
    deployRequired: false,
    now: new Date("2026-12-14T16:00:00.000Z").toISOString(),
  })
  const first = await send("GET", `/api/v1/focus/${id}/events`)
  assert.equal(first.status, 200, first.text)
  assert.deepEqual(first.json.activity, [])
  assert.equal(first.json.model, null)
  assert.equal(first.json.usage.calls, 0)
  await mkdir(sessionDir, { recursive: true })
  const lines = diskSessionLines()
  await writeFile(path.join(sessionDir, "2026-12-14T16-21-21-347Z_s1.jsonl"), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`)
  const second = await send("GET", `/api/v1/focus/${id}/events`)
  assert.equal(second.status, 200, second.text)
  assert.equal(second.json.model, "workbuddy/deepseek-v4.1-flash")
  assert.deepEqual(second.json.activity.map((entry: Record<string, unknown>) => entry.kind), ["user", "thinking", "tool_call", "tool_result"])
  assert.equal(second.json.activity[2].toolName, "bash")
  assert.equal(second.json.activity[2].args, '{"command":"npm test"}')
  assert.equal(second.json.activity[3].text, "测试通过")
  assert.deepEqual(second.json.usage, diskFallbackUsage("workbuddy/deepseek-v4.1-flash"))
  const legacy = await send("GET", `/api/focus/${id}/events`)
  assert.deepEqual(legacy.json.activity, second.json.activity)
  assert.equal(legacy.json.model, second.json.model)
})

test("open and update routes bind and replace stages, reject invalid lists and list them on read", async () => {
  const opened = await send("POST", "/api/v1/focus", {
    title: "staged route",
    goal: "ship with stages",
    stages: [" 调研 ", "实现", "验收"],
  })
  assert.equal(opened.status, 200, opened.text)
  assert.deepEqual(opened.json.item.stages, ["调研", "实现", "验收"])
  assert.equal(opened.json.item.stageCurrent, "调研")
  const id = String(opened.json.item.id)
  const events = await send("GET", `/api/v1/focus/${id}/events`)
  assert.equal(events.status, 200, events.text)
  assert.deepEqual(events.json.stages, ["调研", "实现", "验收"])
  assert.equal(events.json.stageCurrent, "调研")
  const updated = await send("POST", `/api/v1/focus/${id}/update`, { stages: ["设计", "编码"] })
  assert.equal(updated.status, 200, updated.text)
  assert.deepEqual(updated.json.item.stages, ["设计", "编码"])
  assert.equal(updated.json.item.stageCurrent, "设计")
  const badOpen = await send("POST", "/api/v1/focus", { title: "bad", goal: "bad", stages: ["好", "a*b"] })
  assert.equal(badOpen.status, 400)
  assert.match(badOpen.text, /valid stages/u)
  const missingStages = await send("POST", "/api/v1/focus", { title: "missing", goal: "no stages" })
  assert.equal(missingStages.status, 400)
  assert.match(missingStages.text, /stages 必填/u)
  const badUpdate = await send("POST", `/api/v1/focus/${id}/update`, { stages: ["只有一个"] })
  assert.equal(badUpdate.status, 400)
  const after = await send("GET", `/api/v1/focus/${id}/events`)
  assert.deepEqual(after.json.stages, ["设计", "编码"])
  const actors = fixture.running.ctx.focusActors
  assert.ok(actors)
  const stageTool = actors.createToolsForFocus(id).find((tool) => tool.name === "focus_stage")
  assert.ok(stageTool, "focus_stage is registered for the focus session")
  const moved = await stageTool.execute(
    { advance: true },
    { cwd: "/tmp", allowBash: false, timeoutMs: 0, maxOutputChars: 0 },
  )
  assert.equal(moved.ok, true, moved.output)
  assert.match(moved.output, /2\/2 编码/u)
  assert.equal(actors.inspectFocus(id)?.stageCurrent, "编码")
  const movedEvents = await send("GET", `/api/v1/focus/${id}/events`)
  assert.equal(movedEvents.status, 200, movedEvents.text)
  assert.equal(movedEvents.json.stageCurrent, "编码")
  const movedList = await send("GET", "/api/v1/focus?all=1&limit=all")
  const movedRow = (movedList.json.items as Array<Record<string, unknown>>).find((item) => item.id === id)
  assert.equal(movedRow?.stageCurrent, "编码")
})

test("open, update and message reopen routes share the 24→32 stage name buffer", async () => {
  const stageNominal = "查tdmq-cloud 1.8 限流配置验证报告"
  const stageNominalPlus = `${stageNominal}!`
  const stageHard = `${stageNominal}${"验".repeat(FOCUS_STAGE_MAX_NAME_HARD - Array.from(stageNominal).length)}`
  const stageOver = `${stageHard}!`
  assert.equal(Array.from(stageNominal).length, FOCUS_STAGE_MAX_NAME_LENGTH)
  assert.equal(Array.from(stageNominalPlus).length, FOCUS_STAGE_MAX_NAME_LENGTH + 1)
  assert.equal(Array.from(stageHard).length, FOCUS_STAGE_MAX_NAME_HARD)
  assert.equal(Array.from(stageOver).length, FOCUS_STAGE_MAX_NAME_HARD + 1)
  const assertStageOverError = (text: string): void => {
    assert.ok(text.includes(`当前 ${FOCUS_STAGE_MAX_NAME_HARD + 1} 字，超过上限（提示上限 ${FOCUS_STAGE_MAX_NAME_LENGTH} 字，实际可接受至 ${FOCUS_STAGE_MAX_NAME_HARD} 字；超出 1 字）`), text)
    assert.ok(text.includes(`has ${FOCUS_STAGE_MAX_NAME_HARD + 1} characters, hint max ${FOCUS_STAGE_MAX_NAME_LENGTH}, hard max ${FOCUS_STAGE_MAX_NAME_HARD}`), text)
    assert.ok(text.includes(stageOver), text)
    assert.ok(text.includes(`请缩短到 ≤${FOCUS_STAGE_MAX_NAME_LENGTH} 字`), text)
    assert.ok(text.includes(`容错上限 ${FOCUS_STAGE_MAX_NAME_HARD} 字`), text)
  }
  const overOpen = await send("POST", "/api/v1/focus", {
    title: "over stage",
    goal: "ship",
    stages: ["查tdmq-cloud 1.8", stageOver],
  })
  assert.equal(overOpen.status, 400)
  assert.match(overOpen.text, /stages\[1\].*第 2 项/u)
  assertStageOverError(overOpen.text)
  const opened = await send("POST", "/api/v1/focus", {
    title: "max stage",
    goal: "ship",
    stages: ["查tdmq-cloud 1.8", stageNominalPlus],
  })
  assert.equal(opened.status, 200, opened.text)
  assert.deepEqual(opened.json.item.stages, ["查tdmq-cloud 1.8", stageNominalPlus])
  const id = String(opened.json.item.id)
  const overUpdate = await send("POST", `/api/v1/focus/${id}/update`, { stages: ["查现状", stageOver] })
  assert.equal(overUpdate.status, 400)
  assertStageOverError(overUpdate.text)
  const before = await send("GET", `/api/v1/focus/${id}/events`)
  assert.deepEqual(before.json.stages, ["查tdmq-cloud 1.8", stageNominalPlus])
  const okUpdate = await send("POST", `/api/v1/focus/${id}/update`, { stages: ["查现状", stageHard] })
  assert.equal(okUpdate.status, 200, okUpdate.text)
  assert.deepEqual(okUpdate.json.item.stages, ["查现状", stageHard])
  const completed = await send("POST", `/api/v1/focus/${id}/complete`, { summary: "done" })
  assert.equal(completed.status, 200, completed.text)
  const overReopen = await send("POST", `/api/v1/focus/${id}/messages`, {
    text: "again",
    reopen: true,
    stages: ["查现状", stageOver],
  })
  assert.equal(overReopen.status, 400)
  assertStageOverError(overReopen.text)
  const okReopen = await send("POST", `/api/v1/focus/${id}/messages`, {
    text: "again",
    reopen: true,
    stages: ["查现状", stageHard],
  })
  assert.equal(okReopen.status, 200, okReopen.text)
  const after = await send("GET", `/api/v1/focus/${id}/events`)
  assert.deepEqual(after.json.stages, ["查现状", stageHard])
  const dropped = await send("POST", `/api/v1/focus/${id}/drop`, { reason: "test cleanup" })
  assert.equal(dropped.status, 200, dropped.text)
})

test("focus actor open route accepts the title buffer up to hard and rejects hard+1", async () => {
  const body = (title: string) => ({ title, goal: "title buffer", stages: ["调研", "实现"] })
  const overTitle = "题".repeat(MAX_FOCUS_TITLE_HARD + 1)
  const refused = await send("POST", "/api/v1/focus", body(overTitle))
  assert.equal(refused.status, 400)
  assert.ok(refused.text.includes(`title 当前 ${MAX_FOCUS_TITLE_HARD + 1} 字，超过上限（提示上限 ${MAX_FOCUS_TITLE} 字，实际可接受至 ${MAX_FOCUS_TITLE_HARD} 字；超出 1 字）`), refused.text)
  assert.ok(refused.text.includes(`has ${MAX_FOCUS_TITLE_HARD + 1} characters, hint max ${MAX_FOCUS_TITLE}, hard max ${MAX_FOCUS_TITLE_HARD}`), refused.text)
  assert.ok(refused.text.includes(`容错上限 ${MAX_FOCUS_TITLE_HARD} 字`), refused.text)
  const accepted = await send("POST", "/api/v1/focus", body("题".repeat(MAX_FOCUS_TITLE + 1)))
  assert.equal(accepted.status, 200, accepted.text)
  assert.equal(Array.from(String(accepted.json.item.title)).length, MAX_FOCUS_TITLE + 1)
  const atHard = await send("POST", "/api/v1/focus", body("题".repeat(MAX_FOCUS_TITLE_HARD)))
  assert.equal(atHard.status, 200, atHard.text)
  assert.equal(Array.from(String(atHard.json.item.title)).length, MAX_FOCUS_TITLE_HARD)
  for (const reply of [accepted, atHard]) {
    await send("POST", `/api/v1/focus/${reply.json.item.id}/drop`, { reason: "test cleanup" })
  }
})

test("open routes accept role, reject unknown roles and keep the snapshot after role edits and deletion", async () => {
  const db = fixture.running.ctx.memory.handle()
  assert.ok(db, "the server wires the memory database")
  const roleId = "role-route-test"
  const now = "2026-12-15T10:00:00.000Z"
  db.prepare(
    "INSERT INTO roles(id, name, description, system_prompt, skills_json, mcp_servers_json, extensions_json, created_at, updated_at) VALUES (?, ?, ?, ?, '[]', '[]', '[]', ?, ?)",
  ).run(roleId, "route-reviewer", "reviews", "只做审查", now, now)
  const opened = await send("POST", "/api/v1/focus", {
    title: "role route",
    goal: "open with role",
    stages: ["调研", "实现"],
    role: roleId,
  })
  assert.equal(opened.status, 200, opened.text)
  assert.equal(opened.json.item.roleId, roleId)
  assert.equal(opened.json.item.roleName, "route-reviewer")
  const id = String(opened.json.item.id)
  const events = await send("GET", `/api/v1/focus/${id}/events`)
  assert.equal(events.status, 200, events.text)
  assert.equal(events.json.roleId, roleId)
  assert.equal(events.json.roleName, "route-reviewer")
  assert.equal(JSON.stringify(events.json).includes("只做审查"), false)
  const missing = await send("POST", "/api/v1/focus", {
    title: "missing role",
    goal: "must fail",
    stages: ["调研", "实现"],
    role: "ghost-role",
  })
  assert.equal(missing.status, 400)
  assert.match(missing.text, /role not found/u)
  const alias = await send("POST", "/api/v1/focus", {
    title: "alias role",
    goal: "must fail",
    stages: ["调研", "实现"],
    role_id: roleId,
  })
  assert.equal(alias.status, 400)
  const blank = await send("POST", "/api/v1/focus", {
    title: "blank role",
    goal: "must fail",
    stages: ["调研", "实现"],
    role: "  ",
  })
  assert.equal(blank.status, 400)
  db.prepare("UPDATE roles SET name = ?, system_prompt = ? WHERE id = ?").run("renamed-role", "新指令", roleId)
  const afterPatch = await send("GET", `/api/v1/focus/${id}/events`)
  assert.equal(afterPatch.json.roleName, "route-reviewer")
  db.prepare("DELETE FROM roles WHERE id = ?").run(roleId)
  const afterDelete = await send("GET", `/api/v1/focus/${id}/events`)
  assert.equal(afterDelete.json.roleId, roleId)
  assert.equal(afterDelete.json.roleName, "route-reviewer")
  const list = await send("GET", "/api/v1/focus?all=1&limit=all")
  const item = (list.json.items as Array<Record<string, unknown>>).find((entry) => entry.id === id)
  assert.equal(item?.roleId, roleId)
  assert.equal(item?.roleName, "route-reviewer")
})

test("abort stops the running turn, reports missing focuses and refuses other methods", async () => {
  const id = await openFocus()
  fixture.runtime.setScript(id, () => new Promise<void>(() => undefined))
  const sent = await send("POST", `/api/v1/focus/${id}/messages`, { text: "hold the turn open" })
  assert.equal(sent.status, 200, sent.text)
  await waitFor(() => fixture.running.ctx.focusActors?.inspectFocus(id)?.actorStatus === "running", "the actor is running")
  const aborted = await send("POST", `/api/v1/focus/${id}/abort`)
  assert.equal(aborted.status, 200, aborted.text)
  assert.deepEqual(aborted.json, { ok: true, focusId: id })
  await waitFor(() => fixture.running.ctx.focusActors?.inspectFocus(id)?.actorStatus === "idle", "the actor is idle after abort")
  const legacy = await send("POST", `/api/focus/${id}/abort`)
  assert.equal(legacy.status, 200, legacy.text)
  assert.equal(legacy.json.ok, true)
  const missing = await send("POST", "/api/v1/focus/foc-nope/abort")
  assert.equal(missing.status, 404)
  const wrongMethod = await send("GET", `/api/v1/focus/${id}/abort`)
  assert.equal(wrongMethod.status, 405)
})

test("focus views expose trigger origin only when the focus came from a trigger", async () => {
  const triggered = await openFocus({ triggerId: "trg-route", triggerName: "路由触发器" })
  const plain = await openFocus()
  const events = await send("GET", `/api/v1/focus/${triggered}/events`)
  assert.equal(events.status, 200, events.text)
  assert.equal(events.json.triggerId, "trg-route")
  assert.equal(events.json.triggerName, "路由触发器")
  const detail = await send("GET", `/api/v1/focus/${triggered}`)
  assert.equal(detail.status, 200, detail.text)
  assert.equal(detail.json.item.triggerId, "trg-route")
  assert.equal(detail.json.item.triggerName, "路由触发器")
  const list = await send("GET", "/api/v1/focus?all=1&limit=all")
  const item = (list.json.items as Array<Record<string, unknown>>).find((entry) => entry.id === triggered)
  assert.equal(item?.triggerId, "trg-route")
  assert.equal(item?.triggerName, "路由触发器")
  const plainDetail = await send("GET", `/api/v1/focus/${plain}`)
  assert.equal(plainDetail.status, 200, plainDetail.text)
  assert.equal(Object.hasOwn(plainDetail.json.item, "triggerId"), false)
  assert.equal(Object.hasOwn(plainDetail.json.item, "triggerName"), false)
  const plainEvents = await send("GET", `/api/v1/focus/${plain}/events`)
  assert.equal(Object.hasOwn(plainEvents.json, "triggerId"), false)
  const db = fixture.running.ctx.memory.handle()
  assert.ok(db, "the server wires the memory database")
  const patch = actorViewPatch(db, triggered)
  assert.equal(patch.triggerId, "trg-route")
  assert.equal(patch.triggerName, "路由触发器")
  const plainPatch = actorViewPatch(db, plain)
  assert.equal(Object.hasOwn(plainPatch, "triggerId"), false)
  assert.equal(Object.hasOwn(plainPatch, "triggerName"), false)
})
