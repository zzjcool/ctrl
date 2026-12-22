import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { appSources } from "./app-source.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
const appJs = appSources()
const settingsJs = readFileSync(path.join(repoRoot, "src/web/public/settings.js"), "utf8")
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")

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

const base = (selector: string): Map<string, string> => declarationsIn(withoutMedia(styles), selector)
const phone = (selector: string): Map<string, string> => declarationsIn(mediaBodies("(max-width: 900px)"), selector)

function tokenPx(name: string): number {
  const match = new RegExp(`\\${name}:\\s*(\\d+(?:\\.\\d+)?)px`).exec(styles)
  assert.ok(match !== null, `styles.css must declare ${name}`)
  return Number(match[1])
}

function mediaQueries(): string[] {
  return [...styles.matchAll(/@media\s*\(([^)]*)\)/g)].map((match) => match[1].trim())
}

test("a setting note is one whole layer that scrolls inside the row it belongs to", () => {
  const layer = base(".setting-notes-wrap")
  assert.equal(layer.get("position"), "absolute", "the note hangs over the row instead of taking a line of it")
  assert.equal(layer.get("top"), "100%", "it opens under the row that owns it")
  assert.equal(layer.get("overflow-y"), "auto", "the whole note stays reachable: the layer scrolls instead of clipping")
  assert.equal(layer.get("max-height"), "var(--clamp-help)", "the cap is a clamp token, not a typed height")
  assert.equal(layer.get("max-width"), "min(320px, 100vw - 32px)", "it never draws past a narrow viewport")
  assert.equal(base(".setting-row").get("position"), "relative", "the row anchors its own layer")
  assert.equal(base(".setting-notes-wrap.is-above").get("top"), "auto", "a row near the bottom flips the layer above it")
  assert.equal(base(".setting-notes-wrap.is-above").get("bottom"), "100%", "the flipped layer stays off its own input")
  assert.match(styles, /--clamp-help:\s*min\(280px, 60dvh\)/, "60dvh keeps the layer inside a short viewport")
  const note = base(".setting-notes")
  assert.equal(note.get("-webkit-line-clamp"), undefined, "nothing clips the note to two lines any more")
  assert.equal(note.get("display"), undefined, "the note keeps its paragraph flow inside the layer")
  assert.equal(note.get("overflow"), undefined, "the layer is the scroll port, not the note")
  assert.equal(phone(".settings-body .setting-notes").size, 0, "the phone block puts no line clamp on the note")
  assert.equal(
    appJs.includes("SETTING_NOTES_INLINE_MAX"),
    false,
    "a character count says nothing about how many lines a note takes",
  )
  assert.equal(settingsJs.includes("scrollHeight"), false, "a rendered line count is not the reason to hide a note either")
})

test("a question mark opens the note, and exists only when the row has one", () => {
  const layer = base(".setting-notes-wrap")
  assert.equal(layer.get("z-index"), "5", "the layer paints over the rows under it")
  assert.equal(base(".setting-more").get("flex"), "0 0 auto", "the label may not squeeze the question mark")
  assert.equal(base(".setting-notes-wrap [hidden]").get("display"), "none", "a shut layer leaves no box on the row")
  assert.match(settingsJs, /const SETTING_HELP_LABEL = "说明"/, "the mark's word is 说明, not a second 详情")
  assert.match(settingsJs, /more\.setAttribute\("aria-label", SETTING_HELP_LABEL\)/, "the icon alone carries the accessible name")
  assert.match(settingsJs, /more\.setAttribute\("aria-describedby", id\)/, "and the note it opens is its description")
  assert.match(settingsJs, /more\.innerHTML = iconMarkup\("help"\)/, "the mark is the vendored icon, never a ? glyph")
  assert.match(settingsJs, /const label = el\("button", "setting-label", setting\.label\)/, "the field name is the other trigger")
  assert.match(settingsJs, /label\.setAttribute\("aria-describedby", id\)/, "the field name describes the same layer")
  assert.match(settingsJs, /wrap\.append\(settingHelpMetaEl\(setting\)\)/, "the range and default live inside the layer")
  assert.equal(settingsJs.includes('more.hidden = notes === ""'), false, "every row carries help because every row has a default")
  assert.match(settingsJs, /wrap\.hidden = !open/, "the layer stays shut until the mark opens it")
  assert.match(settingsJs, /body\.addEventListener\("pointerdown", settingsHelpDismiss\)/, "a press outside the layer closes it")
  assert.match(settingsJs, /event\.key !== "Escape"/, "and Escape closes it from the keyboard")
  assert.match(settingsJs, /trigger\.addEventListener\("pointerenter", enterHover\)/, "hovering a trigger opens the layer")
  assert.match(settingsJs, /trigger\.addEventListener\("pointerleave", leaveHover\)/, "leaving it closes the layer")
  assert.match(settingsJs, /event\.pointerType === "touch"/, "a touch does not depend on hover")
  assert.match(settingsJs, /function settingsHelpKey\(event\) \{[\s\S]*?stopPropagation\(\)[\s\S]*?settingsHelpClose\(\)/, "Escape stops at the note layer instead of falling through to the layers behind it")
})

test("an empty action band folds through hidden instead of a fixed row", () => {
  assert.equal(phone(".settings-body .setting-bar:not(:has(> :not([hidden])))").size, 0, "the bar folds through its hidden attribute, not a phone-only :has rule")
  assert.match(settingsJs, /bar\.hidden = save\.hidden && reset\.hidden/, "a clean row takes no action band height")
  assert.equal(base(".setting-bar").get("min-height"), "44px", "a band that does carry words keeps the 44px press target")
  assert.equal(
    base(".setting-notes-wrap").get("padding"),
    "var(--space-2) var(--space-3)",
    "the layer pays its own inset, so no line pads it for the text",
  )
})

test("the drawer close button keeps the 16px gutter", () => {
  assert.equal(tokenPx("--space-4"), 16, "the drawer edge is one 16px step")
  assert.equal(base(".side-close").get("right"), "0", "the base rule still anchors to its own head")
  assert.equal(
    phone(".aside .side-close").get("right"),
    "var(--space-4)",
    "the 44px hit box itself moves 16px off the viewport edge, not just the glyph inside it",
  )
  assert.equal(base(".side-head").get("position"), "relative", "the gutter is measured from the drawer head")
})

test("the drawer head is one 16px edge for the brand and the focus title", () => {
  const head = phone(".aside .side-head")
  assert.equal(head.get("padding-left"), "var(--space-4)")
  assert.equal(head.get("padding-right"), "var(--space-4)")
  assert.equal(phone(".page .aside").get("padding-left"), "0", "the sheet adds no second inset under the head")
  assert.equal(phone(".page .aside").get("padding-right"), "0")
  assert.equal(phone(".aside .aside-scroll").get("padding"), "var(--space-2) var(--space-4) 0")
  assert.equal(phone(".aside .side-brand").get("padding-right"), "calc(var(--space-4) + 44px)", "the brand stops before the close box")
})

test("the connection line keeps its words, its single line and its 30px", () => {
  assert.match(
    html,
    /<span class="agent-conn" id="bar-conn">/,
    "the bar carries a connection word before the agent name",
  )
  assert.ok(html.indexOf('id="bar-conn"') < html.indexOf('id="agent-name"'), "the state is read before the identity")
  assert.match(appJs, /els\.barConn\.textContent = conn\.label/, "one setter writes the shared connection label")
  const bar = phone(".bar")
  assert.ok(Number((bar.get("min-height") ?? "").replace("px", "")) <= 30, "the line stays 30px")
  assert.equal(bar.get("flex-wrap"), "nowrap", "the connection line never wraps to a second row")
})

test("the 详情 hit area stays 44 tall on a phone", () => {
  const more = base(".setting-more")
  assert.equal(more.get("min-height"), "24px", "the drawn box stays 24px")
  assert.equal(more.get("min-width"), "44px", "the drawn box is at least a thumb wide")
  assert.equal(base(".setting-more::after").get("inset"), "-12px 0", "the pseudo element reaches 12px above and below")
  const reach = 24 + 2 * 12
  assert.ok(reach >= 44, `the 说明 hit area is ${reach}px tall and the phone floor is 44`)
})

test("a wide screen keeps its rail, its composer edge and its action band", () => {
  assert.equal(tokenPx("--rail-full"), 260, "the desktop rail is 260 wide")
  assert.equal(base(".composer-box").get("border"), "1px solid var(--line)", "the desktop input keeps its 1px outline")
  assert.equal(base(".side-close").get("display"), "none", "the drawer close button belongs to the sheet only")
  assert.equal(base(".setting-notes-wrap").get("padding"), "var(--space-2) var(--space-3)", "the desktop layer keeps its own inset")
  assert.equal(base(".setting-notes").get("-webkit-line-clamp"), undefined, "the desktop note is not clamped")
  const blocks = mediaQueries().filter((query) => query === "max-width: 900px" || query === "max-width: 620px")
  assert.deepEqual(
    [...new Set(blocks)],
    ["max-width: 900px", "max-width: 620px"],
    "the sheet is one 900px block and its 620px companions, with no new breakpoint",
  )
  assert.equal(blocks.length, 4, "the sheet lives in four max-width blocks, not five")
  assert.equal(
    declarationsIn(mediaBodies("(max-width: 900px)"), ".settings-body .setting-notes").size,
    0,
    "the phone block writes nothing on the note: the layer scrolls it whole at every width",
  )
})
