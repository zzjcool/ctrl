import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { ESCAPE_ORDER, nextEscapeTarget } from "../../src/web/public/layout.js"
import { NARROW_BREAKPOINT_PX, createSideMenuState } from "../../src/web/public/side-menu.js"
import type { SideMenuStateOptions } from "../../src/web/public/side-menu.js"
import { appSources } from "./app-source.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const read = (name: string) => readFileSync(path.join(repoRoot, "src/web/public", name), "utf8")
const appJs = appSources()
const html = read("index.html")
const styles = read("styles.css")
const sideMenuJs = read("side-menu.js")

const WORK_NAMES = ["focus", "job", "memory", "observe", "roles", "machines", "capabilities", "triggers", "settings"]

const RAIL_ROWS = ["focus", "roles", "machines", "capabilities", "memory", "observe", "triggers", "settings"]

function harness(t: TestContext, overrides: SideMenuStateOptions = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const opened: string[] = []
  const closed: string[] = []
  const state = createSideMenuState({
    onOpen: (id) => opened.push(id),
    onClose: (id) => closed.push(id),
    ...overrides,
  })
  return { state, opened, closed }
}

function blockAfter(text: string, start: number): string {
  const open = text.indexOf("{", start)
  assert.ok(open > start, "the handler never opens a body")
  let depth = 0
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === "{") depth += 1
    if (text[index] === "}") {
      depth -= 1
      if (depth === 0) return text.slice(start, index + 1)
    }
  }
  assert.fail("the handler never closes")
}

function functionSource(name: string): string {
  const start = appJs.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `app.js is missing function ${name}`)
  return blockAfter(appJs, start)
}

function documentKeydownHandlers(): string[] {
  const marker = 'document.addEventListener("keydown"'
  const blocks: string[] = []
  let index = appJs.indexOf(marker)
  while (index >= 0) {
    blocks.push(blockAfter(appJs, index))
    index = appJs.indexOf(marker, index + marker.length)
  }
  return blocks
}

function rowMarkup(name: string): string {
  const marker = `data-work-open="${name}"`
  const at = html.indexOf(marker)
  assert.ok(at > 0, `index.html has no ${name} row`)
  const start = html.lastIndexOf("<button", at)
  const end = html.indexOf("</button>", at)
  assert.ok(start >= 0 && end > at, `the ${name} row never closes`)
  return html.slice(start, end)
}

function pageMarkup(name: string): string {
  const marker = `data-work-page="${name}"`
  const start = html.indexOf(marker)
  assert.ok(start >= 0, `index.html has no ${name} page`)
  const open = html.lastIndexOf("<section", start)
  const end = html.indexOf("</section>", start)
  assert.ok(open >= 0 && end > start, `the ${name} page never closes`)
  return html.slice(open, end)
}

test("a click opens a section and a second click closes it", (t) => {
  const { state, opened, closed } = harness(t)
  assert.equal(state.openId(), null)
  assert.equal(state.toggle("worker"), "worker")
  assert.equal(state.openId(), "worker")
  assert.deepEqual(opened, ["worker"])
  assert.equal(state.toggle("worker"), null)
  assert.equal(state.openId(), null)
  assert.deepEqual(closed, ["worker"])
})

test("opening a second section closes the one that was open", (t) => {
  const { state, opened, closed } = harness(t)
  state.toggle("worker")
  assert.equal(state.toggle("proposal"), "proposal")
  assert.equal(state.openId(), "proposal")
  assert.deepEqual(opened, ["worker", "proposal"])
  assert.deepEqual(closed, ["worker"])
})

test("nothing schedules a close behind an open state", (t) => {
  const { state, opened, closed } = harness(t)
  state.toggle("memory")
  t.mock.timers.tick(60_000)
  assert.equal(state.openId(), "memory", "a minute of the pointer being elsewhere cannot close what the user opened")
  assert.deepEqual(closed, [])
  assert.deepEqual(opened, ["memory"])
  assert.doesNotMatch(sideMenuJs, /setTimeout|setInterval|requestAnimationFrame/, "the rail has no delayed open or delayed close to schedule")
})

test("the pointer is not wired to the rail at all", () => {
  for (const name of ["app.js", "work.js", "side-menu.js"]) {
    assert.equal((read(name).match(/pointer/g) ?? []).length, 0, `no pointer listener may open or close the rail — ${name}`)
  }
  assert.match(
    read("splitter.js"),
    /addEventListener\("pointerdown"/,
    "the column splitters are the one pointer surface, and they size a track instead of opening the rail",
  )
  assert.doesNotMatch(functionSource("wireWorkEntries"), /mouseenter|mouseover|mouseleave/, "the rail rows react to clicks, not to a passing cursor")
  assert.doesNotMatch(styles, /\.side-menu[^{]*:hover[^{]*\{/, "no hover rule may grow a rail panel")
})

test("a rail row is a navigation entry, and the page it names is one of the column's five", () => {
  assert.equal(NARROW_BREAKPOINT_PX, 900)
  assert.equal(WORK_NAMES.length, 9)
  assert.equal(RAIL_ROWS.length, 8)
  for (const name of RAIL_ROWS) {
    const row = rowMarkup(name)
    assert.match(row, new RegExp(`data-work-open="${name}"`), `${name} needs its own hook`)
    assert.match(row, /aria-current="false"/, `${name} starts not current and says so`)
    assert.doesNotMatch(row, /aria-expanded|aria-controls|chevron/, `${name} must not carry a disclosure`)
  }
  for (const name of WORK_NAMES) {
    const page = pageMarkup(name)
    assert.match(page, /class="work-page"/, `${name} page is one of the column's pages`)
    assert.match(page, / hidden>/, `${name} starts hidden, like every page but the one that is open`)
  }
  assert.equal(html.includes('id="settings-toggle"'), false, "the settings row is the navigation entry, not a second way in")
  assert.equal(html.includes('id="open-memory"') && html.indexOf('id="open-memory"') < html.indexOf("</aside>"), false, "记忆 opens from its navigation row; the drawer's own row lives in the 记忆 page")
  assert.equal((html.match(/data-work-open="/g) ?? []).length, 8, "the rail keeps its eight navigation rows")
})

test("a click on a row opens its page, and a click on the open row collapses it", () => {
  const wiring = functionSource("wireWorkEntries")
  assert.match(wiring, /document\.querySelectorAll\("\[data-work-open\]"\)/)
  assert.match(wiring, /row\.addEventListener\("click"/)
  assert.match(wiring, /const name = String\(row\.dataset\.workOpen/, "the row reads the page it names")
  assert.match(wiring, /workPage\(\) === name/, "the row knows whether its page is the one already open")
  assert.match(wiring, /closeWork\(\{ root: true \}\)/, "the open row collapses its page back to the menu root")
  assert.match(wiring, /openWork\(name, \{ root: true \}\)/, "the row opens the page it names and resets the back stack")
  assert.doesNotMatch(wiring, /sideMenuState|closest\("\[data-menu\]"\)/, "the row drives the one work column, not a disclosure of its own")
})

test("the rail asks nothing of the arrow keys", () => {
  const wiring = functionSource("wireWorkEntries")
  assert.doesNotMatch(wiring, /ArrowRight|ArrowDown|ArrowLeft|ArrowUp/, "a navigation row carries no arrow-key disclosure contract")
  assert.doesNotMatch(sideMenuJs, /ArrowRight|ArrowDown|ArrowLeft|ArrowUp/)
})

test("escape closes the innermost layer first", () => {
  assert.deepEqual(ESCAPE_ORDER, ["detail", "work", "panel"])
  assert.equal(nextEscapeTarget({ detail: true, work: true, panel: true }), "detail")
  assert.equal(nextEscapeTarget({ work: true, panel: true }), "work")
  assert.equal(nextEscapeTarget({ panel: true }), "panel")
  assert.equal(nextEscapeTarget({}), null)
  assert.equal(nextEscapeTarget(undefined), null)

  const escapeHandlers = documentKeydownHandlers().filter((block) => block.includes("Escape"))
  assert.equal(escapeHandlers.length, 1, "one keydown listener carries the ordered list; the old second registration is gone")
  for (const block of escapeHandlers) {
    assert.match(block, /closeInnermostLayer\(event\)/, "every Escape handler goes through the ordered list")
    assert.doesNotMatch(block, /closeDetail\(\)|closeWork\(\)|setPanelOpen\(false\)/)
  }
  const closer = functionSource("closeInnermostLayer")
  assert.match(closer, /if \(escapeTaken\(event\)\) return/, "a surface that already took the key is left alone")
  const overlay = read("overlay.js")
  assert.match(overlay, /doc\.addEventListener\("keydown", listener, true\)/, "the layer stack hears the key first")
  assert.match(overlay, /if \(topOverlay\(\) !== self\) return,?/, "only the top surface takes the escape")
  assert.match(closer, /nextEscapeTarget\(/)
  assert.match(closer, /detail: detailOpen\(\),/, "a page's detail is the first layer Escape can leave")
  assert.match(closer, /if \(layer === "detail"\) return closeDetail\(\)/)
  assert.match(closer, /work: workOpen\(\),/, "the work column is the next layer Escape can close")
  assert.match(closer, /if \(layer === "work"\) return closeWork\(\)/)
  assert.doesNotMatch(closer, /sideMenu|JobDrawer|ProposalDrawer/, "the rail has no disclosure left, and the drawers are gone")
})
