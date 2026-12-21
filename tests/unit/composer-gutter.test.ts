import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const publicDir = path.join(repoRoot, "src/web/public")

const GUTTER_FORMULA = "max(var(--space-5), calc((100% - var(--content-max)) / 2))"

const RAIL = 260

const WORK = 440

type Block = { query: string; body: string }

type Rule = { selectors: string[]; declarations: string }

type Sheet = { rules: Rule[]; media: Block[] }

function read(file: string): string {
  return readFileSync(path.join(repoRoot, file), "utf8")
}

function cssFiles(): string[] {
  return readdirSync(publicDir).filter((name) => name.endsWith(".css")).sort()
}

function readPublic(name: string): string {
  return readFileSync(path.join(publicDir, name), "utf8")
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "")
}

function mediaBlocks(source: string): Block[] {
  const blocks: Block[] = []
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

function withoutMediaBlocks(source: string): string {
  let out = ""
  let cursor = 0
  const opener = /@media\s*[^{]+\{/g
  for (let match = opener.exec(source); match; match = opener.exec(source)) {
    let depth = 1
    let index = opener.lastIndex
    while (index < source.length && depth > 0) {
      if (source[index] === "{") depth += 1
      else if (source[index] === "}") depth -= 1
      index += 1
    }
    out += source.slice(cursor, match.index)
    cursor = index
    opener.lastIndex = index
  }
  return out + source.slice(cursor)
}

function rules(body: string): Rule[] {
  const parsed: Rule[] = []
  const rule = /([^{}]+)\{([^{}]*)\}/g
  for (let match = rule.exec(body); match; match = rule.exec(body)) {
    const declarations = match[2]
    if (declarations === undefined) continue
    const selectors = match[1].split(",").map((one) => one.replace(/\s+/g, " ").trim()).filter((one) => one.length > 0)
    parsed.push({ selectors, declarations })
  }
  return parsed
}

function parseStyles(source: string): Sheet {
  const clean = stripComments(source)
  return { rules: rules(withoutMediaBlocks(clean)), media: mediaBlocks(clean) }
}

function declarationsFor(selector: string, sheet: Sheet): string[] {
  return sheet.rules.filter((rule) => rule.selectors.includes(selector)).map((rule) => rule.declarations)
}

function declarationValue(declarations: string[], property: string): string | undefined {
  const pattern = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`)
  for (const block of declarations) {
    const match = pattern.exec(block)
    if (match?.[1] !== undefined) return match[1].replace(/\s+/g, " ").trim()
  }
  return undefined
}

function mediaBody(sheet: Sheet, query: string): string {
  const block = sheet.media.find((one) => one.query === query)
  assert.ok(block, `no @media ${query} block`)
  return block.body
}

function pixels(source: string, token: string): number {
  const match = new RegExp(`${token}:\\s*(\\d+(?:\\.\\d+)?)px\\s*;`).exec(source)
  const value = match?.[1]
  assert.ok(value !== undefined, `${token} is not a px token in :root`)
  return Number(value)
}

function gutterFor(column: number, floor: number, contentMax: number): number {
  return Math.max(floor, (column - contentMax) / 2)
}

function composerBox(column: number, floor: number, contentMax: number): number {
  return column - 2 * gutterFor(column, floor, contentMax)
}

test("the composer's gutter measures the column it divides, never the viewport", () => {
  const declared = new Map<string, string[]>()
  for (const file of cssFiles()) {
    for (const match of readPublic(file).matchAll(/--space-gutter:\s*([^;]+);/g)) {
      const value = match[1]?.replace(/\s+/g, " ").trim() ?? ""
      declared.set(file, [...(declared.get(file) ?? []), value])
    }
  }
  assert.deepEqual(
    [...declared.keys()].sort(),
    ["styles.css"],
    "the gutter is declared once, where :root holds it: a component that copied the formula would be a second truth, and a percentage token resolves against the element that spends it whoever declared it",
  )
  const offenders = [...declared.entries()].flatMap(([file, values]) =>
    values.filter((value) => value !== GUTTER_FORMULA).map((value) => `${file}: --space-gutter: ${value}`),
  )
  assert.deepEqual(
    offenders,
    [],
    `every gutter is ${GUTTER_FORMULA}: a 100vw form subtracts the rail but not the work column, and a 100% form resolves against the element that spends it`,
  )
  for (const value of [...declared.values()].flat()) {
    for (const viewport of ["100vw", "var(--rail)", "var(--work)", "100vh"]) {
      assert.equal(value.includes(viewport), false, `the gutter must not be measured against ${viewport}`)
    }
  }
  const styles = read("src/web/public/styles.css")
  assert.equal(
    declarationValue(declarationsFor(":root", parseStyles(styles)), "--space-gutter"),
    GUTTER_FORMULA,
    "styles.css declares it once, in the token block §7 names, and every palette inherits that one value",
  )
})

test("the column leaves the composer the content width at every width the work column opens on", () => {
  const styles = read("src/web/public/styles.css")
  const floor = pixels(styles, "--space-5")
  const contentMax = pixels(styles, "--content-max")
  assert.equal(contentMax, 720, "the reading column is 720px, the width the gutter is spent around")
  assert.deepEqual(
    [1440, 1699, 1920].map((width) => composerBox(width - RAIL - WORK, floor, contentMax)),
    [692, 720, 720],
    "with the work column open the chat column is W-700 wide: 740 at 1440 floors at the 24px gutter, 999 at 1699 and 1220 at 1920 keep all 720px of content",
  )
  assert.deepEqual(
    [1440, 1699, 1920].map((width) => width - RAIL - WORK - 2 * gutterFor(width - RAIL, floor, contentMax)),
    [280, 280, 280],
    "the viewport form's closed form is 280px at any width, because (W-700) - (W-980) cancels the window; the 280 is the small strip the user reported",
  )
  assert.deepEqual(
    [1440, 1699, 1920].map((width) => composerBox(width - RAIL, floor, contentMax)),
    [720, 720, 720],
    "a closed work column spends the gutter on the whole conversation column and keeps the full reading width",
  )
})

test("a preview keeps the work column in the grid as a docked right column", () => {
  const source = read("src/web/public/work.css")
  const sheet = parseStyles(source)
  assert.equal(source.includes("@media (max-width: 1719px)"), false, "the exclusive column break is gone")
  const docked = rules(mediaBody(sheet, "(min-width: 1024px)")).filter((rule) => rule.selectors.includes(".page.has-work.has-preview"))
  assert.equal(
    declarationValue(docked.map((rule) => rule.declarations), "grid-template-columns"),
    "var(--rail-icon) clamp(240px, calc(100vw - var(--rail-icon) - var(--pane, 400px) - 480px), var(--work)) minmax(0, 1fr)",
    "the rail, clamped work middle and the stage with chat plus preview share the wide desktop",
  )
  const wide = mediaBody(sheet, "(min-width: 1024px)")
  assert.equal(wide.includes(".page.has-work.has-preview .work {"), false, "the preview does not strip the work column's separator hairline")
  const workTrack = (viewport: number, rail: number, pane: number): number => Math.max(240, Math.min(viewport - rail - pane - 480, WORK))
  assert.deepEqual(
    [1024, 1280, 1440, 1920].map((width) => {
      const track = workTrack(width, 64, 400)
      return { width, track, chat: width - 64 - track - 400 }
    }),
    [
      { width: 1024, track: 240, chat: 320 },
      { width: 1280, track: 336, chat: 480 },
      { width: 1440, track: 440, chat: 536 },
      { width: 1920, track: 440, chat: 1016 },
    ],
    "the clamped work track leaves the chat column 480px at 1280 and 320px at the 1024 minimum",
  )
  const work = declarationsFor(".work", sheet)
  const skeleton = parseStyles(read("src/web/public/panel.css"))
  assert.equal(
    declarationValue(declarationsFor(".work", skeleton), "display"),
    "flex",
    "while it owns a track the column still paints, from the skeleton it shares with the other panels",
  )
  assert.equal(
    declarationValue(work, "border-right"),
    "1px solid var(--line)",
    "the hairline that separates the column from the conversation is still declared once",
  )
})
test("the composer is the one place in the sheet that spends the gutter", () => {
  const spenders = cssFiles()
    .map((file) => [file, (readPublic(file).match(/var\(--space-gutter\)/g) ?? []).length] as const)
    .filter(([, count]) => count > 0)
  assert.deepEqual(
    spenders.map(([file, count]) => `${file}:${count}`),
    ["styles.css:1"],
    "one spending site, so the percentage resolves against the composer's own grid area and nothing else",
  )
  const composer = declarationsFor(".composer", parseStyles(read("src/web/public/styles.css")))
  assert.equal(
    declarationValue(composer, "padding"),
    "var(--space-3) var(--space-gutter) var(--space-5)",
    "the composer spends the gutter on its left and right edges, which is the width the bug ate",
  )
})
