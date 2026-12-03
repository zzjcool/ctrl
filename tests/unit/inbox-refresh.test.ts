import assert from "node:assert/strict"
import { test } from "node:test"
import { moduleText } from "./app-source.ts"

const PANEL_MARKER = "export function refreshPanel(force) {"
const PANEL_THROTTLE = "if (!force && agentSnapshotAge() < AGENT_SNAPSHOT_MS)"
const FOCUS_POLL = "void refreshFocus()"
const COUNTS_POLL = "void refreshCounts()"
const QUESTIONS_POLL = "void refreshQuestions()"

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

test("every panel refresh also refreshes questions", () => {
  const start = panelStart()
  const end = throttleStart(start)
  const panel = pollingJs.slice(start, end)
  for (const call of [FOCUS_POLL, COUNTS_POLL, QUESTIONS_POLL]) {
    assert.ok(panel.includes(call), `the panel refresh must also run ${call}`)
  }
  assert.equal(occurrences(panel, QUESTIONS_POLL), 1, "the panel refresh asks for the inbox once per tick")
})

test("a panel refresh is not throttled for questions", () => {
  assert.equal(occurrences(appJs, QUESTIONS_POLL), 1, "the boot keeps its own question load in tryLoadAgent")
  assert.equal(occurrences(pollingJs, QUESTIONS_POLL), 2, "the panel asks once per tick and the busy lock replays one dropped tick")
  const replay = pollingJs.indexOf(QUESTIONS_POLL, pollingJs.indexOf("export async function refreshQuestions()"))
  assert.ok(replay >= 0 && replay < panelStart(), "the replay lives in the questions refresh, not the panel")
})
