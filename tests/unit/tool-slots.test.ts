import assert from "node:assert/strict"
import { test } from "node:test"
import { PARALLEL_TOOL_LIMIT, createToolSlots } from "../../src/engine/tool-slots.ts"
import { STOPPED_TOOL_OUTPUT, executeTool } from "../../src/engine/tools.ts"
import type { ToolContext, ToolResult, ToolSpec } from "../../src/engine/types.ts"

function idle(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })
}

function context(overrides: Partial<ToolContext> = {}): ToolContext {
  return { cwd: process.cwd(), allowBash: false, timeoutMs: 10_000, maxOutputChars: 8_000, ...overrides }
}

function trivial(name: string, overrides: Partial<ToolSpec> = {}): ToolSpec {
  return {
    name,
    description: `${name} for the executor test`,
    parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
    async execute(): Promise<ToolResult> {
      return { ok: true, output: `${name} ran` }
    },
    ...overrides,
  }
}

test("the pool runs at most the ceiling and hands the next slot to whoever waits", async () => {
  const slots = createToolSlots()
  let live = 0
  let peak = 0
  const order: number[] = []
  const work = (index: number) => async (): Promise<number> => {
    live += 1
    peak = Math.max(peak, live)
    await idle(20)
    live -= 1
    order.push(index)
    return index
  }
  const pending = Array.from({ length: PARALLEL_TOOL_LIMIT + 3 }, (_, index) => slots.run(work(index)))
  assert.deepEqual(await Promise.all(pending), Array.from({ length: PARALLEL_TOOL_LIMIT + 3 }, (_, index) => index))
  assert.equal(peak, PARALLEL_TOOL_LIMIT, "the pool holds its ceiling")
  assert.deepEqual(order.slice(0, PARALLEL_TOOL_LIMIT), [0, 1, 2, 3], "the first batch keeps its order")
})

test("an abort while a call waits for a slot never starts it and takes no slot", async () => {
  const slots = createToolSlots(1)
  const occupied: Array<() => void> = []
  const hold = (): Promise<void> => new Promise<void>((resolve) => occupied.push(resolve))
  const running = slots.run(hold)
  const controller = new AbortController()
  let started = false
  const queued = slots.run(async () => {
    started = true
    return "ran"
  }, controller.signal)
  controller.abort()
  assert.equal(await queued, undefined, "the aborted call never ran")
  assert.equal(started, false, "the work of the aborted call was not started")
  occupied[0]?.()
  await running
  assert.equal(await slots.run(async () => "after"), "after", "the freed slot is still usable")
})

test("executeTool never starts a call whose signal is already aborted", async () => {
  const controller = new AbortController()
  controller.abort()
  let ran = false
  const result = await executeTool(
    trivial("late", {
      async execute(): Promise<ToolResult> {
        ran = true
        return { ok: true, output: "late" }
      },
    }),
    {},
    context({ signal: controller.signal }),
  )
  assert.deepEqual(result, { ok: false, output: STOPPED_TOOL_OUTPUT })
  assert.equal(ran, false, "a dead signal does not run the tool")
})

test("executeTool settles a running call as stopped and runs its cleanup when the signal fires", async () => {
  const controller = new AbortController()
  let cleaned = false
  let finished = false
  const running = executeTool(
    trivial("slow", {
      async execute(_args, ctx): Promise<ToolResult> {
        ctx.setCleanup?.(() => {
          cleaned = true
        })
        await idle(300)
        finished = true
        return { ok: true, output: "slow finished" }
      },
    }),
    {},
    context({ signal: controller.signal }),
  )
  const started = Date.now()
  await idle(20)
  controller.abort()
  const result = await running
  assert.deepEqual(result, { ok: false, output: STOPPED_TOOL_OUTPUT })
  assert.ok(Date.now() - started < 500, "the call settles without waiting for the tool")
  assert.equal(cleaned, true, "the cleanup a spawn registers runs on the abort")
  assert.equal(finished, false, "the tool never reached its own end")
})

test("executeTool leaves a call that ends on its own untouched", async () => {
  const controller = new AbortController()
  const result = await executeTool(trivial("quick"), {}, context({ signal: controller.signal }))
  assert.deepEqual(result, { ok: true, output: "quick ran" })
})
