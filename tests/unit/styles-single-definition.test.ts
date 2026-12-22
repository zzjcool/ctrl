import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const publicDir = path.join(repoRoot, "src/web/public")
const styles = readFileSync(path.join(publicDir, "styles.css"), "utf8")
const stylesheets = readdirSync(publicDir)
  .filter((name) => name.endsWith(".css"))
  .sort()
  .map((name) => ({ file: `src/web/public/${name}`, source: readFileSync(path.join(publicDir, name), "utf8") }))

interface Block {
  prelude: string
  offset: number
}

interface Definition {
  context: string
  where: string
  selector: string
  line: number
}

function splitSelectors(text: string): string[] {
  const parts: string[] = []
  let depth = 0
  let quote = ""
  let start = 0
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]
    if (quote !== "") {
      if (character === "\\") index += 1
      else if (character === quote) quote = ""
      continue
    }
    if (character === '"' || character === "'") {
      quote = character
      continue
    }
    if (character === "(" || character === "[") depth += 1
    else if (character === ")" || character === "]") depth -= 1
    else if (character === "," && depth === 0) {
      parts.push(text.slice(start, index))
      start = index + 1
    }
  }
  parts.push(text.slice(start))
  return parts.map((part) => part.replace(/\s+/g, " ").trim()).filter((part) => part !== "")
}

function definitions(source: string): Definition[] {
  const lineOf = (index: number): number => source.slice(0, index).split("\n").length
  const stack: Block[] = []
  const found: Definition[] = []
  let index = 0
  let preludeStart = 0
  let quote = ""
  while (index < source.length) {
    const character = source[index] ?? ""
    if (quote !== "") {
      if (character === "\\") {
        index += 2
        continue
      }
      if (character === quote) quote = ""
      index += 1
      continue
    }
    if (character === '"' || character === "'") {
      quote = character
      index += 1
      continue
    }
    if (character === "{") {
      const prelude = source.slice(preludeStart, index).replace(/\s+/g, " ").trim()
      const blocks = stack.filter((block) => block.prelude !== "")
      if (prelude.startsWith("@")) {
        stack.push({ prelude, offset: index })
      } else {
        const context = blocks.map((block) => `${block.prelude}@${block.offset}`).join(" << ")
        const where = blocks.length === 0 ? "top level" : `${blocks.map((block) => block.prelude).join(" << ")} at line ${lineOf(blocks[0]?.offset ?? index)}`
        for (const selector of splitSelectors(prelude)) found.push({ context, where, selector, line: lineOf(preludeStart) })
        stack.push({ prelude: "", offset: index })
      }
      index += 1
      preludeStart = index
      continue
    }
    if (character === "}") {
      stack.pop()
      index += 1
      preludeStart = index
      continue
    }
    if (character === ";") preludeStart = index + 1
    index += 1
  }
  return found
}

const found = definitions(styles)

function topLevel(selector: string): Definition[] {
  return found.filter((definition) => definition.context === "" && definition.selector === selector)
}

test("no selector is defined twice at top level", () => {
  const counts = new Map<string, Definition[]>()
  for (const definition of found) {
    if (definition.context !== "") continue
    const list = counts.get(definition.selector)
    if (list === undefined) counts.set(definition.selector, [definition])
    else list.push(definition)
  }
  const repeated = [...counts.values()].filter((list) => list.length > 1)
  const report = repeated
    .map((list) => `${list[0]?.selector ?? ""} is defined ${list.length} times at top level (lines ${list.map((entry) => entry.line).join(", ")})`)
    .join("\n")
  assert.deepEqual(repeated, [], `a top level selector may only be defined once:\n${report}`)
})

test("no selector is defined twice inside one at-rule block", () => {
  const counts = new Map<string, Definition[]>()
  for (const definition of found) {
    if (definition.context === "") continue
    const key = `${definition.context}|${definition.selector}`
    const list = counts.get(key)
    if (list === undefined) counts.set(key, [definition])
    else list.push(definition)
  }
  const repeated = [...counts.values()].filter((list) => list.length > 1)
  const report = repeated
    .map((list) => {
      const first = list[0]
      return `${first?.selector ?? ""} is defined ${list.length} times in ${first?.where ?? ""} (lines ${list.map((entry) => entry.line).join(", ")})`
    })
    .join("\n")
  assert.deepEqual(repeated, [], `a selector may only be defined once per block:\n${report}`)
})

test("the components that used to be restated in the override layer are defined once", () => {
  const selectors = [
    ".side-title",
    ".side-row",
    ".side-row:hover",
    ".side-close",
    ".composer-box",
    ".drawer-box",
    ".icon-btn",
    ".btn-attach",
    ".setting-row",
    ".setting-bounds",
    ".focus-input",
    ".focus-text",
    ".aside",
    ".bar",
  ]
  for (const selector of selectors) {
    assert.equal(topLevel(selector).length, 1, `${selector} must be defined exactly once at top level`)
  }
  assert.equal(topLevel(":root").length, 1, ":root must be defined exactly once")
  const titleVariants = found.filter((definition) => definition.selector.startsWith(".side-title") && definition.context === "")
  assert.ok(titleVariants.length <= 5, `.side-title may only carry its own variants, found ${titleVariants.length}`)
  assert.equal(titleVariants.filter((definition) => definition.selector === ".side-title").length, 1)
})

function registeredBreakpoints(): Map<string, boolean> {
  const design = readFileSync(path.join(repoRoot, "DESIGN.md"), "utf8")
  const registry = new Map<string, boolean>()
  for (const row of design.matchAll(/^\|\s*`(@media [^`]+)`\s*\|\s*(yes|no)\s*\|/gm)) {
    registry.set(row[1], row[2] === "yes")
  }
  return registry
}

function queriesIn(definitionsOfFile: Definition[]): string[] {
  return [...new Set(definitionsOfFile.flatMap((definition) => definition.context.split(" << ")))]
    .map((entry) => entry.replace(/@\d+$/, ""))
    .filter((query) => query.startsWith("@media"))
}

const queriesByFile = new Map(
  stylesheets.map((sheet) => [sheet.file, queriesIn(sheet.file === "src/web/public/styles.css" ? found : definitions(sheet.source))]),
)

const usedQueries = new Set([...queriesByFile.values()].flat())

const BREAKPOINT_AXES: Record<string, string> = {
  "@media (hover: hover)": "pointer",
  "@media (hover: hover) and (pointer: fine)": "pointer",
  "@media (hover: none)": "pointer",
  "@media (prefers-color-scheme: dark)": "palette",
  "@media (prefers-reduced-motion: reduce)": "motion",
  "@media (max-width: 620px)": "reading",
  "@media (min-width: 621px)": "reading",
  "@media (max-width: 900px)": "rail",
  "@media (min-width: 901px)": "rail",
  "@media (max-width: 919px)": "phone",
  "@media (min-width: 920px)": "phone",
  "@media (max-width: 1023px)": "preview",
  "@media (min-width: 1024px)": "preview",
  "@media (min-width: 920px) and (max-width: 1023px)": "preview",
  "@media (max-width: 1719px)": "columns",
  "@media (max-width: 1180px)": "mid",
  "@media (min-width: 1024px) and (max-width: 1599px)": "side-overlay",
}

test("every breakpoint any stylesheet uses is registered in DESIGN.md §7.1", () => {
  const registry = registeredBreakpoints()
  assert.ok(registry.size > 0, "DESIGN.md §7.1 registers no breakpoint, so the registry cannot be read")
  assert.ok(stylesheets.length > 1, `only ${stylesheets.length} stylesheet is in scope, so this guard would pass on nothing`)
  const unregistered = [...usedQueries].filter((query) => !registry.has(query)).sort()
  assert.deepEqual(unregistered, [], "every @media query in every stylesheet under src/web/public must have a row in DESIGN.md §7.1; adding a breakpoint is a two-sided change: register it here, then use it")
  const lost = [...registry.entries()].filter(([query, required]) => required && !usedQueries.has(query)).map(([query]) => query).sort()
  assert.deepEqual(lost, [], "a breakpoint DESIGN.md §7.1 marks yes must stay present in a stylesheet, so a load-bearing breakpoint cannot disappear silently; how many times a registered query is used is free, only the set is pinned")
})

export function axisReport(queries: string[], axes: Record<string, string>): string[] {
  const broken = [...new Set(queries.filter((query) => axes[query] === undefined))].sort().map((query) => `${query} names no axis`)
  const widths = new Map<string, { max: number[]; min: number[] }>()
  for (const query of queries) {
    const axis = axes[query]
    if (axis === undefined) continue
    const boundary = widths.get(axis) ?? { max: [], min: [] }
    const max = /^@media \(max-width: (\d+)px\)$/.exec(query)
    const min = /^@media \(min-width: (\d+)px\)$/.exec(query)
    if (max !== null) boundary.max.push(Number(max[1]))
    if (min !== null) boundary.min.push(Number(min[1]))
    widths.set(axis, boundary)
  }
  for (const [axis, boundary] of widths) {
    if (boundary.max.length === 0 && boundary.min.length === 0) continue
    if (boundary.max.length > 1) broken.push(`${axis} opens ${boundary.max.length} max-width boundaries (${boundary.max.join(", ")}); one axis is one split`)
    if (boundary.min.length > 1) broken.push(`${axis} opens ${boundary.min.length} min-width boundaries (${boundary.min.join(", ")}); one axis is one split`)
    if (boundary.min.length === 0) continue
    const top = boundary.max[0]
    if (top === undefined) broken.push(`${axis} has a min-width boundary (${boundary.min[0]}) but no max-width to answer it`)
    else if (boundary.min[0] !== top + 1) broken.push(`${axis} splits at ${top} and ${boundary.min[0]}; the min side is the max side plus one`)
  }
  return broken
}

test("every width boundary names its axis and splits exactly once", () => {
  assert.deepEqual(axisReport([...usedQueries], BREAKPOINT_AXES), [], "a new boundary has to name the axis it belongs to")
})

test("an axis is one max-width and the min-width one pixel above it", () => {
  const axes = { "@media (max-width: 900px)": "rail", "@media (min-width: 901px)": "rail" }
  assert.deepEqual(axisReport(["@media (max-width: 900px)", "@media (min-width: 901px)"], axes), [])
  assert.deepEqual(axisReport(["@media (max-width: 900px)", "@media (min-width: 920px)"], axes), [
    "@media (min-width: 920px) names no axis",
  ])
  assert.deepEqual(
    axisReport(["@media (max-width: 900px)", "@media (min-width: 920px)"], { ...axes, "@media (min-width: 920px)": "rail" }),
    ["rail splits at 900 and 920; the min side is the max side plus one"],
    "a boundary that drifts off its pair is caught even once somebody has labelled it",
  )
  assert.deepEqual(
    axisReport(["@media (max-width: 900px)", "@media (min-width: 901px)", "@media (max-width: 912px)"], {
      ...axes,
      "@media (max-width: 912px)": "rail",
    }),
    ["rail opens 2 max-width boundaries (900, 912); one axis is one split"],
    "a second phone number inside one axis is the drift this guard exists for",
  )
  assert.deepEqual(
    axisReport(["@media (min-width: 901px)"], axes),
    ["rail has a min-width boundary (901) but no max-width to answer it"],
  )
  assert.deepEqual(axisReport(["@media (max-width: 1719px)"], { "@media (max-width: 1719px)": "columns" }), [], "the wide side of a split may be the default")
})
