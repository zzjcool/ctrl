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
  const scrollEnd = html.indexOf('<div class="aside-foot">')
  assert.ok(scrollStart >= 0 && scrollEnd > scrollStart, "the rail still has one scroll area above the footer")
  assert.equal(html.slice(scrollStart, scrollEnd).includes("settings-panel"), false, "the rail may not carry a second copy of the rows")
})

test("the footer row opens the page the column already holds", () => {
  const at = html.indexOf('id="settings-toggle"')
  const start = html.lastIndexOf("<button", at)
  const entry = html.slice(start, html.indexOf("</button>", at))
  assert.match(entry, /class="side-row"/, "设置 stays a footer row, like 记忆 beside it")
  assert.match(entry, /title="设置"/, "the row keeps the tooltip that names it")
  assert.doesNotMatch(entry, /aria-controls|aria-expanded/, "the row opens a page; it does not disclose a layer")
  assert.doesNotMatch(entry, /data-work-open/, "the footer is not a sixth navigation row")

  const bind = between(appJs, 'els.settingsToggle.addEventListener("click"', "\n  })")
  assert.match(bind, /openSettingsPage\(\)/, "the footer row calls the settings page")
  const open = between(appJs, "function openSettingsPage(", "\n}")
  assert.match(open, /if \(!openWork\("settings"\)\) return/, "the page opens through the column that every other page uses")
  assert.match(open, /renderSettings\(\)/, "an open page paints its rows")
  assert.match(open, /void loadSettings\(\)/, "and asks the API for the values it paints")
  assert.match(workJs, /"settings"\]/, "the page set owns the name openWork has to accept")
})

test("no drawer of its own survives in app.js or settings.js", () => {
  for (const source of [appJs, settingsJs]) {
    assert.doesNotMatch(source, /openSettingsDrawer|closeSettingsDrawer|toggleSettingsDrawer/, "the drawer's open, close and toggle are gone")
    assert.doesNotMatch(source, /settingsMount|settingsBreakpoint|settingsViewMark|settingsInline|watchSettingsMount|wireSettings/, "nothing mounts, moves or re-arms the panel any more")
    assert.doesNotMatch(source, /state\.settingsOpen/, "设置 is a page in the column, so it owns no layer state")
  }
  assert.equal(settingsJs.includes("NARROW_BREAKPOINT_PX"), false, "settings.js no longer reads a breakpoint of its own")
  assert.match(settingsJs, /export \{\n  onSettingsApplied,\n  settingsAdvancedStored,\n  settingsFoldsLoad,\n  renderSettings,\n  loadSettings,\n\}/, "the module exports the rows and the loader, nothing else")
  assert.doesNotMatch(appJs, /settingsDrawer/, "Escape has no settings layer to unwrap")
})

test("the page body is the one scroll container", () => {
  const page = declarationsIn(workCss, '.work-page[data-work-page="settings"] .work-body')
  assert.equal(page.get("padding"), "0", "the rows bring their own inset, so the body adds none")
  const body = declarationsIn(workCss, '.work-page[data-work-page="settings"] .settings-body')
  assert.equal(body.get("overflow"), "visible", "the rows never scroll on their own inside a page")
  assert.equal(body.get("max-height"), "none", "there is no inner height cap to scroll")
  const tools = declarationsIn(workCss, '.work-page[data-work-page="settings"] .settings-tools')
  assert.match(tools.get("padding") ?? "", /^var\(--space-3\) var\(--space-4\) 0$/, "the tool row takes the column's inset, on the 4px grid")
  const panel = declarationsIn(withoutMedia(styles), ".settings-panel")
  assert.equal(panel.get("display"), "flex", "the panel is still the column that holds the tools and rows")
  assert.equal(panel.get("flex-direction"), "column")
  assert.equal(withoutMedia(styles).includes('[data-view="settings"]'), false, "the rail has no settings view to take over")
  assert.equal(workCss.includes('[data-view="settings"]'), false, "and neither has the work column")
})

test("a phone row keeps the action band on the label line and the notes under it", () => {
  const row = declarationsIn(PHONE_BLOCK, ".settings-body .setting-row", "grid-template-columns")
  assert.equal(row.get("grid-template-columns"), "minmax(0, 1fr) auto", "one line: the row, and its actions")
  assert.equal(row.get("align-items"), "center")
  assert.equal(declarationsIn(PHONE_BLOCK, ".settings-body .setting-bar", "grid-column").get("grid-column"), "2", "the 44px band rides the label line instead of spending a band of its own")
  assert.equal(declarationsIn(PHONE_BLOCK, ".settings-body .setting-main", "grid-column").get("grid-column"), "1")
  const notes = declarationsIn(PHONE_BLOCK, ".settings-body .setting-notes-wrap")
  assert.equal(notes.size, 0, "the phone block places no notes: the note is a layer over the row, not a grid item")
  const layer = declarationsIn(withoutMedia(styles), ".setting-notes-wrap")
  assert.equal(layer.get("position"), "absolute", "the note hangs over its own row at every width")
  assert.equal(layer.get("top"), "100%", "it opens under the row instead of inside it")
  const band = declarationsIn(PHONE_BLOCK, ".settings-body .setting-bar", "min-height")
  assert.equal(band.get("min-height"), "44px", "the band is still the press target")
  assert.match(PHONE_BLOCK, /\.btn-setting-save::after,\s*\.btn-setting-reset::after \{\s*inset: -11px 0 -10px;/, "the two reach bands are untouched")
  assert.match(PHONE_BLOCK, /\.setting-more::after \{\s*inset: 0 0 -20px;/, "and 说明 still reaches down, never up across the band")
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
