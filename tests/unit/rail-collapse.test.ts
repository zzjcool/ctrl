import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import vm from "node:vm"
import { ESCAPE_ORDER, NARROW_BREAKPOINT_PX } from "../../src/web/public/hover-menu.js"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const read = (name: string) => readFileSync(path.join(repoRoot, "src/web/public", name), "utf8")
const appJs = read("app.js")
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

function blockAfter(source: string, start: number): string {
  const open = source.indexOf("{", start)
  assert.ok(open > start, "the handler never opens a body")
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1
    if (source[index] === "}") {
      depth -= 1
      if (depth === 0) return source.slice(start, index + 1)
    }
  }
  assert.fail("the handler never closes")
}

function functionSource(name: string): string {
  const start = appJs.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `app.js is missing function ${name}`)
  return blockAfter(appJs, start)
}

function documentKeydownHandlers(): string[] {
  const marker = 'document.addEventListener("keydown"'
  const blocks: string[] = []
  let index = appJs.indexOf(marker)
  while (index >= 0) {
    blocks.push(blockAfter(appJs, index))
    index = appJs.indexOf(marker, index + marker.length)
  }
  return blocks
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
  assert.match(appJs, new RegExp(`const RAIL_KEY = "${RAIL_KEY}"`))
  assert.match(railJs, new RegExp(`getItem\\("${RAIL_KEY}"\\)`), "rail.js reads the key app.js writes")
  assert.match(railJs, /=== "hidden"/, "rail.js looks for the same value app.js stores")
  assert.match(appJs, /const RAIL_HIDDEN = "hidden"/)
})

test("collapsing the rail persists the choice and expands it again on a second call", () => {
  const source = functionSource("setRailHidden")
  assert.match(source, /setAttribute\("data-rail", RAIL_HIDDEN\)/, "hiding must mark the root element")
  assert.match(source, /removeAttribute\("data-rail"\)/, "showing must clear the marker")
  assert.match(source, /localStorage\.setItem\(RAIL_KEY, RAIL_HIDDEN\)/, "the hidden preference must survive a reload")
  assert.match(source, /localStorage\.removeItem\(RAIL_KEY\)/, "showing again must drop the stored preference")
  assert.match(source, /catch/, "blocked storage must not break the toggle")
  assert.match(functionSource("toggleRail"), /setRailHidden\(!railHidden\(\)\)/)
})

test("the panel button reports the state it is actually showing", () => {
  const sync = functionSource("syncRailToggle")
  assert.match(sync, /els\.panelToggle\.setAttribute\("aria-expanded"/, "the toggle must carry the expanded state")
  const expanded = functionSource("railExpanded")
  assert.match(expanded, /railBreakpoint\.matches/, "narrow screens report the drawer, not the rail")
  assert.match(expanded, /panel-open/, "the narrow branch reads the drawer class")
  assert.match(expanded, /!railHidden\(\)/, "the desktop branch reads the rail preference")
  assert.match(functionSource("setPanelOpen"), /syncRailToggle\(\)/, "opening the drawer still updates the same button")
  assert.match(appJs, /railBreakpoint\.addEventListener\("change"/, "crossing the breakpoint must refresh the button state")
})

test("the toggle collapses the rail on desktop and the drawer on a phone", () => {
  const wiring = appJs.slice(appJs.indexOf('els.panelToggle.addEventListener("click"'))
  const block = blockAfter(wiring, 0)
  assert.match(block, /railBreakpoint\.matches/, "the click has to know which surface it is collapsing")
  assert.match(block, /togglePanel\(\)/, "narrow screens keep opening the drawer")
  assert.match(block, /toggleRail\(\)/, "desktop collapses the rail instead")
})

test("the rail breakpoint is the one hover-menu already publishes", () => {
  assert.equal(NARROW_BREAKPOINT_PX, 900)
  assert.match(appJs, /const railBreakpoint = window\.matchMedia\(`\(max-width: \$\{NARROW_BREAKPOINT_PX\}px\)`\)/)
  const mobile = blockWith("(max-width: 900px)")
  assert.match(mobile.query, /900px/)
})

test("ctrl+b toggles the rail and never joins the escape ladder", () => {
  const handlers = documentKeydownHandlers()
  const shortcut = handlers.filter((block) => block.includes('event.key !== "b"'))
  assert.equal(shortcut.length, 1, "the shortcut lives in exactly one keydown listener")
  const block = shortcut[0] as string
  assert.match(block, /event\.metaKey \|\| event\.ctrlKey/, "the shortcut is cmd on a mac and ctrl elsewhere")
  assert.match(block, /toggleRail\(\)/, "the shortcut collapses the rail")
  assert.doesNotMatch(block, /Escape/, "the shortcut listener must stay out of the escape handler test's way")
  assert.doesNotMatch(block, /setPanelOpen/, "the shortcut is not the mobile drawer")
  assert.doesNotMatch(functionSource("closeInnermostLayer"), /rail/i, "a collapsed rail is a preference, not a layer escape closes")
  assert.deepEqual(ESCAPE_ORDER, ["hoverMenu", "jobDrawer", "drawer", "proposalDrawer", "settingsDrawer", "panel"])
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

  assert.match(styles, /--rail-full: 320px/, "the full rail width needs its own token so the collapsing track cannot squash it")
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

test("the collapse animates at the drawer's 170ms and stands still under reduced motion", () => {
  const desktop = blockWith("(min-width: 901px)")
  const page = declarationsFor(".page", desktop.body)
  assert.ok(
    hasDeclaration(page, "transition", "grid-template-columns var\\(--motion-base\\) ease"),
    `the stage must take the space at the drawer's speed, got: ${page.join(" | ")}`,
  )
  const aside = declarationsFor(".aside", desktop.body)
  assert.match(aside.join(" "), /transform var\(--motion-base\)/, `the rail slides at the same speed, got: ${aside.join(" | ")}`)
  const drawerTransition = /transition:\s*transform\s+var\(--motion-base\)/.test(styles)
  assert.equal(drawerTransition, true, "the mobile drawer still moves at the drawer's speed")
  assert.match(styles, /--motion-base: 170ms/, "the drawer's 170ms is the base tier, not a rule-local literal")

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
  assert.match(aside.join(" "), /transition: transform var\(--motion-base\)/, "the drawer keeps its own motion")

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
