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

test("the work page binds back to the previous page and its X to the sheet, leaving the rail's pair alone", () => {
  assert.doesNotMatch(workJs, /side-close|panel-backdrop/, "work.js never names the rail's X or its scrim")
  const wiring = between(workJs, "function ensureWired", "export function workOpen")
  assert.match(wiring, /byId\(WORK_BACK_ID\)/, "the back entry is its own binding")
  assert.match(wiring, /back\.addEventListener\("click", backOut\)/, "back walks the page history one step")
  const back = between(workJs, "function backOut()", "\n}")
  assert.match(back, /history\.back\(\)/, "a page with a previous entry walks the browser history back")
  const ladder = between(workJs, "function backUp()", "\n}")
  assert.match(ladder, /if \(closeDetail\(\)\) return/, "a cold start leaves the detail first")
  assert.match(ladder, /closeWork\(\)/, "then closes the page to the menu and leaves the sheet open")
  assert.match(wiring, /byId\("work-close"\)/, "the X entry is its own binding")
  assert.match(wiring, /closeWork\(\)\s*panelCloser\(\)/, "the X closes the page and then the sheet through the wired closer")
  assert.match(workJs, /export function wireWork/, "the closer is injected, not imported from app.js")
  assert.match(appJs, /wireWork\(\{[\s\S]*?closePanel:/, "app.js wires the closer")
  assert.match(appJs, /if \(railBreakpoint\.matches\) setPanelOpen\(false\)/, "only a phone sheet is closed by the X; the desktop column just closes")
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
  assert.match(workHead, /id="work-close"/, "the X lives beside back in the restored head")
  assert.equal((html.match(/class="work-head"/g) ?? []).length, 1, "one head per column, so one rule covers every page")
})

test("on a phone the sheet paints one head: its own X, with the page title and back in the brand row", () => {
  const sheet = mediaBlock(workCss, "(max-width: 900px)")
  const head = declarations(sheet, '.aside[data-view="work"] .work-head')
  assert.match(head, /position: absolute;/, "the work head leaves the flow instead of stacking a second bar")
  assert.match(head, /top: var\(--space-4\);/, "it sits on the brand row's own line")
  assert.match(head, /height: 44px;/, "one 44px line, the drawer's own tap height")
  assert.match(head, /right: calc\(var\(--space-4\) \+ 44px \+ var\(--space-2\)\);/, "the drawer's X keeps the corner to itself")
  assert.match(
    sheet,
    /\.aside\[data-view="work"\] \.work-head \.work-close \{\n {4}display: none;/,
    "the page no longer paints a second X inside the sheet",
  )
  assert.match(
    sheet,
    /\.aside\[data-view="work"\] \.side-brand \{\n {4}visibility: hidden;/,
    "the title takes the brand's row, so the two heads never stack",
  )
  assert.match(
    sheet,
    /\.aside\[data-view="work"\] \.aside-scroll \{\n {4}padding-top: 0;/,
    "no 8px band is left between 已连接 and the page",
  )
  const phone = mediaBlock(workCss, "(max-width: 919px)")
  assert.match(
    phone,
    /\.aside\[data-view="work"\] \.work-body,\n {2}\.aside\[data-view="work"\] \.work-detail \{\n {4}overflow: visible;\n {4}padding: var\(--space-2\) var\(--space-4\) var\(--space-4\);/,
    "every page keeps the sheet's one 16px inset instead of a second pad",
  )
})
