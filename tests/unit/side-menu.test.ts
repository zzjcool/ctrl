import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { ESCAPE_ORDER, NARROW_BREAKPOINT_PX, createSideMenuState, nextEscapeTarget } from "../../src/web/public/side-menu.js"
import type { SideMenuStateOptions } from "../../src/web/public/side-menu.js"
import { appSources } from "./app-source.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const read = (name: string) => readFileSync(path.join(repoRoot, "src/web/public", name), "utf8")
const appJs = appSources()
const html = read("index.html")
const styles = read("styles.css")
const sideMenuJs = read("side-menu.js")

const WORK_NAMES = ["focus", "worker", "changes", "memory", "observe", "settings"]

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

function footerEntry(): string {
  const at = html.indexOf('id="settings-toggle"')
  assert.ok(at > 0, "index.html has no footer 设置 row")
  const start = html.lastIndexOf("<button", at)
  const end = html.indexOf("</button>", at)
  assert.ok(start >= 0 && end > at, "the footer 设置 row never closes")
  return html.slice(start, end)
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

test("a rail row is a navigation entry, and the page it names is one of the column's six", () => {
  assert.equal(NARROW_BREAKPOINT_PX, 900)
  assert.equal(WORK_NAMES.length, 6)
  for (const name of WORK_NAMES.filter((entry) => entry !== "settings")) {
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
  const entry = footerEntry()
  assert.doesNotMatch(entry, /data-work-open/, "设置 opens from the footer, not from a sixth navigation row")
  assert.doesNotMatch(entry, /aria-expanded|aria-controls|chevron/, "the footer row opens a page; it discloses nothing")
  assert.match(entry, /title="设置"/, "the row keeps the tooltip that names it")
  assert.equal((html.match(/data-work-open="/g) ?? []).length, 5, "the rail keeps its five navigation rows")
})

test("a click on a row opens the page it names", () => {
  const wiring = functionSource("wireWorkEntries")
  assert.match(wiring, /document\.querySelectorAll\("\[data-work-open\]"\)/)
  assert.match(wiring, /row\.addEventListener\("click"/)
  assert.match(wiring, /openWork\(String\(row\.dataset\.workOpen/)
  assert.doesNotMatch(wiring, /toggle|sideMenuState|closest\("\[data-menu\]"\)/, "the row opens a page; there is no panel to toggle or dismiss")
})

test("the rail asks nothing of the arrow keys", () => {
  const wiring = functionSource("wireWorkEntries")
  assert.doesNotMatch(wiring, /ArrowRight|ArrowDown|ArrowLeft|ArrowUp/, "a navigation row carries no arrow-key disclosure contract")
  assert.doesNotMatch(sideMenuJs, /ArrowRight|ArrowDown|ArrowLeft|ArrowUp/)
})

test("escape closes the innermost layer first", () => {
  const everyLayerOpen = {
    sideMenu: true,
    jobDrawer: true,
    drawer: true,
    proposalDrawer: true,
    panel: true,
  }
  assert.deepEqual(ESCAPE_ORDER, ["work", "sideMenu", "jobDrawer", "drawer", "proposalDrawer", "panel"])
  assert.equal(nextEscapeTarget({ ...everyLayerOpen, work: true }), "work")
  assert.equal(nextEscapeTarget(everyLayerOpen), "sideMenu")
  assert.equal(nextEscapeTarget({ ...everyLayerOpen, sideMenu: false }), "jobDrawer")
  assert.equal(nextEscapeTarget({ ...everyLayerOpen, sideMenu: false, jobDrawer: false }), "drawer")
  assert.equal(
    nextEscapeTarget({
      sideMenu: false,
      jobDrawer: false,
      drawer: false,
      proposalDrawer: true,
      panel: true,
    }),
    "proposalDrawer",
  )
  assert.equal(nextEscapeTarget({ ...everyLayerOpen, sideMenu: false, jobDrawer: false, drawer: false, proposalDrawer: false }), "panel")
  assert.equal(nextEscapeTarget({}), null)
  assert.equal(nextEscapeTarget(undefined), null)

  const escapeHandlers = documentKeydownHandlers().filter((block) => block.includes("Escape"))
  assert.ok(escapeHandlers.length >= 2, "the escape order is wired from more than one keydown listener")
  for (const block of escapeHandlers) {
    assert.match(block, /closeInnermostLayer\(event\)/, "every Escape handler goes through the ordered list")
    assert.doesNotMatch(block, /closeDrawer\(\)|closeJobDrawer\(\)|closeProposalDrawer\(\)|closeWork\(\)|setPanelOpen\(false\)/)
  }
  const closer = functionSource("closeInnermostLayer")
  assert.match(closer, /nextEscapeTarget\(/)
  assert.match(closer, /work: workOpen\(\),/, "the work column is the first layer Escape can close")
  assert.match(closer, /if \(layer === "work"\) return closeWork\(\)/)
  assert.doesNotMatch(closer, /sideMenu/, "the rail has no disclosure left for Escape to close")
})
