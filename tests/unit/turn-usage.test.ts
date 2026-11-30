import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { createSession, runAgent } from "../../src/engine/durable.ts"
import type { LlmCompleteRequest, LlmDelta, LlmResponse, ToolSpec } from "../../src/engine/durable.ts"
import { createTurnMeter } from "../../src/engine/turn-usage.ts"
import type { TurnUsage } from "../../src/engine/turn-usage.ts"
import { TurnRegistry } from "../../src/server/turns.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

function usageOf(completionTokens: number): LlmResponse["usage"] {
  return { promptTokens: 10, completionTokens, totalTokens: 10 + completionTokens }
}

function answer(text: string, completionTokens: number, toolCall = false): LlmResponse {
  return {
    text,
    toolCalls: toolCall ? [{ callId: `c-${text}`, name: "note", args: { text } }] : [],
    usage: usageOf(completionTokens),
    finishReason: toolCall ? "tool_calls" : "stop",
  }
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function until(check: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (check()) return
    await pause(2)
  }
  throw new Error(`timed out waiting for ${label}`)
}

test("two completed steps add their tokens and only their own generating windows", () => {
  let clock = 1000
  const meter = createTurnMeter(() => clock)

  clock = 1000
  meter.delta()
  clock = 6000
  const first = meter.finish({ completionTokens: 120 })
  assert.deepEqual(first, { outputTokens: 120, generatingMs: 5000, steps: 1 })

  clock = 20000
  meter.delta()
  clock = 25000
  const second = meter.finish({ completionTokens: 260 })
  assert.deepEqual(second, { outputTokens: 380, generatingMs: 10000, steps: 2 }, "two steps sum their tokens")
  assert.notEqual(second?.generatingMs, 24000, "the 14s the turn spent between the steps is not generating time")
})

test("a step in flight moves nothing that was already published", () => {
  let clock = 0
  const meter = createTurnMeter(() => clock)
  clock = 1000
  meter.delta()
  clock = 6000
  meter.finish({ completionTokens: 120 })
  clock = 20000
  meter.delta()
  clock = 25000
  const published = meter.finish({ completionTokens: 260 })
  assert.deepEqual(published, { outputTokens: 380, generatingMs: 10000, steps: 2 })

  clock = 90000
  meter.delta()
  clock = 190000
  assert.deepEqual(published, { outputTokens: 380, generatingMs: 10000, steps: 2 }, "a running step never rewrites the published snapshot")
})

test("a step with no generating window contributes neither tokens nor milliseconds", () => {
  let clock = 0
  const meter = createTurnMeter(() => clock)
  assert.equal(meter.finish({ completionTokens: 900 }), undefined, "no window, no reading")

  clock = 1000
  meter.delta()
  clock = 4000
  meter.finish({ completionTokens: 90 })
  const unstreamed = meter.finish({ completionTokens: 900 })
  assert.deepEqual(unstreamed, { outputTokens: 90, generatingMs: 3000, steps: 1 }, "an unstreamed step adds no guess")
})

test("a turn publishes step by step and never lowers the reading while the next step runs", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-turn-usage-"))
  dirs.push(home)
  const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
  const published: TurnUsage[] = []
  let thirdStreaming: () => void = () => {}
  const thirdStarted = new Promise<void>((resolve) => {
    thirdStreaming = resolve
  })
  let release: () => void = () => {}
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  let steps = 0
  const llm = {
    model: "fake-model",
    async complete(_req: LlmCompleteRequest): Promise<LlmResponse> {
      return answer("plain", 7)
    },
    async completeStream(_req: LlmCompleteRequest, onDelta: LlmDelta): Promise<LlmResponse> {
      steps += 1
      const step = steps
      if (step === 1) {
        onDelta("想", { kind: "thinking" })
        onDelta("first")
        await pause(6)
        return answer("first", 120, true)
      }
      if (step === 2) {
        onDelta("second")
        await pause(6)
        return answer("second", 260, true)
      }
      onDelta("third")
      thirdStreaming()
      await released
      return answer("third", 40)
    },
  }
  const tools: ToolSpec[] = [
    {
      name: "note",
      description: "write a note",
      parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      async execute(args) {
        return { ok: true, output: String(args.text) }
      },
    },
  ]
  const turn = runAgent({
    sessionId: "main",
    input: "question",
    session,
    llm,
    tools,
    cwd: "/w",
    onTurnUsage: (usage) => {
      published.push(usage)
    },
  })

  await thirdStarted
  assert.equal(published.length, 2, "each completed step publishes once")
  const inFlight = published[1]
  assert.equal(inFlight?.outputTokens, 380, "the third step's tokens are not counted before it finishes")
  assert.equal(inFlight?.steps, 2)
  assert.ok((inFlight?.generatingMs ?? 0) > 0, "a real stream reports its own window")
  await pause(20)
  assert.deepEqual(published[1], inFlight, "the reading stands still while the third step generates")

  release()
  const result = await turn
  assert.equal(published.length, 3)
  assert.equal(published[2]?.outputTokens, 420, "the finished third step adds its own tokens")
  assert.equal(published[2]?.steps, 3)
  assert.equal(result.usage.completionTokens, 420)
})

test("a settled turn keeps no usage on its state", async () => {
  const turns = new TurnRegistry()
  let release: () => void = () => {}
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  assert.equal(turns.start("s1", async () => await released), true)
  assert.equal(turns.setUsage("s1", { outputTokens: 380, generatingMs: 10000, steps: 2 }), true)
  assert.deepEqual(turns.state("s1").usage, { outputTokens: 380, generatingMs: 10000, steps: 2 })

  release()
  await turns.settled("s1")
  const settled = turns.state("s1")
  assert.equal(settled.running, false)
  assert.deepEqual(settled, { running: false, phase: "done" }, "a settled turn carries no usage, like partial and thinking")
})

test("a reading without a generating window is refused instead of published as zero", () => {
  const turns = new TurnRegistry()
  turns.start("s1", async () => await pause(1))
  assert.equal(turns.setUsage("s1", { outputTokens: 380, generatingMs: 0, steps: 1 }), false)
  assert.equal(turns.setUsage("s1", { outputTokens: 380, generatingMs: -5, steps: 1 }), false)
  assert.equal(turns.setUsage("s1", { outputTokens: Number.NaN, generatingMs: 10000, steps: 1 }), false)
  assert.equal(turns.state("s1").usage, undefined, "nothing is attached to the line")
})
