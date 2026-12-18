import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

function read(name: string): string {
  return readFileSync(path.join(repoRoot, "src/web/public", name), "utf8")
}

type Declarations = Map<string, string>

interface Rule {
  selectors: string[]
  media: string[]
  declarations: Declarations
}

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "")
}

function blockEnd(css: string, open: number): number {
  let depth = 0
  for (let index = open; index < css.length; index += 1) {
    const char = css[index]
    if (char === '"' || char === "'") {
      index += 1
      while (index < css.length && css[index] !== char) {
        if (css[index] === "\\") index += 1
        index += 1
      }
      continue
    }
    if (char === "{") depth += 1
    else if (char === "}") {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return css.length
}

function splitSelectors(prelude: string): string[] {
  const selectors: string[] = []
  let depth = 0
  let start = 0
  for (let index = 0; index < prelude.length; index += 1) {
    if (prelude[index] === "(") depth += 1
    else if (prelude[index] === ")") depth -= 1
    else if (prelude[index] === "," && depth === 0) {
      selectors.push(prelude.slice(start, index))
      start = index + 1
    }
  }
  selectors.push(prelude.slice(start))
  return selectors.map((selector) => selector.trim().replace(/\s+/g, " "))
}

function declarationsOf(body: string): Declarations {
  const declarations: Declarations = new Map()
  for (const part of body.split(";")) {
    const colon = part.indexOf(":")
    if (colon === -1) continue
    const property = part.slice(0, colon).trim().toLowerCase()
    const value = part.slice(colon + 1).trim()
    if (property !== "" && value !== "") declarations.set(property, value)
  }
  return declarations
}

function parseRules(css: string, media: string[] = []): Rule[] {
  const rules: Rule[] = []
  const source = stripComments(css)
  let index = 0
  while (index < source.length) {
    while (index < source.length && /[\s;]/.test(source[index] ?? "")) index += 1
    if (index >= source.length) break
    const start = index
    while (index < source.length && source[index] !== "{" && source[index] !== "}") index += 1
    if (source[index] === "}") {
      index += 1
      continue
    }
    if (index >= source.length) break
    const prelude = source.slice(start, index).trim().replace(/\s+/g, " ")
    const end = blockEnd(source, index)
    const body = source.slice(index + 1, end)
    index = end + 1
    if (prelude.startsWith("@media")) rules.push(...parseRules(body, [...media, prelude]))
    else if (!prelude.startsWith("@")) rules.push({ selectors: splitSelectors(prelude), media, declarations: declarationsOf(body) })
  }
  return rules
}

function baseDeclarations(css: string, selector: string): Declarations {
  const matches = parseRules(css).filter((rule) => rule.media.length === 0 && rule.selectors.includes(selector))
  assert.ok(matches.length > 0, `${selector} has a top-level rule`)
  const declarations: Declarations = new Map()
  for (const rule of matches) for (const [property, value] of rule.declarations) declarations.set(property, value)
  return declarations
}

function hoverDeclarations(css: string, selector: string): Declarations {
  const matches = parseRules(css).filter((rule) => rule.selectors.includes(selector))
  assert.equal(matches.length, 1, `${selector} has one matching hover rule`)
  assert.match(matches[0]!.media.at(-1) ?? "", /^@media \(hover: hover\)$/, `${selector} is gated to hover devices`)
  return matches[0]!.declarations
}

function assertCard(css: string, selector: string): void {
  const declarations = baseDeclarations(css, selector)
  assert.equal(declarations.get("background"), "var(--card-bg)", `${selector} fills with the card ground`)
  assert.equal(declarations.has("background-color"), false, `${selector} declares one background`)
  assert.equal(declarations.has("box-shadow"), false, `${selector} has no shadow`)
  const border = declarations.get("border")
  assert.ok(border === undefined || border === "0" || border === "none", `${selector} has no visible border`)
  const visible = [...declarations].filter(([property, value]) => property.startsWith("border") && !property.startsWith("border-radius") && /\b1px\b/.test(value))
  assert.deepEqual(visible, [], `${selector} has no 1px border`)
}

function assertHover(css: string, selector: string): void {
  const declarations = hoverDeclarations(css, selector)
  assert.equal(declarations.get("background"), "var(--card-bg-hover)", `${selector} uses the hover fill`)
  assert.equal(declarations.has("border-color"), false, `${selector} has no hover border`)
  assert.equal(declarations.has("box-shadow"), false, `${selector} has no hover shadow`)
  assert.equal(declarations.has("transform"), false, `${selector} has no hover movement`)
}

const preview = read("preview.css")
const revamp = read("revamp.css")
const skeleton = read("skeleton.css")
const styles = read("styles.css")

test("the preview file card is a borderless card-fill button with gated hover", () => {
  assertCard(preview, ".preview-card")
  assertHover(preview, ".preview-card:hover")
})

test("the role cards, skeleton cards and revamp overlays fill with the card token", () => {
  for (const selector of [".role-card", ".role-skeleton", ".role-form-skeleton", ".rv-palette", ".rv-shortcuts"]) assertCard(revamp, selector)
  assertHover(revamp, ".role-card:hover")
})

test("the work skeleton cards carry the card fill without borders", () => {
  for (const selector of [".ws-job-tool", ".ws-agent-card", ".ws-agent-tool", ".ws-focus-card", ".ws-role-card"]) assertCard(skeleton, selector)
})

test("the drawer box and worker cards fill with the card token and gate hover", () => {
  assertCard(styles, ".drawer-box")
  assertCard(styles, ".worker-item")
  assertHover(styles, ".worker-item:hover")
})
