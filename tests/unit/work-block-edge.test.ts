import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const stripComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, "")
const styles = stripComments(readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8"))
const workCss = stripComments(readFileSync(path.join(repoRoot, "src/web/public/work.css"), "utf8"))
const memoryCss = stripComments(readFileSync(path.join(repoRoot, "src/web/public/memory.css"), "utf8"))
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")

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

const base = withoutMedia(styles)
const baseWork = withoutMedia(workCss)
const baseMemory = withoutMedia(memoryCss)
const phone = mediaBodies("(max-width: 900px)", styles)
const narrow = mediaBodies("(max-width: 620px)", styles)
const sheet = mediaBodies("(max-width: 919px)", workCss)

const EDGE = "var(--space-4)"

test("the focus form's input is the block, and the save action rides its right end", () => {
  assert.deepEqual(inlinePad(declared(base, ".focus-add")), { left: "0", right: "0" }, "the form spends no second inset")
  assert.deepEqual(inlinePad(declared(phone, ".focus-add")), { left: "0", right: "0" })
  assert.equal(declared(base, ".focus-input").get("width"), "100%", "the input fills the block instead of floating inside it")
  assert.equal(
    declared(phone, ".side-menu-panel .focus-input").get("padding"),
    "var(--space-2) 0",
    "on the phone the field's own gutter is vertical, so its text starts on the page edge too",
  )
  assert.equal(
    declared(narrow, ".side-menu-panel .focus-input").get("padding-right"),
    "52px",
    "the narrow field reserves the save action's 44px plus 8px of air, so the text never runs under it",
  )
  const submit = declared(narrow, ".focus-submit")
  assert.equal(submit.get("position"), "absolute", "the save action is placed on the field, not laid out as a second row")
  assert.equal(submit.get("right"), "0", "the action ends on the field's own right edge")
  assert.equal(submit.get("width"), "44px", "the phone hit target is 44px wide")
  assert.equal(submit.get("height"), "44px", "the phone hit target is 44px tall")
  assert.equal(submit.get("border"), "0", "no second border: the save action is text on the field, not a box on a box")
  assert.equal(submit.get("background"), "transparent", "no second fill either")
})

test("a section line draws its text on the block edge, not 8px inside it", () => {
  for (const selector of [".panel-note", ".panel-empty", ".focus-wait-head", ".focus-run-head", ".focus-add"]) {
    assert.deepEqual(
      inlinePad(declared(base, selector)),
      { left: "0", right: "0" },
      `${selector} must not add a horizontal inset of its own`,
    )
  }
  for (const selector of [".focus-unread-head", ".focus-answered-toggle", ".recent-jobs-toggle"]) {
    const pad = inlinePad(declared(baseWork, selector))
    assert.equal(pad.left, "0", `${selector} starts on the same edge as the rows`)
    assert.equal(pad.right, "var(--space-2)", `${selector} keeps the action column's 8px inset`)
  }
})

test("every block in a page body starts on the one 16px edge", () => {
  const body = inlinePad(declared(sheet, '.aside[data-view="work"] .work-body'))
  assert.deepEqual(body, { left: EDGE, right: EDGE }, "the page body spends the one 16px inset")
  assert.deepEqual(
    inlinePad(declared(sheet, '.aside[data-view="work"] .work-detail')),
    { left: EDGE, right: EDGE },
    "a second-level page spends the same one",
  )
  const blocks = [
    ".side-menu-panel .focus-item",
    ".side-menu-panel .focus-unread-head",
    ".side-menu-panel .focus-unread-row",
    ".side-menu-panel .recent-job",
    ".side-menu-panel .memory-item",
    ".side-menu-panel .drawer-search",
    ".side-menu-panel .worker-item",
  ]
  for (const selector of blocks) {
    assert.equal(inlinePad(declared(phone, selector)).left, "0", `${selector} adds no second left inset to the body's 16px`)
  }
})

test("the phone's right action column is one edge, on the page body's right end", () => {
  const body = inlinePad(declared(sheet, '.aside[data-view="work"] .work-body'))
  assert.equal(body.right, EDGE, "the body keeps its one right inset")
  for (const selector of [
    ".side-menu-panel .focus-item",
    ".side-menu-panel .focus-unread-head",
    ".side-menu-panel .focus-unread-row",
    ".side-menu-panel .recent-job",
    ".side-menu-panel .memory-item",
    ".side-menu-panel .drawer-search",
  ]) {
    assert.equal(inlinePad(declared(phone, selector)).right, "0", `${selector} ends its action column on the body's right edge`)
  }
  assert.equal(declared(phone, ".side-menu-panel .worker-item").get("padding-left"), "0", "the worker row starts on the page edge")
  assert.equal(sides(declared(base, ".worker-item").get("padding") ?? "0").right, "48px", "the worker row still reserves the stop lane")
  assert.equal(declared(phone, ".side-menu-panel .worker-stop").get("right"), "0", "the stop itself ends on the body's right edge")
})

test("the desktop keeps one 8px action inset across every page", () => {
  assert.equal(inlinePad(declared(base, ".focus-item")).right, "var(--space-2)", "the focus row insets its right action by the one 8px")
  assert.equal(inlinePad(declared(baseWork, ".recent-job")).right, "8px", "a recent job insets its right action by the one 8px")
  for (const selector of [".focus-unread-head", ".focus-unread-row"]) {
    assert.equal(inlinePad(declared(baseWork, selector)).right, "var(--space-2)", `${selector} insets its right action by the one 8px`)
  }
  assert.equal(inlinePad(declared(base, ".drawer-search")).right, "8px", "the memory search band uses the same 8px action inset")
  assert.equal(inlinePad(declared(baseMemory, ".memory-item")).right, "8px", "a memory row uses the same 8px action inset")
  assert.equal(declared(base, ".worker-stop").get("right"), "8px", "the worker stop uses the same 8px action inset")
  for (const selector of [".focus-unread-all", ".focus-unread-ack", ".focus-unread-jump"]) {
    assert.equal(
      inlinePad(declared(baseWork, selector)).right,
      "0",
      `${selector} ends its label on the action column instead of a padding past it`,
    )
  }
})

test("a memory page's search, rows and empty line all start on the page edge", () => {
  assert.deepEqual(inlinePad(declared(base, ".drawer-search")), { left: "0", right: "8px" }, "the search band is a block on the edge with the one action inset")
  assert.deepEqual(inlinePad(declared(baseMemory, ".memory-list")), { left: "0", right: "0" }, "the list adds no second inset")
  assert.deepEqual(inlinePad(declared(baseMemory, ".memory-item")), { left: "0", right: "8px" }, "a memory row starts on the edge and ends its action on the 8px line")
  assert.deepEqual(inlinePad(declared(base, ".panel-empty")), { left: "0", right: "0" }, "the empty line shares the edge")
})

test("a chain child keeps the block edge and indents only its title", () => {
  assert.equal(declared(base, ".focus-item.is-chain-child").get("margin-left"), undefined, "a child row is not shifted")
  assert.equal(declared(base, '.focus-item[data-chain-depth="3"]').get("margin-left"), undefined, "a third step is not shifted either")
  assert.equal(
    declared(base, ".focus-item.is-chain-child .focus-body").get("padding-left"),
    "16px",
    "the child's body takes the first indent",
  )
  assert.equal(
    declared(base, '.focus-item[data-chain-depth="3"] .focus-body').get("padding-left"),
    "28px",
    "the third step indents its body, never its row",
  )
  assert.equal(declared(base, ".focus-chain-more").get("margin-left"), "0", "the folded tail is a block on the page edge too")
})

test("the settings page spends the same 16px page margin through its own blocks", () => {
  for (const selector of [
    '.work-page[data-work-page="settings"] .settings-tools',
    '.work-page[data-work-page="settings"] .settings-body',
    ".settings-system",
  ]) {
    assert.equal(inlinePad(declared(baseWork, selector)).left, EDGE, `${selector} starts on the page margin`)
  }
  assert.deepEqual(
    inlinePad(declared(base, ".settings-about")),
    { left: EDGE, right: EDGE },
    "关于 spends the page margin itself",
  )
})

test("the five pages are the ones the rule covers", () => {
  const pages = [...html.matchAll(/data-work-page="([a-z]+)"/g)].map((match) => match[1])
  assert.deepEqual(pages, ["focus", "worker", "memory", "observe", "settings"], "one rule, five pages, no sixth page hiding")
})
