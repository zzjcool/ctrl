import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { archiveMembers } from "../../src/backup/archive.ts"
import { createBackup } from "../../src/backup/create.ts"
import { restoreBackup } from "../../src/backup/restore.ts"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import type { ToolContext, ToolResult, ToolSpec } from "../../src/engine/types.ts"
import { listJobs, readJobMeta } from "../../src/jobs/store.ts"
import { NO_DEPLOY_CHECK } from "../../src/kernel/focus/checks.ts"
import { getActorFocus } from "../../src/memory/focus-actor-ledger.ts"
import { listQuestions } from "../../src/memory/questions.ts"
import { ALL_BILLABLE_USAGE_KINDS, recordUsage } from "../../src/memory/usage.ts"
import { DaemonFocusActorRuntime } from "../../src/runtime/focus-client.ts"
import { focusRuntimePidPath, focusRuntimeSocketPath } from "../../src/runtime/focus-protocol.ts"
import { agentHome as resolveAgentHome } from "../../src/server/agents.ts"
import { startServer } from "../../src/server/server.ts"
import type { RunningServer } from "../../src/server/server.ts"
import { workerToolNames } from "../../src/runtime/inprocess-worker.ts"
import { rmTree } from "../support/scratch.ts"

const AGENT = "v8matrix"
const TEST_TIMEOUT_MS = 60_000
const TOOL_CTX: ToolContext = { cwd: "/tmp", allowBash: false, timeoutMs: 0, maxOutputChars: 0 }
const trackedDirs: string[] = []
const trackedPids = new Set<number>()
const activeFixtures = new Set<Fixture>()

interface FixtureOptions {
  root?: string
  workspace?: string
  env?: NodeJS.ProcessEnv
  onDaemonCrash?: (error?: Error) => void
}

interface Fixture {
  running: RunningServer
  runtime: DaemonFocusActorRuntime
  root: string
  workspace: string
  home: string
  pid: number
  serverClosed: boolean
}

interface Reply {
  status: number
  text: string
  json: any
}

interface OpenStream {
  status: number
  text: () => string
  close: () => void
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

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

function signalPid(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal)
    return
  } catch {
    try {
      process.kill(pid, signal)
    } catch {
      return
    }
  }
}

function killPid(pid: number): void {
  trackedPids.delete(pid)
  if (!isAlive(pid)) return
  signalPid(pid, "SIGKILL")
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitUntil(read: () => boolean | Promise<boolean>, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await read()) return
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(25)
  }
}

async function waitFor<T>(
  read: () => T | undefined | Promise<T | undefined>,
  what: string,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(25)
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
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

function openStream(port: number, requestPath: string): Promise<OpenStream> {
  return new Promise<OpenStream>((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, method: "GET", path: requestPath },
      (response) => {
        let body = ""
        response.setEncoding("utf8")
        response.on("data", (chunk: string) => {
          body += chunk
        })
        resolve({
          status: response.statusCode ?? 0,
          text: () => body,
          close: () => {
            req.destroy()
            response.destroy()
          },
        })
      },
    )
    req.on("error", reject)
    req.end()
  })
}

async function startFixture(options: FixtureOptions = {}): Promise<Fixture> {
  const root = options.root ?? mkdtempSync(path.join(tmpdir(), "ctrl-v8-e2e-root-"))
  const workspace = options.workspace ?? mkdtempSync(path.join(tmpdir(), "ctrl-v8-e2e-work-"))
  if (options.root === undefined) trackedDirs.push(root)
  if (options.workspace === undefined) trackedDirs.push(workspace)
  const home = resolveAgentHome(root, AGENT)
  const env = { ...process.env, ...options.env }
  const runtime = new DaemonFocusActorRuntime({
    agentHome: home,
    daemonConfig: { backend: "echo" },
    env,
    ...(options.onDaemonCrash === undefined ? {} : { onDaemonCrash: options.onDaemonCrash }),
  })
  const running = await startServer({
    root,
    agent: AGENT,
    workspace,
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    dream: false,
    scheduler: { enabled: false },
    createLlm: () => idleLlm(),
    focusRuntime: runtime,
    env,
  })
  const ping = await runtime.pingDaemon()
  trackedPids.add(ping.pid)
  const fixture: Fixture = { running, runtime, root, workspace, home, pid: ping.pid, serverClosed: false }
  activeFixtures.add(fixture)
  return fixture
}

async function closeServerOnly(fixture: Fixture): Promise<void> {
  if (fixture.serverClosed) return
  fixture.serverClosed = true
  activeFixtures.delete(fixture)
  await fixture.running.close().catch(() => undefined)
}

async function stopFixture(fixture: Fixture): Promise<void> {
  if (activeFixtures.delete(fixture)) await fixture.runtime.shutdownDaemon().catch(() => undefined)
  await closeServerOnly(fixture)
}

async function stopLiveJobs(fixture: Fixture): Promise<void> {
  for (const id of [...fixture.running.ctx.jobs.liveJobIds()]) {
    await fixture.running.ctx.jobs.stop(id).catch(() => undefined)
  }
}

after(async () => {
  for (const fixture of [...activeFixtures]) await stopFixture(fixture)
  for (const pid of [...trackedPids]) killPid(pid)
  trackedPids.clear()
  for (const dir of trackedDirs.splice(0)) await rmTree(dir)
})

function dbOf(fixture: Fixture) {
  const db = fixture.running.ctx.memory.handle()
  assert.ok(db, "memory database is open")
  return db
}

function focusTools(fixture: Fixture, focusId: string): ToolSpec[] {
  const service = fixture.running.ctx.focusActors
  assert.ok(service, "focus actors are wired")
  return service.createToolsForFocus(focusId)
}

function toolNamed(tools: ToolSpec[], name: string): ToolSpec {
  const found = tools.find((tool) => tool.name === name)
  assert.ok(found, `missing tool ${name}`)
  return found
}

async function execTool(tools: ToolSpec[], name: string, args: Record<string, unknown>): Promise<ToolResult> {
  return await toolNamed(tools, name).execute(args, TOOL_CTX)
}

async function openFocusWithMainTool(fixture: Fixture, args: Record<string, unknown>): Promise<string> {
  const tool = toolNamed(fixture.running.ctx.tools, "focus_open")
  const result = await tool.execute(args, TOOL_CTX)
  assert.equal(result.ok, true, result.output)
  const focusId = result.output.match(/opened focus (\S+):/u)?.[1]
  assert.ok(focusId, result.output)
  return focusId
}

async function openFocusHttp(port: number, body: Record<string, unknown>): Promise<Record<string, any>> {
  const reply = await request(port, "POST", "/api/v1/focus", body)
  assert.equal(reply.status, 200, reply.text)
  assert.equal(reply.json.item.actorState, "active")
  return reply.json.item
}

async function eventsOf(port: number, focusId: string): Promise<Record<string, any>> {
  const reply = await request(port, "GET", `/api/v1/focus/${focusId}/events`)
  assert.equal(reply.status, 200, reply.text)
  return reply.json
}

async function waitIdle(port: number, focusId: string, timeoutMs = 8_000): Promise<Record<string, any>> {
  return await waitFor(async () => {
    const view = await eventsOf(port, focusId)
    return view.actorStatus === "idle" ? view : undefined
  }, `focus ${focusId} idle`, timeoutMs)
}

async function openAndWaitIdle(fixture: Fixture, body: Record<string, unknown>): Promise<string> {
  const item = await openFocusHttp(fixture.running.port, body)
  const focusId = String(item.id ?? "")
  assert.ok(focusId.startsWith("foc-"), `focus id: ${focusId}`)
  await waitIdle(fixture.running.port, focusId)
  return focusId
}

async function mainEvents(port: number): Promise<Array<Record<string, any>>> {
  const reply = await request(port, "GET", "/api/v1/agent/events?tail=500")
  assert.equal(reply.status, 200, reply.text)
  return reply.json.events as Array<Record<string, any>>
}

function hasNotice(
  events: Array<Record<string, any>>,
  focusId: string,
  summaryPart?: string,
): boolean {
  return events.some(
    (event) =>
      event.type === "focus_notice" &&
      event.data?.focusId === focusId &&
      (summaryPart === undefined || String(event.data?.summary ?? "").includes(summaryPart)),
  )
}

function openQuestionIdOf(fixture: Fixture, focusId: string): string {
  const open = listQuestions(dbOf(fixture), { focusId, status: "open" })
  const id = open[0]?.id
  assert.ok(id, `no open question for ${focusId}`)
  return id
}

function questionAnswered(fixture: Fixture, focusId: string, questionId: string): boolean {
  return listQuestions(dbOf(fixture), { focusId, status: "answered" }).some((item) => item.id === questionId)
}

async function fuseDispatch(fixture: Fixture, focusId: string, scope: string): Promise<void> {
  const result = await execTool(focusTools(fixture, focusId), "dispatch_subagent", {
    task: `blocked ${scope}`,
    role: "scout",
  })
  assert.equal(result.ok, false, scope)
  assert.match(result.output, /预算熔断/u)
  assert.match(result.output, new RegExp(scope, "u"))
  const record = getActorFocus(dbOf(fixture), focusId)
  assert.equal(record?.actorState, "stopped", scope)
  assert.equal(record?.actorStatus, "hibernated", scope)
  assert.equal(listQuestions(dbOf(fixture), { focusId, status: "open" }).length, 0, scope)
}

test("core loop runs two leaf subagents, feeds failed checks back and lands done on green", { timeout: TEST_TIMEOUT_MS }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-v8-e2e-core-root-"))
  const workspace = mkdtempSync(path.join(tmpdir(), "ctrl-v8-e2e-core-work-"))
  trackedDirs.push(root, workspace)
  const fixture = await startFixture({ root, workspace })
  try {
    const focusId = await openFocusWithMainTool(fixture, {
      title: "v8 core loop",
      goal: "verify checks and leaf subagents",
      stages: ["准备", "执行", "验收"],
      checks: [
        { kind: "file", path: "ready.txt", expect: "READY" },
        { kind: "command", run: "grep -q READY ready.txt" },
      ],
      deploy_required: false,
    })
    await waitIdle(fixture.running.port, focusId)
    const tools = focusTools(fixture, focusId)
    assert.ok(tools.some((tool) => tool.name === "focus_stage"), "focus_stage is registered in the focus session")
    const movedStage = await execTool(tools, "focus_stage", { advance: true })
    assert.equal(movedStage.ok, true, movedStage.output)
    assert.match(movedStage.output, /2\/3 执行/u)
    assert.equal((await eventsOf(fixture.running.port, focusId)).stageCurrent, "执行")
    const results = await Promise.all([
      execTool(tools, "dispatch_subagent", { task: "leaf one", role: "scout" }),
      execTool(tools, "dispatch_subagent", { task: "leaf two", role: "scout" }),
    ])
    const jobIds = results.map((result) => {
      assert.equal(result.ok, true, result.output)
      const jobId = result.output.match(/^subagent (\S+) dispatched/u)?.[1]
      assert.ok(jobId, result.output)
      return jobId
    })
    assert.equal(new Set(jobIds).size, 2)
    for (const jobId of jobIds) {
      const meta = readJobMeta(fixture.home, jobId)
      assert.equal(meta?.focusId, focusId)
      assert.equal(meta?.role, "scout")
    }
    const leafTools = workerToolNames({
      jobId: "20260101T000000Z-leaf01",
      cwd: workspace,
      task: "leaf",
      readOnly: true,
      sessionDir: path.join(root, "leaf-sessions"),
      logPath: path.join(root, "leaf.log"),
    })
    for (const name of ["dispatch_subagent", "dispatch_workers", "delegate", "focus_open"]) {
      assert.equal(leafTools.includes(name), false, name)
    }
    const nested = await execTool(tools, "dispatch_subagent", { task: "nested", role: "centurion" })
    assert.equal(nested.ok, false)
    assert.match(nested.output, /leaf role/u)
    const failed = await execTool(tools, "focus_submit_completion", {
      summary: "first try",
      deliverable: "first try deliverable",
    })
    assert.equal(failed.ok, false)
    assert.match(failed.output, /不能标 done/u)
    assert.equal(getActorFocus(dbOf(fixture), focusId)?.actorState, "active")
    const afterFail = await eventsOf(fixture.running.port, focusId)
    assert.ok(afterFail.messages.some((message: Record<string, any>) => String(message.text).includes("ready.txt")))
    writeFileSync(path.join(workspace, "ready.txt"), "READY\n", "utf8")
    const passed = await execTool(tools, "focus_submit_completion", {
      summary: "all green",
      deliverable: "## 交付产物\n- ready.txt",
    })
    assert.equal(passed.ok, true, passed.output)
    const done = getActorFocus(dbOf(fixture), focusId)
    assert.equal(done?.actorState, "done")
    assert.equal(done?.actorStatus, "hibernated")
    assert.equal(done?.deliverable, "## 交付产物\n- ready.txt")
    await waitUntil(async () => hasNotice(await mainEvents(fixture.running.port), focusId, "done"), "done notice")
  } finally {
    await stopLiveJobs(fixture)
    await stopFixture(fixture)
  }
})

test("human gate wakes through messages and answers while SSE relays live frames and notices", { timeout: TEST_TIMEOUT_MS }, async () => {
  const fixture = await startFixture()
  try {
    const focusId = await openAndWaitIdle(fixture, {
      title: "human gate",
      goal: "listen for human instructions",
      stages: ["准备", "执行", "验收"],
      deploy_required: false,
    })
    const port = fixture.running.port
    const tools = focusTools(fixture, focusId)
    const asked = await execTool(tools, "focus_ask_user", { question: "which env?", options: ["prod", "dev"] })
    assert.equal(asked.ok, true, asked.output)
    assert.match(asked.output, /waiting_human/u)
    assert.equal(getActorFocus(dbOf(fixture), focusId)?.actorState, "waiting_human")
    assert.equal(getActorFocus(dbOf(fixture), focusId)?.actorStatus, "hibernated")
    assert.ok(openQuestionIdOf(fixture, focusId))
    const stream = await openStream(port, `/api/v1/focus/${focusId}/stream`)
    try {
      const started = Date.now()
      const normal = await request(port, "POST", `/api/v1/focus/${focusId}/messages`, {
        text: "直通 normal 指令",
        mode: "normal",
      })
      assert.equal(normal.status, 200, normal.text)
      assert.equal(normal.json.item.actorState, "active")
      assert.equal(normal.json.ack?.ok, true)
      await waitFor(async () => {
        const view = await eventsOf(port, focusId)
        return view.actorStatus === "idle" && view.messages.some((item: any) => item.text === "直通 normal 指令")
          ? view
          : undefined
      }, "normal wake")
      assert.ok(Date.now() - started < 3_000, "normal message wakes within seconds")
      const redirected = await request(port, "POST", `/api/v1/focus/${focusId}/messages`, {
        text: "改向 redirect 指令",
        mode: "redirect",
      })
      assert.equal(redirected.status, 200, redirected.text)
      assert.equal(redirected.json.message.mode, "redirect")
      await waitUntil(async () => {
        const view = await eventsOf(port, focusId)
        return view.messages.some((item: any) => item.text === "改向 redirect 指令")
      }, "redirect recorded")
      await waitIdle(port, focusId)
      await waitUntil(
        () => stream.text().includes("直通 normal 指令") && stream.text().includes("改向 redirect 指令"),
        "sse frames",
      )
      assert.match(stream.text(), /event: focus\.actor\.event/u)
      assert.ok(hasNotice(await mainEvents(port), focusId, "直通 normal 指令"))
      const askedAgain = await execTool(tools, "focus_ask_user", { question: "ship now?" })
      assert.equal(askedAgain.ok, true, askedAgain.output)
      const questionId = openQuestionIdOf(fixture, focusId)
      const answeredAt = Date.now()
      const answered = await request(port, "POST", `/api/v1/questions/${questionId}/answer`, { text: "prod" })
      assert.equal(answered.status, 202, answered.text)
      await waitFor(async () => {
        const record = getActorFocus(dbOf(fixture), focusId)
        return record?.actorState === "active" ? record : undefined
      }, "answer wake")
      assert.ok(Date.now() - answeredAt < 3_000, "answer wakes within seconds")
      await waitUntil(() => questionAnswered(fixture, focusId, questionId), "question answered")
      await waitUntil(async () => {
        const view = await eventsOf(port, focusId)
        return view.messages.some((item: any) => String(item.text).includes("prod"))
      }, "answer message")
    } finally {
      stream.close()
    }
  } finally {
    await stopFixture(fixture)
  }
})

test("server restart keeps the focus daemon pid and reattaches the running focus", { timeout: TEST_TIMEOUT_MS }, async () => {
  const first = await startFixture()
  const port = first.running.port
  try {
    const focusId = await openAndWaitIdle(first, {
      title: "restart survivor",
      goal: "survive server restart",
      stages: ["准备", "执行", "验收"],
    })
    const sent = await request(port, "POST", `/api/v1/focus/${focusId}/messages`, { text: "wait:900 keep running" })
    assert.equal(sent.status, 200, sent.text)
    await waitUntil(async () => (await eventsOf(port, focusId)).actorStatus === "running", "running turn")
    const pid = first.pid
    await closeServerOnly(first)
    assert.equal(isAlive(pid), true, "daemon stays alive after server close")
    const second = await startFixture({ root: first.root, workspace: first.workspace })
    try {
      const ping = await second.runtime.pingDaemon()
      assert.equal(ping.pid, pid)
      await waitFor(async () => {
        const view = await eventsOf(second.running.port, focusId)
        return view.actorStatus === "idle" ? view : undefined
      }, "reattached focus idle", 8_000)
      const view = await eventsOf(second.running.port, focusId)
      assert.equal(view.actorState, "active")
      assert.equal(view.actorStatus, "idle")
      assert.ok(view.messages.some((item: any) => item.text === "wait:900 keep running"))
      const active = await second.runtime.listActive()
      assert.ok(active.some((item) => item.focusId === focusId))
    } finally {
      await stopFixture(second)
    }
  } finally {
    await closeServerOnly(first)
  }
})

test("SIGKILL daemon keeps ctrl healthy and the next message respawns the daemon", { timeout: TEST_TIMEOUT_MS }, async () => {
  let crashes = 0
  let resolveCrash: () => void = () => undefined
  const crashed = new Promise<void>((resolve) => {
    resolveCrash = resolve
  })
  const fixture = await startFixture({
    onDaemonCrash: () => {
      crashes += 1
      resolveCrash()
    },
  })
  try {
    const port = fixture.running.port
    const focusId = await openAndWaitIdle(fixture, {
      title: "crash survivor",
      goal: "survive daemon crash",
      stages: ["准备", "执行", "验收"],
    })
    const firstPid = fixture.pid
    killPid(firstPid)
    await withTimeout(crashed, 5_000, "daemon crash callback")
    assert.ok(crashes >= 1)
    await waitUntil(() => !isAlive(firstPid), "first daemon exit")
    const health = await request(port, "GET", "/api/health")
    assert.equal(health.status, 200, health.text)
    assert.equal(health.json.status, "ok")
    const observeBefore = await request(port, "GET", "/api/v1/observe")
    assert.equal(observeBefore.status, 200, observeBefore.text)
    assert.equal(observeBefore.json.focusRuntime.daemon.alive, false)
    const sent = await request(port, "POST", `/api/v1/focus/${focusId}/messages`, { text: "after crash" })
    assert.equal(sent.status, 200, sent.text)
    const secondPid = await waitFor(async () => {
      const ping = await fixture.runtime.pingDaemon()
      return ping.pid !== firstPid ? ping.pid : undefined
    }, "new daemon pid", 15_000)
    trackedPids.add(secondPid)
    assert.notEqual(secondPid, firstPid)
    await waitUntil(async () => {
      const view = await eventsOf(port, focusId)
      return (
        view.actorState === "active" &&
        view.actorStatus === "idle" &&
        view.messages.some((item: any) => item.text === "after crash")
      )
    }, "focus restored after crash", 8_000)
    const active = await fixture.runtime.listActive()
    assert.ok(active.some((item) => item.focusId === focusId))
    const healthAfter = await request(port, "GET", "/api/health")
    assert.equal(healthAfter.status, 200, healthAfter.text)
    const observe = await request(port, "GET", "/api/v1/observe")
    assert.equal(observe.status, 200, observe.text)
    assert.equal(observe.json.focusRuntime.daemon.alive, true)
    assert.equal(observe.json.focusRuntime.daemon.pid, secondPid)
  } finally {
    await stopFixture(fixture)
  }
})

test("budget fuse stops dispatch on focus tokens, focus steps and global billable tokens", { timeout: TEST_TIMEOUT_MS }, async () => {
  const fixture = await startFixture({ env: { CTRL_FOCUS_GLOBAL_TOKEN_BUDGET: "500" } })
  try {
    const port = fixture.running.port
    const db = dbOf(fixture)
    for (const kind of ALL_BILLABLE_USAGE_KINDS) {
      recordUsage(db, { kind, promptTokens: 100, completionTokens: 10, cachedTokens: 0 })
    }
    recordUsage(db, { kind: "dream", promptTokens: 99_999, completionTokens: 99_999 })
    const beforeJobs = listJobs(fixture.home, { limit: 100 }).length
    const tokenFocus = await openAndWaitIdle(fixture, {
      title: "token cap",
      goal: "cap tokens",
      stages: ["准备", "执行", "验收"],
      token_budget: 5,
    })
    await waitUntil(async () => (await eventsOf(port, tokenFocus)).usage.promptTokens > 0, "token usage")
    await fuseDispatch(fixture, tokenFocus, "focus_tokens")
    const stepFocus = await openAndWaitIdle(fixture, {
      title: "step cap",
      goal: "cap steps",
      stages: ["准备", "执行", "验收"],
      max_steps: 1,
    })
    await waitUntil(async () => (await eventsOf(port, stepFocus)).usage.steps >= 1, "step usage")
    await fuseDispatch(fixture, stepFocus, "focus_steps")
    const globalFocus = await openAndWaitIdle(fixture, {
      title: "global cap",
      goal: "cap global",
      stages: ["准备", "执行", "验收"],
    })
    await fuseDispatch(fixture, globalFocus, "global_tokens")
    assert.equal(listJobs(fixture.home, { limit: 100 }).length, beforeJobs)
    const events = await mainEvents(port)
    for (const focusId of [tokenFocus, stepFocus, globalFocus]) {
      assert.ok(hasNotice(events, focusId, "budget exceeded"), `budget notice for ${focusId}`)
    }
  } finally {
    await stopFixture(fixture)
  }
})

test("deploy gate lets file and command checks finish but refuses missing deploy proof", { timeout: TEST_TIMEOUT_MS }, async () => {
  const fixture = await startFixture()
  try {
    writeFileSync(path.join(fixture.workspace, "built.txt"), "ready\n", "utf8")
    const passingId = await openFocusWithMainTool(fixture, {
      title: "no deploy needed",
      goal: "ship the file",
      stages: ["准备", "执行", "验收"],
      checks: [
        { kind: "file", path: "built.txt", expect: "ready" },
        { kind: "command", run: "grep -q ready built.txt" },
      ],
      deploy_required: false,
    })
    await waitIdle(fixture.running.port, passingId)
    const passed = await execTool(focusTools(fixture, passingId), "focus_submit_completion", {
      summary: "artifact ready",
      deliverable: "built.txt ready",
    })
    assert.equal(passed.ok, true, passed.output)
    const done = getActorFocus(dbOf(fixture), passingId)
    assert.equal(done?.actorState, "done")
    assert.ok(done?.evidence.some((line) => line.includes("check:file:ok")))
    assert.ok(done?.evidence.some((line) => line.includes("check:command:ok")))
    const deployId = await openAndWaitIdle(fixture, {
      title: "deploy needs proof",
      goal: "deploy",
      stages: ["准备", "执行", "验收"],
      checks: [{ kind: "file", path: "built.txt", expect: "ready" }],
      deploy_required: true,
    })
    const refused = await execTool(focusTools(fixture, deployId), "focus_submit_completion", {
      summary: "shipping",
      deliverable: "deploy proof pending",
    })
    assert.equal(refused.ok, false)
    assert.match(refused.output, new RegExp(NO_DEPLOY_CHECK, "u"))
    const active = getActorFocus(dbOf(fixture), deployId)
    assert.equal(active?.actorState, "active")
    assert.notEqual(active?.actorStatus, "hibernated")
  } finally {
    await stopFixture(fixture)
  }
})

test("backup and restore preserve focus session bytes while excluding runtime socket and pid", { timeout: TEST_TIMEOUT_MS }, async () => {
  const fixture = await startFixture()
  try {
    const focusId = await openAndWaitIdle(fixture, {
      title: "backup focus",
      goal: "persist session",
      stages: ["准备", "执行", "验收"],
    })
    const sessionBytes = Buffer.from('{"type":"session","id":"foc-session"}\n{"type":"message","text":"focus"}\n', "utf8")
    const focusPi = path.join(fixture.home, "focus", focusId, "pi")
    mkdirSync(focusPi, { recursive: true })
    writeFileSync(path.join(focusPi, "session.jsonl"), sessionBytes)
    writeFileSync(path.join(focusPi, "focus-runtime.pid"), "nested runtime")
    assert.ok(existsSync(focusRuntimeSocketPath(fixture.home)))
    assert.ok(existsSync(focusRuntimePidPath(fixture.home)))
    const backup = await createBackup({
      root: fixture.root,
      agent: AGENT,
      now: new Date("2026-12-14T00:00:00Z"),
    })
    const members = await archiveMembers(backup.archive)
    assert.ok(members.includes(`focus/${focusId}/pi/session.jsonl`))
    assert.deepEqual(
      members.filter((member) => /focus-runtime\.(?:sock|pid)$/u.test(member) || /\.(?:sock|pid)$/u.test(member)),
      [],
    )
    await restoreBackup({ root: fixture.root, agent: "restored", archive: backup.archive })
    const restoredHome = resolveAgentHome(fixture.root, "restored")
    const restoredSession = path.join(restoredHome, "focus", focusId, "pi", "session.jsonl")
    assert.deepEqual(readFileSync(restoredSession), sessionBytes)
    assert.equal(existsSync(path.join(restoredHome, "focus-runtime.sock")), false)
    assert.equal(existsSync(path.join(restoredHome, "focus-runtime.pid")), false)
    assert.equal(existsSync(path.join(restoredHome, "focus", focusId, "pi", "focus-runtime.pid")), false)
  } finally {
    await stopFixture(fixture)
  }
})

test("observe reports four focus states, daemon liveness and all-scope billable tokens", { timeout: TEST_TIMEOUT_MS }, async () => {
  const fixture = await startFixture()
  try {
    const port = fixture.running.port
    await openAndWaitIdle(fixture, {
      title: "observe active",
      goal: "active state",
      stages: ["准备", "执行", "验收"],
    })
    const waitingId = await openAndWaitIdle(fixture, {
      title: "observe waiting",
      goal: "waiting state",
      stages: ["准备", "执行", "验收"],
    })
    const asked = await execTool(focusTools(fixture, waitingId), "focus_ask_user", { question: "waiting?" })
    assert.equal(asked.ok, true, asked.output)
    const doneItem = await openFocusHttp(port, {
      title: "observe done",
      goal: "done state",
      stages: ["准备", "执行", "验收"],
    })
    const completed = await request(port, "POST", `/api/v1/focus/${String(doneItem.id)}/complete`, {
      summary: "done by human",
    })
    assert.equal(completed.status, 200, completed.text)
    const droppedItem = await openFocusHttp(port, {
      title: "observe dropped",
      goal: "dropped state",
      stages: ["准备", "执行", "验收"],
    })
    const dropped = await request(port, "POST", `/api/v1/focus/${String(droppedItem.id)}/drop`, {
      reason: "no longer needed",
    })
    assert.equal(dropped.status, 200, dropped.text)
    const db = dbOf(fixture)
    const existing = db
      .prepare("SELECT prompt_tokens, completion_tokens, cached_tokens FROM usage")
      .all() as Array<Record<string, unknown>>
    let expected = existing.reduce(
      (sum, row) =>
        sum + Math.max(0, Number(row.prompt_tokens) - Number(row.cached_tokens)) + Number(row.completion_tokens),
      0,
    )
    for (const [index, kind] of ALL_BILLABLE_USAGE_KINDS.entries()) {
      const promptTokens = 200 + index
      const completionTokens = 20 + index
      const cachedTokens = 50
      recordUsage(db, { kind, promptTokens, completionTokens, cachedTokens })
      expected += Math.max(0, promptTokens - cachedTokens) + completionTokens
    }
    recordUsage(db, { kind: "dream", promptTokens: 99_999, completionTokens: 99_999 })
    const reply = await request(port, "GET", "/api/v1/observe")
    assert.equal(reply.status, 200, reply.text)
    const runtime = reply.json.focusRuntime
    assert.equal(runtime.active, 1)
    assert.equal(runtime.waitingHuman, 1)
    assert.equal(runtime.done, 1)
    assert.equal(runtime.dropped, 1)
    assert.equal(runtime.daemon.alive, true)
    assert.equal(runtime.daemon.pid, fixture.pid)
    assert.equal(reply.json.cost.todayBillableTokens, expected)
    const kinds = (reply.json.cost.byKind as Array<Record<string, any>>).map((entry) => entry.kind)
    for (const kind of ALL_BILLABLE_USAGE_KINDS) assert.ok(kinds.includes(kind), kind)
  } finally {
    await stopFixture(fixture)
  }
})
