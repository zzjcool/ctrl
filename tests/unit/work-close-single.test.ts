import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

function read(file: string): string {
  return readFileSync(path.join(repoRoot, file), "utf8")
}

const workJs = read("src/web/public/work.js")
const workCss = read("src/web/public/work.css")
const sheetCss = read("src/web/public/sheet.css")
const appJs = read("src/web/public/app.js")
const html = read("src/web/public/index.html")

function between(source: string, start: string, end: string): string {
  const from = source.indexOf(start)
  assert.notEqual(from, -1, `${start} is missing`)
  const to = source.indexOf(end, from + start.length)
  assert.notEqual(to, -1, `${end} is missing after ${start}`)
  return source.slice(from, to)
}

function mediaBlock(css: string, query: string): string {
  const start = css.indexOf(`@media ${query} {`)
  assert.notEqual(start, -1, `@media ${query} is missing`)
  const open = css.indexOf("{", start)
  let depth = 0
  for (let index = open; index < css.length; index += 1) {
    if (css[index] === "{") depth += 1
    else if (css[index] === "}") {
      depth -= 1
      if (depth === 0) return css.slice(open + 1, index)
    }
  }
  assert.fail(`@media ${query} never closes`)
}

function declarations(css: string, selector: string): string {
  const at = css.indexOf(`${selector} {`)
  assert.notEqual(at, -1, `${selector} has no rule`)
  const open = css.indexOf("{", at)
  const close = css.indexOf("}", open)
  return css.slice(open + 1, close)
}

test("the work page keeps one exit: back walks history; the removed X lives nowhere", () => {
  assert.doesNotMatch(workJs, /side-close|panel-backdrop|work-close/, "work.js never names a sheet close or a second work close")
  assert.doesNotMatch(workJs, /wireWork|panelCloser/, "the work column has no injected panel closer")
  assert.doesNotMatch(appJs, /wireWork\(|closePanel/, "app.js wires no closer for a deleted X")
  const wiring = between(workJs, "function ensureWired", "export function workOpen")
  assert.match(wiring, /byId\(WORK_BACK_ID\)/, "the back entry is its own binding")
  assert.match(wiring, /back\.addEventListener\("click", backOut\)/, "back walks the page history one step")
  assert.equal(wiring.includes("work-close"), false)
  const back = between(workJs, "function backOut()", "\n}")
  assert.match(back, /history\.back\(\)/, "a page with a previous entry walks the browser history back")
  const ladder = between(workJs, "function backUp()", "\n}")
  assert.match(ladder, /if \(closeDetail\(\)\) return/, "a cold start leaves the detail first")
  assert.match(ladder, /closeWork\(\)/, "then closes the page to the menu and leaves the sheet open")
})

test("closing the rail releases the work page parked inside it", () => {
  const release = between(workJs, "export function releaseRailWork", "\n}")
  assert.match(release, /aside\.dataset\.view === ASIDE_VIEW/, "the release only fires while the rail holds the page")
  assert.match(release, /if \(parked\) closeWork\(\)/, "the page is unmounted and hidden, not left for the next open")
  assert.match(appJs, /import \{[^}]*releaseRailWork[^}]*\} from "\.\/work\.js"/, "app.js imports that release")
  const close = between(appJs, "function setPanelOpen(open)", "const sideMenu = {")
  const branch = between(close, "if (!open) {", "\n  }")
  assert.match(branch, /releaseRailWork\(\)/, "every close of the rail goes through the release")
  assert.doesNotMatch(branch, /settingsOpen|closeSettingsDrawer/, "设置 is one of the released pages, so the rail needs no branch of its own")
})

test("the panel toggle closes the rail through that same release", () => {
  const toggle = between(appJs, 'els.panelToggle.addEventListener("click"', "\n  })")
  assert.match(toggle, /railBreakpoint\.matches/, "a phone keeps the drawer branch")
  assert.match(
    toggle,
    /if \(railExpanded\(\)\) return setPanelOpen\(false\)/,
    "clicking the open toggle closes the drawer through setPanelOpen, so the page leaves with it",
  )
  assert.match(toggle, /toggleRail\(\)/, "a desktop click still collapses the rail")
  assert.match(toggle, /togglePanel\(\)/, "a closed drawer still opens")
})

test("on a phone the work head stays so the reader can get back to the menu", () => {
  const phone = mediaBlock(workCss, "(max-width: 919px)")
  const head = /\.aside\[data-view="work"\] \.work-head \{([^}]*)\}/.exec(phone)?.[1] ?? ""
  assert.match(head, /display: flex;/, "the work page's own head is restored inside the sheet")
  assert.doesNotMatch(phone, /\.side-head\s*\{[^}]*display: none/, "the sheet's own head keeps its X")
  assert.match(declarations(workCss, ".work-head"), /display: flex;/, "above 920px the work head and its buttons stay")
  const sheetHead = between(html, '<div class="side-head">', "</div>")
  assert.match(sheetHead, /id="side-close"/, "the sheet head carries its close")
  const workHead = between(html, '<header class="work-head">', "</header>")
  assert.match(workHead, /id="work-back"[^>]*aria-label="返回"/, "back keeps a neutral accessible name")
  assert.doesNotMatch(workHead, /返回菜单|title=/, "back names no destination and shows no tooltip")
  assert.equal(workHead.includes("work-close"), false, "the work header carries one exit: back")
  assert.equal(html.includes("work-close"), false, "the redundant desktop X is gone from the page")
  assert.equal(workCss.includes("work-close"), false, "no stylesheet dresses the removed X")
  assert.equal(workJs.includes("work-close"), false, "no script binds the removed X")
  assert.equal((html.match(/class="work-head"/g) ?? []).length, 1, "one head per column, so one rule covers every page")
})

test("on a phone the sheet paints one head: its own X, with the page title and back in the brand row", () => {
  const sheet = mediaBlock(sheetCss, "(max-width: 919px)")
  const head = declarations(sheet, '.aside[data-view="work"] .work-head')
  assert.match(head, /display: flex;/, "the shared head is one row")
  assert.match(head, /position: absolute;/, "the work head leaves the flow instead of stacking a second bar")
  assert.match(head, /top: var\(--space-5\);/, "it sits inside the shared 24px handle band")
  assert.match(head, /height: calc\(var\(--space-7\) - 1px\);/, "one 48px row less its 1px rule")
  assert.match(head, /padding: 0 var\(--space-4\);/, "the title and back share the 16px edge")
  assert.match(head, /right: calc\(var\(--space-4\) \+ 44px \+ var\(--space-2\)\);/, "the drawer's X keeps the corner to itself")
  assert.match(head, /border-bottom: 0;/, "the sheet's full-width rule is the only hairline")
  assert.match(head, /background: transparent;/, "the work head never covers the grip or rule")
  assert.match(
    sheet,
    /\.aside\[data-view="work"\] \.side-head > \.side-brand \{\n {4}display: none;/,
    "the title takes the brand's row, so the two heads never stack",
  )
  const phoneWork = mediaBlock(workCss, "(max-width: 900px)")
  assert.match(
    phoneWork,
    /\.aside\[data-view="work"\] \.aside-scroll \{\n {4}padding-top: 0;/,
    "no 8px band is left between 已连接 and the page",
  )
  const phone = mediaBlock(workCss, "(max-width: 919px)")
  assert.match(
    phone,
    /\.aside\[data-view="work"\] \.work-body \{\n {4}overflow: visible;\n {4}padding: var\(--space-2\) var\(--space-4\) var\(--space-4\);/,
    "the page body keeps the sheet's one 16px inset instead of a second pad",
  )
  assert.match(
    phone,
    /\.aside\[data-view="work"\] \.work-detail \{\n {4}padding: var\(--space-2\) var\(--space-4\) var\(--space-4\);/,
    "every detail keeps the sheet's one 16px inset instead of a second pad",
  )
  assert.match(
    phone,
    /\.aside\[data-view="work"\] \.work-detail\.is-scroll \{\n {4}overflow-x: hidden;\n {4}overflow-y: auto;\n {4}overscroll-behavior: contain;/,
    "the phone sheet scrolls a long detail inside its own viewport instead of clipping its paint-contained content",
  )
})
