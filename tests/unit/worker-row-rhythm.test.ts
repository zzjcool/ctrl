import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

function read(file: string): string {
  return readFileSync(path.join(repoRoot, file), "utf8")
}

const styles = read("src/web/public/styles.css")
const workCss = read("src/web/public/work.css")

function rule(css: string, selector: string): string {
  const at = css.indexOf(`${selector} {`)
  assert.notEqual(at, -1, `${selector} has no rule`)
  const open = css.indexOf("{", at)
  const close = css.indexOf("}", open)
  return css.slice(open + 1, close)
}

function declared(body: string, property: string): string {
  const match = new RegExp(`(?:^|\\n)\\s*${property}: ([^;]+);`).exec(body)
  assert.ok(match, `${property} is missing from the rule`)
  return match[1]
}

test("a worker card spends its padding on the 4px grid and lets the ink set the row height", () => {
  const card = rule(styles, ".worker-item")
  assert.equal(declared(card, "padding"), "8px 48px 8px 8px", "8px around, with the stop's 44px lane kept clear")
  assert.equal(declared(card, "gap"), "8px", "cells and the focus line keep one 8px step")
  assert.equal(declared(card, "min-height"), "52px", "8 + 20 + 8 + 8 + 8 lands on a 4px multiple")
  assert.equal(declared(card, "line-height"), "20px", "a 12px id and task sit on a 20px line")
  assert.equal(declared(card, "align-items"), "center", "the cells centre on the line instead of a 44px button")
  assert.equal(declared(card, "position"), "relative", "the stop is placed against the card")
  assert.equal(declared(rule(styles, ".worker-task"), "line-height"), "20px", "the task keeps the card's line height")
})

test("the stop control is quiet ink on the card's edge, never a second pill in the row", () => {
  const stop = rule(styles, ".worker-stop")
  assert.equal(declared(stop, "position"), "absolute", "the control leaves the grid so it cannot stretch the row")
  assert.equal(declared(stop, "width"), "32px")
  assert.equal(declared(stop, "height"), "44px")
  assert.equal(declared(stop, "min-height"), "44px", "a thumb still gets 44px")
  assert.equal(declared(stop, "border"), "0", "no outline, no radius-drawn box")
  assert.equal(declared(stop, "line-height"), "16px")
  assert.equal(declared(stop, "top"), "50%")
  assert.equal(declared(stop, "right"), "8px")
  assert.match(stop, /transform: translateY\(-50%\);/, "the 44px target centres in a 52px or 62px card")
  assert.doesNotMatch(stop, /border: 1px solid/, "the rounded-outline button is gone")
})

test("the chip and the detail bands share the card's 4px steps", () => {
  const chip = rule(workCss, ".worker-focus")
  assert.equal(declared(chip, "line-height"), "16px")
  assert.equal(declared(chip, "padding"), "0 4px")
  const task = rule(styles, ".job-detail-task")
  assert.equal(declared(task, "line-height"), "20px")
  const meta = rule(styles, ".job-detail-meta")
  assert.equal(declared(meta, "line-height"), "20px")
  assert.equal(declared(meta, "gap"), "4px 12px")
  const log = rule(styles, ".job-detail-log")
  assert.equal(declared(log, "line-height"), "20px")
  assert.equal(declared(log, "padding"), "12px 12px")
  const recent = rule(workCss, ".recent-job")
  assert.equal(declared(recent, "line-height"), "20px")
  assert.equal(declared(recent, "align-items"), "center")
})
