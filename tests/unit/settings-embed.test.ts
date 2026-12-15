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
  assert.equal((html.match(/data-settings-block="/g) ?? []).length, 6, "the settings rail carries one tab per block")
  for (const block of ["model", "memory", "jobs", "automation", "appearance", "other"]) {
    assert.match(page, new RegExp(`data-settings-block="${block}"`), `${block} has no tab on the settings rail`)
  }
  const tabs = page.slice(page.indexOf('class="settings-rail"'), page.indexOf('class="settings-content"'))
  assert.equal((tabs.match(/<button/g) ?? []).length, 7, "six tabs and one expander, and nothing else presses")
  assert.match(page, /settings-rail-expand"[^>]*aria-expanded="false"/, "the rail starts folded and says so")
  assert.ok(page.indexOf('class="settings-rail"') < page.indexOf('class="settings-content"'), "the tabs stand left of the rows")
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
    /export \{\n  onSettingsApplied,\n  settingsAdvancedStored,\n  settingsFoldsLoad,\n  renderSettings,\n  loadSettings,\n  settingsPageOpen,\n  settingsRailApply,\n  settingsRailBind,\n  settingsRailSelect,\n  settingsRailToggle,\n\}/,
    "the module exports the rows, the loader and the rail's own four moves",
  )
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

test("above 900px the rail is a 44px strip that opens over the rows instead of pushing them", () => {
  assert.equal(PHONE_WORK.includes(".settings-rail"), true, "the phone bar is a second block, not a rewrite of this one")
  const rail = declarationsOf(DESKTOP_WORK, ".settings-rail")
  assert.equal(rail.get("flex"), "0 0 44px", "the strip keeps its 44px no matter what the rows want")
  assert.equal(rail.get("width"), "44px")
  const tab = declarationsOf(DESKTOP_WORK, ".settings-rail-tab")
  assert.equal(tab.get("width"), "44px", "every tab is the full width of the folded strip")
  assert.equal(tab.get("min-height"), "44px", "and every tab is a 44px press target")
  assert.equal(declarationsOf(DESKTOP_WORK, ".settings-rail-list").get("width"), "44px")
  const open = declarationsOf(DESKTOP_WORK, ".settings-rail.is-open .settings-rail-list")
  assert.equal(open.get("width"), "132px", "the open layer is 132px wide")
  assert.equal(open.get("position"), undefined, "only the list is positioned; the open layer must not leave the flow twice")
  const list = declarationsOf(DESKTOP_WORK, ".settings-rail-list")
  assert.equal(list.get("position"), "absolute", "the layer floats over the rows")
  assert.equal(list.get("z-index"), "1", "folded it sits under the rows it covers, open it rises above them")
  assert.equal(open.get("z-index"), "5")
  const content = declarationsOf(DESKTOP_WORK, ".settings-content")
  assert.equal(content.get("flex"), "1 1 auto", "the rows take whatever the strip leaves, and that does not change when it opens")
  assert.equal(content.get("min-width"), "0", "a long row is squeezed, never the track")
  assert.equal(declarationsOf(DESKTOP_WORK, ".settings-rail.is-open .settings-rail-tab").get("width"), "132px")
  assert.equal(declarationsOf(DESKTOP_WORK, ".settings-rail-name").get("display"), "none", "a folded tab shows its icon only")
  assert.equal(declarationsOf(DESKTOP_WORK, ".settings-rail.is-open .settings-rail-name").get("display"), "inline")
})

test("at 900px and below the same six tabs are one bottom bar, never a folded strip", () => {
  const page = declarationsIn(PHONE_WORK, '.work-page[data-work-page="settings"]')
  assert.equal(page.get("flex-direction"), "column", "the rows and the bar stack instead of standing side by side")
  assert.equal(page.get("flex"), "1 0 auto", "short rows still fill the sheet; long ones grow the box the bar sticks inside")
  const rail = declarationsIn(PHONE_WORK, ".settings-rail")
  assert.equal(rail.get("position"), "sticky", "the bar rides the sheet's one scroll area")
  assert.equal(rail.get("bottom"), "0", "and it comes to rest on the bottom edge")
  assert.equal(rail.get("order"), "2", "it is painted after the rows it switches, though the markup comes first")
  assert.equal(rail.get("z-index"), "6", "the rows pass under it while the sheet scrolls")
  assert.equal(rail.get("flex"), "0 0 auto", "the bar keeps its own height instead of squeezing the rows")
  assert.equal(rail.get("width"), "auto", "six cells share the full width the sheet already has")
  assert.equal(rail.get("margin"), "0", "the bar is already flush: the sheet's scroll area hands its inset to the page instead of padding it")
  assert.equal(rail.get("padding-bottom"), "calc(var(--space-2) + env(safe-area-inset-bottom, 0px))", "the home indicator keeps its band")
  assert.equal(rail.get("border-top"), "1px solid var(--line-strong)", "one hairline replaces the strip's right edge")
  const list = declarationsIn(PHONE_WORK, ".settings-rail-list")
  assert.equal(list.get("position"), "static", "the bar takes its own row; it never floats over the rows")
  assert.equal(list.get("flex-direction"), "row", "the tabs run left to right, not down")
  assert.equal(list.get("width"), "auto")
  const open = declarationsIn(PHONE_WORK, ".settings-rail.is-open .settings-rail-list")
  assert.equal(open.get("width"), "auto", "a phone has no 132px layer to grow into")
  assert.equal(open.get("box-shadow"), "none", "and no lifted edge to grow it with")
  const tab = declarationsIn(PHONE_WORK, ".settings-rail-tab")
  assert.equal(tab.get("flex"), "1 1 0", "every cell is one sixth of the bar")
  assert.equal(tab.get("flex-direction"), "column", "icon over name")
  assert.equal(tab.get("min-width"), "44px", "each cell is a real touch target")
  assert.equal(tab.get("min-height"), "56px", "and taller than the floor, because the name can take two lines")
  assert.equal(declarationsIn(PHONE_WORK, ".settings-rail.is-open .settings-rail-tab").get("width"), "auto")
  assert.equal(declarationsIn(PHONE_WORK, ".settings-rail-expand").get("display"), "none", "the expander leaves: all six blocks show at once")
  const name = declarationsIn(PHONE_WORK, ".settings-rail-name")
  assert.equal(name.get("display"), "flex", "a folded tab shows its icon only; a bottom bar names every block")
  assert.equal(name.get("font-size"), "var(--text-micro)")
  assert.equal(name.get("white-space"), "nowrap", "a five-character block name stays on one line instead of splitting into two rows")
  assert.equal(name.get("width"), undefined, "the label takes the cell's own width rather than a 3.6em column that forced a wrap")
  const sheet = declarationsIn(PHONE_WORK, '.aside.sheet:has(.work-page[data-work-page="settings"]:not([hidden]))')
  assert.equal(sheet.get("padding-bottom"), "0", "the sheet hands its bottom band to the bar, so the inset is counted once")
})

test("Escape folds the rail first, and only a folded rail lets the page close", () => {
  const key = settingsJs.slice(settingsJs.indexOf("function settingsRailKey("), settingsJs.indexOf("function settingsRailBind("))
  assert.match(key, /if \(!event \|\| !settingsRailOpen\) return/, "a folded rail leaves Escape alone")
  assert.match(key, /event\.key === "Escape"/)
  assert.match(key, /event\.stopPropagation\(\)/, "an open rail swallows the key so the page stays up")
  assert.ok(key.indexOf("stopPropagation") < key.indexOf("settingsRailToggle(false)"), "it stops the event before it folds itself")
  assert.doesNotMatch(key, /closeWork|setTimeout|requestAnimationFrame/, "the rail never closes the page on its own")
  assert.match(settingsJs, /els\.settingsRail\.addEventListener\("keydown", settingsRailKey\)/, "the rail is the surface that hears the key")
  assert.match(settingsJs, /document\.addEventListener\("pointerdown", settingsRailOutside\)/, "a press outside the open layer folds it")
  assert.doesNotMatch(settingsJs, /mouseenter|mouseover/, "the layer opens on a press, not on a passing cursor")
  const none = mediaBody(workCss, "(hover: none)")
  assert.doesNotMatch(none, /display: inline|width: 132px|is-open/, "a touch screen never grows the layer from a hover")
  assert.match(none, /\.settings-rail-tab:hover \{/, "it only neutralises the hover tone it cannot use")
})

test("a phone never opens the layer, so Escape has only the page left to close", () => {
  assert.match(settingsJs, /function settingsRailPhone\(\) \{/, "the rail owns one phone test")
  assert.match(settingsJs, /window\.matchMedia\("\(max-width: 900px\)"\)\.matches/, "and it is the same 900px break the sheet uses")
  assert.match(
    settingsJs,
    /settingsRailOpen = settingsRailPhone\(\) \? false : open === undefined \? !settingsRailOpen : open === true/,
    "every move the expander makes lands folded on a phone",
  )
  const bind = settingsJs.slice(settingsJs.indexOf("function settingsRailBind("), settingsJs.indexOf("export {"))
  assert.match(bind, /els\.settingsRailExpand\.addEventListener\("click", \(\) => settingsRailToggle\(\)\)/, "the expander is still wired above 900px")
  assert.doesNotMatch(settingsJs, /matchMedia\("\(max-width: 919px\)"\)/, "the rail does not borrow the work column's wider break")
})

test("a tab selects its block, and the empty ones stay hidden", () => {
  const apply = settingsJs.slice(settingsJs.indexOf("function settingsRailApply("), settingsJs.indexOf("function settingsRailBlockOf("))
  assert.match(apply, /section\.dataset\.block === settingsRailBlock/, "a tab picks the section whose block it names")
  assert.match(apply, /section\.hidden = !picked \|\| section\.dataset\.empty === "1"/, "an empty block never shows even when its tab is picked")
  assert.match(settingsJs, /section\.dataset\.empty = allowed === 0 \? "1" : "0"/, "the tier gate records emptiness for the rail to read")
  const select = settingsJs.slice(settingsJs.indexOf("function settingsRailSelect("), settingsJs.indexOf("function settingsRailToggle("))
  assert.match(select, /settingsRailBlock = next === settingsRailBlock \? "" : next/, "pressing the picked tab again shows every block")
  assert.match(
    settingsJs,
    /rail\.classList\.toggle\("is-open", settingsRailOpen && !settingsRailPhone\(\)\)/,
    "the open state is one class on the strip, and a phone never wears it",
  )
  assert.match(settingsJs, /expand\.setAttribute\("aria-expanded", settingsRailOpen \? "true" : "false"\)/, "the expander reports the layer it owns")
})

test("the column wires the rail when the settings page opens", () => {
  assert.match(workJs, /import \{ settingsPageOpen, settingsRailBind, settingsRailSelect, settingsRailToggle \} from "\.\/settings\.js"/, "the column reaches the rail's own moves")
  const open = between(workJs, "export function openWork(", "\nexport function closeWork(")
  assert.match(open, /if \(name === "settings"\)/, "only the settings page arms the rail")
  assert.match(open, /settingsRailBind\(\)/, "the tabs and the expander answer a press once, when the page first opens")
  assert.match(open, /settingsRailSelect\(""\)/, "a page that opens shows every block, like the rows it just painted")
  assert.match(open, /settingsRailToggle\(false\)/, "and arrives folded at 44px instead of covering the rows on arrival")
  assert.match(open, /settingsPageOpen\(\)/, "a route straight to #/settings paints the skeleton and asks for the values too")
})
