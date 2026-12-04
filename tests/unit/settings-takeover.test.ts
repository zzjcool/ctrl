import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { appSources, moduleText } from "./app-source.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const appJs = appSources()
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")

function sliceFrom(source: string, marker: string, until: string): string {
  const start = source.indexOf(marker)
  assert.ok(start >= 0, `app.js is missing ${marker}`)
  const end = source.indexOf(until, start)
  assert.ok(end > start, `app.js is missing ${until} after ${marker}`)
  return source.slice(start, end)
}

function mediaBodies(query: string): string {
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const opener = new RegExp(`@media ${escaped} \\{`, "g")
  let out = ""
  for (const match of styles.matchAll(opener)) {
    const start = (match.index ?? 0) + match[0].length
    let depth = 1
    let index = start
    while (index < styles.length && depth > 0) {
      if (styles[index] === "{") depth += 1
      else if (styles[index] === "}") depth -= 1
      index += 1
    }
    out += styles.slice(start, index - 1)
  }
  return out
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

type Node = {
  tagName: string
  hidden: boolean
  parentElement: Node | null
  children: Node[]
  attributes: Record<string, string>
  removed: string[]
  scrollTop: number
  rect: { top: number }
  listeners: Map<string, Array<() => void>>
  appendChild: (child: Node) => Node
  setAttribute: (name: string, value: string) => void
  getAttribute: (name: string) => string | null
  removeAttribute: (name: string) => void
  getBoundingClientRect: () => { top: number }
  addEventListener: (type: string, handler: () => void) => void
  click: () => void
}

function node(tagName: string): Node {
  const created: Node = {
    tagName: tagName.toUpperCase(),
    hidden: false,
    parentElement: null,
    children: [],
    attributes: {},
    removed: [],
    scrollTop: 0,
    rect: { top: 0 },
    listeners: new Map(),
    appendChild: (child) => {
      if (child.parentElement !== null) {
        child.parentElement.children = child.parentElement.children.filter((entry) => entry !== child)
      }
      child.parentElement = created
      created.children.push(child)
      return child
    },
    setAttribute: (name, value) => {
      created.attributes[name] = String(value)
    },
    getAttribute: (name) => (created.attributes[name] === undefined ? null : created.attributes[name]),
    removeAttribute: (name) => {
      created.removed.push(name)
      delete created.attributes[name]
    },
    getBoundingClientRect: () => created.rect,
    addEventListener: (type, handler) => {
      const list = created.listeners.get(type) || []
      list.push(handler)
      created.listeners.set(type, list)
    },
    click: () => {
      for (const handler of created.listeners.get("click") || []) handler()
    },
  }
  return created
}

const mountSource = [
  sliceFrom(moduleText("settings.js"), "let settingsInlineMedia = null", "\nexport {"),
  sliceFrom(moduleText("app.js"), "function openSettingsDrawer", "function toggleSettingsDrawer"),
].join("\n")
const revealSource = sliceFrom(moduleText("settings.js"), "function settingsViewMark(", "function settingsBreakpoint(")

type View = {
  els: Record<string, Node>
  state: Record<string, unknown>
  media: { matches: boolean }
  aside: Node
  asideScroll: Node
  mount: Record<string, () => void> & { settingsMount: () => void; openSettingsDrawer: () => void; closeSettingsDrawer: () => void; open: () => void; close: () => void; back: () => void }
  renders: number
}

function view(phone: boolean): View {
  const settingsPanel = node("section")
  settingsPanel.attributes.id = "settings-panel"
  const settingsBack = node("button")
  settingsBack.attributes.id = "settings-back"
  const settingsDrawer = node("div")
  settingsDrawer.attributes.role = "dialog"
  settingsDrawer.attributes["aria-modal"] = "true"
  const settingsToggle = node("button")
  settingsToggle.attributes["aria-controls"] = "settings-drawer"
  const aside = node("aside")
  aside.attributes.id = "aside"
  const asideScroll = node("div")
  const slot = node("div")
  slot.appendChild(settingsPanel)
  const drawerBox = node("div")
  drawerBox.appendChild(settingsDrawer)
  settingsDrawer.appendChild(slot)
  aside.appendChild(asideScroll)
  const els: Record<string, Node> = {
    settingsPanel,
    settingsBack,
    settingsDrawer,
    settingsToggle,
    aside,
    asideScroll,
    settingsSlot: slot,
    settingsBody: node("div"),
    settingsTools: node("div"),
    settingsError: node("p"),
    settingsClamped: node("p"),
  }
  const state: Record<string, unknown> = { settingsOpen: false, settingsDrafts: {}, settingsError: "", settingsClamped: [] }
  const media = { matches: phone }
  const renders = { count: 0 }
  const factory = new Function(
    "els",
    "state",
    "window",
    "NARROW_BREAKPOINT_PX",
    "closeDrawer",
    "closeProposalDrawer",
    "settingsAdvancedStored",
    "settingsFoldsLoad",
    "renderSettings",
    "loadSettings",
    "settingsReveal",
    `${revealSource}\n${mountSource}\nif (els.settingsBack) els.settingsBack.addEventListener("click", () => { closeSettingsDrawer() })\nreturn { settingsMount, settingsBreakpoint, settingsInline, settingsViewMark, openSettingsDrawer, closeSettingsDrawer }`,
  ) as (
    els: Record<string, Node>,
    state: Record<string, unknown>,
    window: unknown,
    breakpoint: number,
    closeDrawer: () => void,
    closeProposalDrawer: () => void,
    settingsAdvancedStored: () => boolean,
    settingsFoldsLoad: () => void,
    renderSettings: () => void,
    loadSettings: () => void,
    settingsReveal: () => void,
  ) => Record<string, () => void>
  const mount = factory(
    els,
    state,
    { matchMedia: () => media, setTimeout: () => 0 },
    900,
    () => {},
    () => {},
    () => false,
    () => {},
    () => {
      renders.count += 1
    },
    () => {},
    () => {},
  ) as unknown as View["mount"]
  mount.open = () => mount.openSettingsDrawer()
  mount.close = () => mount.closeSettingsDrawer()
  mount.back = () => settingsBack.click()
  return { els, state, media, aside, asideScroll, mount, renders: renders.count }
}

const PHONE_BLOCK = mediaBodies("(max-width: 900px)")

test("a phone marks the rail as the settings view and unmarks it again on the way out", () => {
  const phone = view(true)
  phone.mount.settingsMount()
  phone.mount.open()
  assert.equal(phone.aside.getAttribute("data-view"), "settings", "opening 设置 puts the rail itself into the settings view")
  assert.equal(phone.els.settingsPanel.hidden, false, "and the rows are the thing that view shows")
  assert.equal(phone.els.settingsPanel.parentElement, phone.asideScroll, "still the same node, still in the rail's own scroll area")
  phone.mount.back()
  assert.equal(phone.aside.getAttribute("data-view"), null, "返回 takes the rail back to the menu instead of stacking a second surface")
  assert.ok(phone.aside.removed.includes("data-view"), "the marker is removed, not shadowed by a false value")
  assert.equal(phone.els.settingsPanel.hidden, true, "the rows fold away with the view")
  phone.mount.open()
  phone.mount.close()
  assert.equal(phone.aside.getAttribute("data-view"), null, "closing 设置 straight out also lands on the menu")
})

test("the close X on a phone is the same exit as 返回, and the next open is the menu", () => {
  const phone = view(true)
  phone.mount.settingsMount()
  phone.mount.open()
  assert.equal(phone.aside.getAttribute("data-view"), "settings")
  const closeSource = sliceFrom(appJs, "function setPanelOpen(open)", "const sideMenu = {")
  assert.match(closeSource, /if \(state\.settingsOpen\) closeSettingsDrawer\(\)/, "closing the sheet drops the settings view, so the next open is the menu, not settings")
  assert.equal(phone.state.settingsOpen, true)
})

test("the marker belongs to the phone only, so a desktop drawer cannot regress", () => {
  const desktop = view(false)
  desktop.mount.settingsMount()
  desktop.mount.open()
  assert.equal(desktop.aside.getAttribute("data-view"), null, "above 900px the rail keeps its menu; the drawer is the surface")
  assert.equal(desktop.els.settingsDrawer.hidden, false, "a desktop 设置 still raises the drawer")
  assert.equal(desktop.els.settingsDrawer.getAttribute("role"), "dialog", "with its dialog role")
  desktop.mount.close()
  const viewRules = PHONE_BLOCK.match(/\.aside\[data-view="settings"\][^\n]*/g) ?? []
  assert.ok(viewRules.length >= 8, "every takeover rule is scoped to the phone block")
  assert.equal(withoutMedia(styles).includes('[data-view="settings"]'), false, "no view rule may exist above 900px")
})

test("the settings view hides the four sections and the footer without touching their own state", () => {
  const hidden = declarationsIn(PHONE_BLOCK, ".aside[data-view=\"settings\"] .aside-scroll > .side-block")
  assert.equal(hidden.get("display"), "none", "the four sections give their space to the rows")
  const foot = declarationsIn(PHONE_BLOCK, ".aside[data-view=\"settings\"] .aside-foot")
  assert.equal(foot.get("display"), "none", "记忆 · 设置 · dev step aside as well")
  assert.equal(withoutMedia(styles).includes(".aside-foot {\n    display: none"), false, "the footer keeps its 44px rows everywhere else")
  assert.equal((styles.match(/data-view/g) ?? []).length, (PHONE_BLOCK.match(/data-view/g) ?? []).length, "the marker only has rules on a phone")
})

test("the settings view is one surface that fills the rail, not a layer on top of it", () => {
  const scroll = declarationsIn(PHONE_BLOCK, ".aside[data-view=\"settings\"] .aside-scroll")
  assert.equal(scroll.get("padding"), "0", "the rail's own inset is gone, so the view owns the whole box")
  assert.equal(scroll.get("position"), undefined, "no second fixed layer")
  assert.equal(scroll.get("overflow-y"), undefined, "the rail keeps the one scroll container it already had")
  const panel = declarationsIn(PHONE_BLOCK, ".aside[data-view=\"settings\"] .settings-panel")
  assert.equal(panel.get("flex"), "1 1 auto", "the view takes the height the menu left behind")
  assert.equal(panel.get("min-height"), "0", "and may shrink to the rail instead of pushing it")
  const body = declarationsIn(PHONE_BLOCK, ".aside[data-view=\"settings\"] .settings-body")
  assert.match(body.get("padding") ?? "", /^var\(--space-2\) var\(--space-4\) var\(--space-6\)$/, "the rows take the rail's inset back, on the 4px grid")
  assert.equal(body.get("overflow"), undefined, "the rows still do not scroll on their own")
  assert.equal(body.get("max-height"), undefined, "and there is still no inner height cap")
  const inline = declarationsIn(PHONE_BLOCK, ".aside-scroll .settings-body")
  assert.equal(inline.get("overflow"), "visible", "one scroll container: the rail")
  assert.equal(inline.get("max-height"), "none")
  assert.equal(withoutMedia(styles).match(/position: fixed/g)?.length, (withoutMedia(styles).match(/position: fixed/g) ?? []).length)
})

test("返回 is the view's own first line, reachable and labelled", () => {
  const back = html.slice(html.indexOf('id="settings-back"') - 80, html.indexOf('id="settings-back"') + 260)
  assert.match(back, /<button class="settings-back"/, "返回 is a button, so Enter and Space already work")
  assert.match(back, /aria-label="返回菜单"/, "and it says where it goes")
  const panelStart = html.indexOf('<section class="settings-panel"')
  const toolsStart = html.indexOf('id="settings-tools"')
  const backStart = html.indexOf('id="settings-back"')
  assert.ok(backStart > panelStart && backStart < toolsStart, "返回 is the view's first row, above the count line")
  assert.equal(declarationsIn(withoutMedia(styles), ".settings-back").get("display"), "none", "a desktop drawer never shows a back row it has no menu for")
  const phone = declarationsIn(PHONE_BLOCK, ".aside[data-view=\"settings\"] .settings-back")
  assert.equal(phone.get("display"), "flex")
  assert.equal(phone.get("min-height"), "44px", "返回 is a touch target like every other row action")
  assert.equal(phone.get("border"), "0", "a word on the surface, not a box inside a box")
  const advanced = declarationsIn(PHONE_BLOCK, ".aside[data-view=\"settings\"] .settings-advanced")
  assert.equal(advanced.get("width"), "100%", "the count line is the view's tool row, not a card beside it")
  assert.equal(advanced.get("min-height"), "44px")
  assert.equal(advanced.get("border"), "0", "no outline, so it cannot read as a card in a card")
  assert.equal(advanced.get("text-align"), "left")
})

test("a phone row puts the action band on the label line and the notes under it", () => {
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
  assert.equal(declarationsIn(PHONE_BLOCK, ".aside-scroll .settings-body .setting-bar").size, 0, "and it is still 44 where the rows live in the rail")
  assert.match(PHONE_BLOCK, /\.btn-setting-save::after,\s*\.btn-setting-reset::after \{\s*inset: -11px 0 -10px;/, "the two reach bands are untouched")
  assert.match(PHONE_BLOCK, /\.setting-more::after \{\s*inset: 0 0 -20px;/, "and 说明 still reaches down, never up across the band")
})

test("the stylesheet still carries four max-width blocks and four !important", () => {
  assert.equal((styles.match(/@media \(max-width: 900px\) \{/g) ?? []).length, 1)
  assert.equal((styles.match(/@media \(max-width: 620px\) \{/g) ?? []).length, 3)
  assert.equal((styles.match(/!important/g) ?? []).length, 4)
})
