import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
const appJs = readFileSync(path.join(repoRoot, "src/web/public/app.js"), "utf8")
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

test("a setting note is drawn inline and clamped to two lines", () => {
  const drawn = phone(".settings-body .setting-notes")
  assert.equal(drawn.get("display"), "-webkit-box", "a phone draws the note, it does not hide it behind a button")
  assert.equal(drawn.get("-webkit-box-orient"), "vertical", "the clamp only stacks vertically")
  assert.equal(drawn.get("-webkit-line-clamp"), "2", "two lines is the ceiling")
  assert.equal(drawn.get("overflow"), "hidden", "the third line is clipped, not scrolled")
  const opened = phone(".settings-body .setting-notes.is-open")
  assert.equal(opened.get("display"), "block", "the opened note leaves the clamp")
  assert.equal(opened.get("overflow"), "visible")
  const note = base(".setting-notes")
  assert.equal(note.get("display"), undefined, "the base note carries no display, so nothing overrides the clamp")
  assert.equal(note.get("flex"), "1 1 auto", "the note takes the line and the action sits beside it")
  assert.equal(note.get("min-width"), "0")
  assert.equal(
    /\.setting-notes\s*\{[^{}]*display:\s*none/.test(styles),
    false,
    "a display:none on the note is what made -webkit-line-clamp a dead rule",
  )
  assert.equal(
    appJs.includes("SETTING_NOTES_INLINE_MAX"),
    false,
    "a character count says nothing about how many lines a note takes",
  )
  assert.match(appJs, /text\.scrollHeight/, "the fold decision is the rendered line count")
  assert.match(appJs, /text\.clientHeight/)
})

test("详情 shares the notes line and exists only when the note runs past it", () => {
  const wrap = base(".setting-notes-wrap")
  assert.equal(wrap.get("display"), "flex", "the note and its action are one line")
  assert.equal(wrap.get("align-items"), "flex-start", "both boxes start at the same y, so 详情 rides the note's top edge")
  assert.equal(wrap.get("gap"), "var(--space-2)")
  assert.equal(wrap.get("min-width"), "0")
  assert.equal(base(".setting-notes-wrap [hidden]").get("display"), "none", "a hidden 详情 leaves no slot on the line")
  assert.equal(base(".setting-more").get("flex"), "0 0 auto", "the note may not squeeze 详情")
  assert.match(appJs, /entry\.wrap\.append\(entry\.toggle\)/, "on a phone 详情 is mounted on the notes line")
  assert.match(
    appJs,
    /toggle\.hidden = notes === "" \|\| !\(open \|\| settingNotesClips\(text\)\)/,
    "详情 is shown exactly when the note overflows two lines, or when the row is already open",
  )
  assert.match(appJs, /meta\.insertBefore\(entry\.toggle/, "above 900px 详情 goes back to the head of the meta line")
})

test("a row with no meta and no notes draws no action band", () => {
  const collapsed = phone(".settings-body .setting-bar:not(:has(> :not([hidden])))")
  assert.equal(collapsed.get("display"), "none", "an empty band would spend 44px on nothing")
  assert.equal(base(".setting-bar").get("min-height"), "44px", "a band that does carry words keeps the 44px press target")
  assert.equal(phone(".settings-body .setting-notes-wrap").get("padding-top"), "0", "the collapsed band leaves no step of its own")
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
  assert.match(appJs, /els\.barConn\.textContent = ok \? "已连接" : "连接断开"/, "one boolean writes both states")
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
  assert.ok(reach >= 44, `the 详情 hit area is ${reach}px tall and the phone floor is 44`)
})

test("a wide screen keeps its rail, its composer edge and its action band", () => {
  assert.equal(tokenPx("--rail-full"), 320, "the desktop rail is still 320 wide")
  assert.equal(base(".composer-box").get("border"), "1px solid var(--line)", "the desktop input keeps its 1px outline")
  assert.equal(base(".side-close").get("display"), "none", "the drawer close button belongs to the sheet only")
  assert.equal(base(".setting-notes-wrap").get("padding-top"), "var(--space-2)", "the desktop notes keep their offset")
  assert.equal(base(".setting-notes").get("-webkit-line-clamp"), undefined, "the desktop note is not clamped")
  const blocks = mediaQueries().filter((query) => query === "max-width: 900px" || query === "max-width: 620px")
  assert.deepEqual(
    [...new Set(blocks)],
    ["max-width: 900px", "max-width: 620px"],
    "the sheet is one 900px block and its 620px companions, with no new breakpoint",
  )
  assert.equal(blocks.length, 4, "the sheet lives in four max-width blocks, not five")
  assert.equal(
    declarationsIn(mediaBodies("(max-width: 900px)"), ".settings-body .setting-notes").get("display"),
    "-webkit-box",
    "the clamp is the only display the note takes on a phone",
  )
})
