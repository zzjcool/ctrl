import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import type { ToolContext, ToolSpec } from "../../src/engine/types.ts"
import { FocusGuardrails } from "../../src/focus/guardrails.ts"
import { createMainFocusTools } from "../../src/focus/main-tools.ts"
import { createFocusActorService } from "../../src/focus/service.ts"
import type { FocusNotice } from "../../src/focus/service.ts"
import type { ChecksGateVerdict } from "../../src/focus/tools.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import {
  createActorFocus,
  getActorFocus,
  listFocusMessages,
  updateActorFocusSpec,
  updateActorFocusState,
} from "../../src/memory/focus-actor-ledger.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import type { FocusActorScript } from "../../src/ports/fake-focus-actor.ts"
import { startServer } from "../../src/server/server.ts"
import { rmTree, rmTreeSync } from "../support/scratch.ts"

const CTX: ToolContext = { cwd: "/tmp", allowBash: false, timeoutMs: 0, maxOutputChars: 0 }

interface HarnessOptions {
  script?: FocusActorScript
  autoSettle?: boolean
  verdict?: () => ChecksGateVerdict
  now?: () => Date
  onVerify?: (opts: { cwd: string; deployRequired: boolean }) => void
}

interface Harness {
  service: ReturnType<typeof createFocusActorService>
  runtime: FakeFocusActorRuntime
  db: ReturnType<typeof openMemoryDb>
  tools: ToolSpec[]
  notices: FocusNotice[]
  home: string
  tool(name: string): ToolSpec
  close(): void
}

function makeHarness(options: HarnessOptions = {}): Harness {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-focus-update-"))
  const db = openMemoryDb(":memory:")
  const runtime = new FakeFocusActorRuntime(options.script === undefined ? {} : { script: options.script })
  const notices: FocusNotice[] = []
  const service = createFocusActorService({
    db,
    agentHome: home,
    defaultWorkspace: "/workspace",
    runtime,
    guardrails: new FocusGuardrails({ db }),
    verifyChecks: async (_checks, opts) => {
      options.onVerify?.(opts)
      return options.verdict?.() ?? { passed: true, outcomes: [], evidence: [] }
    },
    dispatchSubagent: async () => ({ ok: true }),
    readSubagents: () => [],
    stopSubagent: async (jobId) => ({ ok: true, detail: `stopped ${jobId}` }),
    onNotice: (notice) => {
      notices.push(notice)
    },
    ...(options.autoSettle === undefined ? {} : { autoSettleOnIdle: options.autoSettle }),
    ...(options.now === undefined ? {} : { now: options.now }),
  })
  const tools = createMainFocusTools(service)
  return {
    service,
    runtime,
    db,
    tools,
    notices,
    home,
    tool(name) {
      const found = tools.find((entry) => entry.name === name)
      assert.ok(found, `missing main tool ${name}`)
      return found
    },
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

async function waitFor(read: () => boolean, what: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!read()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function failingVerdict(): ChecksGateVerdict {
  return {
    passed: false,
    outcomes: [{ check: { kind: "command", run: "yc1" }, met: false, detail: "boom" }],
    evidence: [],
    failureSummary: "boom",
  }
}

function passingVerdict(): ChecksGateVerdict {
  return {
    passed: true,
    outcomes: [{ check: { kind: "command", run: "yc2" }, met: true, detail: "ok" }],
    evidence: ["check:command:ok"],
  }
}

function nudgeCount(h: Harness, focusId: string, part: string): number {
  return listFocusMessages(h.db, focusId, 100).filter((message) => message.text.includes(part)).length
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
          resolve({ status: response.statusCode ?? 0, text, json: JSON.parse(text) })
        })
      },
    )
    req.on("error", reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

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

test("focus_update edits a focus in place, resets nudge attempts and lands done on the revised checks", async () => {
  const gates: Array<() => void> = []
  let pass = false
  let verifiedDeploy = false
  const script: FocusActorScript = async (_focusId, message, emit) => {
    if (message.sender === "system" && message.text.includes("自动验收未通过")) {
      await new Promise<void>((resolve) => {
        gates.push(resolve)
      })
      return
    }
    emit("text", { text: "attempt" })
  }
  const h = makeHarness({
    script,
    autoSettle: true,
    verdict: () => (pass ? passingVerdict() : failingVerdict()),
    onVerify: (opts) => {
      verifiedDeploy = opts.deployRequired
    },
  })
  try {
    const opened = await h.tool("focus_open").execute(
      {
        title: "v1",
        goal: "g1",
        stages: ["计划", "实现", "验收"],
        checks: [{ kind: "command", run: "yc1" }],
        deploy_required: false,
      },
      CTX,
    )
    assert.equal(opened.ok, true, opened.output)
    const focusId = openedFocusId(opened.output)
    const before = getActorFocus(h.db, focusId)
    assert.ok(before !== undefined)
    assert.equal(before.checks[0]?.run, "yc1")
    mkdirSync(before.sessionDir, { recursive: true })
    const marker = path.join(before.sessionDir, "session.jsonl")
    writeFileSync(marker, '{"type":"session"}\n', "utf8")
    await waitFor(() => nudgeCount(h, focusId, "第 1/2 次催促") === 1, "first failed nudge")
    const updated = await h.tool("focus_update").execute(
      {
        focus_id: focusId,
        title: "v2",
        goal: "g2",
        checks: [{ kind: "command", run: "yc2" }],
        deploy_required: true,
      },
      CTX,
    )
    assert.equal(updated.ok, true, updated.output)
    const after = getActorFocus(h.db, focusId)
    assert.equal(after?.id, focusId)
    assert.equal(after?.sessionDir, before.sessionDir)
    assert.equal(after?.title, "v2")
    assert.equal(after?.goal, "g2")
    assert.equal(after?.deployRequired, true)
    assert.deepEqual(after?.checks, [{ kind: "command", run: "yc2" }])
    gates.shift()?.()
    await waitFor(() => nudgeCount(h, focusId, "第 1/2 次催促") === 2, "nudge count reset after update")
    assert.equal(nudgeCount(h, focusId, "第 2/2 次催促"), 0)
    pass = true
    gates.shift()?.()
    await waitFor(() => getActorFocus(h.db, focusId)?.actorState === "done", "focus done after revised checks pass")
    const done = getActorFocus(h.db, focusId)
    assert.equal(done?.actorStatus, "hibernated")
    assert.equal(verifiedDeploy, true)
  } finally {
    h.close()
  }
})

test("updateActorFocusSpec clears nullable fields and empty checks without touching id or session_dir", () => {
  const db = openMemoryDb(":memory:")
  try {
    createActorFocus(db, {
      id: "foc-ledger",
      title: "old",
      goal: "old goal",
      repo: "ctrl",
      cwd: "/workspace",
      sessionDir: "/sessions/foc-ledger/pi",
      checks: [{ kind: "command", run: "yc1" }],
      deployRequired: true,
      tokenBudget: 100,
      maxSteps: 4,
      now: "2026-01-01T00:00:00.000Z",
    })
    const updated = updateActorFocusSpec(db, "foc-ledger", {
      title: "new",
      goal: "new goal",
      checks: [],
      deployRequired: false,
      repo: null,
      tokenBudget: null,
      maxSteps: null,
      now: "2026-01-01T01:00:00.000Z",
    })
    assert.equal(updated?.id, "foc-ledger")
    assert.equal(updated?.sessionDir, "/sessions/foc-ledger/pi")
    assert.equal(updated?.title, "new")
    assert.equal(updated?.goal, "new goal")
    assert.deepEqual(updated?.checks, [])
    assert.equal(updated?.deployRequired, false)
    assert.equal(updated?.repo, undefined)
    assert.equal(updated?.tokenBudget, undefined)
    assert.equal(updated?.maxSteps, undefined)
    assert.equal(updated?.updatedAt, "2026-01-01T01:00:00.000Z")
    assert.equal(updateActorFocusSpec(db, "foc-missing", { title: "x" }), undefined)
  } finally {
    db.close()
  }
})

test("focus_message with reopen true wakes a done focus and reuses the same Focus Agent session", async () => {
  const h = makeHarness()
  try {
    const opened = await h.tool("focus_open").execute(
      { title: "reuse", goal: "original goal", stages: ["计划", "实现", "验收"] },
      CTX,
    )
    const focusId = openedFocusId(opened.output)
    const before = getActorFocus(h.db, focusId)
    assert.ok(before !== undefined)
    const completed = await h.service.completeFocusByHuman(focusId, "finished once")
    assert.equal(completed.ok, true)
    assert.equal(getActorFocus(h.db, focusId)?.actorState, "done")
    const refused = await h.tool("focus_message").execute({ focus_id: focusId, text: "too late" }, CTX)
    assert.equal(refused.ok, false)
    assert.match(refused.output, /reopen/u)
    const reopened = await h.tool("focus_message").execute(
      { focus_id: focusId, text: "continue now", reopen: true },
      CTX,
    )
    assert.equal(reopened.ok, true, reopened.output)
    assert.match(reopened.output, /delivered to focus/u)
    const after = getActorFocus(h.db, focusId)
    assert.equal(after?.actorState, "active")
    assert.equal(after?.sessionDir, before.sessionDir)
    const texts = h.runtime.messagesOf(focusId).map((message) => message.text)
    assert.ok(texts.some((text) => text.includes("original goal")), "the original agent session is reused, not replaced")
    assert.ok(texts.includes("continue now"))
    assert.ok(h.notices.some((notice) => notice.kind === "reopened"))
  } finally {
    h.close()
  }
})

test("focus_update wakes a waiting_human focus with the revised checks and validates inputs", async () => {
  const h = makeHarness()
  try {
    const focus = await h.service.openFocus({
      title: "waiting",
      goal: "wait for revised checks",
      stages: ["计划", "实现", "验收"],
      checks: [{ kind: "command", run: "yc1" }],
    })
    const askTool = h.service.createToolsForFocus(focus.id).find((tool) => tool.name === "focus_ask_user")
    assert.ok(askTool !== undefined)
    const asked = await askTool.execute({ question: "which env?" }, CTX)
    assert.equal(asked.ok, true, asked.output)
    assert.equal(getActorFocus(h.db, focus.id)?.actorState, "waiting_human")
    const empty = await h.tool("focus_update").execute({ focus_id: focus.id }, CTX)
    assert.equal(empty.ok, false)
    assert.match(empty.output, /at least one focus field/u)
    const badLimit = await h.tool("focus_update").execute(
      { focus_id: focus.id, checks: [{ kind: "command", run: "yc3" }], token_budget: 0 },
      CTX,
    )
    assert.equal(badLimit.ok, false)
    assert.match(badLimit.output, /positive integer/u)
    const updated = await h.tool("focus_update").execute(
      { focus_id: focus.id, checks: [{ kind: "command", run: "yc3" }] },
      CTX,
    )
    assert.equal(updated.ok, true, updated.output)
    assert.equal(getActorFocus(h.db, focus.id)?.actorState, "active")
    assert.ok(h.runtime.messagesOf(focus.id).some((message) => message.text.includes("yc3")))
  } finally {
    h.close()
  }
})

test("focus_inspect lists active and waiting focuses plus the ten most recently done ones", async () => {
  const h = makeHarness()
  try {
    const base = Date.parse("2026-02-01T00:00:00.000Z")
    let tick = 0
    const stamp = (): string => {
      tick += 1
      return new Date(base + tick * 60_000).toISOString()
    }
    const add = (id: string, state: "active" | "waiting_human" | "done" | "dropped"): void => {
      createActorFocus(h.db, {
        id,
        title: id,
        goal: id,
        cwd: "/workspace",
        sessionDir: `/sessions/${id}/pi`,
        now: stamp(),
      })
      if (state === "active") return
      updateActorFocusState(h.db, id, state, {
        now: stamp(),
        ...(state === "waiting_human"
          ? { why: "waiting", reason: "waiting", blockedBy: [{ kind: "user", id: "q-waiting", note: "waiting" }] }
          : {}),
      })
    }
    add("active-a", "active")
    add("active-b", "active")
    add("waiting-a", "waiting_human")
    add("dropped-a", "dropped")
    for (let index = 0; index < 12; index += 1) add(`done-${String(index).padStart(2, "0")}`, "done")
    const listed = await h.tool("focus_inspect").execute({}, CTX)
    assert.equal(listed.ok, true, listed.output)
    const views = JSON.parse(listed.output) as Array<Record<string, string>>
    const ids = views.map((view) => view.id ?? "")
    assert.equal(views.length, 13)
    for (const id of ["active-a", "active-b", "waiting-a"]) assert.ok(ids.includes(id), id)
    assert.equal(ids.includes("dropped-a"), false)
    assert.equal(ids.includes("done-00"), false)
    assert.equal(ids.includes("done-01"), false)
    for (let index = 2; index < 12; index += 1) assert.ok(ids.includes(`done-${String(index).padStart(2, "0")}`))
    for (let index = 1; index < views.length; index += 1) {
      assert.ok((views[index - 1]?.updatedAt ?? "") >= (views[index]?.updatedAt ?? ""))
    }
  } finally {
    h.close()
  }
})

test("step_start resets the turn text buffer so the final reply holds only the last step conclusion", async () => {
  const h = makeHarness()
  try {
    const focus = await h.service.openFocus({ title: "steps", goal: "go", stages: ["计划", "实现", "验收"] })
    h.runtime.setScript(focus.id, async (_focusId, _message, emit) => {
      emit("text", { delta: "我先查一下" })
      emit("progress", { phase: "step_start" })
      emit("text", { delta: "最终结论：完成" })
    })
    const sent = await h.service.sendMessage({ focusId: focus.id, sender: "main", text: "run" })
    assert.equal(sent.ok, true)
    await waitFor(
      () => listFocusMessages(h.db, focus.id, 50).some((message) => message.text === "最终结论：完成"),
      "final reply message",
    )
    const texts = listFocusMessages(h.db, focus.id, 50).map((message) => message.text)
    assert.equal(texts.some((text) => text.includes("我先查一下")), false)
    assert.equal(getActorFocus(h.db, focus.id)?.stageSummary, "最终结论：完成")
  } finally {
    h.close()
  }
})

test("HTTP update and messages reopen routes revive a completed focus on the same session", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-focus-update-http-root-"))
  const workspace = mkdtempSync(path.join(tmpdir(), "ctrl-focus-update-http-work-"))
  const runtime = new FakeFocusActorRuntime()
  const running = await startServer({
    root,
    agent: "focus-update-http",
    workspace,
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    dream: false,
    scheduler: { debounceMs: 60_000 },
    createLlm: () => idleLlm(),
    focusRuntime: runtime,
  })
  try {
    const service = running.ctx.focusActors
    assert.ok(service !== undefined)
    const db = running.ctx.memory.handle()
    assert.ok(db !== undefined)
    const focus = await service.openFocus({
      title: "http",
      goal: "old goal",
      stages: ["计划", "实现", "验收"],
      repo: "ctrl",
      checks: [{ kind: "command", run: "yc1" }],
    })
    const updated = await requestTo(running.port, "POST", `/api/v1/focus/${focus.id}/update`, {
      title: "http2",
      goal: "new goal",
      checks: [{ kind: "command", run: "yc2" }],
      deploy_required: true,
      note: "请按新检查继续",
    })
    assert.equal(updated.status, 200, updated.text)
    assert.equal(updated.json.ok, true)
    assert.equal(updated.json.item.title, "http2")
    assert.equal(updated.json.item.goal, "new goal")
    assert.deepEqual(updated.json.item.checks, [{ kind: "command", run: "yc2" }])
    assert.equal(updated.json.item.deployRequired, true)
    assert.equal(updated.json.item.sessionDir, focus.sessionDir)
    assert.ok(listFocusMessages(db, focus.id, 50).some((message) => message.text.includes("请按新检查继续")))
    const completed = await requestTo(running.port, "POST", `/api/v1/focus/${focus.id}/complete`, { summary: "done" })
    assert.equal(completed.status, 200, completed.text)
    const refused = await requestTo(running.port, "POST", `/api/v1/focus/${focus.id}/messages`, { text: "later" })
    assert.equal(refused.status, 409)
    const reopened = await requestTo(running.port, "POST", `/api/v1/focus/${focus.id}/messages`, {
      text: "continue over http",
      reopen: true,
    })
    assert.equal(reopened.status, 200, reopened.text)
    assert.equal(reopened.json.item.actorState, "active")
    assert.equal(reopened.json.item.sessionDir, focus.sessionDir)
    assert.ok(reopened.json.message)
    const badChecks = await requestTo(running.port, "POST", `/api/v1/focus/${focus.id}/update`, { checks: "nope" })
    assert.equal(badChecks.status, 400)
    const badReopen = await requestTo(running.port, "POST", `/api/v1/focus/${focus.id}/messages`, {
      text: "x",
      reopen: "yes",
    })
    assert.equal(badReopen.status, 400)
    const missing = await requestTo(running.port, "POST", "/api/v1/focus/foc-nope/update", { title: "x" })
    assert.equal(missing.status, 404)
  } finally {
    await running.close()
    await rmTree(root)
    await rmTree(workspace)
  }
})
