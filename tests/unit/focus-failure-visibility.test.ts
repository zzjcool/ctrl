import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent"
import { FocusGuardrails } from "../../src/focus/guardrails.ts"
import { createFocusActorService } from "../../src/focus/service.ts"
import type { FocusNotice } from "../../src/focus/service.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { createActorFocus, getActorFocus, listFocusMessages, updateActorFocusState } from "../../src/memory/focus-actor-ledger.ts"
import type { FocusActorEvent, FocusActorEventKind, FocusActorMessage, FocusActorSpec } from "../../src/ports/focus-actor.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { DaemonFocusActorRuntime } from "../../src/runtime/focus-client.ts"
import { isTransientPromptError, startFocusDaemon } from "../../src/runtime/focus-daemon.ts"
import { focusRuntimeSocketPath } from "../../src/runtime/focus-protocol.ts"
import { PiFocusSessionBackend, focusPromptOptions, mapPiSessionEvent } from "../../src/runtime/focus-session.ts"
import type { FocusSessionEvent, FocusSessionFactory } from "../../src/runtime/focus-session.ts"
import { resolveFocusPiConfig } from "../../src/runtime/pi-config.ts"
import { serviceNoticeData } from "../../src/server/focus-runtime-wiring.ts"
import { rmTreeSync } from "../support/scratch.ts"

function piEvent(value: Record<string, unknown>): AgentSessionEvent {
  return value as unknown as AgentSessionEvent
}

function actorMessage(mode: FocusActorMessage["mode"], id = "m1"): FocusActorMessage {
  return { id, sender: "main", text: `text-${id}`, mode, at: "2026-12-20T00:00:00.000Z" }
}

const ERROR_PAYLOAD = {
  message:
    "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
  cause: "Request timed out after 10s",
  phase: "prompt",
  lastStep: "auto_retry_start(attempt 1/3)",
  retryable: true,
  retried: true,
  errorName: "Error",
  stack: "Error: Agent is already processing\n    at AgentSession.prompt (/tmp/agent-session.js:1:1)",
  logPath: "/tmp/focus/session.jsonl",
  sessionDir: "/tmp/focus",
  messageId: "m-err",
  mode: "normal",
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000, what = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(5)
  }
  throw new Error(`timed out waiting for ${what}`)
}

function mockPiAgentSession(): {
  session: AgentSession
  calls: Array<{ text: string; streamingBehavior?: string; imageCount: number }>
  setStreaming(value: boolean): void
  clearQueueCalls: () => number
} {
  const calls: Array<{ text: string; streamingBehavior?: string; imageCount: number }> = []
  let streaming = false
  let clearCount = 0
  const session = {
    subscribe: () => () => undefined,
    get isStreaming() {
      return streaming
    },
    isCompacting: false,
    pendingMessageCount: 0,
    prompt: async (text: string, options?: { streamingBehavior?: "steer" | "followUp"; images?: unknown[] }) => {
      if (streaming && options?.streamingBehavior === undefined) {
        throw new Error(
          "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
        )
      }
      calls.push({
        text,
        ...(options?.streamingBehavior === undefined ? {} : { streamingBehavior: options.streamingBehavior }),
        imageCount: options?.images?.length ?? 0,
      })
    },
    steer: async () => undefined,
    followUp: async () => undefined,
    clearQueue: () => {
      clearCount += 1
      return { steering: [], followUp: [] }
    },
    abort: async () => undefined,
    dispose: () => undefined,
    extensionRunner: { emit: async () => undefined },
    model: { id: "mock-model" },
  }
  return {
    session: session as unknown as AgentSession,
    calls,
    setStreaming(value: boolean) {
      streaming = value
    },
    clearQueueCalls: () => clearCount,
  }
}

test("mapPiSessionEvent preserves willRetry and maps auto retry progress", () => {
  assert.deepEqual(
    mapPiSessionEvent(piEvent({ type: "agent_end", messages: [], willRetry: true })),
    [{ kind: "turn_end", data: { willRetry: true } }],
  )
  assert.deepEqual(
    mapPiSessionEvent(piEvent({ type: "agent_end", messages: [], willRetry: false })),
    [{ kind: "turn_end", data: {} }],
  )
  assert.deepEqual(mapPiSessionEvent(piEvent({ type: "agent_end", messages: [] })), [{ kind: "turn_end", data: {} }])
  assert.deepEqual(
    mapPiSessionEvent(
      piEvent({
        type: "agent_end",
        messages: [
          { role: "user", content: "go" },
          { role: "assistant", stopReason: "aborted", content: [] },
        ],
      }),
    ),
    [{ kind: "turn_end", data: { aborted: true } }],
  )
  assert.deepEqual(
    mapPiSessionEvent(
      piEvent({
        type: "agent_end",
        messages: [
          { role: "assistant", stopReason: "aborted", content: [] },
          { role: "toolResult", content: "late" },
        ],
        willRetry: true,
      }),
    ),
    [{ kind: "turn_end", data: { willRetry: true, aborted: true } }],
  )
  assert.deepEqual(
    mapPiSessionEvent(
      piEvent({
        type: "auto_retry_start",
        attempt: 1,
        maxAttempts: 3,
        delayMs: 40_000,
        errorMessage: "Request timed out after 10s",
      }),
    ),
    [
      {
        kind: "progress",
        data: {
          phase: "auto_retry_start",
          attempt: 1,
          maxAttempts: 3,
          delayMs: 40_000,
          errorMessage: "Request timed out after 10s",
        },
      },
    ],
  )
  assert.deepEqual(
    mapPiSessionEvent(piEvent({ type: "auto_retry_end", success: true, attempt: 2 })),
    [{ kind: "progress", data: { phase: "auto_retry_end", success: true, attempt: 2 } }],
  )
  assert.deepEqual(
    mapPiSessionEvent(piEvent({ type: "auto_retry_end", success: false, attempt: 3, finalError: "timeout" })),
    [{ kind: "progress", data: { phase: "auto_retry_end", success: false, attempt: 3 } }],
  )
})

test("focus prompt options always carry streamingBehavior and avoid already processing", async () => {
  assert.deepEqual(focusPromptOptions({ mode: "steer" }), {
    expandPromptTemplates: true,
    streamingBehavior: "steer",
  })
  assert.deepEqual(focusPromptOptions({ mode: "normal" }), {
    expandPromptTemplates: true,
    streamingBehavior: "followUp",
  })
  assert.deepEqual(focusPromptOptions({ mode: "follow_up" }), {
    expandPromptTemplates: true,
    streamingBehavior: "followUp",
  })
  assert.deepEqual(
    focusPromptOptions({ mode: "steer", images: [{ data: "abc", mimeType: "image/png" }] }),
    {
      expandPromptTemplates: true,
      streamingBehavior: "steer",
      images: [{ type: "image", data: "abc", mimeType: "image/png" }],
    },
  )
  const mock = mockPiAgentSession()
  mock.setStreaming(true)
  await assert.rejects(
    () =>
      (
        mock.session.prompt as unknown as (text: string, options?: Record<string, unknown>) => Promise<void>
      )("raw", { expandPromptTemplates: true }),
    /Agent is already processing/u,
  )
  const backend = new PiFocusSessionBackend(mock.session)
  assert.equal(backend.isBusy(), true)
  await backend.prompt(actorMessage("normal", "normal-1"))
  await backend.prompt(actorMessage("follow_up", "follow-1"))
  await backend.prompt(actorMessage("steer", "steer-1"))
  await backend.steer(actorMessage("normal", "steer-2"))
  await backend.followUp(actorMessage("normal", "follow-2"))
  backend.clearQueue()
  assert.equal(mock.clearQueueCalls(), 1)
  assert.deepEqual(
    mock.calls.map((call) => [call.text, call.streamingBehavior]),
    [
      ["text-normal-1", "followUp"],
      ["text-follow-1", "followUp"],
      ["text-steer-1", "steer"],
      ["text-steer-2", "steer"],
      ["text-follow-2", "followUp"],
    ],
  )
  mock.setStreaming(false)
  assert.equal(backend.isBusy(), false)
})

test("isTransientPromptError classifies queue conflicts and compaction conflicts", () => {
  assert.equal(
    isTransientPromptError(
      new Error("Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message."),
    ),
    true,
  )
  assert.equal(
    isTransientPromptError(new Error("Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.")),
    true,
  )
  assert.equal(isTransientPromptError(new Error("compaction in progress")), true)
  assert.equal(isTransientPromptError(new Error("outer", { cause: new Error("Agent is already processing") })), true)
  assert.equal(isTransientPromptError(new Error("boom")), false)
  assert.equal(isTransientPromptError("already processing"), true)
})

interface DaemonHarness {
  root: string
  agentHome: string
  socketPath: string
  server: Awaited<ReturnType<typeof startFocusDaemon>>
  client: DaemonFocusActorRuntime
  close(): Promise<void>
}

async function startDaemonHarness(
  factory: FocusSessionFactory,
  options: { idleHibernateMs?: number } = {},
): Promise<DaemonHarness> {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-focus-failure-daemon-"))
  const agentHome = path.join(root, "agent")
  const socketPath = focusRuntimeSocketPath(agentHome)
  const server = await startFocusDaemon({
    socketPath,
    agentHome,
    sessionFactory: factory,
    piConfig: resolveFocusPiConfig({ homeDir: root, env: {} }),
    ...(options.idleHibernateMs === undefined ? {} : { idleHibernateMs: options.idleHibernateMs }),
  })
  const client = new DaemonFocusActorRuntime({ agentHome, socketPath })
  return {
    root,
    agentHome,
    socketPath,
    server,
    client,
    async close() {
      await client.shutdownDaemon().catch(() => undefined)
      await server.close().catch(() => undefined)
      rmTreeSync(root)
    },
  }
}

function actorSpec(root: string, focusId: string, sessionDir?: string): FocusActorSpec {
  return {
    focusId,
    title: focusId,
    goal: `goal ${focusId}`,
    cwd: root,
    sessionDir: sessionDir ?? path.join(root, "sessions", focusId),
  }
}

function testSessionFactory(
  onPrompt: (input: {
    message: FocusActorMessage
    emit: (kind: FocusActorEventKind, data?: Record<string, unknown>) => void
    attempt: number
  }) => Promise<void> | void,
  options: { syncThrow?: (attempt: number) => Error | undefined } = {},
): { factory: FocusSessionFactory; attempts: () => number } {
  let attempts = 0
  const factory: FocusSessionFactory = {
    create: async () => {
      const listeners = new Set<(event: FocusSessionEvent) => void>()
      const emit = (kind: FocusActorEventKind, data: Record<string, unknown> = {}): void => {
        for (const listener of [...listeners]) listener({ kind, data })
      }
      return {
        subscribe: (listener) => {
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
        prompt: (message) => {
          attempts += 1
          const failure = options.syncThrow?.(attempts)
          if (failure !== undefined) throw failure
          const result = onPrompt({ message, emit, attempt: attempts })
          return result === undefined ? Promise.resolve() : Promise.resolve(result)
        },
        steer: async () => undefined,
        followUp: async () => undefined,
        abort: async () => undefined,
        dispose: () => undefined,
      }
    },
  }
  return { factory, attempts: () => attempts }
}

function transientConflict(): Error {
  return new Error(
    "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
  )
}

test("daemon retries a transient async prompt rejection once without emitting error", async () => {
  const { factory, attempts } = testSessionFactory(({ emit, attempt }) => {
    if (attempt === 1) return Promise.reject(transientConflict())
    emit("turn_start", {})
    emit("text", { text: "recovered" })
    emit("turn_end", {})
    return undefined
  })
  const h = await startDaemonHarness(factory)
  try {
    const handle = await h.client.open(actorSpec(h.root, "retry-async"))
    const events: FocusActorEvent[] = []
    handle.onEvent((event) => events.push(event))
    const ack = await handle.send(actorMessage("normal", "m1"))
    assert.deepEqual(ack, { ok: true, disposition: "started" })
    await waitFor(() => attempts() === 2, 3_000, "second prompt attempt")
    await waitFor(() => events.some((event) => event.kind === "turn_end"), 3_000, "turn_end after retry success")
    assert.equal(events.some((event) => event.kind === "error"), false)
  } finally {
    await h.close()
  }
})

test("daemon retries a transient synchronous prompt throw once without emitting error", async () => {
  const { factory, attempts } = testSessionFactory(
    ({ emit }) => {
      emit("turn_start", {})
      emit("turn_end", {})
    },
    {
      syncThrow: (attempt) =>
        attempt === 1
          ? new Error("Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.")
          : undefined,
    },
  )
  const h = await startDaemonHarness(factory)
  try {
    const handle = await h.client.open(actorSpec(h.root, "retry-sync"))
    const events: FocusActorEvent[] = []
    handle.onEvent((event) => events.push(event))
    const ack = await handle.send(actorMessage("normal", "m1"))
    assert.deepEqual(ack, { ok: true, disposition: "queued" })
    await waitFor(() => attempts() === 2, 3_000, "second prompt attempt")
    await waitFor(() => events.some((event) => event.kind === "turn_end"), 3_000, "turn_end after sync retry success")
    assert.equal(events.some((event) => event.kind === "error"), false)
  } finally {
    await h.close()
  }
})

test("daemon keeps transient prompt conflicts queued without emitting error events", async () => {
  let reject = true
  const { factory, attempts } = testSessionFactory(({ emit }) => {
    if (reject) return Promise.reject(transientConflict())
    emit("turn_start", {})
    emit("text", { text: "recovered" })
    emit("turn_end", {})
    return undefined
  })
  const h = await startDaemonHarness(factory)
  try {
    const handle = await h.client.open(actorSpec(h.root, "queued-conflict"))
    const events: FocusActorEvent[] = []
    handle.onEvent((event) => events.push(event))
    const ack = await handle.send(actorMessage("normal", "m-queued"))
    assert.deepEqual(ack, { ok: true, disposition: "started" })
    await waitFor(() => attempts() >= 3, 3_000, "repeated transient redelivery")
    assert.equal(events.some((event) => event.kind === "error"), false)
    reject = false
    await waitFor(
      () => events.some((event) => event.kind === "turn_end" && event.data.messageId === undefined),
      3_000,
      "recovered turn_end",
    )
    assert.equal(events.some((event) => event.kind === "error"), false)
    await waitFor(() => handle.status() === "idle", 2_000, "idle after recovered delivery")
  } finally {
    await h.close()
  }
})

test("daemon does not retry non-transient prompt errors and preserves the cause chain", async () => {
  const failure = new Error("boom", { cause: new Error("underlying socket closed") })
  const { factory, attempts } = testSessionFactory(() => undefined, {
    syncThrow: (attempt) => (attempt === 1 ? failure : undefined),
  })
  const h = await startDaemonHarness(factory)
  try {
    const sessionDir = path.join(h.root, "sessions", "fatal")
    const handle = await h.client.open(actorSpec(h.root, "fatal", sessionDir))
    const events: FocusActorEvent[] = []
    handle.onEvent((event) => events.push(event))
    const ack = await handle.send(actorMessage("normal", "m-fatal"))
    assert.equal(ack.ok, false)
    assert.equal(ack.ok === false ? ack.reason : "", "rejected")
    await waitFor(() => events.some((event) => event.kind === "error"), 2_000, "error event")
    const errorEvent = events.find((event) => event.kind === "error")
    assert.ok(errorEvent)
    const data = errorEvent.data
    assert.equal(data.message, "boom")
    assert.equal(data.errorName, "Error")
    assert.match(String(data.stack), /boom/u)
    assert.equal(data.cause, "underlying socket closed")
    assert.equal(data.phase, "prompt")
    assert.equal(data.lastStep, "prompt")
    assert.equal(data.retryable, false)
    assert.equal(data.retried, false)
    assert.equal(data.messageId, "m-fatal")
    assert.equal(data.mode, "normal")
    assert.equal(data.logPath, sessionDir)
    assert.equal(data.sessionDir, sessionDir)
    assert.equal(attempts(), 1)
  } finally {
    await h.close()
  }
})

test("daemon turn_end with willRetry keeps running and does not arm idle hibernation", async () => {
  const { factory } = testSessionFactory(async ({ emit }) => {
    emit("turn_start", {})
    emit("progress", { phase: "step_start" })
    emit("turn_end", { willRetry: true })
    await sleep(90)
    emit("progress", { phase: "auto_retry_end", success: true, attempt: 1 })
    emit("turn_end", {})
  })
  const h = await startDaemonHarness(factory, { idleHibernateMs: 25 })
  try {
    const handle = await h.client.open(actorSpec(h.root, "will-retry"))
    const events: FocusActorEvent[] = []
    handle.onEvent((event) => events.push(event))
    await handle.send(actorMessage("normal", "m1"))
    await waitFor(
      () => events.some((event) => event.kind === "turn_end" && event.data.willRetry === true),
      2_000,
      "willRetry turn_end",
    )
    assert.equal((await h.client.listActive())[0]?.status, "running")
    await sleep(60)
    assert.equal((await h.client.listActive())[0]?.status, "running")
    assert.equal(events.some((event) => event.kind === "hibernated"), false)
    await waitFor(
      () => events.some((event) => event.kind === "turn_end" && event.data.willRetry !== true),
      2_000,
      "final turn_end",
    )
  } finally {
    await h.close()
  }
})

interface ServiceHarness {
  home: string
  db: ReturnType<typeof openMemoryDb>
  runtime: FakeFocusActorRuntime
  service: ReturnType<typeof createFocusActorService>
  notices: FocusNotice[]
  verifyCalls: () => number
  close(): void
}

function createServiceHarness(options: { autoSettleOnIdle?: boolean } = {}): ServiceHarness {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-focus-failure-service-"))
  const db = openMemoryDb(":memory:")
  const runtime = new FakeFocusActorRuntime()
  const guardrails = new FocusGuardrails({ db })
  const notices: FocusNotice[] = []
  let verifyCalls = 0
  const service = createFocusActorService({
    db,
    agentHome: home,
    defaultWorkspace: "/workspace",
    runtime,
    guardrails,
    verifyChecks: async () => {
      verifyCalls += 1
      return { passed: false, outcomes: [], evidence: [], failureSummary: "failed checks" }
    },
    dispatchSubagent: async () => ({ ok: true, jobId: "job-dispatch", output: "dispatched" }),
    readSubagents: () => [],
    stopSubagent: async () => ({ ok: true, detail: "stopped" }),
    autoSettleOnIdle: options.autoSettleOnIdle === true,
    onNotice: (notice) => {
      notices.push(notice)
    },
  })
  return {
    home,
    db,
    runtime,
    service,
    notices,
    verifyCalls: () => verifyCalls,
    close() {
      db.close()
      rmTreeSync(home)
    },
  }
}

test("service skips reply append and auto-settle on willRetry turn_end while recording auto retry progress", async () => {
  const h = createServiceHarness({ autoSettleOnIdle: true })
  let release = (): void => undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  try {
    const focus = await h.service.openFocus({ title: "retry", goal: "stay active", stages: ["计划", "实现"] })
    h.runtime.setScript(focus.id, async (_id, _message, emit) => {
      emit("text", { text: "partial must vanish" })
      emit("progress", {
        phase: "auto_retry_start",
        attempt: 1,
        maxAttempts: 3,
        delayMs: 40_000,
        errorMessage: "Request timed out after 10s",
      })
      emit("turn_end", { willRetry: true })
      await gate
      emit("progress", { phase: "auto_retry_end", success: true, attempt: 1 })
    })
    const sent = await h.service.sendMessage({ focusId: focus.id, sender: "main", text: "go" })
    assert.equal(sent.ok, true)
    await waitFor(
      () => listFocusMessages(h.db, focus.id, 50).some((message) => message.text.includes("模型请求失败")),
      2_000,
      "auto retry message",
    )
    const during = listFocusMessages(h.db, focus.id, 50)
    assert.ok(
      during.some(
        (message) =>
          message.text.includes("自动重试") &&
          message.text.includes("1/3") &&
          message.text.includes("Request timed out after 10s"),
      ),
    )
    assert.equal(during.some((message) => message.text.includes("partial must vanish")), false)
    assert.equal(h.notices.some((notice) => notice.kind === "error"), false)
    assert.equal(h.notices.some((notice) => notice.kind === "review" || notice.kind === "waiting_human"), false)
    assert.equal(getActorFocus(h.db, focus.id)?.actorState, "active")
    assert.equal(h.verifyCalls(), 0)
    release()
    await waitFor(
      () => listFocusMessages(h.db, focus.id, 50).some((message) => message.text.includes("自动重试成功")),
      2_000,
      "auto retry recovery message",
    )
    const after = listFocusMessages(h.db, focus.id, 50)
    assert.equal(after.some((message) => message.text.includes("partial must vanish")), false)
    assert.equal(h.notices.some((notice) => notice.kind === "error"), false)
  } finally {
    release()
    await sleep(10)
    h.close()
  }
})

test("service ignores retryable transient delivery errors and never marks the focus failed", async () => {
  const h = createServiceHarness()
  try {
    const focus = await h.service.openFocus({ title: "transient", goal: "keep running", stages: ["计划", "实现"] })
    h.runtime.setScript(focus.id, (_id, _message, emit) => {
      emit("error", {
        message:
          "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
        retryable: true,
      })
    })
    const sent = await h.service.sendMessage({ focusId: focus.id, sender: "main", text: "go" })
    assert.equal(sent.ok, true)
    await waitFor(
      () => listFocusMessages(h.db, focus.id, 50).some((message) => message.meta?.deliveryConflict !== undefined),
      2_000,
      "delivery conflict message",
    )
    assert.equal(h.notices.some((notice) => notice.kind === "error"), false)
    const record = getActorFocus(h.db, focus.id)
    assert.equal(record?.actorState, "active")
    assert.doesNotMatch(record?.stageSummary ?? "", /^出错：/u)
    const view = h.service.inspectFocus(focus.id)
    assert.ok(view)
    assert.equal(view.lastError, undefined)
  } finally {
    h.close()
  }
})

test("service treats legacy sparse already-processing errors as transient delivery conflicts", async () => {
  const h = createServiceHarness()
  try {
    const focus = await h.service.openFocus({ title: "legacy", goal: "keep running", stages: ["计划", "实现"] })
    h.runtime.setScript(focus.id, (_id, _message, emit) => {
      emit("error", {
        message:
          "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
      })
    })
    const sent = await h.service.sendMessage({ focusId: focus.id, sender: "main", text: "go" })
    assert.equal(sent.ok, true)
    await waitFor(
      () => listFocusMessages(h.db, focus.id, 50).some((message) => message.meta?.deliveryConflict !== undefined),
      2_000,
      "legacy delivery conflict message",
    )
    assert.equal(h.notices.some((notice) => notice.kind === "error"), false)
    assert.equal(getActorFocus(h.db, focus.id)?.actorState, "active")
  } finally {
    h.close()
  }
})

test("service fatal error events write multi-line diagnostics, notice evidence and inspect lastError", async () => {
  const h = createServiceHarness()
  try {
    const focus = await h.service.openFocus({ title: "diag", goal: "diagnose", stages: ["计划", "实现"] })
    const payload = {
      ...ERROR_PAYLOAD,
      message: "model backend crashed",
      retryable: false,
      retried: false,
      stack: "Error: model backend crashed\n    at AgentSession.prompt (/tmp/agent-session.js:1:1)",
    }
    h.runtime.setScript(focus.id, (_id, _message, emit) => {
      emit("error", payload)
    })
    const sent = await h.service.sendMessage({ focusId: focus.id, sender: "main", text: "go" })
    assert.equal(sent.ok, true)
    await waitFor(() => h.notices.some((notice) => notice.kind === "error"), 2_000, "error notice")
    const messages = listFocusMessages(h.db, focus.id, 50)
    const errorMessage = messages.find((message) => message.text.startsWith("执行出错："))
    assert.ok(errorMessage)
    const lines = errorMessage.text.split("\n")
    assert.equal(lines[0], `执行出错：${payload.message}`)
    assert.ok(errorMessage.text.includes("阶段：prompt"))
    assert.ok(errorMessage.text.includes("最后一步：auto_retry_start(attempt 1/3)"))
    assert.ok(errorMessage.text.includes("原因 cause：Request timed out after 10s"))
    assert.ok(errorMessage.text.includes("是否可重试：否 (false)"))
    assert.ok(errorMessage.text.includes("是否已重试：否 (false)"))
    assert.ok(errorMessage.text.includes("错误类型：Error"))
    assert.ok(errorMessage.text.includes("会话日志 logPath：/tmp/focus/session.jsonl"))
    assert.ok(errorMessage.text.includes("栈摘要：Error: model backend crashed"))
    assert.ok(lines.length >= 9)
    assert.deepEqual(errorMessage.meta?.error, payload)
    const record = getActorFocus(h.db, focus.id)
    assert.match(record?.stageSummary ?? "", /^出错：/u)
    assert.ok(record?.stageSummary?.includes("model backend crashed"))
    const notice = h.notices.find((item) => item.kind === "error")
    assert.ok(notice)
    assert.match(notice.text, /执行异常/u)
    assert.equal(notice.text.includes("\n"), false)
    for (const needle of [
      "phase=prompt",
      "lastStep=auto_retry_start(attempt 1/3)",
      "cause=Request timed out after 10s",
      "retryable=false",
      "retried=false",
      "logPath=/tmp/focus/session.jsonl",
    ]) {
      assert.ok(notice.text.includes(needle), `notice summary missing ${needle}`)
    }
    assert.ok(notice.evidence !== undefined)
    for (const needle of [
      "phase:prompt",
      "lastStep:auto_retry_start(attempt 1/3)",
      "cause:Request timed out after 10s",
      "retryable:false",
      "retried:false",
      "errorName:Error",
      "logPath:/tmp/focus/session.jsonl",
      "sessionDir:/tmp/focus",
      "messageId:m-err",
      "mode:normal",
    ]) {
      assert.ok(notice.evidence.includes(needle), `notice evidence missing ${needle}`)
    }
    assert.ok(
      notice.evidence.some((entry) => entry.startsWith("stack:") && entry.includes("AgentSession.prompt")),
    )
    const view = h.service.inspectFocus(focus.id)
    assert.ok(view)
    assert.deepEqual(view.lastError, payload)
    assert.ok(view.messages.some((message) => message.meta?.error !== undefined))
  } finally {
    h.close()
  }
})

test("serviceNoticeData carries a trigger focus's final deliverable as finalReply on done only", () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-focus-final-reply-wiring-"))
  const db = openMemoryDb(":memory:")
  try {
    const card = "```intelligent-ui\n## 今日日程\n<tabs tabs={[\"今天\", \"明天\"]} value={tab} onChange={setTab}/>\n<alert tone=\"info\">18:30 航班</alert>\n```"
    createActorFocus(db, {
      id: "foc-trigger-done",
      title: "daily reminder",
      goal: "remind",
      cwd: home,
      sessionDir: path.join(home, "sessions", "foc-trigger-done"),
      triggerId: "trg-daily",
      triggerName: "每日提醒",
    })
    updateActorFocusState(db, "foc-trigger-done", "done", { deliverable: `说明\n${card}` })
    const done = serviceNoticeData({
      focusId: "foc-trigger-done",
      kind: "done",
      text: "focus foc-trigger-done done: finished",
      at: "2026-12-27T00:20:00.000Z",
    }, db)
    assert.ok(done)
    assert.equal(done.finalReply, `说明\n${card}`)
    const reviewed = serviceNoticeData({
      focusId: "foc-trigger-done",
      kind: "review",
      text: "focus foc-trigger-done review: check",
      at: "2026-12-27T00:20:01.000Z",
    }, db)
    assert.ok(reviewed)
    assert.equal(reviewed.finalReply, undefined)
    createActorFocus(db, {
      id: "foc-plain-done",
      title: "plain work",
      goal: "work",
      cwd: home,
      sessionDir: path.join(home, "sessions", "foc-plain-done"),
    })
    updateActorFocusState(db, "foc-plain-done", "done", { deliverable: card })
    const plain = serviceNoticeData({
      focusId: "foc-plain-done",
      kind: "done",
      text: "focus foc-plain-done done: finished",
      at: "2026-12-27T00:20:02.000Z",
    }, db)
    assert.ok(plain)
    assert.equal(plain.finalReply, undefined, "ordinary non-trigger focus output is not injected into the notice")
  } finally {
    db.close()
    rmTreeSync(home)
  }
})

test("serviceNoticeData carries error notice evidence into focus_notice data", () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-focus-failure-wiring-"))
  const db = openMemoryDb(":memory:")
  try {
    createActorFocus(db, {
      id: "foc-wire",
      title: "wire title",
      goal: "wire goal",
      cwd: home,
      sessionDir: path.join(home, "sessions", "foc-wire"),
    })
    const notice: FocusNotice = {
      focusId: "foc-wire",
      kind: "error",
      text: "focus foc-wire 执行异常：already processing · phase=prompt",
      at: "2026-12-20T00:00:00.000Z",
      evidence: [
        "phase:prompt",
        "lastStep:auto_retry_start(attempt 1/3)",
        "cause:Request timed out after 10s",
        "retryable:true",
        "retried:true",
        "logPath:/tmp/focus/session.jsonl",
      ],
    }
    const data = serviceNoticeData(notice, db)
    assert.ok(data)
    assert.equal(data.kind, "failed")
    assert.equal(data.focusId, "foc-wire")
    assert.equal(data.title, "wire title")
    assert.equal(data.summary, notice.text)
    assert.deepEqual(data.evidence, notice.evidence)
  } finally {
    db.close()
    rmTreeSync(home)
  }
})
