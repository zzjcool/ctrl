import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { ESCAPE_ORDER } from "../../src/web/public/layout.js"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

function read(file: string): string {
  return readFileSync(path.join(repoRoot, file), "utf8")
}

const styles = read("src/web/public/styles.css")
const workCss = read("src/web/public/work.css")
const html = read("src/web/public/index.html")
const workJs = read("src/web/public/work.js")
const appJs = read("src/web/public/app.js")
const previewJs = read("src/web/public/preview.js")

const APP_BUDGET = 2874

function between(source: string, start: string, end: string): string {
  const from = source.indexOf(start)
  assert.notEqual(from, -1, `${start} is missing`)
  const to = source.indexOf(end, from + start.length)
  assert.notEqual(to, -1, `${end} is missing after ${start}`)
  return source.slice(from, to)
}

function rule(css: string, selector: string): string {
  const at = css.indexOf(`${selector} {`)
  assert.notEqual(at, -1, `${selector} has no rule`)
  const open = css.indexOf("{", at)
  const close = css.indexOf("}", open)
  return css.slice(open + 1, close)
}

function media(query: string): string {
  const start = workCss.indexOf(`@media ${query} {`)
  assert.notEqual(start, -1, `@media ${query} is missing`)
  const open = workCss.indexOf("{", start)
  let depth = 0
  for (let index = open; index < workCss.length; index += 1) {
    if (workCss[index] === "{") depth += 1
    else if (workCss[index] === "}") {
      depth -= 1
      if (depth === 0) return workCss.slice(open + 1, index)
    }
  }
  assert.fail(`@media ${query} never closes`)
}

function lineCount(source: string): number {
  if (source.length === 0) return 0
  const breaks = source.split("\n").length
  return source.endsWith("\n") ? breaks - 1 : breaks
}

function rowOf(source: string, name: string): string {
  const marker = `data-work-open="${name}"`
  const at = source.indexOf(marker)
  assert.notEqual(at, -1, `the ${name} row is missing`)
  const start = source.lastIndexOf("<button", at)
  const end = source.indexOf("</button>", at)
  assert.ok(start >= 0 && end > at, `the ${name} row never closes`)
  return source.slice(start, end)
}

test("the page grid has a work track between the rail and the conversation", () => {
  const root = between(styles, ":root {", "}")
  assert.match(root, /--work: 0px;/, "the work column starts closed")
  const page = rule(styles, ".page")
  assert.match(
    page,
    /grid-template-columns: var\(--rail\) var\(--work\) minmax\(0, 1fr\);/,
    "the rail, then the work column, then whatever the conversation has left",
  )
  assert.match(rule(workCss, ".page.has-work"), /--work: 440px;/, "an open work column is one 440px track")
  assert.match(rule(styles, ".stage"), /grid-column: 3;/, "the stage moved one track right, so the preview stays inside it")
})

test("the work column is clipped at zero width and keeps its own scroll", () => {
  const work = rule(workCss, ".work")
  assert.match(work, /grid-column: 2;/)
  assert.match(work, /grid-row: 1 \/ -1;/)
  assert.match(work, /overflow: hidden;/, "a closed column must not leak content into the conversation")
  assert.match(work, /border-right: 1px solid var\(--line\);/, "one hairline separates the work column from the conversation")
  assert.match(rule(workCss, ".work[hidden]"), /display: none;/, "a closed column is not a grid item at all")
  assert.match(rule(workCss, ".work-body"), /overflow-y: auto;/, "the page body scrolls inside the column, not the page")
})

test("the work column and the preview coexist as docked columns on desktop", () => {
  assert.equal(workCss.includes("@media (max-width: 1719px)"), false, "the old exclusive column break is gone")
  const wide = media("(min-width: 1024px)")
  assert.match(
    wide,
    /\.page\.has-work\.has-preview \{\n {4}grid-template-columns: var\(--rail-icon\) clamp\(240px, calc\(100vw - var\(--rail-icon\) - var\(--pane, 400px\) - 480px\), var\(--work\)\) minmax\(0, 1fr\);\n {2}\}/,
    "the rail, a clamped work track and the stage share the wide desktop",
  )
  assert.match(
    wide,
    /\.page\.has-work\.has-preview \.work-inner \{\n {4}width: auto;\n {4}min-width: 0;\n {2}\}/,
    "the work column fills its clamped track instead of holding the closed 440px width",
  )
  assert.equal(wide.includes(".page.has-work.has-preview .work {"), false, "the preview keeps the work column's separator hairline")
  assert.equal(wide.includes(".page.has-work.has-preview .stage {"), false, "the stage keeps its chat plus preview two-column layout")
  assert.equal(wide.includes(".page.has-work.has-preview .stage > :not(.preview-panel)"), false, "the chat column is never hidden behind the preview")
  assert.equal(wide.includes(".page.has-work.has-preview .preview-panel {"), false, "the preview stays in the stage's second column rather than moving to column 1")
  assert.equal(/\.page\.has-work\.has-preview \.work \{[^}]*display: none/.test(workCss), false, "the work column never disappears behind a preview")
  const narrowDesktop = media("(min-width: 920px) and (max-width: 1023px)")
  assert.match(
    narrowDesktop,
    /\.page\.has-work\.has-preview \{\n {4}grid-template-columns: var\(--rail-icon\) var\(--work\) minmax\(0, 1fr\);\n {2}\}/,
    "below 1024 the work column keeps its own track while the preview overlays the preview area",
  )
  assert.match(
    narrowDesktop,
    /\.page\.has-work\.has-preview \.preview-panel \{\n {4}position: fixed;\n {4}top: 0;\n {4}right: 0;\n {4}bottom: 0;\n {4}left: 0;\n {4}width: 100%;\n {4}z-index: 30;\n {4}border-left: 0;\n {2}\}/,
    "920-1023 shows the preview full width instead of squeezing the middle column",
  )
  const narrow = media("(max-width: 919px)")
  assert.match(narrow, /\.page\.has-work \{\n {4}--work: 0px;\n {2}\}/, "there is no work track on a phone")
  assert.match(narrow, /\.work \{\n {4}display: none;\n {2}\}/, "a phone draws the sheet, not the column")
  assert.match(narrow, /\.aside\[data-view="work"\] \.aside-scroll > \.side-block\s*\{/, "the sheet switches views instead of stacking a second one")
  assert.equal(narrow.includes('.aside[data-view="work"] .aside-foot'), false, "the sheet hides the six groups and has no footer left to hide")
  assert.match(narrow, /\.aside\[data-view="work"\] \.work \{\n {4}display: flex;/, "the work column is the view the sheet shows")
  assert.match(
    narrow,
    /\.aside\[data-view="work"\] \.work \{\n {4}display: flex;[\s\S]*?overflow: visible;/,
    "a page taller than the sheet scrolls in the rail's own box instead of being clipped at the column's edge",
  )
  assert.match(
    narrow,
    /\.aside\[data-view="work"\] \.work \{\n {4}display: flex;[\s\S]*?background: transparent;/,
    "the column fills the sheet, so the sheet's own surface is the one that shows through it",
  )
})

test("the work column sits between the rail and the stage, and the focus page lives in it", () => {
  const asideEnd = html.indexOf("</aside>")
  const workAt = html.indexOf('<aside class="work" id="work"')
  const stageAt = html.indexOf('<div class="stage">')
  assert.ok(asideEnd > 0 && workAt > asideEnd, "the work column follows the rail")
  assert.ok(stageAt > workAt, "the conversation column follows the work column")
  const work = html.slice(workAt, stageAt)
  assert.match(work, /aria-label="界面"/)
  assert.match(work, /hidden>/, "the column starts closed")
  const pageAt = work.indexOf('<section class="work-page" id="work-focus"')
  const formAt = work.indexOf('id="focus-add"')
  const listAt = work.indexOf('id="focus-list"')
  const emptyAt = work.indexOf('id="focus-empty"')
  assert.ok(pageAt > 0 && formAt > pageAt, "the focus page owns the field")
  assert.ok(listAt > formAt && emptyAt > listAt, "the field, then the list, then the empty state")
  const head = between(work, '<header class="work-head">', "</header>")
  assert.match(head, /id="work-back"[^>]*aria-label="返回"/)
  assert.doesNotMatch(head, /返回菜单|title=/)
  assert.match(head, /<span class="work-name" id="work-name">Focus<\/span>/)
  assert.equal(head.includes("work-close"), false, "the work header carries no second close button")
})

test("the rail is one level: four navigation rows over one column of five pages", () => {
  const scroll = between(html, '<div class="aside-scroll">', "</aside>")
  for (const caption of ["编排", "记忆"]) {
    assert.match(scroll, new RegExp(`<p class="nav-group">${caption}</p>`), `the ${caption} group has no caption`)
  }
  const rows = scroll.match(/data-work-open="/g) ?? []
  assert.equal(rows.length, 8, "eight modules are eight navigation rows")
  const modules: Array<[string, string]> = [
    ["focus", "clock"],
    ["roles", "roles"],
    ["machines", "machine"],
    ["capabilities", "capabilities"],
    ["triggers", "clock"],
    ["memory", "book"],
    ["observe", "pulse"],
    ["settings", "settings"],
  ]
  for (const [name, icon] of modules) {
    const row = rowOf(scroll, name)
    assert.match(row, new RegExp(`<span class="icon" data-icon="${icon}" aria-hidden="true"></span>\\s*<span class="side-name">`), `${name} has no leading icon`)
    assert.equal(row.includes("side-count"), false, `${name} carries no active-focus counter`)
    assert.equal(row.includes("title="), false, `${name} carries no native title`)
    assert.equal(row.includes("chevron"), false, `${name} must not carry a disclosure mark`)
  }
  const focus = rowOf(scroll, "focus")
  assert.match(focus, /aria-current="false"/, "the row declares itself not current until its page opens")
  assert.equal(focus.includes("worker-count"), false, "the focus row carries no worker badge")
  assert.equal(focus.includes("side-workers"), false)
  assert.equal(scroll.includes('data-work-open="agent"'), false, "the agent page left the rail")
  assert.equal(scroll.includes('data-work-open="inbox"'), false, "收件箱 is no longer a rail row: its questions live on the focus panel")
  for (const name of ["focus", "job", "memory", "observe", "roles", "machines", "capabilities", "triggers", "settings"]) {
    assert.match(html, new RegExp(`data-work-page="${name}"`), `${name} has no page in the work column`)
  }
  assert.equal(html.includes('data-work-page="worker"'), false, "the worker page left with its rail row")
  assert.equal(html.includes('data-work-page="inbox"'), false, "the inbox page left with its rail row")
  for (const id of ["focus-unread-pill", "focus-dot"]) {
    assert.equal((html.match(new RegExp(`id="${id}"`, "g")) ?? []).length, 1, `${id} moved, was renamed or was duplicated`)
  }
  assert.equal(html.includes('id="focus-count"'), false, "the rail dropped the third focus counter")
  assert.equal(html.includes("memory-btn-count"), false, "the memory row carries no informational badge")
  assert.equal(html.includes('id="worker-count"'), false, "the rail dropped its duplicate worker badge")
  assert.equal(html.includes('id="inbox-count"'), false, "the inbox counter left with its row")
})

test("work.js exports the page set, keeps a desktop preview open, and marks the open page", () => {
  assert.match(workJs, /export const WORK_NAMES = \["focus", "job", "memory", "observe", "roles", "machines", "capabilities", "triggers", "settings"\]/)
  assert.match(workJs, /settings: "设置"/, "the fifth page needs a title for the work head")
  assert.match(workJs, /roles: "角色"/, "the roles page needs a title for the work head")
  assert.match(workJs, /capabilities: "能力"/, "the capabilities page needs a title for the work head")
  assert.match(workJs, /export function openWork\(/)
  assert.match(workJs, /export function closeWork\(/)
  assert.match(workJs, /export function workOpen\(/)
  assert.equal(workJs.includes("1719"), false, "the column no longer closes a preview at 1720px")
  assert.match(workJs, /\(max-width: 919px\)/, "the phone view shares the 920px break")
  const open = between(workJs, "export function openWork", "export function closeWork")
  const closes = open.indexOf("closePreview()")
  const split = open.indexOf("page.classList.add(PAGE_HAS_WORK)")
  assert.ok(closes > 0, "the phone still closes an open preview before showing the work view")
  assert.ok(open.indexOf("closePreviewNow()") > closes, "the phone view does not wait out the preview's slide before showing")
  assert.match(open, /if \(media\(PHONE_QUERY\) && [\s\S]*?\) \{\n {4}closePreview\(\)\n {4}closePreviewNow\(\)\n {2}\}/, "only the phone closes a preview on work open")
  assert.ok(split > closes, "the work track still opens after the phone cleanup")
  assert.match(open, /showPage\(name\)/, "the column shows the page the row named")
  assert.match(open, /work\.hidden = false/, "the column is hidden, not merely narrow, while it is closed")
  assert.match(open, /void refreshFocus\(\)/, "the focus page reads the same state the rail reads")
  assert.match(open, /if \(name === "observe"\) startObserve\(\)/, "the observe page starts its own slow poll")
  const close = workJs.slice(workJs.indexOf("export function closeWork"))
  assert.match(close, /work\.hidden = true/)
  assert.match(close, /classList\.remove\(PAGE_HAS_WORK\)/)
  assert.match(workJs, /row\.setAttribute\("aria-current", row\.dataset\.workOpen === name \? "page" : "false"\)/)
  assert.match(workJs, /node\.dataset\.workPage !== name/, "the page that is not named is hidden")
  assert.match(workJs, /delete aside\.dataset\.view/, "closing the view puts the rail menu back")
})

test("the preview puts has-preview on the page too, so the 1719px rule can see both columns", () => {
  assert.match(previewJs, /function previewPage\(doc\)/)
  assert.match(previewJs, /if \(page\) page\.classList\.add\(PREVIEW_SPLIT_CLASS\)/)
  assert.match(previewJs, /if \(page\) page\.classList\.remove\(PREVIEW_SPLIT_CLASS\)/)
})

test("app.js wires every rail row to the column, hands Escape the work layer first, and stays inside its budget", () => {
  assert.match(appJs, /import \{[^}]*openWork[^}]*\} from "\.\/work\.js"/)
  assert.match(appJs, /document\.querySelectorAll\("\[data-work-open\]"\)/, "every rail row is a navigation entry")
  assert.match(appJs, /const name = String\(row\.dataset\.workOpen/, "a click on a row reads the page it names")
  assert.match(appJs, /openWork\(name, \{ root: true \}\)/, "a click on a row opens the page it names and resets the back stack")
  assert.doesNotMatch(appJs, /side-menu-trigger|wireSideMenus|data-menu-panel/, "the disclosure binding left with the chevron")
  assert.match(appJs, /work: workOpen\(\),/)
  assert.match(appJs, /if \(layer === "work"\) return closeWork\(\)/)
  assert.deepEqual(ESCAPE_ORDER, ["detail", "work", "panel"])
  assert.match(appJs, /detail: detailOpen\(\),/)
  const lines = lineCount(appJs)
  assert.ok(lines <= APP_BUDGET, `app.js is ${lines} lines, budget ${APP_BUDGET}`)
})
