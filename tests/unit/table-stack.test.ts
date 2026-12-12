import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { renderMarkdown } from "../../src/web/public/markdown.js"
import { scanCssDeclarations } from "../support/design-css.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")
const linkedSheets = [...html.matchAll(/<link[^>]+rel="stylesheet"[^>]*href="\/([^"]+\.css)"/g)].map(
  (match) => match[1] as string,
)
const styles = linkedSheets.map((name) => readFileSync(path.join(repoRoot, "src/web/public", name), "utf8")).join("\n")

const PHONE = 390
const WIDE = 1280
const POSITION =
  'side-menu.js:3 ESCAPE_ORDER ["work","sideMenu","jobDrawer","drawer","proposalDrawer","panel"]'
const TABLE = `| 现在的位置 | 管的是什么 |\n| --- | --- |\n| \`${POSITION}\` | 侧边菜单的展开顺序 |\n| \`job-drawer.js:12\` | 抽屉的开合 |`

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" }

function decode(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|#39);/g, (entity, name: string) => ENTITIES[name] ?? entity)
}

function splitSelectors(prelude: string): string[] {
  const parts: string[] = []
  let current = ""
  let depth = 0
  for (const char of prelude) {
    if (char === "(") depth += 1
    if (char === ")") depth = Math.max(0, depth - 1)
    if (char === "," && depth === 0) {
      parts.push(current)
      current = ""
      continue
    }
    current += char
  }
  parts.push(current)
  return parts.map((part) => part.replace(/\s+/g, " ").trim()).filter((part) => part !== "")
}

interface Rule {
  selector: string
  media: string[]
  property: string
  value: string
}

const rules: Rule[] = scanCssDeclarations(styles).flatMap((declaration) => {
  const ancestors = declaration.ancestors
  const prelude = ancestors[ancestors.length - 1] ?? ""
  if (prelude === "" || prelude.startsWith("@")) return []
  return splitSelectors(prelude).map((selector) => ({
    selector,
    media: ancestors.slice(0, -1).filter((part) => part.startsWith("@media")),
    property: declaration.property,
    value: declaration.value,
  }))
})

function active(media: string[], width: number): boolean {
  return media.every((query) => {
    const max = /max-width:\s*(\d+)px/.exec(query)
    if (max) return width <= Number(max[1])
    const min = /min-width:\s*(\d+)px/.exec(query)
    if (min) return width >= Number(min[1])
    return false
  })
}

interface El {
  tag: string
  classes: string[]
  attrs: Record<string, string>
  sibling: boolean
}

function el(tag: string, classes: string[] = [], attrs: Record<string, string> = {}, sibling = false): El {
  return { tag, classes, attrs, sibling }
}

interface Piece {
  compound: string
  combinator: string
}

function pieces(selector: string): Piece[] {
  const out: Piece[] = []
  let compound = ""
  let combinator = " "
  let depth = 0
  const flush = (next: string): void => {
    if (compound !== "") {
      out.push({ compound, combinator })
      compound = ""
      combinator = next
      return
    }
    if (next !== " ") combinator = next
  }
  for (const char of selector.trim()) {
    if (depth === 0 && /\s/.test(char)) {
      flush(" ")
      continue
    }
    if (depth === 0 && (char === ">" || char === "+" || char === "~")) {
      flush(char)
      continue
    }
    if (char === "(") depth += 1
    else if (char === ")") depth = Math.max(0, depth - 1)
    compound += char
  }
  flush(" ")
  return out
}

function compoundMatch(compound: string, element: El, pseudo: string): boolean {
  const split = compound.indexOf("::")
  const pseudoName = split === -1 ? "" : compound.slice(split + 2)
  if (pseudoName !== pseudo) return false
  const body = split === -1 ? compound : compound.slice(0, split)
  const negations = [...body.matchAll(/:not\(([^)]*)\)/g)].map((match) => match[1] ?? "")
  const rest = body.replace(/:not\([^)]*\)/g, "")
  const tag = /^([a-z][a-z0-9-]*)/i.exec(rest)?.[1] ?? ""
  if (tag !== "" && tag.toLowerCase() !== element.tag.toLowerCase()) return false
  const classes = [...rest.matchAll(/\.([a-z0-9-]+)/gi)].map((match) => (match[1] ?? "").toLowerCase())
  if (!classes.every((name) => element.classes.includes(name))) return false
  const attrs = [...rest.matchAll(/\[([a-z0-9-]+)\]/gi)].map((match) => (match[1] ?? "").toLowerCase())
  if (!attrs.every((name) => element.attrs[name] !== undefined)) return false
  const ids = [...rest.matchAll(/#([a-z0-9-]+)/gi)].map((match) => (match[1] ?? "").toLowerCase())
  if (!ids.every((name) => element.attrs.id === name)) return false
  const bare = rest
    .replace(/^([a-z][a-z0-9-]*)/i, "")
    .replace(/\.[a-z0-9-]+/gi, "")
    .replace(/\[[a-z0-9-]+\]/gi, "")
    .replace(/#[a-z0-9-]+/gi, "")
  if (bare !== "") return false
  for (const negation of negations) {
    const name = /\[([a-z0-9-]+)\]/i.exec(negation)?.[1]?.toLowerCase() ?? ""
    if (name !== "" && element.attrs[name] !== undefined) return false
    if (negation.startsWith(".") && element.classes.includes(negation.slice(1).toLowerCase())) return false
  }
  return true
}

function selectorMatch(parts: Piece[], elementPath: El[], index: number, pseudo: string): boolean {
  const piece = parts[parts.length - 1]
  if (piece === undefined) return true
  if (!compoundMatch(piece.compound, elementPath[index] as El, pseudo)) return false
  const before = parts.slice(0, -1)
  if (before.length === 0) return true
  if (piece.combinator === "+") return (elementPath[index] as El).sibling && selectorMatch(before, elementPath, index, "")
  if (piece.combinator === ">") return index > 0 && selectorMatch(before, elementPath, index - 1, "")
  for (let at = index - 1; at >= 0; at -= 1) {
    if (selectorMatch(before, elementPath, at, "")) return true
  }
  return false
}

function used(elementPath: El[], pseudo: string, property: string, width: number): string | undefined {
  let value: string | undefined
  for (const rule of rules) {
    if (rule.property !== property) continue
    if (!active(rule.media, width)) continue
    if (!selectorMatch(pieces(rule.selector), elementPath, elementPath.length - 1, pseudo)) continue
    value = rule.value
  }
  return value
}

function boxSide(value: string, side: "top" | "right" | "bottom" | "left"): string {
  const parts = value.split(/\s+/).filter((part) => part !== "")
  const at = { top: 0, right: 1, bottom: 2, left: 3 }
  if (parts.length === 1) return parts[0] as string
  if (parts.length === 2) return (side === "top" || side === "bottom" ? parts[0] : parts[1]) as string
  if (parts.length === 3) {
    if (side === "top") return parts[0] as string
    if (side === "bottom") return parts[2] as string
    return parts[1] as string
  }
  return parts[at[side]] as string
}

function px(value: string): number {
  return Number.parseFloat(value)
}

function inset(elementPath: El[], side: "left" | "right", width: number): number {
  const direct = used(elementPath, "", `padding-${side}`, width)
  if (direct !== undefined) return px(direct)
  const shorthand = used(elementPath, "", "padding", width)
  return shorthand === undefined ? 0 : px(boxSide(shorthand, side))
}

function tokenNumber(name: string, width: number): number {
  let value: number | undefined
  for (const rule of rules) {
    if (rule.property !== name || !active(rule.media, width)) continue
    value = px(rule.value)
  }
  assert.ok(value !== undefined, `${name} must be declared before a table can be measured`)
  return value
}

function tablePath(): El[] {
  return [
    el("div", ["rows"]),
    el("div", ["row"]),
    el("div", ["row-body"]),
    el("div", ["table-wrap"]),
    el("table"),
  ]
}

function bodyCell(second: boolean, label?: string): El[] {
  const attrs: Record<string, string> = {}
  if (label !== undefined) attrs["data-label"] = label
  return [...tablePath(), el("tbody"), el("tr"), el("td", [], attrs, second)]
}

function headCell(): El[] {
  return [...tablePath(), el("thead"), el("tr"), el("th")]
}

function codeCell(): El[] {
  return [...bodyCell(false, "现在的位置"), el("code")]
}

function renderedCells(): Array<{ attrs: string; text: string }> {
  return [...renderMarkdown(TABLE).matchAll(/<td([^>]*)>([^]*?)<\/td>/g)].map((match) => ({
    attrs: match[1] ?? "",
    text: match[2] ?? "",
  }))
}

function labelOf(attrs: string): string | null {
  const found = /data-label="([^"]*)"/.exec(attrs)
  return found ? decode(found[1] as string) : null
}

function longestRun(text: string): string {
  return text
    .split(/\s+/)
    .reduce((longest, part) => (part.length > longest.length ? part : longest), "")
}

test("the table rules are read in the order the page loads its sheets", () => {
  assert.ok(linkedSheets.includes("styles.css"), "the base table rules come from the page sheet")
  assert.ok(linkedSheets.includes("prose.css"), "the table layout lives in prose.css")
  assert.ok(
    linkedSheets.indexOf("prose.css") > linkedSheets.indexOf("ui.css") &&
      linkedSheets.indexOf("prose.css") > linkedSheets.indexOf("styles.css"),
    "the prose sheet must load after the shared sheet and the page sheet for a cell to win its wrap rule",
  )
})

test("every body cell carries its column header as a data-label", () => {
  const cells = renderedCells()
  assert.equal(cells.length, 4, "the fixture is two rows of two cells")
  assert.deepEqual(
    cells.map((cell) => labelOf(cell.attrs)),
    ["现在的位置", "管的是什么", "现在的位置", "管的是什么"],
  )
  const longest = Math.max(...cells.map((cell) => longestRun(cell.text).length))
  assert.ok(longest >= POSITION.indexOf("]"), "the reported long mono token reaches the cell intact")
  assert.ok((cells[0] as { text: string }).text.includes("<code>"), "the token is still an inline code element")
})

test("a header with inline markup or an empty column labels its cells with plain text", () => {
  const markup = renderMarkdown('| **粗** & "引号" | |\n|---|---|\n| a | b |')
  const cells = [...markup.matchAll(/<td([^>]*)>/g)].map((match) => labelOf(match[1] ?? ""))
  assert.deepEqual(cells, ['粗 & "引号"', null], "the label is the header's text, never its markup, and an empty header labels nothing")
})

test("at 390px a message table stacks into one full width block per cell", () => {
  assert.equal(used(tablePath(), "", "display", PHONE), "block")
  assert.equal(used([...tablePath(), el("tbody")], "", "display", PHONE), "block")
  assert.equal(used([...tablePath(), el("tbody"), el("tr")], "", "display", PHONE), "block")
  assert.equal(used(bodyCell(false), "", "display", PHONE), "block")
  assert.equal(used(bodyCell(false), "", "width", PHONE), "auto")
  assert.equal(used([...tablePath(), el("thead")], "", "display", PHONE), "none")
  assert.equal(used([...bodyCell(false)], "", "border", PHONE), "0")
  assert.equal(used(bodyCell(true), "", "border-top", PHONE), "1px solid var(--line)")
  assert.equal(used(tablePath(), "", "border-radius", PHONE), undefined)
  assert.equal(used([...tablePath(), el("tbody"), el("tr")], "", "border-radius", PHONE), "var(--radius-sm)")
})

test("at 390px each cell is led by its header, so no header can be squeezed to one character", () => {
  assert.equal(used(bodyCell(false, "管的是什么"), "before", "content", PHONE), "attr(data-label)")
  assert.equal(used(bodyCell(false, "管的是什么"), "before", "display", PHONE), "block")
  assert.equal(used(bodyCell(false, "管的是什么"), "before", "font-size", PHONE), "var(--text-small)")
  assert.equal(used(bodyCell(false), "before", "content", PHONE), "none", "a cell with no header draws no label band")
  const labelLine = tokenNumber("--text-small", PHONE)
  const readSize = tokenNumber("--text-read", PHONE)
  const tdPad = inset(bodyCell(false), "left", PHONE)
  const rowInset = inset([el("div", ["rows"])], "left", PHONE)
  const rule = used([...tablePath(), el("tbody"), el("tr")], "", "border", PHONE) ?? ""
  const stroke = px(rule)
  const available = PHONE - 2 * rowInset - 2 * stroke - 2 * tdPad
  const header = "管的是什么"
  assert.ok(header.length * readSize < available, `a ${header.length} character header at ${readSize}px fits the ${available}px cell it owns`)
  assert.ok(labelLine <= readSize, "the label line never outgrows the text it labels")
})

test("a long mono token cannot widen the stacked table past the phone", () => {
  const readSize = tokenNumber("--text-read", PHONE)
  const tdPad = inset(bodyCell(false), "left", PHONE)
  const rowInset = inset([el("div", ["rows"])], "left", PHONE)
  const stroke = px(used([...tablePath(), el("tbody"), el("tr")], "", "border", PHONE) ?? "")
  const available = PHONE - 2 * rowInset - 2 * stroke - 2 * tdPad
  const run = longestRun(decode(renderedCells()[0]?.text ?? ""))
  assert.ok(run.length * readSize * 0.6 > available, `the ${run.length} character mono run is wider than the ${available}px cell`)
  assert.equal(used(codeCell(), "", "overflow-wrap", PHONE), "anywhere")
  assert.equal(used(codeCell(), "", "white-space", PHONE), "pre-wrap")
  assert.equal(used(tablePath(), "", "display", PHONE), "block", "a block table is as wide as its container, never wider")
})

test("a wide screen keeps the table a table, only a breaking strategy is added", () => {
  assert.notEqual(used(tablePath(), "", "display", WIDE), "block")
  assert.notEqual(used([...tablePath(), el("tbody"), el("tr")], "", "display", WIDE), "block")
  assert.notEqual(used(bodyCell(false), "", "display", WIDE), "block")
  assert.notEqual(used([...tablePath(), el("thead")], "", "display", WIDE), "none")
  assert.equal(used(bodyCell(false), "", "border", WIDE), "1px solid var(--line)")
  assert.equal(used(bodyCell(false), "", "padding", WIDE), "8px 12px")
  assert.equal(used(bodyCell(true), "", "border-top", WIDE), undefined)
  assert.equal(used(headCell(), "", "background", WIDE), "var(--code-bg)")
  assert.equal(used(bodyCell(false, "管的是什么"), "before", "content", WIDE), undefined)
  assert.equal(used(codeCell(), "", "overflow-wrap", WIDE), "anywhere")
})

test("no width drops the breaking strategy a cell needs to stay inside the viewport", () => {
  for (const width of [390, 620, 900, 1280]) {
    assert.equal(used(bodyCell(false), "", "overflow-wrap", width), "anywhere", `a cell wraps inside words at ${width}px`)
    assert.equal(used(headCell(), "", "overflow-wrap", width), "anywhere", `a header wraps inside words at ${width}px`)
    assert.equal(used(codeCell(), "", "overflow-wrap", width), "anywhere", `inline code wraps inside words at ${width}px`)
    assert.notEqual(used(bodyCell(false), "", "white-space", width), "nowrap", `a cell never prints on one unbreakable line at ${width}px`)
    assert.notEqual(used(tablePath(), "", "white-space", width), "nowrap", `a table never pins its columns at ${width}px`)
  }
})
