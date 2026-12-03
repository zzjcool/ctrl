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

const MENU_IDS = ["worker", "proposal", "memory"]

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

function sectionMarkup(id: string): string {
  const marker = `data-menu="${id}"`
  const start = html.indexOf(marker)
  assert.ok(start >= 0, `index.html has no section for ${id}`)
  const end = html.indexOf("</section>", start)
  assert.ok(end > start, `the ${id} section never closes`)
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

test("nothing schedules a close behind an open panel", (t) => {
  const { state, opened, closed } = harness(t)
  state.toggle("proposal")
  t.mock.timers.tick(60_000)
  assert.equal(state.openId(), "proposal", "a minute of the pointer being elsewhere cannot close a panel the user opened")
  assert.deepEqual(closed, [])
  assert.deepEqual(opened, ["proposal"])
  assert.doesNotMatch(sideMenuJs, /setTimeout|setInterval|requestAnimationFrame/, "the rail has no delayed open or delayed close to schedule")
})

test("the pointer is not wired to the rail at all", () => {
  assert.equal((appJs.match(/pointer/g) ?? []).length, 0, "no pointer listener may open or close a rail section")
  assert.doesNotMatch(functionSource("wireSideMenus"), /mouseenter|mouseover|mouseleave/, "the rail sections react to clicks, not to a passing cursor")
  assert.doesNotMatch(styles, /\.side-menu[^{]*:hover[^{]*\{/, "no hover rule may grow a rail panel")
})

test("the section title is a real disclosure button", () => {
  assert.equal(NARROW_BREAKPOINT_PX, 900)
  for (const id of MENU_IDS) {
    const section = sectionMarkup(id)
    const trigger = section.slice(section.indexOf("<button"), section.indexOf("</button>"))
    assert.match(trigger, new RegExp(`data-menu-trigger="${id}"`), `${id} needs its own trigger`)
    assert.match(trigger, /aria-expanded="false"/, `${id} starts collapsed and says so`)
    assert.match(trigger, new RegExp(`aria-controls="${id}-panel"`), `${id} points at its own panel`)
    assert.match(section, new RegExp(`id="${id}-panel"`), `${id} needs the panel its button controls`)
    assert.match(section, new RegExp(`data-menu-panel="${id}"[^>]*hidden`), `${id} starts hidden`)
  }
})

test("the click toggles and a click outside closes", () => {
  const wiring = functionSource("wireSideMenus")
  assert.match(wiring, /parts\.trigger\.addEventListener\("click", \(\) => sideMenuState\(\)\.toggle\(id\)\)/)
  assert.match(wiring, /document\.addEventListener\("click"/)
  assert.match(wiring, /closest\("\[data-menu\]"\)/, "a click inside the rail belongs to its own control")
  assert.match(wiring, /sideMenu\.state\.close\(\)/, "a click anywhere else closes the open panel")
})

test("the keyboard opens a panel and closes it again", () => {
  const wiring = functionSource("wireSideMenus")
  assert.match(wiring, /"ArrowRight" \|\| event\.key === "ArrowDown"/)
  assert.match(wiring, /sideMenuState\(\)\.open\(id\)/)
  assert.match(wiring, /sideMenuFocusPanel\(id\)/, "the keyboard lands inside the panel it just opened")
  assert.match(wiring, /"ArrowLeft" && event\.key !== "ArrowUp"/)
  assert.match(wiring, /parts\.trigger\.focus\(\)/, "closing hands focus back to the title")
  assert.equal((wiring.match(/sideMenuState\(\)\.close\(\)/g) ?? []).length, 2, "the title and the panel both close the section")
})

test("escape closes the innermost layer first", () => {
  const everyLayerOpen = {
    sideMenu: true,
    jobDrawer: true,
    drawer: true,
    proposalDrawer: true,
    settingsDrawer: true,
    panel: true,
  }
  assert.deepEqual(ESCAPE_ORDER, ["work", "sideMenu", "jobDrawer", "drawer", "proposalDrawer", "settingsDrawer", "panel"])
  assert.equal(nextEscapeTarget({ ...everyLayerOpen, work: true }), "work")
  assert.equal(nextEscapeTarget(everyLayerOpen), "sideMenu")
  assert.equal(nextEscapeTarget({ ...everyLayerOpen, sideMenu: false }), "jobDrawer")
  assert.equal(nextEscapeTarget({ ...everyLayerOpen, sideMenu: false, jobDrawer: false }), "drawer")
  assert.equal(
    nextEscapeTarget({
      sideMenu: false,
      jobDrawer: false,
      drawer: false,
      proposalDrawer: false,
      settingsDrawer: true,
      panel: true,
    }),
    "settingsDrawer",
  )
  assert.equal(nextEscapeTarget({ ...everyLayerOpen, sideMenu: false, jobDrawer: false, drawer: false, proposalDrawer: false, settingsDrawer: false }), "panel")
  assert.equal(nextEscapeTarget({}), null)
  assert.equal(nextEscapeTarget(undefined), null)

  const escapeHandlers = documentKeydownHandlers().filter((block) => block.includes("Escape"))
  assert.ok(escapeHandlers.length >= 2, "the escape order is wired from more than one keydown listener")
  for (const block of escapeHandlers) {
    assert.match(block, /closeInnermostLayer\(event\)/, "every Escape handler goes through the ordered list")
    assert.doesNotMatch(block, /closeDrawer\(\)|closeJobDrawer\(\)|closeProposalDrawer\(\)|closeSettingsDrawer\(\)|setPanelOpen\(false\)/)
  }
  const closer = functionSource("closeInnermostLayer")
  assert.match(closer, /nextEscapeTarget\(/)
  assert.match(closer, /sideMenu: Boolean\(menus && menus\.openId\(\) !== null\)/, "the open rail section is a layer Escape can close")
  assert.match(closer, /if \(layer === "sideMenu"\) \{\n {4}menus\.close\(\)/)
})
