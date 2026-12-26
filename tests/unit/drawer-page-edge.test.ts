import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const stripComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, "")
const styles = stripComments(readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8"))
const workCss = stripComments(readFileSync(path.join(repoRoot, "src/web/public/work.css"), "utf8"))
const sheetCss = stripComments(readFileSync(path.join(repoRoot, "src/web/public/sheet.css"), "utf8"))
const focusCss = stripComments(readFileSync(path.join(repoRoot, "src/web/public/focus-question.css"), "utf8"))
const treeCss = stripComments(readFileSync(path.join(repoRoot, "src/web/public/agent-tree.css"), "utf8"))
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")
const workJs = readFileSync(path.join(repoRoot, "src/web/public/work.js"), "utf8")

type Rule = { selectors: string[]; body: string }

function rulesIn(source: string): Rule[] {
  const found: Rule[] = []
  let depth = 0
  let start = 0
  let open = -1
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] === "{") {
      if (depth === 0) open = index
      depth += 1
    } else if (source[index] === "}") {
      depth -= 1
      if (depth === 0 && open >= 0) {
        const prelude = source.slice(start, open).trim()
        if (!prelude.startsWith("@")) {
          found.push({
            selectors: prelude.split(",").map((part) => part.trim()),
            body: source.slice(open + 1, index),
          })
        }
        start = index + 1
        open = -1
      }
    }
  }
  return found
}

function mediaBodies(query: string, source: string): string {
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const opener = new RegExp(`@media ${escaped} \\{`, "g")
  let out = ""
  for (const match of source.matchAll(opener)) {
    const start = (match.index ?? 0) + match[0].length
    let depth = 1
    let index = start
    while (index < source.length && depth > 0) {
      if (source[index] === "{") depth += 1
      else if (source[index] === "}") depth -= 1
      index += 1
    }
    out += source.slice(start, index - 1)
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

function declarations(body: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const chunk of body.split(";")) {
    const colon = chunk.indexOf(":")
    if (colon <= 0) continue
    found.set(chunk.slice(0, colon).trim().toLowerCase(), chunk.slice(colon + 1).trim())
  }
  return found
}

function declared(source: string, selector: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const rule of rulesIn(source)) {
    if (!rule.selectors.includes(selector)) continue
    for (const [property, value] of declarations(rule.body)) found.set(property, value)
  }
  return found
}

function sides(value: string): { top: string; right: string; bottom: string; left: string } {
  const parts = value.trim().split(/\s+/)
  const top = parts[0] ?? "0"
  const right = parts[1] ?? top
  const bottom = parts[2] ?? top
  const left = parts[3] ?? right
  return { top, right, bottom, left }
}

function inlinePad(rule: Map<string, string>): { left: string; right: string } {
  const shorthand = rule.get("padding")
  const fromShorthand = shorthand === undefined ? { left: "0", right: "0" } : sides(shorthand)
  return {
    left: rule.get("padding-left") ?? fromShorthand.left,
    right: rule.get("padding-right") ?? fromShorthand.right,
  }
}

function token(name: string): number {
  const match = styles.match(new RegExp(`^\\s*${name}:\\s*(\\d+)px;$`, "m"))
  assert.ok(match, `styles.css declares no ${name}`)
  return Number(match[1])
}

const base = withoutMedia(styles)
const baseWork = withoutMedia(workCss)
const phone = mediaBodies("(max-width: 900px)", styles)
const sheet = mediaBodies("(max-width: 919px)", workCss)
const sheetPhone = mediaBodies("(max-width: 919px)", sheetCss)
const sheetWide = mediaBodies("(min-width: 901px)", sheetCss)
const phoneWork = mediaBodies("(max-width: 900px)", workCss)

const EDGE = token("--space-4")
assert.equal(EDGE, 16, "the shared page margin is the 16px rung")

function iconEdge(pad: string, button: number, glyph: number): number {
  assert.match(pad, /^\d+px$/, `expected a plain px pad, got ${pad}`)
  return Number.parseFloat(pad) + (button - glyph) / 2
}

const iconBox = token("--space-4")
const iconSize = 24

test("the menu layer spends the one 16px inset inside the sheet", () => {
  const scroll = declared(phone, ".aside .aside-scroll")
  assert.deepEqual(inlinePad(scroll), { left: "var(--space-4)", right: "var(--space-4)" })
  assert.equal(inlinePad(declared(phone, ".aside .side-head")).left, "var(--space-4)", "the sheet head shares the row edge")
  assert.equal(inlinePad(declared(phone, ".aside-scroll .side-title")).left, "0", "a menu row adds no inset of its own")
  assert.equal(
    inlinePad(declared(phone, ".aside-scroll .side-menu-panel")).left,
    "0",
    "the list inside the row does not add a second one either",
  )
})

test("the work column nested in the sheet adds no second inset", () => {
  assert.match(workJs, /const ASIDE_SCROLL = "\.aside-scroll"/, "work.js still mounts the column in the rail's scroll area")
  assert.match(workJs, /scroll\.appendChild\(work\)/, "the column is a child of the 16px scroll area, not of the sheet")
  const nested = declared(sheet, '.aside[data-view="work"] .aside-scroll')
  assert.deepEqual(
    inlinePad(nested),
    { left: "0", right: "0" },
    "with the column mounted inside the scroll area, that area hands its inset to the page instead of stacking a second one",
  )
})

test("the phone work sheet wears the column ground so the card faces read as cards", () => {
  const wide = declared(baseWork, ".work")
  assert.equal(wide.get("background"), "var(--bg)", "above 919px the work column sits on the page ground")
  const surface = declared(sheetPhone, ".aside.sheet").get("background")
  assert.equal(surface, wide.get("background"), "every phone sheet shares the same ground so cards read as cards")
  const nested = declared(sheet, '.aside[data-view="work"] .work').get("background")
  assert.equal(nested, "transparent", "the nested column adds no second ground over the sheet")
  for (const [source, selector] of [
    [base, ".worker-item"],
    [focusCss, '.focus-item[data-card="large"]'],
    [treeCss, ".worker-root"],
  ] as const) {
    const face = declared(source, selector).get("background") ?? ""
    assert.match(face, /^var\(--/, `${selector} keeps a token card face`)
    assert.notEqual(face, surface, `${selector} stays off the sheet ground so the card edge reads`)
  }
})

test("the work head keeps the shared 16px edge on desktop and in the phone sheet", () => {
  const wideHead = inlinePad(declared(sheetWide, ".work-head"))
  assert.equal(wideHead.left, "var(--space-4)", "the desktop work head shares the 16px sheet edge")
  const wide = iconEdge(`${token("--space-4")}px`, Number.parseFloat(String(declared(base, ".icon-btn").get("width"))), iconSize)
  assert.equal(wide, 24, "the 40px desktop chip centres its 24px icon on the shared edge")

  const phoneHead = declared(sheetPhone, '.aside[data-view="work"] .work-head')
  assert.equal(phoneHead.get("padding"), "0 var(--space-4)", "the phone head keeps the shared 16px pad")
  assert.equal(sides(String(phoneHead.get("padding"))).left, "var(--space-4)", "the phone head uses the 16px rung")
  const tight = iconEdge(
    `${EDGE}px`,
    Number.parseFloat(String(declared(phone, ".icon-btn").get("width"))),
    iconSize,
  )
  assert.equal(tight, 26, "the 44px touch chip centres its 24px icon on the shared 16px edge")
})

test("every second-level page body keeps that 16px left and right edge", () => {
  for (const selector of ['.aside[data-view="work"] .work-body', '.aside[data-view="work"] .work-detail']) {
    assert.deepEqual(
      inlinePad(declared(sheet, selector)),
      { left: "var(--space-4)", right: "var(--space-4)" },
      `${selector} carries the page margin once`,
    )
  }
  const pages = [...html.matchAll(/data-work-page="([a-z]+)"/g)].map((match) => match[1])
  assert.deepEqual(
    pages,
    ["focus", "job", "memory", "observe", "roles", "machines", "capabilities", "triggers", "settings"],
    "the seven pages share one head, one body and therefore one margin",
  )
  assert.match(workJs, /const WORK_NAMES = \["focus", "job", "memory", "observe", "roles", "machines", "capabilities", "triggers", "settings"\]/)
  for (const page of pages) {
    const start = html.indexOf(`data-work-page="${page}"`)
    const end = html.indexOf("data-work-page=", start + 1)
    assert.ok(start > 0, `${page} lost its page`)
    const body = html.slice(start, end > start ? end : html.length)
    assert.match(body, /class="work-body/, `${page} draws its rows in the shared work body`)
  }
})

test("the settings page keeps the same margin through its own narrower boxes", () => {
  const tools = inlinePad(declared(baseWork, '.work-page[data-work-page="settings"] .settings-tools'))
  assert.equal(tools.left, "var(--space-4)", "the tool row lands on the page edge")
  const body = inlinePad(declared(baseWork, '.work-page[data-work-page="settings"] .settings-body'))
  assert.equal(body.left, "var(--space-4)", "and so does the row list")
  const system = inlinePad(declared(baseWork, ".settings-system"))
  assert.equal(system.left, "var(--space-4)", "the system block is a section of the same page")
  const about = inlinePad(declared(base, ".settings-about"))
  assert.deepEqual(about, { left: "var(--space-4)", right: "var(--space-4)" }, "关于 spends the page margin itself")
  assert.equal(
    declared(mediaBodies("(max-width: 900px)", styles), ".aside-scroll .settings-about").size,
    0,
    "no phone rule takes the page margin back off it",
  )
  assert.equal(
    inlinePad(declared(baseWork, ".settings-search")).left,
    "var(--space-4)",
    "the search band lands on the same page edge",
  )
  assert.equal(declared(phoneWork, ".settings-rail").size, 0, "the phone bottom bar left the settings page")
})
