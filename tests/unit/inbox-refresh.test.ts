import assert from "node:assert/strict"
import { test } from "node:test"
import { moduleText } from "./app-source.ts"

const PANEL_MARKER = "function refreshPanel(force) {"
const PANEL_THROTTLE = "if (!force && Date.now() - lastAgentSnapshot"
const FOCUS_POLL = "void refreshFocus()"
const COUNTS_POLL = "void countsRail.refreshCounts()"
const QUESTIONS_POLL = "void refreshQuestions()"

const appJs = moduleText("app.js")

function occurrences(source: string, needle: string): number {
  return source.split(needle).length - 1
}

function panelStart(): number {
  const start = appJs.indexOf(PANEL_MARKER)
  assert.ok(start >= 0, `app.js is missing ${PANEL_MARKER}`)
  return start
}

function throttleStart(start: number): number {
  const end = appJs.indexOf(PANEL_THROTTLE, start)
  assert.ok(end > start, `app.js is missing ${PANEL_THROTTLE} after ${PANEL_MARKER}`)
  return end
}

test("every panel refresh also refreshes questions", () => {
  const start = panelStart()
  const end = throttleStart(start)
  const panel = appJs.slice(start, end)
  for (const call of [FOCUS_POLL, COUNTS_POLL, QUESTIONS_POLL]) {
    assert.ok(panel.includes(call), `the panel refresh must also run ${call}`)
  }
  assert.ok(
    appJs.indexOf(QUESTIONS_POLL, start) < end,
    "the questions poll belongs before the agent snapshot throttle, so every tick reaches it",
  )
  assert.equal(occurrences(panel, QUESTIONS_POLL), 1, "the panel refresh asks for the inbox once per tick")
})

test("a panel refresh is not throttled for questions", () => {
  const start = panelStart()
  const end = throttleStart(start)
  assert.equal(occurrences(appJs, QUESTIONS_POLL), 2, "one question load for the boot and one for the poll, never a third")
  assert.equal(occurrences(appJs.slice(end), QUESTIONS_POLL), 1, "the boot keeps its own question load in tryLoadAgent")
})
