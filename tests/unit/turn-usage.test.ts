import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { createSession } from "../../src/engine/durable.ts"
import { runDurableAgent } from "../../src/engine/durable/engine.ts"
import type { LlmCompleteRequest, LlmDelta, LlmResponse, ToolSpec } from "../../src/engine/durable.ts"
import { createTurnMeter } from "../../src/engine/turn-usage.ts"
import type { TurnUsage } from "../../src/engine/turn-usage.ts"
import { TurnRegistry } from "../../src/server/turns.ts"
import { rmTree } from "../support/scratch.ts"

const dirs: string[] = []

after(async () => {
  for (const dir of dirs) await rmTree(dir)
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
        await pause(60)
        return answer("first", 120, true)
      }
      if (step === 2) {
        onDelta("second")
        await pause(60)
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
  const turn = runDurableAgent({
    sessionId: "main",
    input: "question",
    session,
    llm,
    tools,
    cwd: "/w",
    agentDir: home,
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
  await pause(60)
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

test("a streaming step publishes its estimate once per throttle window, not once per chunk", () => {
  let clock = 0
  const meter = createTurnMeter(() => clock)
  const published: TurnUsage[] = []
  const feed = (chars: number): void => {
    const reading = meter.delta(chars)
    if (reading !== undefined) published.push(reading)
  }
  for (let tick = 0; tick < 20; tick += 1) {
    clock = tick * 10
    feed(4)
  }
  assert.equal(published.length, 0, "the first 190ms of chunks publish no reading at all")
  clock = 250
  feed(4)
  assert.equal(published.length, 1, "the first window that has elapsed publishes once")
  for (let tick = 0; tick < 4; tick += 1) {
    clock += 20
    feed(4)
  }
  assert.equal(published.length, 1, "a burst inside the same window publishes nothing new")
  clock = 500
  feed(4)
  assert.equal(published.length, 2, "the next elapsed window publishes exactly one more")
})

test("a live reading appears before the first step has finished", () => {
  let clock = 0
  const meter = createTurnMeter(() => clock)
  meter.delta(30)
  clock = 300
  const live = meter.delta(30)
  assert.equal(live?.live, true, "the reading says it is an estimate")
  assert.equal(live?.steps, 0, "and stands on no finished step")
  assert.equal(live?.generatingMs, 300, "over the window that is still open")
  assert.ok((live?.outputTokens ?? 0) > 0, "60 characters are not zero tokens")
})

test("a live reading grows as the characters arrive", () => {
  let clock = 0
  const meter = createTurnMeter(() => clock)
  meter.delta(60)
  clock = 250
  const early = meter.delta(60)
  clock = 500
  const later = meter.delta(600)
  assert.equal(early?.live, true)
  assert.equal(later?.live, true)
  assert.ok(
    (later?.outputTokens ?? 0) > (early?.outputTokens ?? 0),
    `600 more characters must read higher than ${early?.outputTokens} tokens, not ${later?.outputTokens}`,
  )
})

test("a live rate does not sag while the characters keep arriving", () => {
  let clock = 0
  const meter = createTurnMeter(() => clock)
  const rates: number[] = []
  const feed = (chars: number): void => {
    const reading = meter.delta(chars)
    if (reading !== undefined) rates.push(reading.outputTokens / (reading.generatingMs / 1000))
  }
  feed(0)
  for (let tick = 1; tick <= 6; tick += 1) {
    clock = tick * 125
    feed(150)
  }
  assert.equal(rates.length, 3, "only the windows that elapsed are readable")
  const first = rates[0] ?? 0
  assert.ok(first > 0, "the first readable window has a rate")
  for (const rate of rates) {
    assert.ok(rate >= first * 0.7, `a rate of ${rate} tok/s must not sag under ${first * 0.7} while the model is writing`)
  }
  assert.equal(rates[rates.length - 1], first, "the same characters per second read as the same rate at every window")
})

test("a step that only streamed tool arguments does not rewrite the calibration", () => {
  let clock = 0
  const meter = createTurnMeter(() => clock)
  meter.delta(300)
  clock = 1000
  assert.deepEqual(meter.finish({ completionTokens: 150 }), { outputTokens: 150, generatingMs: 1000, steps: 1 })

  clock = 1100
  meter.delta(50)
  clock = 2100
  assert.deepEqual(
    meter.finish({ completionTokens: 500 }),
    { outputTokens: 650, generatingMs: 2000, steps: 2 },
    "50 characters against 500 completion tokens is a step whose tokens are mostly arguments, not text",
  )

  clock = 2200
  meter.delta(400)
  clock = 2500
  const live = meter.delta(0)
  assert.equal(live?.live, true)
  assert.equal(
    live?.outputTokens,
    850,
    "400 characters still read at the 2-to-1 the text step measured, not at the 0.1 the argument step would have set",
  )
})

test("the calibration stays between one and eight characters per token", () => {
  let clock = 0
  const ceiling = createTurnMeter(() => clock)
  ceiling.delta(100_000)
  clock = 1000
  assert.deepEqual(ceiling.finish({ completionTokens: 1000 }), { outputTokens: 1000, generatingMs: 1000, steps: 1 })
  clock = 1100
  ceiling.delta(800)
  clock = 1400
  assert.equal(ceiling.delta(0)?.outputTokens, 1100, "100 characters per token is clamped to 8, so 800 characters are 100 tokens")

  const floor = createTurnMeter(() => clock)
  clock = 5000
  floor.delta(400)
  clock = 6000
  floor.finish({ completionTokens: 400 })
  clock = 6100
  floor.delta(200)
  clock = 6400
  assert.equal(floor.delta(0)?.outputTokens, 600, "one character per token is the floor, so 200 characters stay 200 tokens")
})

test("a window shorter than 50ms adds no time, no step and no tokens", () => {
  let clock = 0
  const meter = createTurnMeter(() => clock)
  meter.delta(30)
  clock = 1000
  assert.deepEqual(meter.finish({ completionTokens: 90 }), { outputTokens: 90, generatingMs: 1000, steps: 1 })

  clock = 1005
  meter.delta(30)
  clock = 1010
  assert.deepEqual(
    meter.finish({ completionTokens: 4000 }),
    { outputTokens: 90, generatingMs: 1000, steps: 1 },
    "a response buffered into 5ms has no measurable window, so its 4000 tokens are read as 4000 tokens per millisecond",
  )
})

test("a window of half a second still counts toward the rate", () => {
  let clock = 0
  const meter = createTurnMeter(() => clock)
  meter.delta(30)
  clock = 500
  assert.deepEqual(meter.finish({ completionTokens: 45 }), { outputTokens: 45, generatingMs: 500, steps: 1 })
  clock = 700
  meter.delta(30)
  clock = 1200
  assert.deepEqual(
    meter.finish({ completionTokens: 55 }),
    { outputTokens: 100, generatingMs: 1000, steps: 2 },
    "two real streams add both of their windows",
  )
})

test("a finished step publishes the measurement, not the estimate", () => {
  let clock = 0
  const meter = createTurnMeter(() => clock)
  meter.delta(300)
  clock = 250
  const live = meter.delta(300)
  assert.equal(live?.live, true)
  clock = 1000
  const settled = meter.finish({ completionTokens: 150 })
  assert.deepEqual(settled, { outputTokens: 150, generatingMs: 1000, steps: 1 }, "the measured value replaces the estimate")
  assert.equal(settled?.live, undefined, "a measured reading carries no approximation mark")
})

test("the next step estimates with the ratio the last finished step measured", () => {
  let clock = 0
  const meter = createTurnMeter(() => clock)
  meter.delta(300)
  clock = 1000
  assert.deepEqual(meter.finish({ completionTokens: 150 }), { outputTokens: 150, generatingMs: 1000, steps: 1 })

  clock = 2000
  meter.delta(400)
  clock = 3000
  const live = meter.delta(0)
  assert.equal(live?.live, true)
  assert.equal(
    live?.outputTokens,
    350,
    "400 characters at the measured 2 chars per token is 200 tokens, not the default 3-to-1 guess of 133",
  )
})

test("a live reading reaches the turn state with its mark and its finished step count intact", async () => {
  const turns = new TurnRegistry()
  let release: () => void = () => {}
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  assert.equal(turns.start("s1", async () => await released), true)
  assert.equal(turns.setUsage("s1", { outputTokens: 20, generatingMs: 300, steps: 0, live: true }), true)
  assert.deepEqual(turns.state("s1").usage, { outputTokens: 20, generatingMs: 300, steps: 0, live: true })
  assert.equal(turns.setUsage("s1", { outputTokens: 120, generatingMs: 1000, steps: 1 }), true)
  assert.deepEqual(
    turns.state("s1").usage,
    { outputTokens: 120, generatingMs: 1000, steps: 1 },
    "the measured reading replaces the estimate and drops the mark",
  )
  release()
  await turns.settled("s1")
})

test("a streaming step sends its live estimate through the turn's usage sink", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-turn-live-"))
  dirs.push(home)
  const session = createSession({ sessionId: "main", home, cwd: "/w", model: "fake-model" })
  const published: TurnUsage[] = []
  const live: TurnUsage[] = []
  const llm = {
    model: "fake-model",
    async complete(_req: LlmCompleteRequest): Promise<LlmResponse> {
      return answer("plain", 7)
    },
    async completeStream(_req: LlmCompleteRequest, onDelta: LlmDelta): Promise<LlmResponse> {
      for (let chunk = 0; chunk < 10; chunk += 1) {
        onDelta("abcdefghij")
        await pause(60)
      }
      return answer("abcdefghij".repeat(10), 33)
    },
  }
  const result = await runDurableAgent({
    sessionId: "main",
    input: "question",
    session,
    llm,
    tools: [],
    cwd: "/w",
    agentDir: home,
    onTurnUsage: (usage) => {
      published.push(usage)
      if (usage.live === true) live.push(usage)
    },
  })

  assert.ok(live.length > 0, "a step that writes for longer than the throttle window reports while it writes")
  const first = live[0]
  assert.equal(first?.steps, 0, "the report stands on no finished step")
  assert.ok((first?.outputTokens ?? 0) > 0, "the characters that already arrived read as tokens")
  const settled = published[published.length - 1]
  assert.equal(settled?.live, undefined, "the finished step replaces the estimate with a measured reading")
  assert.equal(settled?.outputTokens, 33)
  assert.equal(result.usage.completionTokens, 33)
})
