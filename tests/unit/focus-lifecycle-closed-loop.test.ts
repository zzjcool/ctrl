import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
import type { ToolContext, ToolSpec } from "../../src/engine/types.ts"
import { FocusGuardrails } from "../../src/focus/guardrails.ts"
import { createFocusActorService } from "../../src/focus/service.ts"
import type { FocusNotice } from "../../src/focus/service.ts"
import { buildFocusInitialMessage, buildFocusSystemPrompt, buildSpec } from "../../src/focus/service-helpers.ts"
import type { ChecksGateVerdict, SubagentStatusView } from "../../src/focus/tools.ts"
import { sweepStalledFocusActors } from "../../src/focus/watchdog.ts"
import type { StallWatchFocus } from "../../src/focus/watchdog.ts"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { getActorFocus, listFocusMessages } from "../../src/memory/focus-actor-ledger.ts"
import { getQuestion, listQuestions } from "../../src/memory/questions.ts"
import type { FocusActorEvent } from "../../src/ports/focus-actor.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { startServer } from "../../src/server/server.ts"
import type { RunningServer } from "../../src/server/server.ts"
import { rmTreeSync } from "../support/scratch.ts"

const CTX: ToolContext = { cwd: "/tmp", allowBash: false, timeoutMs: 0, maxOutputChars: 0 }

interface Reply {
  status: number
  text: string
  json: any
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor<T>(read: () => T | undefined | Promise<T | undefined>, what: string, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(15)
  }
}

function passingVerdict(): ChecksGateVerdict {
  return {
    passed: true,
    outcomes: [{ check: { kind: "command", run: "npm test" }, met: true, detail: "ok" }],
    evidence: ["check:command:ok"],
  }
}

function failingVerdict(): ChecksGateVerdict {
  return {
    passed: false,
    outcomes: [{ check: { kind: "command", run: "npm test" }, met: false, detail: "exit=1 boom" }],
    evidence: [],
    failureSummary: "tests failed",
  }
}

interface ServiceHarness {
  service: ReturnType<typeof createFocusActorService>
  runtime: FakeFocusActorRuntime
  db: ReturnType<typeof openMemoryDb>
  notices: FocusNotice[]
  events: FocusActorEvent[]
  tool(focusId: string, name: string): ToolSpec
  close(): void
}

function serviceHarness(input: {
  verdict?: () => ChecksGateVerdict
  autoSettleOnIdle?: boolean
  now?: () => Date
} = {}): ServiceHarness {
  const home = mkdtempSync(join(tmpdir(), "ctrl-focus-lifecycle-"))
  const db = openMemoryDb(":memory:")
  const runtime = new FakeFocusActorRuntime()
  const guardrails = new FocusGuardrails({ db })
  const notices: FocusNotice[] = []
  const events: FocusActorEvent[] = []
  const verdict = input.verdict ?? passingVerdict
  const service = createFocusActorService({
    db,
    agentHome: home,
    defaultWorkspace: "/workspace",
    runtime,
    guardrails,
    verifyChecks: async () => verdict(),
    dispatchSubagent: async () => ({ ok: true, jobId: "job-dispatch", output: "dispatched" }),
    readSubagents: (): SubagentStatusView[] => [],
    stopSubagent: async (jobId) => ({ ok: true, detail: `stopped ${jobId}` }),
    autoSettleOnIdle: input.autoSettleOnIdle === true,
    ...(input.now === undefined ? {} : { now: input.now }),
    onNotice: (notice) => {
      notices.push(notice)
    },
    onEvent: (event) => {
      events.push(event)
    },
  })
  return {
    service,
    runtime,
    db,
    notices,
    events,
    tool(focusId, name) {
      const found = service.createToolsForFocus(focusId).find((entry) => entry.name === name)
      assert.ok(found, `missing focus tool ${name}`)
      return found
    },
    close() {
      db.close()
      rmTreeSync(home)
    },
  }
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

interface ServerFixture {
  running: RunningServer
  runtime: FakeFocusActorRuntime
  root: string
  workspace: string
}

let serverFixture: ServerFixture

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
          resolve({ status: response.statusCode ?? 0, text, json })
        })
      },
    )
    req.on("error", reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

async function mainEvents(port: number): Promise<Array<Record<string, any>>> {
  const reply = await request(port, "GET", "/api/v1/agent/events?tail=500")
  assert.equal(reply.status, 200, reply.text)
  return reply.json.events as Array<Record<string, any>>
}

before(async () => {
  const root = mkdtempSync(join(tmpdir(), "ctrl-focus-lifecycle-server-root-"))
  const workspace = mkdtempSync(join(tmpdir(), "ctrl-focus-lifecycle-server-work-"))
  const runtime = new FakeFocusActorRuntime()
  const running = await startServer({
    root,
    agent: "focus-lifecycle",
    workspace,
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    dream: false,
    scheduler: { enabled: false },
    createLlm: () => idleLlm(),
    focusRuntime: runtime,
    autoSettleOnIdle: false,
  })
  serverFixture = { running, runtime, root, workspace }
})

after(async () => {
  await serverFixture.running.close()
  rmTreeSync(serverFixture.root)
  rmTreeSync(serverFixture.workspace)
})

test("buildSpec carries the static focus protocol and the initial message carries the task", async () => {
  const h = serviceHarness()
  try {
    const focus = await h.service.openFocus({
      title: "protocol focus",
      goal: "wire the protocol",
      stages: ["计划", "实现", "验收"],
      repo: "ctrl",
      cwd: "/work/protocol",
      checks: [{ kind: "command", run: "npm test" }],
      deployRequired: true,
    })
    const record = getActorFocus(h.db, focus.id) ?? focus
    const spec = buildSpec(record)
    assert.ok(spec.systemPrompt !== undefined && spec.systemPrompt !== "")
    for (const needle of [
      "focus_report_progress",
      "dispatch_subagent",
      "dispatch_workers",
      "subagent_wait",
      "subagent_status",
      "优先派 worker",
      "别自己一把梭",
      "readOnly:true",
      "git worktree",
      "交付物",
      "在一条消息里并发起",
      "timeoutMs",
      "别轮询",
      "focus_ask_user",
      "2~3 个选项",
      "等你处理",
      "focus_submit_completion",
      "deliverable",
      "交付产物",
      "不要只输出一段总结文本就停下",
      "codemode",
      "Code Mode",
      "tools.<name>(args)",
      "派出的 worker 直接在当前同一工作目录下执行",
    ]) {
      assert.ok(spec.systemPrompt.includes(needle), `${needle} in systemPrompt`)
    }
    for (const dynamic of [focus.id, "protocol focus", "wire the protocol", "/work/protocol", "npm test", "deployRequired=true", "当前任务上下文："]) {
      assert.equal(spec.systemPrompt.includes(dynamic), false, `${dynamic} must not be in systemPrompt`)
    }
    const other: typeof record = {
      ...record,
      id: "foc-other",
      title: "other title",
      goal: "other goal",
      cwd: "/work/other",
      repo: "other",
      checks: [],
      deployRequired: false,
    }
    const otherPrompt = buildFocusSystemPrompt(other)
    assert.equal(spec.systemPrompt, otherPrompt)
    assert.equal(
      Buffer.from(spec.systemPrompt ?? "").toString("hex"),
      Buffer.from(otherPrompt).toString("hex"),
    )
    const initial = buildFocusInitialMessage(record)
    for (const needle of [
      "当前任务上下文：",
      `你是 Focus Agent ${focus.id}，标题：protocol focus。`,
      "工作目录：/work/protocol（仓库 ctrl）。",
      "验收检查：command: npm test；deployRequired=true。",
      "当前并发上限（每次派发实时读设置）",
      "dispatch_workers 单批最多",
      "\n\n目标：\nwire the protocol",
    ]) {
      assert.ok(initial.includes(needle), `${needle} in initial message`)
    }
  } finally {
    h.close()
  }
})

test("focus_ask_user blocks in asking, shows the question and answer clears blocked_by", async () => {
  const db = serverFixture.running.ctx.memory.handle()
  assert.ok(db)
  const service = serverFixture.running.ctx.focusActors
  assert.ok(service)
  const focus = await service.openFocus({
    title: "ask loop",
    goal: "ask the human",
    stages: ["计划", "实现", "验收"],
    cwd: serverFixture.workspace,
  })
  const tool = service.createToolsForFocus(focus.id).find((entry) => entry.name === "focus_ask_user")
  assert.ok(tool)
  const asked = await tool.execute({ question: "选哪个方案？", options: ["方案A", "方案B"] }, CTX)
  assert.equal(asked.ok, true, asked.output)
  const question = await waitFor(() => {
    const open = listQuestions(db, { focusId: focus.id, status: "open" })
    return open[0]
  }, "open question")
  const row = db.prepare("SELECT state, actor_state, blocked_by FROM focus WHERE id = ?").get(focus.id) as Record<
    string,
    unknown
  >
  assert.equal(row.state, "blocked")
  assert.equal(row.actor_state, "waiting_human")
  assert.deepEqual(JSON.parse(String(row.blocked_by)), [
    { kind: "user", id: question.id, note: "选哪个方案？" },
  ])
  const listed = await request(serverFixture.running.port, "GET", "/api/v1/focus")
  assert.equal(listed.status, 200, listed.text)
  const item = (listed.json.items as Array<Record<string, any>>).find((entry) => entry.id === focus.id)
  assert.ok(item)
  assert.equal(item.state, "blocked")
  assert.equal(item.asking, true)
  assert.equal(item.blockedBy.length, 1)
  assert.equal(item.blockedBy[0].kind, "user")
  assert.equal(item.blockedBy[0].id, question.id)
  assert.equal(item.blockedBy[0].met, false)
  assert.equal(item.blockedBy[0].question.id, question.id)
  assert.equal(item.blockedBy[0].question.text, "选哪个方案？")
  assert.deepEqual(item.blockedBy[0].question.options, ["方案A", "方案B"])
  assert.equal(item.blockedBy[0].question.status, "open")
  await waitFor(async () => {
    const events = await mainEvents(serverFixture.running.port)
    return events.find(
      (event) => event.type === "focus_notice" && event.data?.focusId === focus.id && event.data?.questionId === question.id,
    )
  }, "question focus_notice")
  const answered = await request(serverFixture.running.port, "POST", `/api/v1/questions/${question.id}/answer`, {
    text: "方案A",
  })
  assert.equal(answered.status, 202, answered.text)
  await waitFor(() => {
    const record = getActorFocus(db, focus.id)
    return record?.actorState === "active" ? record : undefined
  }, "actor active after answer")
  await waitFor(() => {
    const cleared = db.prepare("SELECT blocked_by FROM focus WHERE id = ?").get(focus.id) as Record<string, unknown>
    return cleared.blocked_by === null ? true : undefined
  }, "blocked_by cleared")
  assert.equal(getQuestion(db, question.id)?.status, "answered")
  await waitFor(
    () => (serverFixture.runtime.messagesOf(focus.id).some((message) => message.text.includes("方案A")) ? true : undefined),
    "answer delivered to actor",
  )
  const afterReply = await request(serverFixture.running.port, "GET", "/api/v1/focus")
  const afterItem = (afterReply.json.items as Array<Record<string, any>>).find((entry) => entry.id === focus.id)
  assert.ok(afterItem)
  assert.equal(afterItem.asking, false)
  assert.deepEqual(afterItem.blockedBy, [])
})

test("turn_end auto settles a passing checks focus to done with a done notice", async () => {
  const h = serviceHarness({ verdict: passingVerdict, autoSettleOnIdle: true })
  try {
    const focus = await h.service.openFocus({
      title: "auto pass",
      goal: "finish with checks",
      stages: ["计划", "实现", "验收"],
      checks: [{ kind: "command", run: "npm test" }],
    })
    const done = await waitFor(() => {
      const record = getActorFocus(h.db, focus.id)
      return record?.actorState === "done" ? record : undefined
    }, "auto done")
    assert.equal(done.actorStatus, "hibernated")
    assert.ok(done.evidence.includes("check:command:ok"))
    assert.ok(done.stageSummary?.includes("检查全部通过") === true)
    assert.ok(done.deliverable?.includes("检查全部通过") === true)
    assert.ok(h.notices.some((notice) => notice.kind === "done" && notice.focusId === focus.id))
  } finally {
    h.close()
  }
})

test("turn_end auto nags failed checks twice then parks in waiting_human with a question", async () => {
  const h = serviceHarness({ verdict: failingVerdict, autoSettleOnIdle: true })
  try {
    const focus = await h.service.openFocus({
      title: "auto fail",
      goal: "fix checks",
      stages: ["计划", "实现", "验收"],
      checks: [{ kind: "command", run: "npm test" }],
    })
    const parked = await waitFor(() => {
      const record = getActorFocus(h.db, focus.id)
      return record?.actorState === "waiting_human" ? record : undefined
    }, "auto waiting_human", 8_000)
    assert.equal(parked.actorStatus, "hibernated")
    const nags = listFocusMessages(h.db, focus.id, 50).filter((message) => message.text.includes("自动验收未通过"))
    assert.equal(nags.length, 2)
    const questions = listQuestions(h.db, { focusId: focus.id, status: "open" })
    assert.equal(questions.length, 1)
    const question = questions[0]
    assert.ok(question)
    assert.ok(question.options.includes("继续修复"))
    const row = h.db.prepare("SELECT state, blocked_by FROM focus WHERE id = ?").get(focus.id) as Record<string, unknown>
    assert.equal(row.state, "blocked")
    assert.equal(JSON.parse(String(row.blocked_by))[0].id, question.id)
    const notice = h.notices.find((entry) => entry.kind === "waiting_human" && entry.focusId === focus.id)
    assert.ok(notice)
    assert.equal(notice.questionId, question.id)
    assert.match(notice.text, /自动验收/u)
  } finally {
    h.close()
  }
})

test("turn_end auto parks a checks-free focus with text into review waiting_human", async () => {
  const h = serviceHarness({ autoSettleOnIdle: true })
  try {
    const focus = await h.service.openFocus({ title: "auto review", goal: "summarize work", stages: ["计划", "实现", "验收"] })
    assert.equal(getActorFocus(h.db, focus.id)?.actorState, "active")
    h.runtime.setScript(focus.id, (_id, _message, emit) => {
      emit("text", { text: "整理完了，等你确认是否收尾" })
    })
    const sent = await h.service.sendMessage({ focusId: focus.id, sender: "main", text: "请收尾总结" })
    assert.equal(sent.ok, true, sent.ok ? "" : sent.error)
    const parked = await waitFor(() => {
      const record = getActorFocus(h.db, focus.id)
      return record?.actorState === "waiting_human" ? record : undefined
    }, "review waiting_human")
    assert.equal(parked.actorStatus, "hibernated")
    const questions = listQuestions(h.db, { focusId: focus.id, status: "open" })
    assert.equal(questions.length, 1)
    const question = questions[0]
    assert.ok(question)
    assert.equal(question.text, "已完成本轮处理，请确认是否收尾或告知下一步")
    assert.deepEqual(question.options, ["确认完成", "继续补充"])
    const row = h.db.prepare("SELECT state, blocked_by FROM focus WHERE id = ?").get(focus.id) as Record<string, unknown>
    assert.equal(row.state, "blocked")
    assert.equal(JSON.parse(String(row.blocked_by))[0].kind, "user")
    assert.equal(JSON.parse(String(row.blocked_by))[0].id, question.id)
    const notice = h.notices.find((entry) => entry.kind === "review" && entry.focusId === focus.id)
    assert.ok(notice)
    assert.equal(notice.questionId, question.id)
  } finally {
    h.close()
  }
})

test("an actor error event wakes main with a failed focus_notice", async () => {
  const service = serverFixture.running.ctx.focusActors
  assert.ok(service)
  const focus = await service.openFocus({
    title: "error wake",
    goal: "surface failures",
    stages: ["计划", "实现", "验收"],
    cwd: serverFixture.workspace,
  })
  assert.equal(serverFixture.runtime.simulateCrash(focus.id), true)
  const event = await waitFor(async () => {
    const events = await mainEvents(serverFixture.running.port)
    return events.find(
      (entry) =>
        entry.type === "focus_notice" &&
        entry.data?.focusId === focus.id &&
        entry.data?.kind === "failed",
    )
  }, "failed focus_notice")
  assert.match(String(event.data.summary), /执行异常|focus actor error/u)
})

test("watchdog alerts once per stall round and resets after a fresh event", () => {
  const notified = new Set<string>()
  const alerts: Array<[string, number]> = []
  let focuses: StallWatchFocus[] = [
    { id: "foc-1", actorState: "active", actorStatus: "running", lastEventAt: 1_000 },
  ]
  const base = {
    stallMs: 1_000,
    alreadyNotified: (id: string) => notified.has(id),
    markNotified: (id: string) => {
      notified.add(id)
    },
    clearNotified: (id: string) => {
      notified.delete(id)
    },
    onStalled: (focus: StallWatchFocus, silentMs: number) => {
      alerts.push([focus.id, silentMs])
    },
  }
  sweepStalledFocusActors({ ...base, focuses, now: 2_500 })
  assert.deepEqual(alerts, [["foc-1", 1_500]])
  assert.equal(notified.has("foc-1"), true)
  sweepStalledFocusActors({ ...base, focuses, now: 2_700 })
  assert.equal(alerts.length, 1)
  focuses = [{ id: "foc-1", actorState: "active", actorStatus: "running", lastEventAt: 2_600 }]
  sweepStalledFocusActors({ ...base, focuses, now: 2_800 })
  assert.equal(notified.has("foc-1"), false)
  assert.equal(alerts.length, 1)
  focuses = [{ id: "foc-1", actorState: "active", actorStatus: "running", lastEventAt: 2_600 }]
  sweepStalledFocusActors({ ...base, focuses, now: 3_800 })
  assert.deepEqual(alerts[1], ["foc-1", 1_200])
  assert.equal(alerts.length, 2)
  sweepStalledFocusActors({ ...base, focuses, stallMs: 0, now: 9_000 })
  assert.equal(notified.has("foc-1"), false)
  assert.equal(alerts.length, 2)
  focuses = [{ id: "foc-1", actorState: "active", actorStatus: "idle", lastEventAt: 1_000 }]
  sweepStalledFocusActors({ ...base, focuses, now: 9_000 })
  assert.equal(alerts.length, 2)
})

test("service watchdog emits one stalled notice and clears after a recovery event", async () => {
  let clock = 1_000_000
  const h = serviceHarness({ now: () => new Date(clock), autoSettleOnIdle: false })
  try {
    let emitFn: ((kind: FocusActorEvent["kind"], data?: Record<string, unknown>) => void) | undefined
    const gate = new Promise<void>(() => undefined)
    h.runtime.setDefaultScript((_id, _message, emit) => {
      emitFn = emit
      return gate
    })
    const focus = await h.service.openFocus({ title: "stalled", goal: "hold running", stages: ["计划", "实现", "验收"] })
    assert.equal(getActorFocus(h.db, focus.id)?.actorStatus, "running")
    h.service.sweepStalled(60_000)
    assert.equal(h.notices.filter((notice) => notice.kind === "stalled").length, 0)
    clock += 61_000
    h.service.sweepStalled(60_000)
    const stalled = h.notices.filter((notice) => notice.kind === "stalled" && notice.focusId === focus.id)
    assert.equal(stalled.length, 1)
    assert.match(stalled[0]?.text ?? "", /无任何新进展/u)
    h.service.sweepStalled(60_000)
    assert.equal(h.notices.filter((notice) => notice.kind === "stalled").length, 1)
    assert.ok(emitFn)
    emitFn("progress", { summary: "alive" })
    clock += 61_000
    h.service.sweepStalled(60_000)
    assert.equal(h.notices.filter((notice) => notice.kind === "stalled").length, 2)
  } finally {
    h.close()
  }
})
