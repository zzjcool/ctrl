import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const read = (name: string): string => readFileSync(path.join(repoRoot, "src/web/public", name), "utf8")

function phoneBlock(css: string, query: string): string {
  const at = css.indexOf(`@media ${query} {`)
  assert.notEqual(at, -1, `@media ${query} is missing`)
  const open = css.indexOf("{", at)
  let depth = 0
  for (let index = open; index < css.length; index += 1) {
    if (css[index] === "{") depth += 1
    else if (css[index] === "}") {
      depth -= 1
      if (depth === 0) return css.slice(open + 1, index)
    }
  }
  assert.fail(`@media ${query} never closes`)
}

function rule(css: string, selector: string): string {
  const at = css.indexOf(`${selector} {`)
  assert.notEqual(at, -1, `${selector} has no rule`)
  const open = css.indexOf("{", at)
  const close = css.indexOf("}", open)
  return css.slice(open + 1, close)
}

test("the phone links and buttons reach a 44px tap target", () => {
  const agent = phoneBlock(read("focus-agent.css"), "(max-width: 900px)")
  assert.match(rule(agent, ".focus-agent-link"), /min-width: 44px;/)
  assert.match(rule(agent, ".focus-agent-link"), /min-height: 44px;/)

  const work = read("work.css")
  const workPhone = phoneBlock(work, "(max-width: 900px)")
  assert.match(rule(workPhone, ".observe-recalc"), /min-height: 44px;/)
  assert.match(rule(read("agent-tree.css"), ".worker-root"), /min-height: 44px;/)

  const ui = phoneBlock(read("ui.css"), "(max-width: 900px)")
  assert.match(rule(ui, ".ui-tile > summary.ui-tile-head"), /min-height: 44px;/)

  const memory = phoneBlock(read("memory.css"), "(max-width: 900px)")
  assert.match(rule(memory, ".drawer-state,\n  .memory-write-toggle,\n  .memory-write-rollback"), /min-height: 44px;/)
})

test("the phone work sheet hides the rail brand and keeps the shared 72px sheet head", () => {
  const sheetCss = read("sheet.css")
  const phone = phoneBlock(sheetCss, "(max-width: 919px)")
  const head = rule(phone, '.aside[data-view="work"] .side-head')
  assert.match(head, /height: calc\(var\(--space-7\) \+ var\(--space-5\)\);/)
  assert.match(head, /min-height: calc\(var\(--space-7\) \+ var\(--space-5\)\);/)
  assert.match(head, /padding: var\(--space-5\) var\(--space-4\) 0;/)
  assert.match(phone, /\.aside\[data-view="work"\] \.side-head > \.side-brand \{\n    display: none;/)
  assert.doesNotMatch(phone, /\.side-conn \{[^}]*visibility: visible/)
  assert.equal(read("sheet.css").includes(".side-conn"), false, "the shared sheet carries no header connection row")
  assert.equal(read("index.html").includes("side-conn"), false, "the removed row has no DOM left")
})
