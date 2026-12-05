import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")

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
    ".drawer-close",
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

test("every breakpoint the stylesheet uses is registered in DESIGN.md §7.1", () => {
  const used = new Set(
    [...new Set(found.flatMap((definition) => definition.context.split(" << ")))]
      .map((entry) => entry.replace(/@\d+$/, ""))
      .filter((query) => query.startsWith("@media")),
  )
  const registry = registeredBreakpoints()
  assert.ok(registry.size > 0, "DESIGN.md §7.1 registers no breakpoint, so the registry cannot be read")
  const unregistered = [...used].filter((query) => !registry.has(query)).sort()
  assert.deepEqual(unregistered, [], "register a breakpoint in DESIGN.md §7.1 before the stylesheet uses it")
  const lost = [...registry.entries()].filter(([query, required]) => required && !used.has(query)).map(([query]) => query).sort()
  assert.deepEqual(lost, [], "a breakpoint DESIGN.md marks required is no longer in the stylesheet")
})
