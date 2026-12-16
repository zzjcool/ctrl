import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import vm from "node:vm"
import { ESCAPE_ORDER } from "../../src/web/public/layout.js"
import { NARROW_BREAKPOINT_PX } from "../../src/web/public/side-menu.js"
import { RAIL_MODE_QUERY } from "../../src/web/public/side-rail.js"
import {
  documentHandlersOf,
  element,
  loadApp,
  mediaQuery,
  storage,
  type FakeElement,
  type FakeMediaQueryList,
} from "./app-module.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const read = (name: string) => readFileSync(path.join(repoRoot, "src/web/public", name), "utf8")
const html = read("index.html")
const rawStyles = read("styles.css")
const styles = rawStyles.replace(/\/\*[\s\S]*?\*\//g, "")
const railJs = read("rail.js")

const RAIL_KEY = "ctrl-rail"

function runRailJs(saved: string | null, blocked = false): Record<string, string> {
  const attrs: Record<string, string> = {}
  const store = new Map<string, string>()
  if (saved !== null) store.set(RAIL_KEY, saved)
  const sandbox = {
    window: {
      localStorage: {
        getItem: (key: string) => {
          if (blocked) throw new Error("storage blocked")
          return store.get(key) ?? null
        },
      },
    },
    document: {
      documentElement: {
        setAttribute: (name: string, value: string) => {
          attrs[name] = value
        },
        removeAttribute: (name: string) => {
          delete attrs[name]
        },
      },
    },
  }
  vm.runInNewContext(railJs, sandbox)
  return attrs
}

const app = await loadApp()

const RAIL_QUERY = `(max-width: ${NARROW_BREAKPOINT_PX}px)`

function narrow(): FakeMediaQueryList {
  const found = mediaQuery(RAIL_QUERY)
  assert.ok(found, `app.js never asked matchMedia for ${RAIL_QUERY}`)
  return found
}

function rootElement(): FakeElement {
  const found = element("html")
  assert.ok(found, "the document root is missing")
  return found
}

function bodyElement(): FakeElement {
  const found = element("body")
  assert.ok(found, "the document body is missing")
  return found
}

function panelToggle(): FakeElement {
  const found = element("panel-toggle")
  assert.ok(found, "the panel toggle is missing")
  return found
}

function clickPanelToggle(): void {
  const handlers = panelToggle().handlers.get("click") ?? []
  assert.ok(handlers.length > 0, "the panel toggle has no click binding")
  for (const handler of handlers) handler({})
}

function keydown(event: Record<string, unknown>): void {
  for (const handler of documentHandlersOf("keydown")) handler({ preventDefault: () => undefined, ...event })
}

function railAttribute(): string | null {
  return rootElement().getAttribute("data-rail")
}

interface MediaBlock {
  query: string
  body: string
}

function mediaBlocks(source: string): MediaBlock[] {
  const blocks: MediaBlock[] = []
  const opener = /@media\s*([^{]+)\{/g
  for (let match = opener.exec(source); match; match = opener.exec(source)) {
    let depth = 1
    let index = opener.lastIndex
    while (index < source.length && depth > 0) {
      if (source[index] === "{") depth += 1
      else if (source[index] === "}") depth -= 1
      index += 1
    }
    blocks.push({ query: match[1].trim(), body: source.slice(opener.lastIndex, index - 1) })
    opener.lastIndex = index
  }
  return blocks
}

function blockWith(query: string): MediaBlock {
  const wanted = query.replace(/\s+/g, "")
  const found = mediaBlocks(styles).find((block) => block.query.replace(/\s+/g, "") === wanted)
  assert.ok(found !== undefined, `the @media ${query} block is missing`)
  return found
}

function declarationsFor(selector: string, body: string): string[] {
  const found: string[] = []
  const rule = /([^{}]+)\{([^{}]*)\}/g
  for (let match = rule.exec(body); match; match = rule.exec(body)) {
    const declarations = match[2]
    if (declarations === undefined) continue
    const selectors = match[1]
      .split(",")
      .map((part) => part.replace(/\s+/g, " ").trim())
      .filter((part) => part.length > 0)
    if (selectors.includes(selector)) found.push(declarations.replace(/\s+/g, " ").trim())
  }
  return found
}

function hasDeclaration(declarations: string[], property: string, value: string): boolean {
  const pattern = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*${value}(?:\\s*;|\\s*$)`)
  return declarations.some((declaration) => pattern.test(declaration))
}

test("the head applies the saved rail state before the stylesheet paints", () => {
  const script = html.indexOf('src="/rail.js"')
  const theme = html.indexOf('src="/theme.js"')
  const stylesheet = html.indexOf('href="/styles.css"')
  assert.ok(script >= 0, "index.html no longer loads rail.js")
  assert.ok(stylesheet >= 0, "index.html no longer loads styles.css")
  assert.ok(script < stylesheet, "rail.js must run before styles.css or the first frame flashes an open rail")
  assert.ok(theme >= 0 && theme < script, "the theme script still runs first")
})

test("a saved hidden rail is applied on the root element, and nothing else is touched", () => {
  assert.deepEqual(runRailJs("hidden"), { "data-rail": "hidden" })
  assert.deepEqual(runRailJs(null), {})
  assert.deepEqual(runRailJs("shown"), {})
})

test("blocked storage still boots without a rail attribute", () => {
  assert.deepEqual(runRailJs("hidden", true), {})
})

test("app.js and rail.js agree on the storage key", () => {
  storage.reset()
  app.setRailHidden(true)
  assert.deepEqual(storage.writes, [{ kind: "set", key: RAIL_KEY, value: "hidden" }], "app.js must persist the key rail.js reads")
  assert.match(railJs, new RegExp(`getItem\\("${RAIL_KEY}"\\)`), "rail.js reads the key app.js writes")
  assert.match(railJs, /=== "hidden"/, "rail.js looks for the same value app.js stores")
  app.setRailHidden(false)
  assert.deepEqual(storage.writes, [
    { kind: "set", key: RAIL_KEY, value: "hidden" },
    { kind: "remove", key: RAIL_KEY },
  ])
})

test("collapsing the rail persists the choice and expands it again on a second call", () => {
  storage.reset()
  app.setRailHidden(false)
  assert.equal(railAttribute(), null, "showing must clear the marker")

  app.setRailHidden(true)
  assert.equal(railAttribute(), "hidden", "hiding must mark the root element")
  assert.deepEqual(storage.writes.at(-1), { kind: "set", key: RAIL_KEY, value: "hidden" }, "the hidden preference must survive a reload")

  app.setRailHidden(false)
  assert.equal(railAttribute(), null, "showing must clear the marker again")
  assert.deepEqual(storage.writes.at(-1), { kind: "remove", key: RAIL_KEY }, "showing again must drop the stored preference")

  app.toggleRail()
  assert.equal(railAttribute(), "hidden", "the first toggle hides the rail")
  app.toggleRail()
  assert.equal(railAttribute(), null, "a second call expands it again")

  storage.fail = true
  app.setRailHidden(true)
  assert.equal(railAttribute(), "hidden", "blocked storage must not break the toggle")
  app.setRailHidden(false)
  assert.equal(railAttribute(), null)
  storage.fail = false
})

test("the panel button reports the state it is actually showing", () => {
  narrow().fire(false)
  app.setRailHidden(false)
  assert.equal(panelToggle().getAttribute("aria-expanded"), "true", "the toggle must carry the expanded state")
  assert.equal(panelToggle().title, "收起侧栏")

  app.setRailHidden(true)
  assert.equal(panelToggle().getAttribute("aria-expanded"), "false")
  assert.equal(panelToggle().title, "展开侧栏")

  bodyElement().classList.remove("panel-open")
  narrow().fire(true)
  assert.equal(panelToggle().title, "导航", "crossing the breakpoint must refresh the button state")
  assert.equal(panelToggle().getAttribute("aria-expanded"), "false", "narrow screens report the drawer, not the rail")

  app.setPanelOpen(true)
  assert.equal(panelToggle().getAttribute("aria-expanded"), "true", "the narrow branch reads the drawer class")
  app.setPanelOpen(false)

  narrow().fire(false)
  app.setRailHidden(true)
  assert.equal(panelToggle().getAttribute("aria-expanded"), "false", "the desktop branch reads the rail preference")
  app.setRailHidden(false)
  assert.equal(panelToggle().getAttribute("aria-expanded"), "true")
})

test("the toggle collapses the rail on desktop and the drawer on a phone", () => {
  narrow().fire(false)
  app.setRailHidden(false)
  clickPanelToggle()
  assert.equal(railAttribute(), "hidden", "desktop collapses the rail instead")

  bodyElement().classList.remove("panel-open")
  narrow().fire(true)
  clickPanelToggle()
  assert.equal(bodyElement().classList.contains("panel-open"), true, "narrow screens keep opening the drawer")
  assert.equal(railAttribute(), "hidden", "the narrow click must not touch the rail preference")
  clickPanelToggle()
  assert.equal(bodyElement().classList.contains("panel-open"), false)
})

test("escape through the panel overlay itself syncs the toggle", () => {
  narrow().fire(false)
  app.setRailHidden(false)
  bodyElement().classList.remove("panel-open")
  narrow().fire(true)
  app.setPanelOpen(true)
  assert.equal(bodyElement().classList.contains("panel-open"), true)
  assert.equal(panelToggle().getAttribute("aria-expanded"), "true")
  const handlers = documentHandlersOf("keydown")
  const overlayKeydown = handlers[handlers.length - 1]
  assert.ok(overlayKeydown, "the open panel overlay registered its Escape listener")
  overlayKeydown({ key: "Escape", cancelable: true, preventDefault: () => undefined })
  assert.equal(bodyElement().classList.contains("panel-open"), false, "the overlay hid the sheet")
  assert.equal(panelToggle().getAttribute("aria-expanded"), "false", "the overlay close synced the toggle the toggle path used to sync")
  narrow().fire(false)
  app.setRailHidden(false)
})

test("on a phone the open panel is a modal dialog and closing hands focus back", () => {
  const aside = element("aside")
  const closer = element("side-close")
  assert.ok(aside, "the aside is missing")
  assert.ok(closer, "the sheet close is missing")
  closer.className = "side-close"
  aside.appendChild(closer)
  const focused: string[] = []
  closer.focus = () => { focused.push("closer") }
  panelToggle().focus = () => { focused.push("toggle") }
  narrow().fire(true)
  focused.length = 0
  app.setPanelOpen(true)
  assert.equal(aside.getAttribute("role"), "dialog")
  assert.equal(aside.getAttribute("aria-modal"), "true")
  assert.deepEqual(focused, ["closer"], "focus lands on the first focusable in the panel")
  app.setPanelOpen(false)
  assert.equal(aside.getAttribute("role"), null, "closing removes the dialog role")
  assert.equal(aside.getAttribute("aria-modal"), null)
  assert.deepEqual(focused, ["closer", "toggle"], "closing hands focus back to the panel toggle")
  narrow().fire(false)
  app.setPanelOpen(true)
  assert.equal(aside.getAttribute("role"), null, "the desktop sidebar is not a modal")
  app.setPanelOpen(false)
})

test("the rail breakpoint is the one side-menu already publishes", () => {
  assert.equal(NARROW_BREAKPOINT_PX, 900)
  assert.equal(narrow().query, RAIL_QUERY, "app.js must bind the breakpoint side-menu publishes")
  const mobile = blockWith("(max-width: 900px)")
  assert.match(mobile.query, /900px/)
})

test("ctrl+b toggles the rail and never joins the escape ladder", () => {
  narrow().fire(false)
  app.setRailHidden(false)

  const flippers = documentHandlersOf("keydown").filter((handler) => {
    const before = railAttribute()
    handler({ metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, key: "b", preventDefault: () => undefined })
    return railAttribute() !== before
  })
  assert.equal(flippers.length, 1, "the shortcut lives in exactly one keydown listener")

  app.setRailHidden(false)
  keydown({ metaKey: true, ctrlKey: false, key: "b" })
  assert.equal(railAttribute(), "hidden", "the shortcut is cmd on a mac and ctrl elsewhere")
  keydown({ metaKey: false, ctrlKey: true, key: "B" })
  assert.equal(railAttribute(), null, "the shortcut collapses the rail and brings it back")
  for (const modifier of [{ altKey: true }, { shiftKey: true }]) {
    app.setRailHidden(false)
    keydown({ metaKey: false, ctrlKey: true, key: "b", ...modifier })
    assert.equal(railAttribute(), null, `cmd+${Object.keys(modifier)[0]} must not collapse the rail`)
  }
  keydown({ metaKey: false, ctrlKey: true, key: "Escape" })
  assert.equal(railAttribute(), null, "echo must not move the rail, so escape stays out of this handler")

  app.setRailHidden(false)
  keydown({ metaKey: false, ctrlKey: true, key: "b" })
  narrow().fire(true)
  keydown({ metaKey: false, ctrlKey: true, key: "b" })
  assert.equal(railAttribute(), "hidden", "the shortcut is not the mobile drawer")
  narrow().fire(false)

  app.setRailHidden(true)
  app.closeInnermostLayer({})
  assert.equal(railAttribute(), "hidden", "a collapsed rail is a preference, not a layer escape closes")
  app.setRailHidden(false)

  assert.deepEqual(ESCAPE_ORDER, ["detail", "work", "panel"])
  assert.equal(ESCAPE_ORDER.includes("rail"), false)
})

test("desktop collapses the rail to zero width through a dedicated token", () => {
  const desktop = blockWith("(min-width: 901px)")
  const root = declarationsFor(':root[data-rail="hidden"]', desktop.body)
  assert.ok(root.length > 0, "the hidden rail needs a token override in the desktop block")
  assert.ok(hasDeclaration(root, "--rail", "0px"), `the page grid must collapse to nothing, got: ${root.join(" | ")}`)

  const aside = declarationsFor(':root[data-rail="hidden"] .aside', desktop.body)
  assert.ok(aside.length > 0, "the rail itself must leave the viewport")
  assert.ok(hasDeclaration(aside, "visibility", "hidden"), `the rail must not be reachable while collapsed, got: ${aside.join(" | ")}`)
  assert.ok(hasDeclaration(aside, "transform", "translateX\\(-100%\\)"), `the rail must slide out, got: ${aside.join(" | ")}`)

  assert.match(styles, /--rail-full: 260px/, "the full rail width needs its own token so the collapsing track cannot squash it")
  assert.match(styles, /--rail: var\(--rail-full\)/)
  const sizing = declarationsFor(".aside", desktop.body)
  assert.ok(
    hasDeclaration(sizing, "width", "var\\(--rail-full\\)"),
    `the rail keeps its width while the track collapses, got: ${sizing.join(" | ")}`,
  )
})

test("the desktop rail toggle stays on screen so a collapsed rail can come back", () => {
  const desktop = blockWith("(min-width: 901px)")
  const toggle = declarationsFor(".panel-toggle", desktop.body)
  assert.ok(toggle.length > 0, "the desktop block must show the rail toggle")
  assert.ok(
    toggle.some((declaration) => hasDeclaration([declaration], "display", "inline-flex")),
    `the toggle is the only way back from a collapsed rail, got: ${toggle.join(" | ")}`,
  )
})

test("the collapse animates at the drawer's 220ms and stands still under reduced motion", () => {
  const desktop = blockWith("(min-width: 901px)")
  const page = declarationsFor(".page", desktop.body)
  assert.ok(
    hasDeclaration(page, "transition", "grid-template-columns var\\(--motion-base\\) var\\(--ease-out\\)"),
    `the stage must take the space at the drawer's speed, got: ${page.join(" | ")}`,
  )
  const aside = declarationsFor(".aside", desktop.body)
  assert.match(aside.join(" "), /transform var\(--motion-base\)/, `the rail slides at the same speed, got: ${aside.join(" | ")}`)
  const drawerTransition = /transition:\s*transform\s+var\(--motion-base\)/.test(styles)
  assert.equal(drawerTransition, true, "the mobile drawer still moves at the drawer's speed")
  assert.match(styles, /--motion-base: 220ms/, "the drawer's 220ms is the base tier, not a rule-local literal")

  const reduced = mediaBlocks(styles).filter((block) => block.query.startsWith("(prefers-reduced-motion"))
  assert.ok(reduced.length > 0, "the reduced motion block is missing")
  const body = reduced.map((block) => block.body).join("\n")
  assert.match(body, /animation-duration: 1ms !important/, "the existing reduced motion rule must stay")
  for (const selector of [".page", ".aside"]) {
    const declarations = declarationsFor(selector, body)
    assert.ok(declarations.length > 0, `${selector} must stop moving when the user asks for less motion`)
    assert.ok(
      declarations.some((declaration) => hasDeclaration([declaration], "transition", "none")),
      `${selector} must not transition under reduced motion, got: ${declarations.join(" | ")}`,
    )
  }
})

test("the phone drawer behaviour is untouched by the desktop collapse", () => {
  const mobile = blockWith("(max-width: 900px)")
  assert.doesNotMatch(mobile.body, /data-rail/, "the narrow drawer must not read the desktop preference")
  assert.doesNotMatch(mobile.body, /rail-full/)

  const aside = declarationsFor(".aside", mobile.body)
  assert.ok(aside.length > 0, "the narrow .aside rule is gone")
  assert.ok(hasDeclaration(aside, "visibility", "hidden"), `the closed drawer stays hidden, got: ${aside.join(" | ")}`)
  assert.ok(hasDeclaration(aside, "transform", "translateX\\(-101%\\)"), `the closed drawer stays off screen, got: ${aside.join(" | ")}`)
  assert.match(aside.join(" "), /transition: transform var\(--motion-base\) var\(--ease-out\)/, "the drawer keeps its own motion")

  const open = declarationsFor("body.panel-open .aside", mobile.body)
  assert.ok(open.length > 0, "body.panel-open .aside is gone")
  assert.ok(hasDeclaration(open, "visibility", "visible"), `the open drawer must show, got: ${open.join(" | ")}`)
  assert.ok(hasDeclaration(open, "transform", "none"), `the open drawer must sit at zero, got: ${open.join(" | ")}`)
  assert.equal(declarationsFor(".panel-toggle", mobile.body).length > 0, true, "the narrow toggle is still styled")
  assert.equal(declarationsFor("body.panel-open .panel-toggle", mobile.body).length > 0, true)
})

test("the collapsed rail paints no seam into the stage", () => {
  const desktop = blockWith("(min-width: 901px)")
  const hidden = declarationsFor(':root[data-rail="hidden"] .aside', desktop.body)
  assert.doesNotMatch(hidden.join(" "), /border-right/, "the hidden rail must not leave its hairline behind")
})

test("the mid rail has no second sidebar toggle: ctrl+b leaves it alone", () => {
  const mid = mediaQuery(RAIL_MODE_QUERY)
  assert.ok(mid, `app.js never asked matchMedia for ${RAIL_MODE_QUERY}`)
  narrow().fire(false)
  mid.fire(true)
  app.setRailHidden(false)
  keydown({ metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, key: "b", preventDefault: () => undefined })
  assert.equal(railAttribute(), null, "the rail head chevron is the one sidebar toggle in 920-1180")
  mid.fire(false)
})
