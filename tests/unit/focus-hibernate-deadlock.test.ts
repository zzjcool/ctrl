import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import type { ToolDefinition } from "@earendil-works/pi-coding-agent"
import { FocusGuardrails, SubagentScopeGuard } from "../../src/focus/guardrails.ts"
import { createFocusActorService } from "../../src/focus/service.ts"
import type { FocusNotice } from "../../src/focus/service.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { getActorFocus } from "../../src/memory/focus-actor-ledger.ts"
import { listQuestions } from "../../src/memory/questions.ts"
import type { FocusActorEvent } from "../../src/ports/focus-actor.ts"
import { DaemonFocusActorRuntime } from "../../src/runtime/focus-client.ts"
import { startFocusDaemon } from "../../src/runtime/focus-daemon.ts"
import { focusRuntimeSocketPath } from "../../src/runtime/focus-protocol.ts"
import type { FocusSessionBackend, FocusSessionEvent, FocusSessionFactory } from "../../src/runtime/focus-session.ts"
import { createRemoteToolHub } from "../../src/runtime/focus-tool-bridge.ts"
import { resolveFocusPiConfig } from "../../src/runtime/pi-config.ts"
import { rmTreeSync } from "../support/scratch.ts"

interface RecordedToolResult {
  name: string
  text: string
  ok: unknown
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000, what = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(5)
  }
  throw new Error(`timed out waiting for ${what}`)
}

function isolatedPiConfig(root: string): ReturnType<typeof resolveFocusPiConfig> {
  return resolveFocusPiConfig({ homeDir: root, env: {} })
}

function createWaitForIdleToolFactory(
  invoke: (tools: ToolDefinition[], signal: AbortSignal) => Promise<RecordedToolResult | undefined>,
): { factory: FocusSessionFactory; results: RecordedToolResult[]; aborts: number[] } {
  const results: RecordedToolResult[] = []
  const aborts: number[] = []
  const factory: FocusSessionFactory = {
    create: async (options) => {
      const tools = (options.customTools ?? []) as ToolDefinition[]
      const listeners = new Set<(event: FocusSessionEvent) => void>()
      let controller: AbortController | undefined
      let activeRun: Promise<void> | undefined
      const emit = (kind: FocusSessionEvent["kind"], data: Record<string, unknown>): void => {
        for (const listener of [...listeners]) listener({ kind, data })
      }
      const backend: FocusSessionBackend = {
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        async prompt() {
          controller = new AbortController()
          const signal = controller.signal
          emit("turn_start", {})
          activeRun = (async () => {
            const outcome = await invoke(tools, signal)
            if (outcome !== undefined) results.push(outcome)
            emit("turn_end", {})
          })()
          await activeRun
          activeRun = undefined
        },
        async steer() {},
        async followUp() {},
        async abort() {
          aborts.push(Date.now())
          controller?.abort()
          if (activeRun !== undefined) await activeRun
        },
        dispose() {
          listeners.clear()
        },
      }
      return backend
    },
  }
  return { factory, results, aborts }
}

async function runTool(
  tools: ToolDefinition[],
  name: string,
  args: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<RecordedToolResult> {
  const tool = tools.find((entry) => entry.name === name)
  assert.ok(tool, `missing tool ${name}`)
  const reply = await tool.execute(
    `call-${name}`,
    args as never,
    signal,
    undefined,
    undefined as never,
  )
  const first = reply.content[0]
  const text = first !== undefined && "text" in first ? first.text : ""
  const details = reply.details as { ok?: unknown } | undefined
  return { name, text, ok: details?.ok }
}

function wireFocusService(
  root: string,
  client: DaemonFocusActorRuntime,
  notices: FocusNotice[],
) {
  const db = openMemoryDb(":memory:")
  const guardrails = new FocusGuardrails({ db, scopes: new SubagentScopeGuard() })
  const service = createFocusActorService({
    db,
    agentHome: path.join(root, "agent"),
    defaultWorkspace: root,
    runtime: client,
    guardrails,
    verifyChecks: async () => ({
      passed: true,
      outcomes: [{ check: { kind: "command", run: "echo ok" }, met: true, detail: "ok" }],
      evidence: ["check:command:ok"],
    }),
    dispatchSubagent: async () => ({ ok: true, jobId: "job-1", state: "running" }),
    readSubagents: () => [],
    stopSubagent: async () => ({ ok: true, detail: "stopped" }),
    autoSettleOnIdle: false,
    onNotice: (notice) => notices.push(notice),
  })
  client.setToolExecutor(async (focusId, name, args) => {
    const tool = service.createToolsForFocus(focusId).find((entry) => entry.name === name)
    if (tool === undefined) return { ok: false, output: `unknown focus tool: ${name}` }
    return await tool.execute(args, {
      cwd: root,
      allowBash: false,
      timeoutMs: 10_000,
      maxOutputChars: 32_000,
      signal: new AbortController().signal,
    })
  })
  return { db, service }
}

test("focus_submit_completion inside a waitForIdle abort session emits done and hibernates without deadlocking", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-focus-submit-hibernate-"))
  const agentHome = path.join(root, "agent")
  const socketPath = focusRuntimeSocketPath(agentHome)
  let calls = 0
  const session = createWaitForIdleToolFactory(async (tools, signal) => {
    calls += 1
    if (calls > 1) return undefined
    return await runTool(
      tools,
      "focus_submit_completion",
      { summary: "framework ready", deliverable: "## Deliverable\n- commit 4c005b7" },
      signal,
    )
  })
  const server = await startFocusDaemon({
    socketPath,
    agentHome,
    sessionFactory: session.factory,
    piConfig: isolatedPiConfig(root),
  })
  const client = new DaemonFocusActorRuntime({ agentHome, socketPath, requestTimeoutMs: 5_000 })
  const notices: FocusNotice[] = []
  const { db, service } = wireFocusService(root, client, notices)
  try {
    const started = Date.now()
    const focus = await service.openFocus({
      title: "bootstrap runnel",
      goal: "build skeleton",
      stages: ["框架", "交付"],
      checks: [{ kind: "command", run: "echo ok" }],
    })
    await waitFor(() => notices.some((item) => item.kind === "done" && item.focusId === focus.id), 2_000, "done notice")
    const noticeElapsedMs = Date.now() - started
    assert.ok(noticeElapsedMs < 2_000, `expected done notice without RPC timeout, took ${noticeElapsedMs}ms`)
    await waitFor(() => getActorFocus(db, focus.id)?.actorStatus === "hibernated", 2_000, "hibernated status")
    const done = getActorFocus(db, focus.id)
    assert.equal(done?.actorState, "done")
    assert.equal(done?.actorStatus, "hibernated")
    assert.equal(session.results.length, 1)
    assert.equal(session.results[0]?.ok, true)
    assert.match(session.results[0]?.text ?? "", /done：1 条检查全过/u)
    const reopened = await service.reopenFocus(focus.id, "share section 9")
    assert.equal(reopened.ok, true, reopened.ok ? "" : reopened.error)
    if (reopened.ok) assert.equal(reopened.ack?.ok === true ? reopened.ack.disposition : "", "woken")
  } finally {
    await service.close()
    await client.shutdownDaemon()
    await server.close()
    db.close()
    rmTreeSync(root)
  }
})

test("focus_ask_user inside a waitForIdle abort session hibernates cleanly and wakes on answer", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-focus-ask-hibernate-"))
  const agentHome = path.join(root, "agent")
  const socketPath = focusRuntimeSocketPath(agentHome)
  let calls = 0
  const session = createWaitForIdleToolFactory(async (tools) => {
    calls += 1
    if (calls > 1) return undefined
    return await runTool(tools, "focus_ask_user", { question: "which env?", options: ["prod", "dev"] }, undefined)
  })
  const server = await startFocusDaemon({
    socketPath,
    agentHome,
    sessionFactory: session.factory,
    piConfig: isolatedPiConfig(root),
  })
  const client = new DaemonFocusActorRuntime({ agentHome, socketPath, requestTimeoutMs: 5_000 })
  const notices: FocusNotice[] = []
  const { db, service } = wireFocusService(root, client, notices)
  try {
    const started = Date.now()
    const focus = await service.openFocus({
      title: "deploy choice",
      goal: "pick environment",
      stages: ["确认", "执行"],
    })
    await waitFor(
      () => notices.some((item) => item.kind === "waiting_human" && item.focusId === focus.id),
      2_000,
      "waiting_human notice",
    )
    const elapsedMs = Date.now() - started
    assert.ok(elapsedMs < 2_000, `expected waiting_human without RPC timeout, took ${elapsedMs}ms`)
    await waitFor(() => getActorFocus(db, focus.id)?.actorStatus === "hibernated", 2_000, "hibernated status")
    assert.equal(session.results[0]?.ok, true)
    assert.match(session.results[0]?.text ?? "", /waiting_human: question/u)
    const question = listQuestions(db, { focusId: focus.id, status: "open" })[0]
    assert.ok(question)
    const answered = await service.answerQuestionAndWake(focus.id, question.id, "prod")
    assert.equal(answered.ok, true, answered.ok ? "" : answered.error)
    if (answered.ok) assert.equal(answered.ack?.ok === true ? answered.ack.disposition : "", "woken")
  } finally {
    await service.close()
    await client.shutdownDaemon()
    await server.close()
    db.close()
    rmTreeSync(root)
  }
})

test("external hibernate aborts an in-flight remote tool call immediately via AbortSignal", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-focus-external-hibernate-"))
  const agentHome = path.join(root, "agent")
  const socketPath = focusRuntimeSocketPath(agentHome)
  let toolStarted = false
  let releaseTool: (() => void) | undefined
  const session = createWaitForIdleToolFactory(async (tools, signal) => {
    return await runTool(tools, "subagent_wait", { timeoutMs: 60_000 }, signal)
  })
  const server = await startFocusDaemon({
    socketPath,
    agentHome,
    sessionFactory: session.factory,
    piConfig: isolatedPiConfig(root),
  })
  const client = new DaemonFocusActorRuntime({
    agentHome,
    socketPath,
    requestTimeoutMs: 5_000,
    toolExecutor: async () => {
      toolStarted = true
      await new Promise<void>((resolve) => {
        releaseTool = resolve
      })
      return { ok: true, output: "late" }
    },
  })
  try {
    const handle = await client.open({
      focusId: "foc-hung",
      title: "waiting",
      goal: "wait on worker",
      cwd: root,
      sessionDir: path.join(root, "sessions"),
    })
    const events: FocusActorEvent[] = []
    handle.onEvent((event) => events.push(event))
    await handle.send({
      id: "m1",
      sender: "main",
      text: "run wait",
      mode: "normal",
      at: "2026-12-18T00:00:00.000Z",
    })
    await waitFor(() => toolStarted, 2_000, "remote tool invocation")
    const started = Date.now()
    await handle.hibernate()
    const elapsedMs = Date.now() - started
    assert.ok(elapsedMs < 2_000, `expected external hibernate to abort waiting tool promptly, took ${elapsedMs}ms`)
    assert.equal(handle.status(), "hibernated")
    assert.equal(session.results[0]?.ok, false)
    assert.match(session.results[0]?.text ?? "", /subagent_wait aborted/u)
    assert.ok(events.some((event) => event.kind === "hibernated"))
  } finally {
    releaseTool?.()
    await client.shutdownDaemon()
    await server.close()
    rmTreeSync(root)
  }
})

test("createRemoteToolHub respects AbortSignal for pre-aborted, in-flight, and already-resolved calls", async () => {
  const hub = createRemoteToolHub({ callTimeoutMs: 5_000 })
  const alreadyAborted = new AbortController()
  alreadyAborted.abort()
  let sentCount = 0
  const immediate = await hub.invoke(
    "foc-1",
    "subagent_wait",
    {},
    () => {
      sentCount += 1
      return true
    },
    alreadyAborted.signal,
  )
  assert.equal(sentCount, 0)
  assert.equal(immediate.ok, false)
  assert.match(immediate.output, /aborted/u)

  const controller = new AbortController()
  let capturedCallId = ""
  const pending = hub.invoke(
    "foc-1",
    "subagent_wait",
    {},
    (frame) => {
      capturedCallId = frame.callId
      return true
    },
    controller.signal,
  )
  controller.abort()
  const abortedResult = await pending
  assert.equal(abortedResult.ok, false)
  assert.match(abortedResult.output, /subagent_wait aborted/u)
  hub.resolve({ callId: capturedCallId, ok: true, output: "ignored" })

  const normalController = new AbortController()
  let normalCallId = ""
  const resolved = hub.invoke(
    "foc-1",
    "focus_submit_completion",
    {},
    (frame) => {
      normalCallId = frame.callId
      return true
    },
    normalController.signal,
  )
  hub.resolve({ callId: normalCallId, ok: true, output: "done" })
  normalController.abort()
  assert.deepEqual(await resolved, { ok: true, output: "done" })
})

test("parallel focus_report_progress and focus_submit_completion both receive clean results before hibernation", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-focus-parallel-submit-"))
  const agentHome = path.join(root, "agent")
  const socketPath = focusRuntimeSocketPath(agentHome)
  let calls = 0
  const batchResults: RecordedToolResult[] = []
  const session = createWaitForIdleToolFactory(async (tools, signal) => {
    calls += 1
    if (calls > 1) return undefined
    const [progress, submit] = await Promise.all([
      runTool(tools, "focus_report_progress", { stage: "交付", summary: "submitted baseline" }, signal),
      runTool(
        tools,
        "focus_submit_completion",
        { summary: "framework ready", deliverable: "## Deliverable\n- commit 4c005b7" },
        signal,
      ),
    ])
    batchResults.push(progress, submit)
    return submit
  })
  const server = await startFocusDaemon({
    socketPath,
    agentHome,
    sessionFactory: session.factory,
    piConfig: isolatedPiConfig(root),
  })
  const client = new DaemonFocusActorRuntime({ agentHome, socketPath, requestTimeoutMs: 5_000 })
  const notices: FocusNotice[] = []
  const { db, service } = wireFocusService(root, client, notices)
  try {
    const started = Date.now()
    const focus = await service.openFocus({
      title: "parallel submit",
      goal: "report and submit together",
      stages: ["框架", "交付"],
      checks: [{ kind: "command", run: "echo ok" }],
    })
    await waitFor(() => notices.some((item) => item.kind === "done" && item.focusId === focus.id), 2_000, "done notice")
    assert.ok(Date.now() - started < 2_000)
    await waitFor(() => getActorFocus(db, focus.id)?.actorStatus === "hibernated", 2_000, "hibernated status")
    assert.equal(batchResults.length, 2)
    assert.equal(batchResults[0]?.ok, true)
    assert.match(batchResults[0]?.text ?? "", /progress recorded/u)
    assert.equal(batchResults[1]?.ok, true)
    assert.match(batchResults[1]?.text ?? "", /done：1 条检查全过/u)
  } finally {
    await service.close()
    await client.shutdownDaemon()
    await server.close()
    db.close()
    rmTreeSync(root)
  }
})
