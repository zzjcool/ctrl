import assert from "node:assert/strict"
import { test } from "node:test"
import { appSources, moduleText } from "./app-source.ts"

const app = moduleText("app.js")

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

interface CursorState {
  since: number
  eventCount: number
  lastActivity: string
  name: string
  resumePoint?: unknown
  turn?: unknown
}

function applyAgentHarness(state: CursorState): (data: Record<string, unknown>) => void {
  const body = functionBody(app, "function applyAgent(data)")
  const factory = new Function(
    "state",
    "pickName",
    "numberOf",
    "toDate",
    "applyTurn",
    "applyMemoryMeta",
    "applyQueueMeta",
    "applySchedulerMeta",
    "applyContextMeta",
    `${body}\nreturn applyAgent`,
  ) as (
    state: CursorState,
    pickName: (data: unknown) => string,
    numberOf: (value: unknown) => number | null,
    toDate: (value: unknown) => Date | null,
    applyTurn: (turn: unknown) => void,
    applyMemoryMeta: (data: unknown) => void,
    applyQueueMeta: (data: unknown) => void,
    applySchedulerMeta: (data: unknown) => void,
    applyContextMeta: (data: unknown) => void,
  ) => (data: Record<string, unknown>) => void
  return factory(
    state,
    () => "",
    (value) => (typeof value === "number" && Number.isFinite(value) ? value : null),
    (value) => (typeof value === "string" ? new Date(value) : null),
    () => {},
    () => {},
    () => {},
    () => {},
    () => {},
  )
}

interface TailState {
  since: number
  eventCount: number
  oldest: number | null
  stickToBottom: boolean
}

function loadTailHarness(
  state: TailState,
  api: (path: string) => Promise<unknown>,
  showProblem: (message: string) => void,
): (options?: { scroll?: boolean }) => Promise<void> {
  const body = functionBody(moduleText("timeline.js"), "async function loadTail({ scroll = true } = {})" )
  const factory = new Function(
    "state",
    "api",
    "numberOf",
    "appendEvents",
    "clearProblem",
    "showProblem",
    "scrollToBottom",
    "TAIL",
    "messageOf",
    `${body}\nreturn loadTail`,
  ) as (
    state: TailState,
    api: (path: string) => Promise<unknown>,
    numberOf: (value: unknown) => number | null,
    appendEvents: (events: unknown[]) => void,
    clearProblem: () => void,
    showProblem: (message: string) => void,
    scrollToBottom: () => void,
    TAIL: number,
    messageOf: (error: unknown) => string,
  ) => (options?: { scroll?: boolean }) => Promise<void>
  return factory(
    state,
    api,
    (value) => (typeof value === "number" && Number.isFinite(value) ? value : null),
    () => {},
    () => {},
    showProblem,
    () => {},
    100,
    (error) => (error instanceof Error ? error.message : String(error)),
  )
}

test("a tail that cannot be read leaves the cursor where it was", async () => {
  const state: TailState = { since: 0, eventCount: 39303, oldest: null, stickToBottom: false }
  const problems: string[] = []
  const loadTail = loadTailHarness(
    state,
    async () => {
      throw new Error("down")
    },
    (message) => problems.push(message),
  )
  await loadTail({ scroll: false })
  assert.equal(problems.length, 1, "the failure is still shown")
  assert.equal(state.since, 0, "a failed tail must not jump the cursor to the head count; the next poll refetches from the start instead of stranding an empty timeline")
})

test("a tail with no conversation rows leaves the cursor where it was", async () => {
  const state: TailState = { since: 0, eventCount: 0, oldest: null, stickToBottom: false }
  const loadTail = loadTailHarness(state, async () => ({ total: 39303, events: [] }), () => {})
  await loadTail({ scroll: false })
  assert.equal(state.eventCount, 39303, "the count still refreshes for display")
  assert.equal(state.since, 0, "an empty conversation tail is not proof the cursor may jump past rows the page never saw")
})

test("the event cursor has exactly one writer", () => {
  const writers = appSources().match(/state\.since =/g) ?? []
  assert.equal(writers.length, 1, "every extra writer is a way for a snapshot to eat events this page never fetched")
  assert.match(appSources(), /state\.since = Math\.max\(state\.since, seq \+ 1\)/, "the one writer is the events reply cursor")
})

test("the panel counts as loaded only after the boot tail lands", () => {
  const body = functionBody(app, "async function tryLoadAgent()")
  const tailAt = body.indexOf("loadTail({ scroll: false })")
  const loadedAt = body.indexOf("state.loaded = true")
  assert.ok(tailAt >= 0 && loadedAt > tailAt, "a poll squeezed between loaded=true and the tail would fetch from seq 0 and scramble the timeline order")
})

test("a head snapshot refreshes counts without moving the event cursor", () => {
  const state: CursorState = {
    since: 39281,
    eventCount: 39281,
    lastActivity: "2026-12-09T07:46:23.574Z",
    name: "scout",
  }
  const applyAgent = applyAgentHarness(state)
  applyAgent({
    session: {
      eventCount: 39303,
      lastSeq: 39302,
      updatedAt: "2026-12-09T08:23:32.777Z",
    },
  })
  assert.equal(state.eventCount, 39303, "the snapshot still tells the page how much history exists")
  assert.equal(state.lastActivity, "2026-12-09T08:23:32.777Z", "the snapshot still refreshes the activity clock")
  assert.equal(
    state.since,
    39281,
    "the snapshot must not jump the cursor past events this page has not fetched; only an events reply may move it",
  )
})
