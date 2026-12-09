import assert from "node:assert/strict"
import { test } from "node:test"
import { moduleText } from "./app-source.ts"

const workersJs = moduleText("workers.js")
const storeJs = moduleText("store.js")
const constantsJs = moduleText("constants.js")
const html = moduleText("index.html")
const workCss = moduleText("work.css")
const stylesCss = moduleText("styles.css")

function workerSection(): string {
  const at = html.indexOf('aria-label="worker"')
  assert.ok(at > 0, "index.html lost the worker section")
  const start = html.lastIndexOf("<section", at)
  const end = html.indexOf("</section>", at)
  assert.ok(start >= 0 && end > at, "the worker section never closes")
  return html.slice(start, end)
}

test("the sidebar worker block is its navigation row and nothing else", () => {
  const section = workerSection()
  assert.equal(section.includes("worker-rail-out"), false, "the sidebar carries no worker output line")
  assert.equal(section.includes("side-hint"), false, "no hint line sits under the worker row")
  assert.equal((section.match(/<button/g) ?? []).length, 1, "the block holds the row and no second control")
  assert.ok(section.includes('id="worker-count"'), "the row keeps its counter")
  assert.ok(section.includes('data-work-open="worker"'), "the row still opens the worker page")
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
