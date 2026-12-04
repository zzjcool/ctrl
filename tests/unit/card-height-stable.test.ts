import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { moduleText } from "./app-source.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const cards = moduleText("cards.js")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")

function slice(marker: string, until: string): string {
  const start = cards.indexOf(marker)
  assert.ok(start >= 0, `cards.js is missing ${marker}`)
  const end = cards.indexOf(until, start)
  assert.ok(end > start, `cards.js is missing ${until} after ${marker}`)
  return cards.slice(start, end)
}

function rules(selector: RegExp): string[] {
  const found: string[] = []
  for (const match of styles.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
    const head = (match[1] ?? "").trim()
    if (!selector.test(head)) continue
    found.push(`${head} {${match[2] ?? ""}}`)
  }
  return found
}

test("the output row is hidden by nothing: it is mounted with the card and stays there", () => {
  assert.equal(
    /details\.hidden/.test(cards),
    false,
    "the row must not be dropped for the whole call, so the card cannot grow when the result lands",
  )
  assert.equal(/details\.style\./.test(cards), false, "and it is never taken out of the flow inline either")
  for (const [label, start, until] of [
    ["plain", "function createCard(name) {", "const cardOf = new WeakMap()"],
    ["job", "function createJobCard(name) {", "function registerJob"],
  ] as const) {
    const build = slice(start, until)
    assert.match(build, /root\.append\([^)]*\bdetails\)/, `the ${label} card mounts the output row with the card`)
    assert.equal(/scheduleTaskMeasure|resultInto/.test(build), false, `the ${label} card needs no result to lay the row out`)
  }
})

test("no rule or state resizes the output row, so one label rule sizes it in both states", () => {
  const collapsed = rules(/\.tool-out/).filter((rule) => /display:\s*none|height:\s*(?:0|0px)/.test(rule))
  assert.deepEqual(collapsed, [], "no rule may take the output row out of the flow")
  const stated = rules(/\.tool-out/)
    .map((rule) => rule.slice(0, rule.indexOf("{")))
    .filter((selector) => /data-state|\[hidden\]|\[open\]/.test(selector))
  assert.deepEqual(stated, [], "the row carries no state selector, so running and finished share its height")
  assert.match(
    styles,
    /\.disclosure-label \{\n  padding: var\(--space-2\) var\(--space-3\);/,
    "the row height is the shared label row: one padding rule, no per-state height",
  )
})

test("the job toggle holds its row before anything is measured", () => {
  const build = slice("function createJobCard(name) {", "function registerJob")
  assert.match(build, /toggle\.style\.visibility = "hidden"/, "the builder reserves the toggle row itself")
  assert.equal(/scheduleTaskMeasure|measureJobTask/.test(build), false, "and needs no mounted measurement to do it")
  assert.equal(
    /card\.toggle\.hidden = !card\.taskOverflows/.test(cards),
    false,
    "the toggle is never dropped from the flow when the task fits",
  )
  assert.equal(/toggle\.style\.display/.test(cards), false, "and never leaves the flow by display either")
  const measure = slice("function measureJobTask(card) {", "function measureJobTasks()")
  assert.match(
    measure,
    /card\.toggle\.style\.visibility = card\.taskOverflows \? "" : "hidden"/,
    "measurement only uncovers the reserved row",
  )
  assert.equal(/requestAnimationFrame|scheduleTaskMeasure/.test(measure), false, "and it neither waits nor schedules")
})
