import assert from "node:assert/strict"
import { test } from "node:test"
import { moduleText } from "./app-source.ts"

const PANEL_MARKER = "export function refreshPanel(force) {"
const PANEL_THROTTLE = "if (!force && agentSnapshotAge() < AGENT_SNAPSHOT_MS)"
const FOCUS_POLL = "void refreshFocus({ answered: false })"
const COUNTS_POLL = "void refreshCounts()"

const pollingJs = moduleText("polling.js")
const appJs = moduleText("app.js")

function occurrences(source: string, needle: string): number {
  return source.split(needle).length - 1
}

function panelStart(): number {
  const start = pollingJs.indexOf(PANEL_MARKER)
  assert.ok(start >= 0, `polling.js is missing ${PANEL_MARKER}`)
  return start
}

function throttleStart(start: number): number {
  const end = pollingJs.indexOf(PANEL_THROTTLE, start)
  assert.ok(end > start, `polling.js is missing ${PANEL_THROTTLE} after ${PANEL_MARKER}`)
  return end
}

test("every panel refresh also refreshes the focus panel and the rail counters", () => {
  const start = panelStart()
  const end = throttleStart(start)
  const panel = pollingJs.slice(start, end)
  for (const call of [FOCUS_POLL, COUNTS_POLL]) {
    assert.ok(panel.includes(call), `the panel refresh must also run ${call}`)
  }
  assert.equal(occurrences(panel, FOCUS_POLL), 1, "the panel asks for the focus list once per tick")
  assert.equal(occurrences(panel, COUNTS_POLL), 1, "the panel asks for the rail counters once per tick")
  assert.equal(
    occurrences(panel, "refreshQuestions"),
    0,
    "the questions arrive on the focus reply, so a second poll would read the same question twice",
  )
})

test("the focus list and the counters are refreshed before the agent throttle can return", () => {
  const start = panelStart()
  const throttle = throttleStart(start)
  const focusAt = pollingJs.indexOf(FOCUS_POLL, start)
  const countsAt = pollingJs.indexOf(COUNTS_POLL, start)
  assert.ok(focusAt > start && focusAt < throttle, "the focus list is read before the throttle can hand back a stale panel")
  assert.ok(countsAt > start && countsAt < throttle, "the counters are read before the throttle can hand back stale numbers")
})

test("nothing asks for the questions separately any more", () => {
  assert.equal(occurrences(pollingJs, "refreshQuestions"), 0, "the poll group owns no question refresh")
  assert.equal(occurrences(appJs, "refreshQuestions"), 0, "the boot does not read the questions behind the focus panel's back")
})
