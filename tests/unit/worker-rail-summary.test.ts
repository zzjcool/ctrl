import assert from "node:assert/strict"
import { test } from "node:test"
import { moduleText } from "./app-source.ts"

const workersJs = moduleText("workers.js")
const storeJs = moduleText("store.js")
const constantsJs = moduleText("constants.js")
const html = moduleText("index.html")
const workCss = moduleText("work.css")
const stylesCss = moduleText("styles.css")

test("the sidebar carries no agent block of its own", () => {
  assert.equal(html.includes('aria-label="agent"'), false, "the agent block left with its page")
  assert.equal(html.includes('data-work-open="worker"'), false, "no rail row opens a worker page")
  assert.equal(html.includes("worker-rail-out"), false, "the sidebar carries no worker output line")
  const focusRow = html.slice(html.indexOf('data-work-open="focus"'), html.indexOf("</button>", html.indexOf('data-work-open="focus"')))
  assert.equal(focusRow.includes('id="worker-count"'), false, "the rail carries no worker badge; the bar owns the worker count")
})

test("the rail summary code left every module", () => {
  assert.equal(workersJs.includes("renderWorkerRail"), false, "workers.js no longer paints a rail line")
  assert.equal(workersJs.includes("WORKER_RAIL_OUT_CHARS"), false, "workers.js no longer imports the rail budget")
  assert.equal(storeJs.includes("worker-rail-out"), false, "store.js no longer looks the element up")
  assert.equal(storeJs.includes("workerRailOut"), false, "store.js holds no rail handle")
  assert.equal(constantsJs.includes("WORKER_RAIL_OUT_CHARS"), false, "constants.js exports no rail budget")
})

test("no stylesheet keeps the rail summary rule", () => {
  assert.equal(workCss.includes(".side-hint"), false, "work.css dropped the hint rule")
  assert.equal(stylesCss.includes(".side-hint"), false, "styles.css never grew one")
})
