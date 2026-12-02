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

function declarationsIn(source: string, selector: string): Map<string, string> {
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

type Node = {
  tagName: string
  hidden: boolean
  parentElement: Node | null
  children: Node[]
  attributes: Record<string, string>
  removed: string[]
  scrollTop: number
  rect: { top: number }
  appendChild: (child: Node) => Node
  setAttribute: (name: string, value: string) => void
  getAttribute: (name: string) => string | null
  removeAttribute: (name: string) => void
  getBoundingClientRect: () => { top: number }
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
  }
  return created
}

function countPanels(roots: Node[]): number {
  let total = 0
  for (const root of roots) {
    if (root.attributes.id === "settings-panel") total += 1
    total += countPanels(root.children)
  }
  return total
}

const mountSource = [
  sliceFrom(moduleText("settings.js"), "let settingsInlineMedia = null", "\nexport {"),
  sliceFrom(moduleText("app.js"), "function openSettingsDrawer", "function toggleSettingsDrawer"),
].join("\n")

type Mount = {
  settingsMount: () => void
  settingsBreakpoint: () => void
  settingsInline: () => boolean
  openSettingsDrawer: () => void
  closeSettingsDrawer: () => void
}

type View = {
  els: Record<string, Node>
  state: Record<string, unknown>
  media: { matches: boolean }
  slot: Node
  asideScroll: Node
  mount: Mount
  renders: number
}

function view(phone: boolean): View {
  const settingsPanel = node("section")
  settingsPanel.attributes.id = "settings-panel"
  const settingsDrawer = node("div")
  settingsDrawer.attributes.role = "dialog"
  settingsDrawer.attributes["aria-modal"] = "true"
  const settingsToggle = node("button")
  settingsToggle.attributes["aria-controls"] = "settings-drawer"
  const asideScroll = node("div")
  const slot = node("div")
  slot.appendChild(settingsPanel)
  const drawerBox = node("div")
  drawerBox.appendChild(settingsDrawer)
  settingsDrawer.appendChild(slot)
  const els: Record<string, Node> = {
    settingsPanel,
    settingsDrawer,
    settingsToggle,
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
    `${mountSource}\nreturn { settingsMount, settingsBreakpoint, settingsInline, openSettingsDrawer, closeSettingsDrawer }`,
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
  ) => Mount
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
  )
  return { els, state, media, slot, asideScroll, mount, renders: renders.count }
}

const SETTINGS_PANEL_MARKUP = (() => {
  const start = html.indexOf('<section class="settings-panel"')
  assert.ok(start >= 0, "index.html has no settings-panel section")
  const end = html.indexOf("</section>", start)
  assert.ok(end > start, "the settings-panel section never closes")
  return html.slice(start, end)
})()

test("the settings rows are one node, and that node ships inside the settings drawer", () => {
  assert.equal((html.match(/id="settings-panel"/g) ?? []).length, 1, "index.html may hold exactly one settings panel")
  const panelStart = html.indexOf('<section class="settings-panel"')
  const drawerStart = html.indexOf('id="settings-drawer"')
  const drawerEnd = html.indexOf("</div>\n      </div>", drawerStart)
  assert.ok(panelStart > drawerStart && panelStart < drawerEnd, "the panel ships inside #settings-drawer, so a desktop needs no script to see it")
  assert.match(SETTINGS_PANEL_MARKUP, /id="settings-tools"/, "the advanced switch moves with the rows")
  assert.match(SETTINGS_PANEL_MARKUP, /id="settings-error"/, "the error line moves with the rows")
  assert.match(SETTINGS_PANEL_MARKUP, /id="settings-clamped"/, "the clamp hint moves with the rows")
  assert.match(SETTINGS_PANEL_MARKUP, /id="settings-body"/, "the rows move with the panel")
  assert.equal(SETTINGS_PANEL_MARKUP.includes("settings-close"), false, "the drawer's close button is chrome and stays behind")
  const scrollStart = html.indexOf('<div class="aside-scroll">')
  const scrollEnd = html.indexOf('<div class="aside-foot">')
  assert.ok(scrollStart >= 0 && scrollEnd > scrollStart, "the rail still has one scroll area above the footer")
  assert.equal(html.slice(scrollStart, scrollEnd).includes("settings-panel"), false, "the rail may not ship its own copy of the rows")
})

test("a phone mounts that node in the rail's scroll area and hides the drawer", () => {
  const phone = view(true)
  phone.mount.settingsMount()
  assert.equal(phone.els.settingsPanel.parentElement, phone.asideScroll, "below 900px the rows are a child of .aside-scroll")
  assert.equal(phone.els.settingsPanel.hidden, true, "a phone starts with the section folded, like the other rail sections")
  assert.equal(phone.els.settingsDrawer.hidden, true, "the settings drawer is not the phone's surface")
  assert.equal(phone.slot.children.length, 0, "the desktop slot is left empty, so nothing renders twice")
  assert.equal(countPanels([phone.asideScroll, phone.slot]), 1, "one node, moved — never copied")
  phone.mount.openSettingsDrawer()
  assert.equal(phone.els.settingsPanel.parentElement, phone.asideScroll)
  assert.equal(phone.els.settingsPanel.hidden, false, "the footer row unfolds the section that is already in the rail")
  assert.equal(phone.els.settingsDrawer.hidden, true, "opening settings on a phone never raises a second drawer")
  assert.equal(phone.els.settingsToggle.getAttribute("aria-expanded"), "true")
  assert.equal(countPanels([phone.asideScroll, phone.slot]), 1, "opening the section still leaves exactly one node")
  phone.mount.closeSettingsDrawer()
  assert.equal(phone.els.settingsPanel.hidden, true, "a second tap folds the section back")
  assert.equal(phone.els.settingsDrawer.hidden, true)
})

test("a desktop mounts the same node back into the drawer and opens it as before", () => {
  const desktop = view(false)
  desktop.mount.settingsMount()
  assert.equal(desktop.els.settingsPanel.parentElement, desktop.slot, "above 900px the rows live in .drawer-box")
  assert.equal(desktop.els.settingsPanel.hidden, false, "the rows are never hidden inside a hidden drawer")
  assert.equal(desktop.els.settingsDrawer.hidden, true, "the drawer still starts closed")
  assert.equal(desktop.asideScroll.children.length, 0, "the rail keeps its printed sections and nothing else")
  desktop.mount.openSettingsDrawer()
  assert.equal(desktop.els.settingsDrawer.hidden, false, "the desktop 设置 row still opens the drawer")
  assert.equal(desktop.els.settingsPanel.parentElement, desktop.slot)
  assert.equal(countPanels([desktop.asideScroll, desktop.slot]), 1)
  desktop.mount.closeSettingsDrawer()
  assert.equal(desktop.els.settingsDrawer.hidden, true)
})

test("the dialog role only exists while the rows are a modal", () => {
  const phone = view(true)
  phone.mount.settingsMount()
  assert.equal(phone.els.settingsDrawer.getAttribute("role"), null, "inline rows are not a dialog")
  assert.equal(phone.els.settingsDrawer.getAttribute("aria-modal"), null, "inline rows do not claim to be modal")
  assert.ok(phone.els.settingsDrawer.removed.includes("role"), "the dialog role is taken off, not shadowed")
  assert.equal(phone.els.settingsToggle.getAttribute("aria-controls"), "settings-panel", "the footer row points at the node it unfolds")

  const desktop = view(false)
  desktop.mount.settingsMount()
  assert.equal(desktop.els.settingsDrawer.getAttribute("role"), "dialog", "the desktop drawer is a dialog")
  assert.equal(desktop.els.settingsDrawer.getAttribute("aria-modal"), "true", "and it says it traps the page")
  assert.equal(desktop.els.settingsToggle.getAttribute("aria-controls"), "settings-drawer", "the desktop row points at the drawer")
})

test("a breakpoint change closes what was open before it moves the node", () => {
  const crossing = view(true)
  crossing.mount.settingsMount()
  crossing.mount.openSettingsDrawer()
  assert.equal(crossing.els.settingsPanel.hidden, false)
  crossing.media.matches = false
  crossing.mount.settingsBreakpoint()
  assert.equal(crossing.state.settingsOpen, false, "the old surface closes instead of reappearing in the other mode")
  assert.equal(crossing.els.settingsPanel.parentElement, crossing.slot, "the rows follow the breakpoint into the drawer")
  assert.equal(crossing.els.settingsPanel.hidden, false)
  assert.equal(crossing.els.settingsDrawer.hidden, true, "and the drawer stays closed until the user asks for it")
  crossing.media.matches = true
  crossing.mount.settingsBreakpoint()
  assert.equal(crossing.els.settingsPanel.parentElement, crossing.asideScroll)
  assert.equal(crossing.els.settingsPanel.hidden, true, "back on a phone the section starts folded again")
})

test("the move is a move: the source never clones or re-renders the panel", () => {
  assert.match(mountSource, /host\.appendChild\(panel\)/, "the node is re-parented with appendChild")
  assert.equal(/cloneNode|innerHTML|outerHTML|insertAdjacentHTML/.test(mountSource), false, "no second copy of the rows may be built")
  assert.match(mountSource, /panel\.parentElement !== host/, "the move only happens when the node is somewhere else")
})

test("only the embedded rows lose their own scroll box", () => {
  const drawer = declarationsIn(withoutMedia(styles), ".settings-body")
  assert.equal(drawer.get("overflow-y"), "auto", "inside the drawer the rows keep their own scroll")
  assert.equal(drawer.get("flex"), "1 1 auto", "and they take the height the drawer leaves them")
  const panel = declarationsIn(withoutMedia(styles), ".settings-panel")
  assert.equal(panel.get("display"), "flex", "the panel is the column that holds the drawer's tools and rows")
  assert.equal(panel.get("flex-direction"), "column")

  const phone = mediaBodies("(max-width: 900px)")
  const inline = declarationsIn(phone, ".aside-scroll .settings-body")
  assert.equal(inline.get("overflow"), "visible", "inline the rows never scroll on their own")
  assert.equal(inline.get("max-height"), "none", "there is no inner height cap to scroll")
  assert.equal(declarationsIn(phone, ".aside-scroll .settings-panel").get("flex"), "0 0 auto", "the panel takes its own height inside the rail")
  assert.equal(declarationsIn(phone, ".aside-scroll .settings-tools").get("padding"), "var(--space-2) 0 0", "the rail already pads its children, so the tools drop their own inset")
  assert.equal(declarationsIn(phone, ".aside-scroll .settings-clamped").get("padding"), "0")
})

test("the stylesheet still carries four max-width blocks and four !important", () => {
  assert.equal((styles.match(/@media \(max-width: 900px\) \{/g) ?? []).length, 1)
  assert.equal((styles.match(/@media \(max-width: 620px\) \{/g) ?? []).length, 3)
  assert.equal((styles.match(/!important/g) ?? []).length, 4)
})

test("the inline rules live in the one narrow block that already exists", () => {
  const phone = mediaBodies("(max-width: 900px)")
  assert.ok(phone.includes(".aside-scroll .settings-body"), "the inline scroll fix belongs to the 900px block")
  assert.equal(withoutMedia(styles).includes(".aside-scroll .settings-body"), false, "no inline rule may leak to the desktop")
  assert.equal(withoutMedia(styles).includes(".aside-scroll .settings-panel"), false)
})
