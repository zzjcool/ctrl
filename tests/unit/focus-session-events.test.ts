import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent"
import type { FocusActorEvent } from "../../src/ports/focus-actor.ts"
import { DaemonFocusActorRuntime } from "../../src/runtime/focus-client.ts"
import { startFocusDaemon } from "../../src/runtime/focus-daemon.ts"
import { focusRuntimeSocketPath } from "../../src/runtime/focus-protocol.ts"
import { mapPiSessionEvent } from "../../src/runtime/focus-session.ts"
import type { FocusSessionEvent, FocusSessionFactory } from "../../src/runtime/focus-session.ts"
import { resolveFocusPiConfig } from "../../src/runtime/pi-config.ts"
import { rmTreeSync } from "../support/scratch.ts"

function piEvent(value: Record<string, unknown>): AgentSessionEvent {
  return value as unknown as AgentSessionEvent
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

test("pi session events map agent lifecycle to focus runs and inner turns to progress", () => {
  assert.deepEqual(mapPiSessionEvent(piEvent({ type: "agent_start" })), [{ kind: "turn_start", data: {} }])
  assert.deepEqual(mapPiSessionEvent(piEvent({ type: "turn_start" })), [
    { kind: "progress", data: { phase: "step_start" } },
  ])
  assert.deepEqual(mapPiSessionEvent(piEvent({ type: "turn_end", message: {}, toolResults: [] })), [
    { kind: "progress", data: { phase: "step_end" } },
  ])
  assert.deepEqual(mapPiSessionEvent(piEvent({ type: "agent_end", messages: [] })), [{ kind: "turn_end", data: {} }])
})

test("pi message and tool events keep their focus mappings", () => {
  assert.deepEqual(
    mapPiSessionEvent(
      piEvent({ type: "message_update", message: {}, assistantMessageEvent: { type: "text_delta", delta: "hi" } }),
    ),
    [{ kind: "text", data: { text: "hi", delta: "hi" } }],
  )
  assert.deepEqual(
    mapPiSessionEvent(
      piEvent({ type: "message_update", message: {}, assistantMessageEvent: { type: "thinking_delta", delta: "hmm" } }),
    ),
    [{ kind: "thinking", data: { text: "hmm", delta: "hmm" } }],
  )
  assert.deepEqual(
    mapPiSessionEvent(
      piEvent({
        type: "message_update",
        message: {},
        assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: '{"command":"ls"}' },
      }),
    ),
    [{ kind: "tool_delta", data: { delta: '{"command":"ls"}' } }],
  )
  assert.deepEqual(
    mapPiSessionEvent(
      piEvent({
        type: "message_update",
        message: {},
        assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: "" },
      }),
    ),
    [],
  )
  assert.deepEqual(
    mapPiSessionEvent(
      piEvent({
        type: "message_end",
        message: { model: "test-model", usage: { input: 11, output: 7, cacheRead: 3, cacheWrite: 5 } },
      }),
    ),
    [{ kind: "usage", data: { promptTokens: 19, completionTokens: 7, cachedTokens: 3, model: "test-model" } }],
  )
  assert.deepEqual(
    mapPiSessionEvent(
      piEvent({
        type: "message_end",
        message: { responseModel: "response-model", model: "test-model", usage: { input: 2, output: 1, cacheRead: 0 } },
      }),
    ),
    [{ kind: "usage", data: { promptTokens: 2, completionTokens: 1, cachedTokens: 0, model: "response-model" } }],
  )
  assert.deepEqual(
    mapPiSessionEvent(
      piEvent({ type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { command: "ls" } }),
    ),
    [{ kind: "tool_call", data: { toolCallId: "call-1", toolName: "bash", args: { command: "ls" } } }],
  )
  assert.deepEqual(
    mapPiSessionEvent(
      piEvent({
        type: "tool_execution_end",
        toolCallId: "call-1",
        toolName: "bash",
        result: "ok",
        isError: false,
        durationMs: 12,
      }),
    ),
    [
      {
        kind: "tool_result",
        data: { toolCallId: "call-1", toolName: "bash", result: "ok", isError: false, durationMs: 12 },
      },
    ],
  )
  assert.deepEqual(mapPiSessionEvent(piEvent({ type: "message_start", message: {} })), [])
})

test("compaction_end maps to progress plus a compaction usage event when tokens were spent", () => {
  assert.deepEqual(
    mapPiSessionEvent(
      piEvent({
        type: "compaction_end",
        reason: "threshold",
        aborted: false,
        model: "compact-model",
        result: { usage: { input: 100, output: 20, cacheRead: 500, cacheWrite: 30 } },
      }),
    ),
    [
      { kind: "progress", data: { phase: "compaction_end", reason: "threshold", aborted: false } },
      {
        kind: "usage",
        data: { promptTokens: 630, completionTokens: 20, cachedTokens: 500, source: "compaction", model: "compact-model" },
      },
    ],
  )
  assert.deepEqual(
    mapPiSessionEvent(
      piEvent({
        type: "compaction_end",
        reason: "overflow",
        aborted: false,
        result: { usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0 } },
      }),
    ),
    [
      { kind: "progress", data: { phase: "compaction_end", reason: "overflow", aborted: false } },
      { kind: "usage", data: { promptTokens: 10, completionTokens: 0, cachedTokens: 0, source: "compaction" } },
    ],
  )
  assert.deepEqual(
    mapPiSessionEvent(
      piEvent({
        type: "compaction_end",
        reason: "threshold",
        aborted: true,
        result: { usage: { input: 100, output: 20, cacheRead: 500, cacheWrite: 30 } },
      }),
    ),
    [{ kind: "progress", data: { phase: "compaction_end", reason: "threshold", aborted: true } }],
  )
  assert.deepEqual(
    mapPiSessionEvent(
      piEvent({
        type: "compaction_end",
        reason: "threshold",
        aborted: false,
        result: { usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
      }),
    ),
    [{ kind: "progress", data: { phase: "compaction_end", reason: "threshold", aborted: false } }],
  )
})

function multiStepSequence(): AgentSessionEvent[] {
  return [
    piEvent({ type: "agent_start" }),
    piEvent({ type: "turn_start" }),
    piEvent({ type: "message_update", message: {}, assistantMessageEvent: { type: "text_delta", delta: "我将开始复核" } }),
    piEvent({ type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { command: "ls" } }),
    piEvent({ type: "tool_execution_end", toolCallId: "call-1", toolName: "bash", result: "ok", isError: false }),
    piEvent({ type: "turn_end", message: {}, toolResults: [] }),
    piEvent({ type: "turn_start" }),
    piEvent({ type: "message_update", message: {}, assistantMessageEvent: { type: "text_delta", delta: "最终完整结论" } }),
    piEvent({ type: "turn_end", message: {}, toolResults: [] }),
    piEvent({ type: "agent_end", messages: [] }),
  ]
}

test("a multi-step pi run emits turn_end only on agent_end and counts each step", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-focus-session-events-"))
  const agentHome = path.join(root, "agent")
  const socketPath = focusRuntimeSocketPath(agentHome)
  const sequence = multiStepSequence()
  const factory: FocusSessionFactory = {
    create: async () => {
      const listeners = new Set<(event: FocusSessionEvent) => void>()
      return {
        subscribe: (listener) => {
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
        prompt: async () => {
          for (const event of sequence) {
            for (const mapped of mapPiSessionEvent(event)) {
              for (const listener of [...listeners]) listener(mapped)
            }
          }
        },
        steer: async () => undefined,
        followUp: async () => undefined,
        abort: async () => undefined,
        dispose: () => undefined,
      }
    },
  }
  const server = await startFocusDaemon({
    socketPath,
    agentHome,
    sessionFactory: factory,
    piConfig: resolveFocusPiConfig({ homeDir: root, env: {} }),
  })
  const client = new DaemonFocusActorRuntime({ agentHome, socketPath })
  try {
    const handle = await client.open({
      focusId: "steps-1",
      title: "steps",
      goal: "verify multi-step mapping",
      cwd: root,
      sessionDir: path.join(root, "sessions", "steps-1"),
    })
    const events: FocusActorEvent[] = []
    handle.onEvent((event) => events.push(event))
    const ack = await handle.send({
      id: "m1",
      sender: "main",
      text: "start",
      mode: "normal",
      at: "2026-11-30T00:00:00.000Z",
    })
    assert.deepEqual(ack, { ok: true, disposition: "started" })
    await waitFor(() => events.some((event) => event.kind === "turn_end"), 3_000, "final turn_end")
    const kinds = events.map((event) => event.kind)
    assert.equal(kinds.filter((kind) => kind === "turn_end").length, 1)
    assert.equal(kinds.at(-1), "turn_end")
    assert.ok(kinds.indexOf("tool_result") < kinds.indexOf("turn_end"))
    const phases = events
      .filter((event) => event.kind === "progress")
      .map((event) => String(event.data.phase))
    assert.deepEqual(phases, ["step_start", "step_end", "step_start", "step_end"])
    const texts = events.filter((event) => event.kind === "text").map((event) => String(event.data.text))
    assert.deepEqual(texts, ["我将开始复核", "最终完整结论"])
    await waitFor(() => handle.usage().steps === 2, 2_000, "steps usage")
    const usage = handle.usage()
    assert.equal(usage.calls, 1)
    assert.equal(usage.steps, 2)
    await waitFor(() => handle.status() === "idle", 2_000, "idle after agent_end")
  } finally {
    await client.shutdownDaemon()
    await server.close()
    rmTreeSync(root)
  }
})
