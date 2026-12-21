import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const webDir = path.join(repoRoot, "src/web/public")

function sourceOf(name: string): string {
  return readFileSync(path.join(webDir, name), "utf8")
}

function ruleBody(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")
  const match = new RegExp(`(?:^|[}\\n])\\s*${escaped}\\s*\\{([^{}]*)\\}`, "u").exec(source)
  assert.ok(match, `${selector} has no rule`)
  return String(match[1])
}

function mediaBlock(source: string, query: string): string {
  const at = source.lastIndexOf(`@media ${query} {`)
  assert.notEqual(at, -1, `@media ${query} is missing`)
  const open = source.indexOf("{", at)
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1
    else if (source[index] === "}") {
      depth -= 1
      if (depth === 0) return source.slice(open + 1, index)
    }
  }
  assert.fail(`@media ${query} never closes`)
}

test("focus detail markdown media never widens the column", () => {
  const prose = sourceOf("prose.css")
  const image = ruleBody(prose, ".focus-md img")
  assert.match(image, /display: block;/)
  assert.match(image, /max-width: 100%;/)
  assert.match(image, /height: auto;/)
  const tableWrap = ruleBody(prose, ".focus-md .table-wrap")
  assert.match(tableWrap, /max-width: 100%;/)
  assert.match(tableWrap, /overflow-x: auto;/)
  assert.match(tableWrap, /overscroll-behavior-x: contain;/)
  const table = ruleBody(prose, ".focus-md table")
  assert.match(table, /width: 100%;/)
  assert.match(ruleBody(prose, ".focus-md th,\n.focus-md td"), /overflow-wrap: anywhere;/)
})

test("the focus detail containers constrain their grid and flex children", () => {
  const work = sourceOf("work.css")
  const body = ruleBody(work, ".focus-detail-body")
  assert.match(body, /display: grid;/)
  assert.match(body, /grid-template-columns: minmax\(0, 1fr\);/)
  assert.match(body, /min-width: 0;/)
  assert.match(ruleBody(work, ".focus-detail-body > *"), /min-width: 0;/)
  assert.match(ruleBody(work, ".focus-md"), /min-width: 0;/)
  assert.match(ruleBody(work, ".focus-md"), /overflow-wrap: anywhere;/)
  const agent = sourceOf("focus-agent.css")
  assert.match(ruleBody(agent, ".focus-detail-sections"), /grid-template-columns: minmax\(0, 1fr\);/)
  assert.match(ruleBody(agent, ".focus-detail-sections"), /min-width: 0;/)
})

test("hidden stage tooltips and the phone sheet never expose horizontal scroll", () => {
  const agent = sourceOf("focus-agent.css")
  assert.match(ruleBody(agent, ".focus-stage"), /overflow-x: clip;/)
  const tip = ruleBody(agent, ".focus-stage .focus-seg-tip")
  assert.match(tip, /width: 0;/)
  assert.match(tip, /height: 0;/)
  assert.match(tip, /padding: 0;/)
  assert.match(tip, /overflow: hidden;/)
  const shown = ruleBody(
    agent,
    ".focus-stage .focus-stage-seg:hover .focus-seg-tip,\n.focus-stage .focus-stage-seg:focus .focus-seg-tip,\n.focus-stage .focus-stage-seg.is-tip .focus-seg-tip,\n.focus-stage .focus-stage-seg.is-peek .focus-seg-tip",
  )
  assert.match(shown, /width: auto;/)
  assert.match(shown, /overflow: visible;/)
  const phone = mediaBlock(agent, "(max-width: 919px)")
  assert.match(ruleBody(phone, '.aside[data-view="work"] .aside-scroll'), /overflow-x: clip;/)
  assert.match(ruleBody(phone, '.aside[data-view="work"] .work-detail.focus-detail-view'), /overflow-x: clip;/)
})
