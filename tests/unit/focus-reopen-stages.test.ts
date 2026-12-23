import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import type { ToolContext, ToolSpec } from "../../src/engine/types.ts"
import { FocusGuardrails } from "../../src/focus/guardrails.ts"
import { createMainFocusTools } from "../../src/focus/main-tools.ts"
import { createFocusActorService } from "../../src/focus/service.ts"
import { buildFocusSystemPrompt } from "../../src/focus/service-helpers.ts"
import { FOCUS_STAGE_MAX_NAME_HARD, FOCUS_STAGE_MAX_NAME_LENGTH, FOCUS_STAGE_MAX_STAGES, FOCUS_STAGE_MAX_STAGES_HARD, focusStageResult } from "../../src/focus/stage.ts"
import { getActorFocus } from "../../src/memory/focus-actor-ledger.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { actorViewPatch } from "../../src/server/focus-actor-routes.ts"
import { agentSystemPrompt } from "../../src/server/routes.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { rmTree, rmTreeSync } from "../support/scratch.ts"

const CTX: ToolContext = { cwd: "/tmp", allowBash: false, timeoutMs: 0, maxOutputChars: 0 }

interface Harness {
  db: ReturnType<typeof openMemoryDb>
  service: ReturnType<typeof createFocusActorService>
  runtime: FakeFocusActorRuntime
  tools: ToolSpec[]
  home: string
  tool(name: string): ToolSpec
  focusTool(focusId: string, name: string): ToolSpec
  open(title: string, stages?: string[]): Promise<string>
  close(): void
}

function harness(): Harness {
  const home = mkdtempSync(join(tmpdir(), "ctrl-focus-reopen-stages-"))
  const db = openMemoryDb(":memory:")
  const runtime = new FakeFocusActorRuntime()
  const service = createFocusActorService({
    db,
    agentHome: home,
    defaultWorkspace: "/workspace",
    runtime,
    guardrails: new FocusGuardrails({ db }),
    verifyChecks: async () => ({ passed: true, outcomes: [], evidence: [] }),
    dispatchSubagent: async () => ({ ok: true }),
    readSubagents: () => [],
    stopSubagent: async (jobId) => ({ ok: true, detail: `stopped ${jobId}` }),
  })
  const tools = createMainFocusTools(service)
  const focusOpen = (title: string, stagesValue?: string[]): Promise<string> => {
    const stages = stagesValue ?? ["走查", "实现", "部署"]
    return service.openFocus({ title, goal: `${title} goal`, stages }).then((focus) => focus.id)
  }
  return {
    db,
    service,
    runtime,
    tools,
    home,
    tool(name) {
      const found = tools.find((entry) => entry.name === name)
      assert.ok(found, `missing main tool ${name}`)
      return found
    },
    focusTool(focusId, name) {
      const found = service.createToolsForFocus(focusId).find((entry) => entry.name === name)
      assert.ok(found, `missing focus tool ${name}`)
      return found
    },
    open: focusOpen,
    close() {
      db.close()
      rmTreeSync(home)
    },
  }
}

function openedFocusId(output: string): string {
  const match = output.match(/opened focus (\S+):/u)
  if (match === null) throw new Error(output)
  return match[1] ?? ""
}

test("focus_open requires stages and focus_message exposes optional stages", async () => {
  const h = harness()
  try {
    const open = h.tool("focus_open")
    const openSchema = open.parameters as { properties?: Record<string, Record<string, unknown>>; required?: string[] }
    const openStages = openSchema.properties?.stages
    assert.ok(openStages, "focus_open schema carries stages")
    assert.ok(Array.isArray(openSchema.required), "focus_open schema keeps a required list")
    const itemsSchema = openSchema.properties?.items as { items?: { required?: string[] } } | undefined
    assert.ok(
      itemsSchema?.items?.required?.includes("stages"),
      "focus_open items schema requires stages",
    )
    const missing = await open.execute({ title: "no stages", goal: "must fail" }, CTX)
    assert.equal(missing.ok, false)
    assert.match(missing.output, /stages 必填/u)
    const message = h.tool("focus_message")
    const messageSchema = message.parameters as {
      properties?: Record<string, Record<string, unknown>>
      required?: string[]
      additionalProperties?: unknown
    }
    const messageStages = messageSchema.properties?.stages
    assert.ok(messageStages, "focus_message schema carries optional stages")
    assert.equal(messageStages.type, "array")
    assert.equal(messageSchema.additionalProperties, false)
    assert.equal(Array.isArray(messageSchema.required) && messageSchema.required.includes("stages"), false)
    const opened = await open.execute({ title: "with stages", goal: "ok", stages: ["走查", "实现"] }, CTX)
    assert.equal(opened.ok, true, opened.output)
    assert.ok(openedFocusId(opened.output).startsWith("foc-"))
  } finally {
    h.close()
  }
})

test("focus_message reopen with stages replaces stages and resets progress on the same session", async () => {
  const h = harness()
  try {
    const id = await h.open("staged reopen", ["走查", "实现", "部署"])
    const before = getActorFocus(h.db, id)
    assert.ok(before !== undefined)
    const completed = await h.service.completeFocusByHuman(id, "finished")
    assert.equal(completed.ok, true, completed.ok ? "" : completed.error)
    assert.equal(getActorFocus(h.db, id)?.actorState, "done")
    assert.equal(getActorFocus(h.db, id)?.stageCurrent, "部署")
    const reopened = await h.tool("focus_message").execute(
      { focus_id: id, text: "continue with new stages", reopen: true, stages: ["定位", "修改", "验证"] },
      CTX,
    )
    assert.equal(reopened.ok, true, reopened.output)
    assert.match(reopened.output, /delivered to focus/u)
    const after = getActorFocus(h.db, id)
    assert.ok(after !== undefined)
    assert.equal(after.actorState, "active")
    assert.deepEqual(after.stages, ["定位", "修改", "验证"])
    assert.equal(after.stageCurrent, "定位")
    assert.equal(after.sessionDir, before.sessionDir)
    const progress = focusStageResult(after.stages ?? [], after.stageCurrent ?? "")
    assert.equal(progress.progress, "1/3 定位")
    const patch = actorViewPatch(h.db, id)
    assert.ok(["doing", "open", "waiting"].includes(String(patch.state)), `projected state is ${String(patch.state)}`)
    assert.equal(patch.stageCurrent, "定位")
    assert.deepEqual(patch.stages, ["定位", "修改", "验证"])
    const inspected = await h.tool("focus_inspect").execute({ focus_id: id }, CTX)
    assert.equal(inspected.ok, true, inspected.output)
    const view = JSON.parse(inspected.output) as Record<string, unknown>
    assert.equal(view.actorState, "active")
    assert.equal(view.stageCurrent, "定位")
    assert.deepEqual(view.stages, ["定位", "修改", "验证"])
  } finally {
    h.close()
  }
})

test("focus_message reopen without stages keeps the list and resets to the first stage", async () => {
  const h = harness()
  try {
    const id = await h.open("plain reopen", ["走查", "实现", "部署"])
    const completed = await h.service.completeFocusByHuman(id, "finished")
    assert.equal(completed.ok, true, completed.ok ? "" : completed.error)
    assert.equal(getActorFocus(h.db, id)?.stageCurrent, "部署")
    const reopened = await h.tool("focus_message").execute(
      { focus_id: id, text: "continue", reopen: true },
      CTX,
    )
    assert.equal(reopened.ok, true, reopened.output)
    const after = getActorFocus(h.db, id)
    assert.equal(after?.actorState, "active")
    assert.deepEqual(after?.stages, ["走查", "实现", "部署"])
    assert.equal(after?.stageCurrent, "走查")
    assert.notEqual(after?.stageCurrent, "部署")
    const droppedId = await h.open("dropped reopen", ["准备", "收尾"])
    const dropped = await h.service.dropFocus(droppedId, "stop", "human")
    assert.equal(dropped.ok, true, dropped.ok ? "" : dropped.error)
    assert.equal(getActorFocus(h.db, droppedId)?.stageCurrent, "收尾")
    const revived = await h.tool("focus_message").execute(
      { focus_id: droppedId, text: "resume", reopen: true },
      CTX,
    )
    assert.equal(revived.ok, true, revived.output)
    assert.equal(getActorFocus(h.db, droppedId)?.actorState, "active")
    assert.equal(getActorFocus(h.db, droppedId)?.stageCurrent, "准备")
  } finally {
    h.close()
  }
})

test("focus_message rejects stages without reopen and rejects hard+1 stage lists", async () => {
  const h = harness()
  try {
    const id = await h.open("reject stages", ["走查", "实现", "部署"])
    const moved = await h.focusTool(id, "focus_stage").execute({ current: "实现" }, CTX)
    assert.equal(moved.ok, true, moved.output)
    const noReopen = await h.tool("focus_message").execute(
      { focus_id: id, text: "x", stages: ["定位", "修改"] },
      CTX,
    )
    assert.equal(noReopen.ok, false)
    assert.match(noReopen.output, /stages requires reopen=true on focus_message; use focus_update to replace stages/u)
    const explicitFalse = await h.tool("focus_message").execute(
      { focus_id: id, text: "x", reopen: false, stages: ["定位", "修改"] },
      CTX,
    )
    assert.equal(explicitFalse.ok, false)
    assert.match(explicitFalse.output, /stages requires reopen=true/u)
    const invalidLists: unknown[] = [
      ["只有一个"],
      ["好", "a*b"],
      ["好", "好"],
    ]
    for (const stages of invalidLists) {
      const result = await h.tool("focus_message").execute(
        { focus_id: id, text: "x", reopen: true, stages },
        CTX,
      )
      assert.equal(result.ok, false, JSON.stringify(stages))
      assert.match(result.output, /valid stages/u)
    }
    const countOver = FOCUS_STAGE_MAX_STAGES_HARD + 1
    const many = await h.tool("focus_message").execute(
      {
        focus_id: id,
        text: "x",
        reopen: true,
        stages: Array.from({ length: countOver }, (_, index) => `阶段${index}`),
      },
      CTX,
    )
    assert.equal(many.ok, false, many.output)
    assert.ok(many.output.includes(`stages 收到 当前 ${countOver} 项，超过上限（提示上限 ${FOCUS_STAGE_MAX_STAGES} 项，实际可接受至 ${FOCUS_STAGE_MAX_STAGES_HARD} 项；超出 1 项）`), many.output)
    assert.ok(many.output.includes(`has ${countOver} entries, hint max ${FOCUS_STAGE_MAX_STAGES}, hard max ${FOCUS_STAGE_MAX_STAGES_HARD}`), many.output)
    assert.ok(many.output.includes(`最多 ${FOCUS_STAGE_MAX_STAGES} 项`), many.output)
    const overName = "限".repeat(FOCUS_STAGE_MAX_NAME_HARD + 1)
    const long = await h.tool("focus_message").execute(
      { focus_id: id, text: "x", reopen: true, stages: ["好", overName] },
      CTX,
    )
    assert.equal(long.ok, false, long.output)
    assert.match(long.output, /stages\[1\].*第 2 项/u)
    assert.ok(long.output.includes(`当前 ${FOCUS_STAGE_MAX_NAME_HARD + 1} 字，超过上限（提示上限 ${FOCUS_STAGE_MAX_NAME_LENGTH} 字，实际可接受至 ${FOCUS_STAGE_MAX_NAME_HARD} 字；超出 1 字）`), long.output)
    assert.ok(long.output.includes(`has ${FOCUS_STAGE_MAX_NAME_HARD + 1} characters, hint max ${FOCUS_STAGE_MAX_NAME_LENGTH}, hard max ${FOCUS_STAGE_MAX_NAME_HARD}`), long.output)
    assert.ok(long.output.includes(`请缩短到 ≤${FOCUS_STAGE_MAX_NAME_LENGTH} 字`), long.output)
    assert.ok(long.output.includes(`容错上限 ${FOCUS_STAGE_MAX_NAME_HARD} 字`), long.output)
    const record = getActorFocus(h.db, id)
    assert.equal(record?.actorState, "active")
    assert.deepEqual(record?.stages, ["走查", "实现", "部署"])
    assert.equal(record?.stageCurrent, "实现")
  } finally {
    h.close()
  }
})

test("focus_update reopen resets stages while plain update keeps current name or index", async () => {
  const h = harness()
  try {
    const id = await h.open("update stages", ["走查", "实现", "部署"])
    const moved = await h.focusTool(id, "focus_stage").execute({ current: "实现" }, CTX)
    assert.equal(moved.ok, true, moved.output)
    const indexed = await h.tool("focus_update").execute(
      { focus_id: id, stages: ["设计", "编码", "上线"] },
      CTX,
    )
    assert.equal(indexed.ok, true, indexed.output)
    assert.deepEqual(getActorFocus(h.db, id)?.stages, ["设计", "编码", "上线"])
    assert.equal(getActorFocus(h.db, id)?.stageCurrent, "编码")
    const named = await h.tool("focus_update").execute(
      { focus_id: id, stages: ["发布", "编码", "归档"] },
      CTX,
    )
    assert.equal(named.ok, true, named.output)
    assert.equal(getActorFocus(h.db, id)?.stageCurrent, "编码")
    const reopenedWithStages = await h.tool("focus_update").execute(
      { focus_id: id, reopen: true, stages: ["定位", "修改", "验证"] },
      CTX,
    )
    assert.equal(reopenedWithStages.ok, true, reopenedWithStages.output)
    let record = getActorFocus(h.db, id)
    assert.equal(record?.actorState, "active")
    assert.deepEqual(record?.stages, ["定位", "修改", "验证"])
    assert.equal(record?.stageCurrent, "定位")
    const doneId = await h.open("done update reopen", ["走查", "实现", "部署"])
    const done = await h.service.completeFocusByHuman(doneId, "done")
    assert.equal(done.ok, true, done.ok ? "" : done.error)
    assert.equal(getActorFocus(h.db, doneId)?.stageCurrent, "部署")
    const reopenOnly = await h.tool("focus_update").execute({ focus_id: doneId, reopen: true }, CTX)
    assert.equal(reopenOnly.ok, true, reopenOnly.output)
    record = getActorFocus(h.db, doneId)
    assert.equal(record?.actorState, "active")
    assert.deepEqual(record?.stages, ["走查", "实现", "部署"])
    assert.equal(record?.stageCurrent, "走查")
  } finally {
    h.close()
  }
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

interface Reply {
  status: number
  text: string
  json: any
}

function requestTo(port: number, method: string, requestPath: string, body?: unknown): Promise<Reply> {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  return new Promise<Reply>((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method,
        path: requestPath,
        headers: payload === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8")
          resolve({ status: response.statusCode ?? 0, text, json: JSON.parse(text) })
        })
      },
    )
    req.on("error", reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

interface HttpFixture {
  running: RunningServer
  request(method: string, requestPath: string, body?: unknown): Promise<Reply>
  close(): Promise<void>
}

async function httpFixture(): Promise<HttpFixture> {
  const root = mkdtempSync(join(tmpdir(), "ctrl-focus-reopen-stages-http-root-"))
  const workspace = mkdtempSync(join(tmpdir(), "ctrl-focus-reopen-stages-http-work-"))
  const running = await startServer({
    root,
    agent: "focus-reopen-stages-http",
    workspace,
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    dream: false,
    scheduler: { debounceMs: 60_000 },
    createLlm: () => idleLlm(),
    focusRuntime: new FakeFocusActorRuntime(),
  })
  return {
    running,
    request: (method, requestPath, body) => requestTo(running.port, method, requestPath, body),
    async close() {
      await running.close()
      await rmTree(root)
      await rmTree(workspace)
    },
  }
}

test("HTTP reopen and messages routes reset stageCurrent to the first stage and accept new stages", async () => {
  const fixture = await httpFixture()
  try {
    const service = fixture.running.ctx.focusActors
    assert.ok(service, "the server wires FocusActorService")
    const openDone = async (title: string): Promise<string> => {
      const focus = await service.openFocus({ title, goal: `${title} goal`, stages: ["走查", "实现", "部署"] })
      const completed = await service.completeFocusByHuman(focus.id, "finished")
      assert.equal(completed.ok, true, completed.ok ? "" : completed.error)
      assert.equal(service.inspectFocus(focus.id)?.stageCurrent, "部署")
      return focus.id
    }
    const messageId = await openDone("message reopen")
    const messageReply = await fixture.request("POST", `/api/v1/focus/${messageId}/messages`, {
      text: "new round",
      reopen: true,
      stages: ["定位", "修改", "验证"],
    })
    assert.equal(messageReply.status, 200, messageReply.text)
    assert.equal(messageReply.json.item.actorState, "active")
    assert.deepEqual(messageReply.json.item.stages, ["定位", "修改", "验证"])
    assert.equal(messageReply.json.item.stageCurrent, "定位")
    const badStages = await fixture.request("POST", `/api/v1/focus/${messageId}/messages`, {
      text: "x",
      stages: ["定位", "修改"],
    })
    assert.equal(badStages.status, 400)
    assert.match(badStages.text, /stages requires reopen=true/u)
    const reopenStagesId = await openDone("reopen with stages")
    const reopenStages = await fixture.request("POST", `/api/v1/focus/${reopenStagesId}/reopen`, {
      stages: ["复核", "交付"],
    })
    assert.equal(reopenStages.status, 200, reopenStages.text)
    assert.equal(reopenStages.json.item.actorState, "active")
    assert.deepEqual(reopenStages.json.item.stages, ["复核", "交付"])
    assert.equal(reopenStages.json.item.stageCurrent, "复核")
    const reopenPlainId = await openDone("reopen plain")
    const reopenPlain = await fixture.request("POST", `/api/v1/focus/${reopenPlainId}/reopen`, { note: "one more pass" })
    assert.equal(reopenPlain.status, 200, reopenPlain.text)
    assert.equal(reopenPlain.json.item.actorState, "active")
    assert.deepEqual(reopenPlain.json.item.stages, ["走查", "实现", "部署"])
    assert.equal(reopenPlain.json.item.stageCurrent, "走查")
  } finally {
    await fixture.close()
  }
})

test("system and focus prompts explain reopen stage reset and optional new stages", () => {
  const systemPrompt = agentSystemPrompt({ name: "builder", cwd: "/srv/proj" })
  assert.match(systemPrompt, /Reopen resets stage progress to the first stage/u)
  assert.match(systemPrompt, /optional stages/u)
  assert.match(systemPrompt, /restart from stage 1/u)
  assert.ok(systemPrompt.includes("Reuse vs new focus"))
  assert.ok(systemPrompt.includes("goes to focus_message(reopen=true)"))
  assert.ok(systemPrompt.includes("fresh stages"))
  const protocolPrompt = buildFocusSystemPrompt()
  assert.match(protocolPrompt, /首阶段/u)
  assert.match(protocolPrompt, /新 stages/u)
  assert.match(protocolPrompt, /第 1 阶段/u)
  assert.equal(protocolPrompt.includes("不要重开阶段"), false)
  assert.equal(protocolPrompt.includes("沿用当前上下文和已有阶段"), false)
})
