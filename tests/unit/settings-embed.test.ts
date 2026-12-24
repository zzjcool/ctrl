import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
const workCss = readFileSync(path.join(repoRoot, "src/web/public/work.css"), "utf8")
const workJs = readFileSync(path.join(repoRoot, "src/web/public/work.js"), "utf8")
const appJs = readFileSync(path.join(repoRoot, "src/web/public/app.js"), "utf8")
const settingsJs = readFileSync(path.join(repoRoot, "src/web/public/settings.js"), "utf8")
const lazyJs = readFileSync(path.join(repoRoot, "src/web/public/lazy-views.js"), "utf8")

function declarationsOf(source: string, selector: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1].split(",").map((part) => part.trim())
    if (!selectors.includes(selector)) continue
    for (const chunk of match[2].split(";")) {
      const colon = chunk.indexOf(":")
      if (colon <= 0) continue
      found.set(chunk.slice(0, colon).trim(), chunk.slice(colon + 1).trim())
    }
  }
  return found
}

function between(source: string, start: string, end: string): string {
  const from = source.indexOf(start)
  assert.notEqual(from, -1, `${start} is missing`)
  const to = source.indexOf(end, from + start.length)
  assert.notEqual(to, -1, `${end} is missing after ${start}`)
  return source.slice(from, to)
}

function mediaBody(source: string, query: string): string {
  const start = source.indexOf(`@media ${query} {`)
  assert.notEqual(start, -1, `@media ${query} is missing`)
  const open = source.indexOf("{", start)
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1
    else if (source[index] === "}") {
      depth -= 1
      if (depth === 0) return source.slice(open + 1, index)
    }
  }
  assert.fail(`@media ${query} never closes`)
}

function withoutMedia(source: string): string {
  let out = ""
  let index = 0
  while (index < source.length) {
    const at = source.indexOf("@media", index)
    if (at < 0) {
      out += source.slice(index)
      break
    }
    out += source.slice(index, at)
    let depth = 0
    let cursor = source.indexOf("{", at)
    while (cursor < source.length) {
      if (source[cursor] === "{") depth += 1
      else if (source[cursor] === "}") {
        depth -= 1
        if (depth === 0) {
          cursor += 1
          break
        }
      }
      cursor += 1
    }
    index = cursor
  }
  return out
}

function declarationsIn(source: string, selector: string, extra?: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1].split(",").map((part) => part.trim())
    if (!selectors.includes(selector)) continue
    if (extra !== undefined && !match[0].includes(extra)) continue
    for (const chunk of match[2].split(";")) {
      const colon = chunk.indexOf(":")
      if (colon <= 0) continue
      found.set(chunk.slice(0, colon).trim(), chunk.slice(colon + 1).trim())
    }
  }
  return found
}

const PHONE_BLOCK = mediaBody(styles, "(max-width: 900px)")
const NARROW_BLOCK = mediaBody(styles, "(max-width: 620px)")
const DESKTOP_WORK = withoutMedia(workCss)
const PHONE_WORK = mediaBody(workCss, "(max-width: 900px)")

test("the settings rows are one node, and that node is the sixth page of the work column", () => {
  assert.equal((html.match(/id="settings-panel"/g) ?? []).length, 1, "index.html may hold exactly one settings panel")
  const pageStart = html.indexOf('<section class="work-page" data-work-page="settings"')
  const panelStart = html.indexOf('<section class="settings-panel"')
  const pageEnd = html.indexOf("</aside>", pageStart)
  assert.ok(pageStart > 0, "the settings page is missing from the work column")
  assert.ok(panelStart > pageStart && panelStart < pageEnd, "the panel ships inside the settings work page")
  const page = html.slice(pageStart, pageEnd)
  assert.match(page, /class="work-body"/, "the page carries the work column's own body")
  assert.match(page, /id="settings-tools"/, "the advanced switch moves with the rows")
  assert.match(page, /id="settings-error"/, "the error line moves with the rows")
  assert.match(page, /id="settings-clamped"/, "the clamp hint moves with the rows")
  assert.match(page, /id="settings-body"/, "the rows move with the panel")
  const pages = html.match(/data-work-page="[a-z]+"/g) ?? []
  assert.equal(pages[pages.length - 1], 'data-work-page="settings"', "设置 is the last page of the column")
  assert.equal(html.includes("settings-drawer"), false, "the floating shell left with the page it used to hold")
  assert.equal(html.includes("settings-close"), false, "a page is closed by the column's own X, not by a second one")
  assert.equal(html.includes("settings-back"), false, "a page in the column needs no 返回 row: the rail is still beside it")
  assert.equal(html.includes("settings-box"), false, "the drawer's box class has no user left")
  const scrollStart = html.indexOf('<div class="aside-scroll">')
  const scrollEnd = html.indexOf("</aside>", scrollStart)
  assert.ok(scrollStart >= 0 && scrollEnd > scrollStart, "the rail is one scroll area of six groups")
  assert.equal(html.slice(scrollStart, scrollEnd).includes("settings-panel"), false, "the rail may not carry a second copy of the rows")
  assert.equal(html.includes("settings-rail"), false, "the settings page carries no block rail")
  assert.equal(html.includes("data-settings-block="), false, "no block tab survives the rail's removal")
  const search = between(page, '<div class="settings-search"', "</div>")
  assert.match(search, /id="settings-search"/, "the search field stands at the head of the settings page")
  assert.match(search, /type="search"/, "it is a search input")
  assert.match(search, /placeholder="搜索设置项…"/, "its placeholder says what it searches")
  assert.match(search, /aria-label="搜索设置项"/, "a screen reader names the field too")
  assert.match(search, /id="settings-search-clear"/, "clearing has its own control")
  assert.ok(page.indexOf('class="settings-search"') < page.indexOf('id="settings-body"'), "the search sits above the rows")
  const emptyStart = page.indexOf('id="settings-search-empty"')
  const empty = page.slice(page.lastIndexOf("<", emptyStart), page.indexOf("</div>", emptyStart))
  assert.match(empty, /role="status"/, "the empty state speaks as a status")
  assert.match(empty, /\shidden(?:\s|>)/, "the empty state ships hidden until a search misses")
  assert.match(empty, /没有匹配的设置项/, "the empty state names the miss")
  assert.match(empty, /id="settings-search-reset"/, "the empty state offers clearing the search")
})

test("the settings row opens the page the column already holds", () => {
  assert.equal(html.includes('id="settings-toggle"'), false, "the rail holds one settings entry, the navigation row")
  assert.equal((html.match(/data-work-open="settings"/g) ?? []).length, 1, "one settings entry, never two")
  const at = html.indexOf('data-work-open="settings"')
  const start = html.lastIndexOf("<button", at)
  const entry = html.slice(start, html.indexOf("</button>", at))
  assert.match(entry, /class="side-title side-entry"/, "设置 stays the navigation row it names")
  assert.doesNotMatch(entry, /aria-controls|aria-expanded/, "the row opens a page; it does not disclose a layer")

  const bind = between(appJs, "function wireWorkEntries()", "\n}\n")
  assert.match(bind, /name === "settings"/, "the navigation row is the one that asks for the page")
  assert.match(bind, /openSettingsPage\(\)/, "the settings row calls the settings page")
  const open = between(appJs, "function openSettingsPage(", "\n}")
  assert.match(open, /openWork\("settings", \{ root: true \}\)/, "the page opens through the column that every other page uses and resets the back stack")
  const pageOpen = between(settingsJs, "function settingsPageOpen(", "\nasync function loadSettings(")
  assert.match(pageOpen, /settingsSearchBind\(\)/, "an open page wires the search box")
  assert.match(pageOpen, /settingsSearchReset\(\)/, "and arrives with an empty query")
  assert.match(pageOpen, /renderSettings\(\)/, "an open page paints its rows")
  assert.match(pageOpen, /void loadSettings\(\)/, "and asks the API for the values it paints")
  assert.match(workJs, /"settings"\]/, "the page set owns the name openWork has to accept")
})

test("no drawer of its own survives in app.js or settings.js", () => {
  for (const source of [appJs, settingsJs]) {
    assert.doesNotMatch(source, /openSettingsDrawer|closeSettingsDrawer|toggleSettingsDrawer/, "the drawer's open, close and toggle are gone")
    assert.doesNotMatch(source, /settingsMount|settingsBreakpoint|settingsViewMark|settingsInline|watchSettingsMount|wireSettings/, "nothing mounts, moves or re-arms the panel any more")
    assert.doesNotMatch(source, /state\.settingsOpen/, "设置 is a page in the column, so it owns no layer state")
  }
  assert.equal(settingsJs.includes("NARROW_BREAKPOINT_PX"), false, "settings.js no longer reads a breakpoint of its own")
  assert.match(
    settingsJs,
    /export \{\n  onSettingsApplied,\n  settingsAdvancedStored,\n  settingsFoldsLoad,\n  renderSettings,\n  loadSettings,\n  settingsPageOpen,\n\}/,
    "the module exports the rows and the loader, and nothing for a rail",
  )
  assert.doesNotMatch(settingsJs, /settingsRail/, "the rail's own moves left with the rail")
  assert.doesNotMatch(appJs, /settingsDrawer/, "Escape has no settings layer to unwrap")
})

test("the page body is the one scroll container", () => {
  const page = declarationsIn(workCss, '.work-page[data-work-page="settings"] .work-body')
  assert.equal(page.get("padding"), "0", "the rows bring their own inset, so the body adds none")
  const body = declarationsIn(workCss, '.work-page[data-work-page="settings"] .settings-body')
  assert.equal(body.get("overflow"), "visible", "the rows never scroll on their own inside a page")
  assert.equal(body.get("max-height"), "none", "there is no inner height cap to scroll")
  assert.equal(
    body.get("flex"),
    "0 0 auto",
    "the rows take their content height, so the about block below them is pushed down instead of being painted over by rows spilling out of a shrunk box",
  )
  const tools = declarationsIn(workCss, '.work-page[data-work-page="settings"] .settings-tools')
  assert.match(tools.get("padding") ?? "", /^var\(--space-3\) var\(--space-4\) 0$/, "the tool row takes the column's inset, on the 4px grid")
  const panel = declarationsIn(withoutMedia(styles), ".settings-panel")
  assert.equal(panel.get("display"), "flex", "the panel is still the column that holds the tools and rows")
  assert.equal(panel.get("flex-direction"), "column")
  assert.equal(withoutMedia(styles).includes('[data-view="settings"]'), false, "the rail has no settings view to take over")
  assert.equal(workCss.includes('[data-view="settings"]'), false, "and neither has the work column")
})

test("a phone row gives the label, control and notes the full width, with the boxed control restored", () => {
  const row = declarationsIn(PHONE_BLOCK, ".settings-body .setting-row", "grid-template-columns")
  assert.equal(row.get("grid-template-columns"), "minmax(0, 1fr)", "one track: every row spends its whole width instead of the left half")
  assert.equal(row.get("align-items"), "center")
  assert.equal(declarationsIn(PHONE_BLOCK, ".settings-body .setting-bar", "grid-column").get("grid-column"), "1 / -1", "the 44px band stacks under the control at full width")
  assert.equal(declarationsIn(PHONE_BLOCK, ".settings-body .setting-main", "grid-column").get("grid-column"), "1 / -1", "the label and its control span the row, so the right half is not left empty")
  const select = declarationsIn(PHONE_BLOCK, ".settings-body .setting-select")
  assert.equal(select.get("border"), undefined, "the select keeps the border its base input rule draws")
  assert.equal(select.get("background"), undefined, "and keeps the field fill instead of floating as bare text")
  assert.equal(declarationsIn(PHONE_BLOCK, ".settings-body .setting-input").size, 0, "the input is not stripped of its frame on a phone")
  const notes = declarationsIn(PHONE_BLOCK, ".settings-body .setting-notes-wrap")
  assert.equal(notes.size, 0, "the phone block places no notes: the note is a layer over the row, not a grid item")
  const layer = declarationsIn(withoutMedia(styles), ".setting-notes-wrap")
  assert.equal(layer.get("position"), "absolute", "the note hangs over its own row at every width")
  assert.equal(layer.get("top"), "100%", "it opens under the row instead of inside it")
  const band = declarationsIn(PHONE_BLOCK, ".settings-body .setting-bar", "min-height")
  assert.equal(band.get("min-height"), "44px", "the band is still the press target")
  assert.match(PHONE_BLOCK, /\.btn-setting-save,[\s\S]*?\.settings-group-fold \{/, "a tablet held upright is a touch screen too, so the 900px block still lays the actions out")
  const actionRule = /\.btn-setting-save,[\s\S]*?\.settings-group-fold \{([^}]*)\}/.exec(PHONE_BLOCK)?.[1] ?? ""
  assert.doesNotMatch(actionRule, /min-height/, "the 900px block must not draw the actions taller: a 44px box would equal the band it sits in and stop being the quieter of the two")
  assert.doesNotMatch(PHONE_BLOCK, /\.btn-setting-save::after[\s\S]*?inset:/, "the 900px block must not shrink the reach band the base draws, so a 24px box keeps offering a 48px target")
  assert.doesNotMatch(NARROW_BLOCK, /\.btn-setting-save,/, "the actions are laid out once, by the 900px block, not patched again on a phone")
  assert.doesNotMatch(NARROW_BLOCK, /\.settings-group-fold \{\s*min-height/, "收起 owes one floor, and it is the 900 one")
  const advanced = declarationsIn(PHONE_BLOCK, ".aside-scroll .settings-advanced")
  assert.equal(advanced.get("width"), "100%", "in the rail the count line is the view's tool row, not a card beside it")
  assert.equal(advanced.get("min-height"), "44px")
  assert.equal(advanced.get("border"), "0", "no outline, so it cannot read as a card in a card")
  assert.equal(advanced.get("text-align"), "left")
})

test("the stylesheet still carries four max-width blocks and four !important", () => {
  assert.equal((styles.match(/@media \(max-width: 900px\) \{/g) ?? []).length, 1)
  assert.equal((styles.match(/@media \(max-width: 620px\) \{/g) ?? []).length, 3)
  assert.equal((styles.match(/!important/g) ?? []).length, 4)
})

test("the settings page no longer carries the rail above or below 900px", () => {
  assert.equal(workCss.includes(".settings-rail"), false, "the rail's CSS left with its DOM")
  assert.equal(PHONE_WORK.includes(".settings-rail"), false, "the phone bottom bar is gone from the 900px block")
  assert.equal(html.includes("settings-rail"), false, "no rail node stays in the settings page")
  assert.equal(settingsJs.includes("settingsRail"), false, "no rail move stays in settings.js")
  assert.equal(workJs.includes("settingsRail"), false, "the work column no longer wires a rail")
  const page = declarationsIn(PHONE_WORK, '.work-page[data-work-page="settings"]')
  assert.equal(page.get("flex-direction"), "column", "the rows fill the page column alone")
  assert.equal(page.get("flex"), "1 0 auto", "short rows still fill the sheet")
  const content = declarationsOf(DESKTOP_WORK, ".settings-content")
  assert.equal(content.get("flex"), "1 1 auto", "the rows take the full page width the rail used to share")
  assert.equal(content.get("min-width"), "0", "a long row is squeezed, never the track")
  const sheet = declarationsIn(PHONE_WORK, '.aside.sheet:has(.work-page[data-work-page="settings"]:not([hidden]))')
  assert.equal(sheet.get("padding-bottom"), undefined, "the sheet keeps its own safe-area band now that no bar spends it")
})

test("the settings search sits above the rows on the page grid", () => {
  const search = declarationsOf(DESKTOP_WORK, ".settings-search")
  assert.equal(search.get("flex"), "0 0 auto", "the search band keeps its own height")
  assert.equal(search.get("min-width"), "0", "it shrinks inside the work column instead of overflowing")
  assert.equal(search.get("padding"), "var(--space-3) var(--space-4) 0", "it lands on the page inset")
  const input = declarationsOf(DESKTOP_WORK, ".settings-search-input")
  assert.equal(input.get("min-width"), "0", "the field shrinks with the column")
  assert.equal(input.get("font-size"), "var(--text-body)", "it uses the body text token")
  assert.equal(input.get("border-radius"), "var(--radius-xs)", "it shares the control radius")
  assert.equal(declarationsIn(PHONE_WORK, ".settings-search-input").get("min-height"), "44px", "the field is a touch target on a phone")
  assert.equal(declarationsIn(PHONE_WORK, ".settings-search-clear").get("min-height"), "44px", "and so is 清空")
  const empty = declarationsOf(DESKTOP_WORK, ".settings-search-empty")
  assert.equal(empty.get("padding"), "var(--space-2) var(--space-4) var(--space-4)", "the empty line lands on the page edge")
})

test("the column opens the settings page directly, with the search box bound once", () => {
  assert.match(lazyJs, /import\("\.\/settings\.js"\)/, "the settings page loads on demand through the lazy view")
  const open = between(workJs, "export function openWork(", "\nexport function closeWork(")
  assert.match(open, /if \(name === "settings"\)/, "only the settings page opens itself")
  assert.match(open, /settingsPageOpen\(\)/, "a route straight to #/settings paints the skeleton and asks for the values too")
  assert.doesNotMatch(open, /settingsRail/, "no rail is armed on arrival")
  const bind = settingsJs.slice(settingsJs.indexOf("function settingsSearchBind("), settingsJs.indexOf("export {"))
  assert.match(bind, /input\.addEventListener\("input"/, "typing filters live")
  assert.match(bind, /clear\.addEventListener\("click", settingsSearchClear\)/, "清空 restores the page")
  assert.match(settingsJs, /section\.dataset\.empty = searching && hits === 0 \? "1" : "0"/, "a block with no match marks itself empty")
})
