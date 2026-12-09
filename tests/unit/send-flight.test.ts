import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { appSources, webDir } from "./app-source.ts"

const appJs = appSources()
const stylesCss = readFileSync(path.join(webDir, "styles.css"), "utf8")

function functionSource(name: string): string {
  const marker = `function ${name}(`
  const at = appJs.indexOf(marker)
  assert.ok(at >= 0, `app.js is missing function ${name}`)
  const open = appJs.indexOf("{", at)
  let depth = 0
  for (let index = open; index < appJs.length; index += 1) {
    const char = appJs[index]
    if (char === "{") depth += 1
    if (char === "}") depth -= 1
    if (depth === 0) return appJs.slice(at, index + 1)
  }
  assert.fail(`function ${name} never closes`)
}

function blockAfter(source: string, marker: string): string {
  const at = source.indexOf(marker)
  assert.ok(at >= 0, `styles.css is missing ${marker}`)
  const open = source.indexOf("{", at)
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1
    if (source[index] === "}") depth -= 1
    if (depth === 0) return source.slice(open + 1, index)
  }
  assert.fail(`${marker} never closes`)
}

interface CssRule {
  selector: string
  body: string
}

function cssRules(source: string): CssRule[] {
  const rules: CssRule[] = []
  for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = (match[1] ?? "").replace(/\s+/g, " ").trim()
    const body = (match[2] ?? "").replace(/\s+/g, " ").trim().replace(/;$/, "")
    if (selector === "" || body === "") continue
    rules.push({ selector, body })
  }
  return rules
}

function rulesFor(source: string, selector: string): CssRule[] {
  return cssRules(source).filter((rule) => rule.selector.split(",").some((part) => part.trim() === selector))
}

test("the composer is emptied before the POST is awaited, not after it", () => {
  const send = functionSource("sendMessage")
  const drawn = send.indexOf("insertOptimisticUser(text)")
  const cleared = send.indexOf('els.input.value = ""', drawn)
  const sent = send.indexOf('await api("/messages"')
  const inside = send.slice(send.indexOf("try {"), sent)

  assert.ok(drawn > 0, "sendMessage draws the sent line itself")
  assert.ok(cleared > drawn, "the draft is emptied in the same breath as the drawn line")
  assert.ok(
    cleared < sent,
    "the composer is emptied before the server is asked, or the line vanishes from the timeline and only reappears once the network answers",
  )
  assert.equal(inside.includes('els.input.value = ""'), true, "the clearing statement sits inside the try, ahead of the POST")
  assert.equal(inside.includes("autosize()"), true, "the box collapses in that same frame")
  assert.equal(inside.includes("updateComposer()"), true, "the send control reads the emptied composer at once")
})

test("a send the server refuses other than 409 hands the line back to the composer", () => {
  const send = functionSource("sendMessage")
  const conflict = send.indexOf("error.status === 409")
  assert.ok(conflict > 0, "the 409 branch is still the first one in the catch")

  const elseAt = send.indexOf("} else {", conflict)
  assert.ok(elseAt > conflict, "the other failures sit in their own branch after it")
  const branch = send.slice(elseAt, send.indexOf("} finally {", elseAt))

  assert.equal(branch.includes("els.input.value = text"), true, "the typed line goes back into the box instead of being lost")
  assert.equal(branch.includes("autosize()"), true, "the box grows back to the line it holds")
  assert.equal(branch.includes("els.input.focus()"), true, "the caret returns to the draft")
  assert.equal(
    branch.includes("els.input.setSelectionRange(text.length, text.length)"),
    true,
    "the caret sits at the end, so typing continues the line",
  )
  assert.equal(branch.includes("toast("), true, "the failure still says so")
})

test("a send the server refuses with 409 says why the line moved to the queue", () => {
  const send = functionSource("sendMessage")
  const conflict = send.indexOf("error.status === 409")
  assert.ok(conflict > 0, "the 409 branch is still the first one in the catch")

  const elseAt = send.indexOf("} else {", conflict)
  assert.ok(elseAt > conflict, "the other failures sit in their own branch after it")
  const branch = send.slice(conflict, elseAt)
  const queued = branch.indexOf("enqueueMessage(text)")
  const announced = branch.indexOf("toast(")

  assert.ok(queued > 0, "a refused send waits in the queue")
  assert.ok(
    announced > queued,
    "the line goes to the queue bar first and is announced second, so the toast points at something the user can already see",
  )
  assert.equal(branch.includes("window.confirm"), false, "the refusal is a toast, never a modal")
  assert.match(branch, /上一轮还在跑/, "the toast names the cause: the previous turn is still running")
  assert.match(branch, /队列/, "the toast names where the line went")
  assert.match(branch, /这轮结束/, "the toast names what happens next, so retyping is not the only move left")
})

test("the drawn line wears the row the log will carry", () => {
  const insert = functionSource("insertOptimisticUser")

  assert.match(
    insert,
    /buildRow\(\{ type: "user_message"/,
    "the optimistic row comes out of the same row builder as the logged one, so the log taking over cannot shift it",
  )
  assert.match(insert, /record\.el\.classList\.add\("row-optimistic"\)/, "the flight mark is the only class it adds")
})

test("the optimistic row lands on the structural register", () => {
  const flight = rulesFor(stylesCss, ".row-optimistic").filter((rule) => rule.body.includes("animation: row-in"))
  assert.equal(flight.length, 1, "one rule carries the arrival of the drawn line")
  assert.equal(flight[0]?.body, "animation: row-in var(--motion-base) var(--ease-out) both")

  const steps = cssRules(blockAfter(stylesCss, "@keyframes row-in"))
  assert.deepEqual(
    steps.map((step) => step.selector),
    ["from", "to"],
    "the flight has a start and a resting place",
  )
  assert.match(steps[0]?.body ?? "", /opacity: 0/)
  assert.match(steps[0]?.body ?? "", /transform: translateY\(8px\) scale\(0\.985\)/, "it comes from below, slightly smaller")
  assert.match(steps[1]?.body ?? "", /opacity: 1/)
  assert.match(steps[1]?.body ?? "", /transform: none/)

  const properties = steps
    .flatMap((step) => step.body.split(";"))
    .map((declaration) => declaration.split(":")[0]?.trim() ?? "")
    .filter((property) => property !== "")
  assert.deepEqual(
    properties,
    ["opacity", "transform", "opacity", "transform"],
    "only opacity and transform move, so the flight never lays the page out again",
  )
  assert.doesNotMatch(flight[0]?.body ?? "", /\d+(?:\.\d+)?(?:ms|s)\b/, "the duration is a token, not a number written into the rule")
})

test("a reduced-motion user gets the row without the flight", () => {
  const off = blockAfter(stylesCss, "@media (prefers-reduced-motion: reduce)")
  const still = rulesFor(off, ".row-optimistic")

  assert.equal(still.length, 1, "the off switch names the optimistic row")
  assert.equal(still[0]?.body, "animation: none", "the row is painted where it lands, in one step")

  const durations = [...off.matchAll(/\d+(?:\.\d+)?(?:ms|s)\b/g)].map((match) => match[0])
  assert.deepEqual(
    [...new Set(durations)].sort(),
    ["0s", "1ms"],
    "the off switch keeps the two durations it already had and gains none of its own",
  )
})
