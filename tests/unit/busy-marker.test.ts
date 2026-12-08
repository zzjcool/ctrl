import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { fakeElement } from "./app-module.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const webDir = path.join(repoRoot, "src/web/public")
const utilUrl = new URL("../../src/web/public/web-utils.js", import.meta.url).href
const utils = (await import(utilUrl)) as { setBusy: (button: unknown, busy: unknown) => void }

type Rule = { sheet: string; selector: string; body: string }

function rulesOf(sheet: string): Rule[] {
  const source = readFileSync(path.join(webDir, sheet), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")
  const found: Rule[] = []
  let depth = 0
  let preludeStart = 0
  let open = -1
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index]
    if (character === "{") {
      if (depth === 0) open = index
      depth += 1
    } else if (character === "}") {
      depth -= 1
      if (depth === 0 && open >= 0) {
        const prelude = source.slice(preludeStart, open).replace(/\s+/g, " ").trim()
        if (!prelude.startsWith("@")) found.push({ sheet, selector: prelude, body: source.slice(open + 1, index) })
        preludeStart = index + 1
        open = -1
      }
    }
  }
  return found
}

const sheets = readdirSync(webDir)
  .filter((name) => name.endsWith(".css"))
  .sort()

const busyRules = sheets
  .flatMap(rulesOf)
  .filter((rule) => rule.selector.split(",").some((part) => part.includes(".is-busy")))

function declarationsOf(body: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const chunk of body.split(";")) {
    const colon = chunk.indexOf(":")
    if (colon < 0) continue
    const property = chunk.slice(0, colon).trim().toLowerCase()
    if (property) out.set(property, chunk.slice(colon + 1).trim().replace(/\s+/g, " "))
  }
  return out
}

const BOX_PROPERTIES = [
  "width",
  "height",
  "min-width",
  "min-height",
  "max-width",
  "max-height",
  "margin",
  "padding",
  "border-width",
  "border",
  "font-size",
  "font-weight",
  "line-height",
  "letter-spacing",
  "display",
  "gap",
]

test("a busy control keeps its label and its box, and says it is busy", () => {
  const button = fakeElement("btn", "button")
  button.textContent = "安装更新"
  utils.setBusy(button, true)
  assert.equal(button.disabled, true, "a busy control refuses a second click")
  assert.equal(button.textContent, "安装更新", "the label is not swapped, so the control cannot change width")
  assert.equal(button.getAttribute("aria-busy"), "true", "the wait is announced rather than only drawn")
  assert.ok(button.classList.contains("is-busy"), "the busy state has one class hook")
})

test("the same control leaves the busy state through the same call", () => {
  const button = fakeElement("btn", "button")
  button.textContent = "应用"
  utils.setBusy(button, true)
  utils.setBusy(button, false)
  assert.equal(button.disabled, false)
  assert.equal(button.getAttribute("aria-busy"), "false")
  assert.equal(button.classList.contains("is-busy"), false, "the hook comes off with the state")
  assert.equal(button.textContent, "应用")
})

test("the busy hook is painted, so a press has something to show while it waits", () => {
  assert.equal(busyRules.length, 1, `the .is-busy hook must own exactly one rule, found ${busyRules.length}`)
  const [rule] = busyRules
  const props = declarationsOf((rule as Rule).body)
  const opacity = props.get("opacity")
  assert.ok(opacity, "a busy control that paints nothing is a press with no answer")
  const faded = Number.parseFloat(opacity as string)
  assert.ok(faded > 0 && faded <= 0.7, `the fade is ${opacity}, which is either invisible or no fade at all`)
  assert.equal(props.get("cursor"), "progress", "the waiting control says in flight rather than unavailable")
})

test("the busy rule paints and never moves, so the control keeps its footprint", () => {
  const [rule] = busyRules
  assert.ok(rule, "no .is-busy rule in any sheet")
  const props = declarationsOf((rule as Rule).body)
  for (const property of BOX_PROPERTIES) {
    assert.equal(props.has(property), false, `the busy rule must not resize the control with ${property}`)
  }
  for (const property of props.keys()) {
    assert.ok(
      ["opacity", "cursor", "transition", "filter"].includes(property),
      `${property} is not a property a waiting control may change without moving the row`,
    )
  }
  assert.match(
    (rule as Rule).selector,
    /\.is-busy:disabled/,
    "the paint hangs off the same disabled state setBusy sets, so the two cannot drift apart",
  )
})

test("the paint hangs off the disabled state that setBusy sets, and setBusy sets it", () => {
  const source = readFileSync(path.join(webDir, "web-utils.js"), "utf8")
  assert.match(source, /button\.disabled = on/, "setBusy disables the control, which is what the rule matches on")
})
