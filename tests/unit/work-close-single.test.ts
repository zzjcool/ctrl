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

function closeIds(): string[] {
  const line = between(workJs, "const WORK_CLOSE_IDS = ", "\n")
  const list = line.slice(line.indexOf("["), line.lastIndexOf("]") + 1).replace(/'/g, '"')
  return JSON.parse(list) as string[]
}

test("the work page binds its own two buttons and leaves the rail's pair alone", () => {
  assert.deepEqual(closeIds(), ["work-close", "work-back"], "the work column owns exactly its own two entries")
  assert.doesNotMatch(workJs, /side-close|panel-backdrop/, "work.js never names the rail's X or its scrim")
  const wiring = between(workJs, "function ensureWired", "export function workOpen")
  assert.match(wiring, /for \(const id of WORK_CLOSE_IDS\)/, "the list is the one binding loop")
  assert.match(wiring, /addEventListener\("click", \(\) => closeWork\(\)\)/, "each entry closes the work page")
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

test("on a phone the work head steps aside for the sheet's one X", () => {
  const phone = mediaBlock(workCss, "(max-width: 919px)")
  assert.match(
    phone,
    /\.aside\[data-view="work"\] \.work-head \{\n {4}display: none;\n {2}\}/,
    "the work page's own head folds away inside the sheet",
  )
  assert.doesNotMatch(phone, /work-close|work-back/, "the phone block never re-shows those two buttons")
  assert.doesNotMatch(phone, /\.side-head\s*\{[^}]*display: none/, "the sheet's own head keeps its X")
  assert.match(declarations(workCss, ".work-head"), /display: flex;/, "above 920px the work head and its buttons stay")
  const sheetHead = between(html, '<div class="side-head">', "</div>")
  assert.match(sheetHead, /id="side-close"/, "the sheet head carries the one close a phone sees")
  const workHead = between(html, '<header class="work-head">', "</header>")
  assert.match(workHead, /id="work-back"/)
  assert.match(workHead, /id="work-close"/, "both work entries live in the head the phone hides")
  assert.equal((html.match(/class="work-head"/g) ?? []).length, 1, "one head per column, so one rule covers every page")
})
