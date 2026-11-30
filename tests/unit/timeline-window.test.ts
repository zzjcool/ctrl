import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { TIMELINE_WINDOW, pruneTimeline, timelineLimit } from "../../src/web/public/timeline-window.js"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

function appSource(): string {
  return readFileSync(path.join(repoRoot, "src/web/public/app.js"), "utf8")
}

interface Row {
  seq: number
  day: string
  callIds: string[]
  el: { removed: boolean }
}

function row(seq: number, callId = ""): Row {
  return { seq, day: "2026-11-30", callIds: callId === "" ? [] : [callId], el: { removed: false } }
}

function state(rows: Row[]) {
  return {
    rows,
    seen: new Set(rows.map((entry) => entry.seq)),
    tools: new Map(rows.filter((entry) => entry.callIds.length > 0).map((entry) => [entry.callIds[0] as string, entry])),
    oldest: rows[0]?.seq ?? null,
    exhausted: true,
  }
}

test("the default window is 400 rows and a nonsense limit falls back to it", () => {
  assert.equal(TIMELINE_WINDOW, 400)
  assert.equal(timelineLimit(undefined), 400)
  assert.equal(timelineLimit(0), 400)
  assert.equal(timelineLimit(-3), 400)
  assert.equal(timelineLimit(12.7), 12)
})

test("a timeline under the window is left exactly as it was", () => {
  const rows = [row(1), row(2)]
  const live = state(rows)
  const outcome = pruneTimeline(live, 400)
  assert.deepEqual(outcome.removed, [])
  assert.equal(live.rows.length, 2)
  assert.equal(live.seen.size, 2)
  assert.equal(live.exhausted, true, "nothing was trimmed, so the pager keeps its state")
})

test("the oldest rows fall off the front and the window never grows past the cap", () => {
  const rows = Array.from({ length: 10 }, (_value, index) => row(index + 1))
  const live = state(rows)
  const outcome = pruneTimeline(live, 4)
  assert.deepEqual(
    outcome.removed.map((entry) => entry.seq),
    [1, 2, 3, 4, 5, 6],
  )
  assert.deepEqual(
    live.rows.map((entry) => entry.seq),
    [7, 8, 9, 10],
  )
  assert.equal(live.oldest, 7, "the pager now asks for what sits before the oldest row left")
  assert.equal(live.exhausted, false, "trimming reopens the earlier pages")
})

test("trimming releases the seen ids and the tool cards the dropped rows owned", () => {
  const rows = [row(1, "call-a"), row(2, "call-b"), row(3, "call-c"), row(4, "call-d")]
  const live = state(rows)
  const kept = live.tools.get("call-d")
  const outcome = pruneTimeline(live, 2)
  assert.equal(outcome.droppedSeen, 2)
  assert.equal(outcome.droppedTools, 2)
  assert.equal(live.seen.has(1), false)
  assert.equal(live.seen.has(2), false)
  assert.equal(live.seen.has(3), true)
  assert.equal(live.tools.has("call-a"), false)
  assert.equal(live.tools.has("call-c"), true)
  assert.equal(live.tools.get("call-d"), kept, "a kept row keeps its card")
})

test("a row without tool ids is trimmed without touching the tool map", () => {
  const live = state([row(1), row(2), row(3)])
  const outcome = pruneTimeline(live, 1)
  assert.equal(outcome.droppedTools, 0)
  assert.equal(live.tools.size, 0)
  assert.equal(live.rows.length, 1)
})

test("an empty window leaves no oldest row and reopens the pager", () => {
  const live = state([row(1), row(2)])
  pruneTimeline(live, 0)
  assert.deepEqual(
    live.rows.map((entry) => entry.seq),
    [1, 2],
    "a zero limit means the default, never an empty timeline",
  )
})

test("the window survives junk state without throwing", () => {
  assert.deepEqual(pruneTimeline(undefined).removed, [])
  assert.deepEqual(pruneTimeline({ rows: null } as never).removed, [])
  const live = { rows: [row(1), row(2)] as Row[], seen: null, tools: null, oldest: 1, exhausted: false }
  const outcome = pruneTimeline(live as never, 1)
  assert.equal(outcome.removed.length, 1)
  assert.equal(outcome.droppedSeen, 0)
})

test("app.js wires the window into the poll and keeps the day separators", () => {
  const app = appSource()
  assert.match(app, /from "\.\/timeline-window\.js"/, "app.js imports the window")
  const at = app.indexOf("function trimTimeline(")
  assert.ok(at > 0, "app.js keeps trimTimeline as a named function")
  const body = app.slice(at, at + 900)
  assert.match(body, /pruneTimeline\(state, limit\)/, "the state trim goes through the module")
  assert.match(body, /classList\.contains\("sep"\)/, "the stale day separator is dropped")
  assert.match(body, /insertBefore\(separator\(/, "the first kept row gets its day separator back")
  const poll = app.indexOf("async function pollOnce()")
  const afterAppend = app.indexOf("trimTimeline()", poll)
  assert.ok(afterAppend > poll, "the poll trims after it appends")
})

test("app.js opens the stream and stretches the poll while it is live", () => {
  const app = appSource()
  assert.match(app, /from "\.\/stream\.js"/, "app.js imports the stream client")
  const schedule = app.indexOf("function schedulePoll(")
  assert.ok(schedule > 0)
  const body = app.slice(schedule, schedule + 400)
  assert.match(body, /streamLive\(\)/, "the poll asks whether the stream is live")
  assert.match(body, /STREAM_SAFETY_MS/, "a live stream falls back to a slow reconcile poll")
  const start = app.indexOf("function startStream(")
  assert.ok(start > 0)
  assert.match(app.slice(start, start + 500), /new StreamClient\(/, "the client is the module, not an inline EventSource")
  assert.match(app, /visibilitychange/, "a hidden page suspends the stream and resumes on the way back")
})
