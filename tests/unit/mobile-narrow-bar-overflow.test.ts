import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")

type Rule = { selectors: string[]; declarations: string }

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "")
}

function withoutMediaBlocks(source: string): string {
  let out = ""
  let cursor = 0
  const opener = /@media\s*[^{]+\{/g
  for (let match = opener.exec(source); match; match = opener.exec(source)) {
    const start = match.index
    let depth = 1
    let index = opener.lastIndex
    while (index < source.length && depth > 0) {
      if (source[index] === "{") depth += 1
      else if (source[index] === "}") depth -= 1
      index += 1
    }
    out += source.slice(cursor, start)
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
    parsed.push({
      selectors: match[1].split(",").map((selector) => selector.replace(/\s+/g, " ").trim()).filter((selector) => selector.length > 0),
      declarations,
    })
  }
  return parsed
}

function declared(selector: string): string[] {
  const body = withoutMediaBlocks(stripComments(styles))
  return rules(body)
    .filter((rule) => rule.selectors.includes(selector))
    .map((rule) => rule.declarations.replace(/\s+/g, " ").trim())
}

function valueOf(declarations: string[], property: string): string | undefined {
  for (const declaration of declarations) {
    const match = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`).exec(declaration)
    if (match?.[1] !== undefined) return match[1].trim()
  }
  return undefined
}

function hasDeclaration(declarations: string[], property: string, value: string): boolean {
  const pattern = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*${value}(?:\\s*;|\\s*$)`)
  return declarations.some((declaration) => pattern.test(declaration))
}

test("the stage column is sized by the viewport, never by its content", () => {
  const stage = declared(".stage")
  assert.ok(stage.length > 0, ".stage has no base rule")

  const columns = valueOf(stage, "grid-template-columns")
  assert.ok(
    columns !== undefined,
    `the .stage grid must declare a column track; the implicit column floors at the min-content width of the status bar, which widens the whole page, got: ${stage.join(" | ")}`,
  )
  assert.match(
    columns,
    /^minmax\(\s*0\s*,\s*1fr\s*\)$/,
    `the .stage column must be minmax(0, 1fr); a bare 1fr or auto track floors at the min-content width of the header and pushes the timeline and composer past the viewport, got: ${columns}`,
  )
  assert.ok(
    hasDeclaration(stage, "min-width", "0"),
    `.stage must be allowed to shrink below its content, got: ${stage.join(" | ")}`,
  )
})

test("the status bar may not widen a narrow page", () => {
  const bar = declared(".bar")
  assert.ok(bar.length > 0, ".bar has no base rule")
  assert.ok(
    hasDeclaration(bar, "min-width", "0"),
    `header.bar must not contribute its min-content width to the stage column, got: ${bar.join(" | ")}`,
  )

  const items = declared(".bar-items")
  assert.ok(items.length > 0, ".bar-items has no base rule")
  assert.ok(
    hasDeclaration(items, "min-width", "0"),
    `.bar-items must be allowed to shrink below the width of its badges, got: ${items.join(" | ")}`,
  )
  assert.ok(
    hasDeclaration(items, "flex-wrap", "nowrap"),
    `.bar-items must stay on one line instead of making the header taller, got: ${items.join(" | ")}`,
  )
  const barWrap = valueOf(bar, "flex-wrap")
  assert.equal(barWrap, "nowrap", "the bar itself stays one line")
})

test("a single over-long badge truncates instead of stretching the bar", () => {
  const badge = declared(".bar-items .status-item")
  assert.ok(badge.length > 0, ".bar-items .status-item has no base rule")
  assert.ok(
    hasDeclaration(badge, "min-width", "0"),
    `.status-item must be allowed to shrink, got: ${badge.join(" | ")}`,
  )

  const value = declared(".bar-items .status-value")
  assert.ok(
    value.length > 0,
    "the badge value has no rule of its own, so text-overflow never reaches the text it has to cut",
  )
  assert.ok(
    hasDeclaration(value, "min-width", "0"),
    `the badge value must be able to shrink below its text width, got: ${value.join(" | ")}`,
  )
  assert.ok(
    hasDeclaration(value, "overflow", "hidden"),
    `the badge value must clip what it cannot show, got: ${value.join(" | ")}`,
  )
  assert.ok(
    hasDeclaration(value, "text-overflow", "ellipsis"),
    `the badge value must ellipsize instead of being cut mid-glyph, got: ${value.join(" | ")}`,
  )

  const key = declared(".bar-items .status-key")
  assert.ok(key.length > 0, "the badge key has no rule of its own")
  assert.ok(
    hasDeclaration(key, "flex", "0 0 auto"),
    `the badge key must keep its full width so the badge stays recognizable when the value truncates, got: ${key.join(" | ")}`,
  )
})

test("the status bar squeezes its badges before it squeezes the page title", () => {
  const name = declared(".agent-name")
  assert.ok(name.length > 0, ".agent-name has no base rule")
  assert.ok(
    hasDeclaration(name, "flex", "0 0 auto") || hasDeclaration(name, "flex-shrink", "0"),
    `the page title must not be shrunk by the badges that sit next to it, got: ${name.join(" | ")}`,
  )

  const label = declared(".agent-name > span")
  assert.ok(
    label.length > 0,
    "the title text has no rule of its own, so text-overflow never reaches the text it has to cut",
  )
  assert.ok(
    hasDeclaration(label, "overflow", "hidden"),
    `the title text must clip what it cannot show, got: ${label.join(" | ")}`,
  )
  assert.ok(
    hasDeclaration(label, "text-overflow", "ellipsis"),
    `the title text must ellipsize instead of being cut mid-glyph, got: ${label.join(" | ")}`,
  )

  const resume = declared(".status-resume")
  assert.ok(resume.length > 0, ".status-resume has no base rule")
  assert.ok(
    hasDeclaration(resume, "flex", "0 0 auto") || hasDeclaration(resume, "flex-shrink", "0"),
    `the resume pill must keep its own width instead of wrapping inside a box the bar squeezed, got: ${resume.join(" | ")}`,
  )
})

test("the root scroller refuses the sideways rubber band iOS hands it by default", () => {
  for (const selector of ["html", "body"]) {
    const declarations = declared(selector)
    assert.ok(declarations.length > 0, `${selector} has no base rule`)
    assert.ok(
      hasDeclaration(declarations, "overscroll-behavior-x", "none"),
      `§8: iOS Safari rubber-bands the root scroller sideways even when a descendant clips its own overflow, and the chat column keeps 717px code fences in the DOM behind the work page; ${selector} must carry overscroll-behavior-x: none, got: ${declarations.join(" | ")}`,
    )
    assert.equal(
      declarations.filter((declaration) => /overscroll-behavior-x\s*:/.test(declaration)).length,
      1,
      `${selector} declares it once, in the rule it already had`,
    )
  }
})

test("the page does not hide a sideways overflow it should have fixed", () => {
  for (const selector of ["html", "body", ".page"]) {
    for (const declarations of declared(selector)) {
      const overflowX = valueOf([declarations], "overflow-x")
      assert.ok(
        overflowX === undefined || !/^(hidden|clip)$/.test(overflowX),
        `${selector} uses overflow-x: ${overflowX} to hide the sideways scroll; the widest element has to be fixed instead`,
      )
      const overflow = valueOf([declarations], "overflow")
      assert.ok(
        overflow === undefined || !overflow.split(" ").some((part) => part === "hidden" || part === "clip"),
        `${selector} uses overflow: ${overflow} to hide the sideways scroll; the widest element has to be fixed instead`,
      )
    }
  }
})
