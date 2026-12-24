import assert from "node:assert/strict"
import { rmSync } from "node:fs"
import { createServer } from "node:net"
import { test } from "node:test"
import { createChatCompletionsClient } from "../../src/engine/llm.ts"
import type { LlmClient, LlmResponse } from "../../src/engine/types.ts"
import { isFocusDaemonSpeedPush, isFocusDaemonWorkerSpeedPush, parseFocusFrame } from "../../src/runtime/focus-protocol.ts"
import { EventBus } from "../../src/server/event-bus.ts"
import type { BusFrame } from "../../src/server/event-bus.ts"
import { DaemonFocusActorRuntime } from "../../src/runtime/focus-client.ts"
import { FocusSpeedTracker, GlobalTokenSpeed, createSpeedObservedLlm } from "../../src/server/token-speed.ts"
import { TokenSpeedWindow, createSpeedMeter } from "../../src/shared/token-speed.ts"

function collector(): { bus: EventBus; frames: BusFrame[] } {
  const bus = new EventBus()
  const frames: BusFrame[] = []
  bus.subscribe((frame) => {
    frames.push(frame)
  })
  return { bus, frames }
}

function response(completionTokens: number): LlmResponse {
  return {
    text: "",
    toolCalls: [],
    usage: { promptTokens: 1, completionTokens, totalTokens: completionTokens + 1 },
    finishReason: "stop",
  }
}

test("TokenSpeedWindow sums multiple sources inside the window", () => {
  const window = new TokenSpeedWindow(2000)
  window.add(30, 0)
  window.add(30, 0)
  window.add(20, 1000)
  assert.equal(window.rate(1000), 40)
  assert.equal(window.rate(1500), 40)
})

test("TokenSpeedWindow decays samples and drops expired ones", () => {
  const window = new TokenSpeedWindow(2000)
  window.add(100, 0)
  assert.equal(window.rate(1000), 50)
  assert.equal(window.rate(2000), 0)
  window.add(40, 2000)
  window.add(20, 2500)
  assert.equal(window.rate(3000), 30)
  assert.equal(window.rate(3500), 30)
  assert.equal(window.rate(4000), 10)
  assert.equal(window.rate(4500), 0)
})

test("TokenSpeedWindow never goes negative after signed corrections", () => {
  const window = new TokenSpeedWindow(2000)
  window.add(-100, 0)
  assert.equal(window.rate(0), 0)
  window.add(10, 0)
  window.add(-100, 0)
  assert.equal(window.rate(0), 0)
  window.reset()
  assert.equal(window.rate(0), 0)
})

test("TokenSpeedWindow ignores non-finite values", () => {
  const window = new TokenSpeedWindow(2000)
  window.add(Number.NaN, 0)
  window.add(Number.POSITIVE_INFINITY, 0)
  window.add(10, Number.NaN)
  window.add(10, 0)
  assert.equal(window.rate(0), 5)
})

test("createSpeedMeter estimates tokens from chars and calibrates on finish", () => {
  const sunk: number[] = []
  const meter = createSpeedMeter((tokens) => sunk.push(tokens))
  meter.delta(9)
  meter.delta(3)
  assert.deepEqual(sunk, [3, 1])
  meter.finish(8)
  assert.deepEqual(sunk, [3, 1, 4])
  meter.delta(6)
  assert.deepEqual(sunk, [3, 1, 4, 2])
})

test("createSpeedMeter can emit negative corrections and resets without sinking", () => {
  const sunk: number[] = []
  const meter = createSpeedMeter((tokens) => sunk.push(tokens))
  meter.delta(30)
  meter.finish(2)
  assert.deepEqual(sunk, [10, -8])
  meter.delta(9)
  meter.reset()
  meter.delta(3)
  meter.finish(1)
  assert.deepEqual(sunk, [10, -8, 3, 1])
  meter.delta(Number.NaN)
  meter.delta(-5)
  meter.finish(Number.POSITIVE_INFINITY)
  assert.deepEqual(sunk, [10, -8, 3, 1])
})

test("createSpeedMeter respects a custom chars-per-token ratio", () => {
  const sunk: number[] = []
  const meter = createSpeedMeter((tokens) => sunk.push(tokens), 2)
  meter.delta(5)
  meter.delta(5)
  assert.deepEqual(sunk, [3, 2])
})

test("GlobalTokenSpeed adds local and remote rates and expires remote rate", () => {
  let now = 1000
  const { bus } = collector()
  const speed = new GlobalTokenSpeed({ bus, now: () => now, windowMs: 2000, tickMs: 500 })
  speed.addTokens(100)
  assert.equal(speed.totalRate(), 50)
  speed.setRemoteTps(30)
  assert.equal(speed.totalRate(), 80)
  assert.equal(speed.currentTps(), 80)
  assert.equal(speed.totalRate(2500), 80)
  assert.equal(speed.totalRate(2501), 50)
  now = 2501
  assert.equal(speed.totalRate(), 50)
  speed.setRemoteTps(-10)
  assert.equal(speed.totalRate(), 50)
  speed.setRemoteTps(12.6)
  assert.equal(speed.totalRate(), 62.6)
})

test("GlobalTokenSpeed remote rate defaults to a three-tick staleness window", () => {
  const speed = new GlobalTokenSpeed({ now: () => 0, tickMs: 600 })
  speed.setRemoteTps(40)
  assert.equal(speed.totalRate(1800), 40)
  assert.equal(speed.totalRate(1801), 0)
})

test("GlobalTokenSpeed adds tokens at explicit timestamps and exposes nowMs", () => {
  let now = 5000
  const speed = new GlobalTokenSpeed({ now: () => now, windowMs: 2000 })
  speed.addTokensAt(100, 3000)
  assert.equal(speed.nowMs(), 5000)
  assert.equal(speed.totalRate(3000), 50)
  assert.equal(speed.totalRate(5000), 0)
  speed.addTokens(100)
  assert.equal(speed.totalRate(), 50)
})

test("GlobalTokenSpeed ticks at 2Hz while active and publishes one idle zero", () => {
  let now = 0
  const { bus, frames } = collector()
  const speed = new GlobalTokenSpeed({ bus, now: () => now, windowMs: 2000, tickMs: 500 })
  speed.addTokens(300)
  for (let index = 0; index < 4; index += 1) {
    now += 500
    speed.tick()
  }
  assert.deepEqual(
    frames.map((frame) => frame.data),
    [{ tps: 150 }, { tps: 150 }, { tps: 150 }, { tps: 0 }],
  )
  assert.equal(frames.every((frame) => frame.topic === "speed.update"), true)
  now += 500
  speed.tick()
  now += 500
  speed.tick()
  assert.equal(frames.length, 4)
})

test("GlobalTokenSpeed stays silent when idle from the start", () => {
  const { bus, frames } = collector()
  const speed = new GlobalTokenSpeed({ bus, now: () => 0 })
  speed.tick()
  speed.tick()
  assert.equal(frames.length, 0)
})

test("GlobalTokenSpeed starts and stops its timer safely", () => {
  const { bus, frames } = collector()
  const speed = new GlobalTokenSpeed({ bus, now: () => 0, tickMs: 10 })
  speed.start()
  speed.start()
  speed.stop()
  speed.stop()
  assert.equal(frames.length, 0)
})

test("createSpeedObservedLlm tracks streaming deltas and calibrates usage", async () => {
  let midRate = 0
  const speed = new GlobalTokenSpeed({ now: () => 0, windowMs: 2000 })
  const seen: Array<{ text: string; reset: boolean }> = []
  const base: LlmClient = {
    model: "test-model",
    complete: async () => response(99),
    completeStream: async (_req, onDelta) => {
      onDelta("a".repeat(9), { kind: "text" })
      onDelta("b".repeat(6), { kind: "thinking" })
      midRate = speed.totalRate()
      return response(10)
    },
  }
  const llm = createSpeedObservedLlm(base, speed)
  assert.equal(llm.model, "test-model")
  const result = await llm.completeStream!({ messages: [] }, (text, info) => {
    seen.push({ text, reset: info?.reset === true })
  })
  assert.equal(result.usage.completionTokens, 10)
  assert.equal(seen.length, 2)
  assert.equal(seen[0]?.text, "a".repeat(9))
  assert.equal(seen[1]?.reset, false)
  assert.equal(midRate, 2.5)
  assert.equal(speed.totalRate(), 5)
})

test("createSpeedObservedLlm counts streaming tool-call arguments before finish", async () => {
  const speed = new GlobalTokenSpeed({ now: () => 0, windowMs: 2000 })
  let midRate = 0
  const base: LlmClient = {
    model: "test-model",
    complete: async () => response(0),
    completeStream: async (_req, onDelta) => {
      onDelta("a".repeat(300), { kind: "thinking" })
      onDelta("", { kind: "tool", tool: { index: 0, callId: "c1", name: "bash", args: '{"comm', chars: 12 } })
      onDelta("", { kind: "tool", tool: { index: 0, callId: "c1", name: "bash", args: '{"command":"ls', chars: 15 } })
      onDelta("", { kind: "tool", tool: { index: 1, callId: "c2", name: "read", args: '{"path":"a"}', chars: 12 } })
      onDelta("", { kind: "tool", tool: { index: 1, callId: "c2", name: "read", args: '{"path":"a"}', chars: 12 } })
      midRate = speed.totalRate()
      return response(140)
    },
  }
  const llm = createSpeedObservedLlm(base, speed)
  await llm.completeStream!({ messages: [] }, () => undefined)
  assert.equal(midRate, 54.5)
  assert.equal(speed.totalRate(), 70)
})

test("createSpeedObservedLlm clears tracked tool arguments on reset", async () => {
  const speed = new GlobalTokenSpeed({ now: () => 0, windowMs: 2000 })
  let afterReset = 0
  const base: LlmClient = {
    model: "test-model",
    complete: async () => response(0),
    completeStream: async (_req, onDelta) => {
      onDelta("", { kind: "tool", tool: { index: 0, callId: "c1", name: "bash", args: "", chars: 30 } })
      onDelta("", { reset: true })
      onDelta("", { kind: "tool", tool: { index: 0, callId: "c2", name: "bash", args: "", chars: 30 } })
      afterReset = speed.totalRate()
      return response(20)
    },
  }
  const llm = createSpeedObservedLlm(base, speed)
  await llm.completeStream!({ messages: [] }, () => undefined)
  assert.equal(afterReset, 10)
  assert.equal(speed.totalRate(), 15)
})

test("streaming output speed counts reasoning, content and tool arguments but not prompt tokens", async () => {
  const encoder = new TextEncoder()
  const frame = (delta: Record<string, unknown>) =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`
  const chunks = [
    frame({ reasoning_content: "re".repeat(150) }),
    frame({ content: "co".repeat(30) }),
    frame({
      tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "bash", arguments: '{"command":"' } }],
    }),
    frame({ tool_calls: [{ index: 0, function: { arguments: "echo " + "a".repeat(600) + '"}' } }] }),
    `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 5000, completion_tokens: 400, total_tokens: 5400 } })}\n\n`,
    "data: [DONE]\n\n",
  ]
  const client = createChatCompletionsClient({
    baseUrl: "http://fake.local/v1",
    model: "fake-model",
    apiKey: "test-key",
    fetch: async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
            controller.close()
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
    sleep: async () => {},
    random: () => 0.5,
    attempts: 1,
  })
  const speed = new GlobalTokenSpeed({ now: () => 1000, windowMs: 2000 })
  const llm = createSpeedObservedLlm(client, speed)
  let afterToolRate = 0
  await llm.completeStream!({ messages: [{ role: "user", content: "hi" }] }, (_text, info) => {
    if (info?.kind === "tool" && info.tool?.done === true) afterToolRate = speed.totalRate()
  })
  assert.equal(afterToolRate, 163)
  assert.equal(speed.totalRate(), 200)
})

test("createSpeedObservedLlm resets its meter on reset deltas", async () => {
  const speed = new GlobalTokenSpeed({ now: () => 0, windowMs: 2000 })
  let afterReset = 0
  const base: LlmClient = {
    model: "test-model",
    complete: async () => response(0),
    completeStream: async (_req, onDelta) => {
      onDelta("a".repeat(9), { kind: "text" })
      onDelta("b".repeat(30), { reset: true })
      afterReset = speed.totalRate()
      onDelta("c".repeat(12), { kind: "text" })
      return response(4)
    },
  }
  const llm = createSpeedObservedLlm(base, speed)
  await llm.completeStream!({ messages: [] }, () => undefined)
  assert.equal(afterReset, 1.5)
  assert.equal(speed.totalRate(), 3.5)
})

test("createSpeedObservedLlm leaves non-stream completions out of the live rate and keeps plain clients", async () => {
  const speed = new GlobalTokenSpeed({ now: () => 0, windowMs: 2000 })
  const base: LlmClient = {
    model: "m1",
    complete: async () => response(8),
    completeStream: async () => response(4),
  }
  const observed = createSpeedObservedLlm(base, speed)
  await observed.complete({ messages: [] })
  assert.equal(speed.totalRate(), 0)
  const plain: LlmClient = {
    model: "m2",
    complete: async () => response(4),
  }
  assert.equal(createSpeedObservedLlm(plain, speed), plain)
})

test("FocusSpeedTracker sums focus streams, calibrates usage, and skips compaction", () => {
  const speed = new GlobalTokenSpeed({ now: () => 0, windowMs: 2000 })
  const tracker = new FocusSpeedTracker(speed)
  tracker.event({ focusId: "f1", kind: "turn_start", data: {} })
  tracker.event({ focusId: "f1", kind: "text", data: { delta: "a".repeat(9) } })
  tracker.event({ focusId: "f1", kind: "thinking", data: { delta: "b".repeat(6) } })
  tracker.event({ focusId: "f2", kind: "text", data: { delta: "c".repeat(12) } })
  assert.equal(speed.totalRate(), 4.5)
  tracker.event({ focusId: "f1", kind: "usage", data: { completionTokens: 4 } })
  assert.equal(speed.totalRate(), 4)
  tracker.event({ focusId: "f1", kind: "usage", data: { source: "compaction", completionTokens: 100 } })
  assert.equal(speed.totalRate(), 4)
  tracker.event({ focusId: "f1", kind: "turn_end", data: {} })
  tracker.event({ focusId: "f2", kind: "text", data: { delta: "d".repeat(30) } })
  assert.equal(speed.totalRate(), 9)
})

test("focus and worker speeds survive main ending and add to the local rate", () => {
  let now = 0
  const { bus, frames } = collector()
  const speed = new GlobalTokenSpeed({ bus, now: () => now, windowMs: 2000, tickMs: 500 })
  const tracker = new FocusSpeedTracker(speed)
  speed.addTokens(100)
  tracker.event({ focusId: "f1", kind: "text", data: { delta: "a".repeat(30) } })
  speed.setRemoteTps(30)
  assert.equal(speed.currentTps(), 85)
  now = 2000
  tracker.event({ focusId: "f1", kind: "text", data: { delta: "b".repeat(30) } })
  speed.setRemoteTps(30)
  assert.equal(speed.currentTps(), 35)
  speed.tick()
  const last = frames.at(-1)
  assert.equal(last?.topic, "speed.update")
  assert.deepEqual(last?.data, { tps: 35 })
})

test("GlobalTokenSpeed zeroes a cleared or disconnected remote rate and then falls silent", () => {
  let now = 0
  const { bus, frames } = collector()
  const speed = new GlobalTokenSpeed({ bus, now: () => now, windowMs: 2000, tickMs: 500 })
  speed.setRemoteTps(500)
  now = 500
  speed.tick()
  assert.deepEqual(frames.at(-1)?.data, { tps: 500 })
  speed.setRemoteTps(0)
  now = 1000
  speed.tick()
  assert.deepEqual(frames.at(-1)?.data, { tps: 0 })
  now = 1500
  speed.tick()
  now = 2000
  speed.tick()
  assert.equal(frames.length, 2)
  const second = new GlobalTokenSpeed({ bus, now: () => now, windowMs: 2000, tickMs: 500 })
  second.setRemoteTps(400)
  now += 1600
  second.tick()
  assert.deepEqual(frames.at(-1)?.data, { tps: 0 })
})

test("FocusSpeedTracker counts tool deltas, ignores prompt tokens and decays during tool pauses", () => {
  let now = 0
  const speed = new GlobalTokenSpeed({ now: () => now, windowMs: 2000 })
  const tracker = new FocusSpeedTracker(speed)
  tracker.event({ focusId: "f1", kind: "turn_start", data: {} })
  tracker.event({ focusId: "f1", kind: "thinking", data: { delta: "a".repeat(60) } })
  tracker.event({ focusId: "f1", kind: "tool_delta", data: { delta: "b".repeat(60) } })
  assert.equal(speed.totalRate(), 20)
  assert.equal(tracker.rateFor("f1"), 20)
  tracker.event({ focusId: "f1", kind: "usage", data: { promptTokens: 99999, completionTokens: 80 } })
  assert.equal(speed.totalRate(), 40)
  now = 1000
  assert.equal(speed.totalRate(), 40)
  now = 2000
  assert.equal(speed.totalRate(), 0)
  tracker.event({ focusId: "f2", kind: "usage", data: { promptTokens: 99999, completionTokens: 12 } })
  assert.equal(tracker.rateFor("f2"), 6)
  now = 2500
  tracker.event({ focusId: "f2", kind: "tool_delta", data: { delta: "c".repeat(45) } })
  assert.equal(tracker.rateFor("f2"), 13.5)
})

test("FocusSpeedTracker keeps independent per-focus windows and calibrates usage", () => {
  let now = 0
  const speed = new GlobalTokenSpeed({ now: () => now, windowMs: 2000 })
  const tracker = new FocusSpeedTracker(speed)
  tracker.event({ focusId: "f1", kind: "text", data: { delta: "a".repeat(30) } })
  tracker.event({ focusId: "f2", kind: "text", data: { delta: "b".repeat(60) } })
  assert.equal(tracker.rateFor("f1"), 5)
  assert.equal(tracker.rateFor("f2"), 10)
  assert.equal(tracker.rateFor("missing"), 0)
  tracker.event({ focusId: "f1", kind: "usage", data: { completionTokens: 4 } })
  assert.equal(tracker.rateFor("f1"), 2)
  assert.equal(tracker.rateFor("f2"), 10)
  assert.equal(speed.totalRate(), 12)
  tracker.event({ focusId: "f1", kind: "usage", data: { source: "compaction", completionTokens: 100 } })
  assert.equal(tracker.rateFor("f1"), 2)
  assert.equal(tracker.rateFor("f2"), 10)
  now = 2000
  assert.equal(tracker.rateFor("f1"), 0)
  assert.equal(tracker.rateFor("f2"), 0)
})

test("FocusSpeedTracker keeps a per-focus window across turn_end and clears it on hibernated", () => {
  let now = 0
  const speed = new GlobalTokenSpeed({ now: () => now, windowMs: 2000 })
  const tracker = new FocusSpeedTracker(speed)
  tracker.event({ focusId: "f1", kind: "turn_start", data: {} })
  tracker.event({ focusId: "f1", kind: "text", data: { delta: "a".repeat(30) } })
  assert.equal(tracker.rateFor("f1"), 5)
  tracker.event({ focusId: "f1", kind: "turn_end", data: {} })
  assert.equal(tracker.rateFor("f1"), 5)
  now = 1999
  assert.equal(tracker.rateFor("f1"), 5)
  now = 1000
  tracker.event({ focusId: "f1", kind: "hibernated", data: {} })
  assert.equal(tracker.rateFor("f1"), 0)
  tracker.event({ focusId: "f1", kind: "text", data: { delta: "b".repeat(18) } })
  assert.equal(tracker.rateFor("f1"), 3)
  now = 3000
  assert.equal(tracker.rateFor("f1"), 0)
})

test("FocusSpeedTracker drops a finished focus meter and its window decays to idle zero", () => {
  let now = 0
  const speed = new GlobalTokenSpeed({ now: () => now, windowMs: 2000 })
  const tracker = new FocusSpeedTracker(speed)
  tracker.event({ focusId: "f1", kind: "text", data: { delta: "a".repeat(30) } })
  assert.equal(speed.currentTps(), 5)
  tracker.event({ focusId: "f1", kind: "turn_end", data: {} })
  now = 1999
  assert.equal(speed.currentTps(), 5)
  now = 2000
  assert.equal(speed.currentTps(), 0)
  tracker.event({ focusId: "f1", kind: "text", data: { delta: "b".repeat(18) } })
  assert.equal(speed.currentTps(), 3)
  tracker.event({ focusId: "f1", kind: "hibernated", data: {} })
  now = 4000
  assert.equal(speed.currentTps(), 0)
})

test("FocusSpeedTracker adds remote worker rates per focus without double counting the global rate", () => {
  let now = 0
  const speed = new GlobalTokenSpeed({ now: () => now, windowMs: 2000 })
  const tracker = new FocusSpeedTracker(speed)
  tracker.event({ focusId: "f1", kind: "text", data: { delta: "a".repeat(30) } })
  assert.equal(tracker.rateFor("f1"), 5)
  assert.equal(speed.totalRate(), 5)
  tracker.setRemoteRate("f1", 20)
  tracker.setRemoteRate("f2", 12)
  assert.equal(tracker.rateFor("f1"), 25, "focus actor and worker rates add per focus")
  assert.equal(tracker.rateFor("f2"), 12, "worker-only focuses show their own rate")
  assert.equal(tracker.rateFor("missing"), 0)
  assert.equal(speed.totalRate(), 5, "remote worker per-focus rates are not double-added to the global local rate")
  tracker.setRemoteRate("f2", 0)
  assert.equal(tracker.rateFor("f2"), 0, "zero remote rate clears the focus immediately")
  now = 1500
  assert.equal(tracker.rateFor("f1"), 25)
  now = 1501
  assert.equal(tracker.rateFor("f1"), 5, "a stale remote worker rate expires even if no zero push arrives")
  tracker.setRemoteRate("f2", 9)
  tracker.clearRemoteRates()
  assert.equal(tracker.rateFor("f2"), 0, "a disconnected daemon clears all remote worker rates")
  tracker.setRemoteRate("f1", 7)
  tracker.event({ focusId: "f1", kind: "hibernated", data: {} })
  assert.equal(tracker.rateFor("f1"), 0, "hibernation drops both actor and remote worker rates")
  tracker.setRemoteRate("f3", Number.NaN)
  tracker.setRemoteRate("", 10)
  assert.equal(tracker.rateFor("f3"), 0)
})

test("FocusSpeedTracker remote worker rates decay to idle zero after workers stop", () => {
  let now = 0
  const speed = new GlobalTokenSpeed({ now: () => now, windowMs: 2000 })
  const tracker = new FocusSpeedTracker(speed)
  tracker.setRemoteRate("f1", 30)
  assert.equal(tracker.rateFor("f1"), 30)
  now = 1000
  tracker.setRemoteRate("f1", 30)
  assert.equal(tracker.rateFor("f1"), 30)
  tracker.setRemoteRate("f1", 0)
  assert.equal(tracker.rateFor("f1"), 0)
  tracker.setRemoteRate("f2", 30)
  now = 2501
  assert.equal(tracker.rateFor("f2"), 0, "missing zero pushes still expire after the staleness window")
})

test("focus client receives worker speed pushes and focus events from the daemon", async () => {
  const socketPath = `/tmp/ctrl-speed-client-${process.pid}-${Math.random().toString(16).slice(2)}.sock`
  const speedSeen: number[] = []
  const workerSpeeds: Array<{ focusId: string; tps: number }> = []
  let resets = 0
  const events: Array<{ focusId: string; kind: string; data: Record<string, unknown> }> = []
  const server = createServer((socket) => {
    let buffer = ""
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8")
      let cut = buffer.indexOf("\n")
      while (cut >= 0) {
        const line = buffer.slice(0, cut)
        buffer = buffer.slice(cut + 1)
        cut = buffer.indexOf("\n")
        let request: { id?: string; op?: string }
        try {
          request = JSON.parse(line) as { id?: string; op?: string }
        } catch {
          continue
        }
        if (request.op === "ping") {
          socket.write(JSON.stringify({ id: request.id, ok: true, data: { pid: 1, version: 2, active: 0, workers: true, speed: true, buildId: "speed-client" } }) + "\n")
          socket.write(JSON.stringify({ push: "speed", tps: 42 }) + "\n")
          socket.write(JSON.stringify({ push: "worker_speed", focusId: "f1", tps: 12.5 }) + "\n")
          socket.write(
            JSON.stringify({
              push: "event",
              event: { focusId: "f1", seq: 1, kind: "text", at: "2026-01-01T00:00:00.000Z", data: { delta: "abc" } },
            }) + "\n",
          )
        } else if (request.op === "list_active") {
          socket.write(JSON.stringify({ id: request.id, ok: true, data: [] }) + "\n")
        }
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(socketPath, resolve))
  const runtime = new DaemonFocusActorRuntime({ agentHome: "/tmp", socketPath, buildId: "speed-client" })
  runtime.setSpeedHandler((tps) => speedSeen.push(tps))
  runtime.setWorkerSpeedHandler((focusId, tps) => workerSpeeds.push({ focusId, tps }))
  runtime.setWorkerSpeedResetHandler(() => { resets += 1 })
  runtime.setEventSpeedHandler((event) => events.push({ focusId: event.focusId, kind: event.kind, data: event.data }))
  try {
    await runtime.listActive()
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal((await runtime.pingDaemon()).speed, true)
    assert.deepEqual(speedSeen, [42])
    assert.deepEqual(workerSpeeds, [{ focusId: "f1", tps: 12.5 }])
    assert.equal(events.length, 1)
    assert.equal(events[0]?.focusId, "f1")
    assert.equal(events[0]?.data.delta, "abc")
    await runtime.close()
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.ok(resets >= 1, "closing the daemon socket resets remote worker focus rates")
  } finally {
    await runtime.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    rmSync(socketPath, { force: true })
  }
})

test("focus protocol parses and guards speed pushes", () => {
  const frame = parseFocusFrame(JSON.stringify({ push: "speed", tps: 42.5 }))
  assert.notEqual(frame, undefined)
  assert.equal(isFocusDaemonSpeedPush(frame!), true)
  assert.deepEqual(frame, { push: "speed", tps: 42.5 })
  assert.equal(parseFocusFrame(JSON.stringify({ push: "speed", tps: -1 })), undefined)
  assert.equal(parseFocusFrame(JSON.stringify({ push: "speed", tps: "fast" })), undefined)
  assert.equal(parseFocusFrame(JSON.stringify({ push: "speed" })), undefined)
  const workerSpeed = parseFocusFrame(JSON.stringify({ push: "worker_speed", focusId: "f1", tps: 12.5 }))
  assert.notEqual(workerSpeed, undefined)
  assert.equal(isFocusDaemonWorkerSpeedPush(workerSpeed!), true)
  assert.deepEqual(workerSpeed, { push: "worker_speed", focusId: "f1", tps: 12.5 })
  assert.equal(parseFocusFrame(JSON.stringify({ push: "worker_speed", focusId: "", tps: 1 })), undefined)
  assert.equal(parseFocusFrame(JSON.stringify({ push: "worker_speed", focusId: "f1", tps: -1 })), undefined)
  assert.equal(parseFocusFrame(JSON.stringify({ push: "worker_speed", focusId: "f1", tps: "fast" })), undefined)
  const toolCall = parseFocusFrame(
    JSON.stringify({ push: "tool_call", callId: "c1", focusId: "f1", name: "read", args: {} }),
  )
  assert.notEqual(toolCall, undefined)
  assert.equal(isFocusDaemonSpeedPush(toolCall!), false)
})
