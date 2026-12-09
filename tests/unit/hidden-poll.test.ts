import assert from "node:assert/strict"
import { test } from "node:test"
import { moduleText } from "./app-source.ts"

const appJs = moduleText("app.js")

function functionBody(source: string, signature: string): string {
  const at = source.indexOf(signature)
  assert.ok(at >= 0, `the module is missing ${signature}`)
  const open = source.indexOf("{", at + signature.length)
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1
    if (source[index] === "}") depth -= 1
    if (depth === 0) return source.slice(at, index + 1)
  }
  assert.fail(`${signature} never closes`)
}

function schedulePollHarness(hidden: boolean, live: boolean): { schedulePoll: (delay: number, urgent?: boolean) => void; delays: number[] } {
  const delays: number[] = []
  const fakeWindow = {
    setTimeout: (_fn: unknown, ms: number) => {
      delays.push(ms)
      return delays.length
    },
    clearTimeout: (_id: unknown) => {},
  }
  const factory = new Function(
    "window",
    "document",
    "streamLive",
    "pollOnce",
    "STREAM_SAFETY_MS",
    "POLL_HIDDEN_MS",
    `let pollTimer = 0\n${functionBody(appJs, "function schedulePoll(delay, urgent = false)")}\nreturn schedulePoll`,
  ) as (
    win: unknown,
    doc: unknown,
    streamLive: () => boolean,
    pollOnce: () => void,
    safetyMs: number,
    hiddenMs: number,
  ) => (delay: number, urgent?: boolean) => void
  const schedulePoll = factory(fakeWindow, { hidden }, () => live, () => {}, 15_000, 30_000)
  return { schedulePoll, delays }
}

test("a hidden page polls on the slow cadence instead of the live one", () => {
  const { schedulePoll, delays } = schedulePollHarness(true, false)
  schedulePoll(2500)
  assert.deepEqual(delays, [30_000], "a background tab must not hammer the server at the visible cadence; returning to the tab fires an urgent catch-up")
})

test("a visible page keeps the live cadence", () => {
  const idle = schedulePollHarness(false, false)
  idle.schedulePoll(2500)
  assert.deepEqual(idle.delays, [2500])
  const live = schedulePollHarness(false, true)
  live.schedulePoll(2500)
  assert.deepEqual(live.delays, [15_000], "the safety floor still applies while the push stream is up")
})

test("the hidden cadence comes from the shared constant, not a literal", () => {
  const body = functionBody(appJs, "function schedulePoll(delay, urgent = false)")
  assert.match(body, /POLL_HIDDEN_MS/, "the cadence has one home in constants.js, next to the other poll intervals")
})

test("an urgent tick is not stretched by the hidden cadence", () => {
  const { schedulePoll, delays } = schedulePollHarness(true, true)
  schedulePoll(60, true)
  assert.deepEqual(delays, [60], "an urgent catch-up after returning runs now, hidden or not")
})
