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

test("a worker card is one --panel-2 face on the 4px grid", () => {
  const card = rule(styles, ".worker-item")
  assert.equal(declared(card, "padding"), "12px", "one 12px inset inside the card face")
  assert.equal(declared(card, "gap"), "4px", "head, body and meta keep one 4px step")
  assert.equal(declared(card, "border-radius"), "var(--radius-sm)", "the card rounds on the one card radius")
  assert.equal(declared(card, "background"), "var(--panel-2)", "the card face is the ground light and dark both keep")
  assert.equal(declared(card, "display"), "grid", "the card stacks its own lines")
  assert.equal(declared(card, "line-height"), "20px", "every line sits on 20px")
})

test("the card's head holds the focus title and its state on one line", () => {
  const head = rule(styles, ".worker-head")
  assert.equal(declared(head, "display"), "grid")
  assert.equal(declared(head, "grid-template-columns"), "minmax(0, 1fr) auto", "the title takes the room the state does not")
  assert.equal(declared(head, "gap"), "8px")
  assert.equal(declared(head, "align-items"), "baseline", "the title and the state share one baseline")
  const title = rule(workCss, ".worker-focus")
  assert.equal(declared(title, "line-height"), "20px")
  assert.equal(declared(title, "padding"), "0", "the title is ink, not a bordered chip")
  assert.equal(declared(title, "border"), "0")
  assert.equal(declared(title, "font-size"), "var(--text-small)")
  const state = rule(workCss, ".worker-focus-state")
  assert.equal(declared(state, "font-size"), "var(--text-micro)")
  assert.equal(declared(state, "line-height"), "16px")
})

test("the task and the last line are two lines of one card", () => {
  const task = rule(styles, ".worker-task")
  assert.equal(declared(task, "margin"), "0")
  assert.equal(declared(task, "font-size"), "var(--text-small)")
  assert.equal(declared(task, "line-height"), "20px", "the task keeps the card's line height")
  const out = rule(workCss, ".worker-out")
  assert.equal(declared(out, "line-height"), "20px")
  assert.equal(declared(out, "-webkit-line-clamp"), "2", "the last line may wrap to two lines on a phone")
  assert.equal(declared(out, "font-size"), "var(--text-micro)")
})

test("the meta line wraps every value it has and keeps the stop at its end", () => {
  const meta = rule(styles, ".worker-meta")
  assert.equal(declared(meta, "display"), "flex")
  assert.equal(declared(meta, "flex-wrap"), "wrap", "a phone wraps the meta values instead of clipping them")
  assert.equal(declared(meta, "gap"), "4px 8px")
  assert.equal(declared(meta, "min-height"), "44px", "the stop's 44px thumb keeps the line it sits on")
  assert.equal(declared(meta, "font-size"), "var(--text-micro)")
  const stop = rule(workCss, ".worker-stop")
  assert.equal(declared(stop, "position"), "absolute", "the stop leaves the meta's flow")
  assert.equal(declared(stop, "top"), "8px")
  assert.equal(declared(stop, "right"), "8px")
  assert.equal(declared(stop, "width"), "32px")
  assert.equal(declared(stop, "min-height"), "44px", "a thumb still gets 44px")
  assert.equal(declared(stop, "border"), "0", "no outline, no radius-drawn box")
  assert.equal(declared(rule(styles, ".worker-head"), "padding-right"), "40px", "the head keeps the stop's lane clear")
  assert.equal(declared(rule(styles, ".worker-task"), "padding-right"), "40px", "the task keeps the same lane clear")
  const value = rule(styles, ".worker-meta > span")
  assert.equal(declared(value, "white-space"), "nowrap", "each value stays one word")
  assert.equal(declared(value, "text-overflow"), "ellipsis", "a value too long for the line clips instead of wrapping mid-word")
})

test("the job detail bands share the card's 4px steps", () => {
  const detailTask = rule(styles, ".job-detail-task")
  assert.equal(declared(detailTask, "font-size"), "var(--text-small)")
  assert.equal(declared(detailTask, "line-height"), "20px")
  const detailMeta = rule(styles, ".job-detail-meta")
  assert.equal(declared(detailMeta, "line-height"), "20px")
  assert.equal(declared(detailMeta, "gap"), "4px 12px")
  const log = rule(styles, ".job-detail-log")
  assert.equal(declared(log, "font-size"), "var(--text-small)")
  assert.equal(declared(log, "line-height"), "1.6")
  assert.equal(declared(log, "padding"), "0")
  assert.equal(declared(log, "display"), "flex")
  assert.equal(declared(log, "flex-direction"), "column")
  assert.equal(declared(log, "gap"), "var(--space-2)")
  const recent = rule(workCss, ".recent-job")
  assert.equal(declared(recent, "line-height"), "20px")
  assert.equal(declared(recent, "align-items"), "center")
})

test("no phone rule shrinks the card back into a row", () => {
  assert.doesNotMatch(workCss, /\.worker-focus \{[^}]*-webkit-line-clamp: 1;/, "the head title stays one line")
  assert.doesNotMatch(workCss, /\.worker-item \{[^}]*grid-template-columns: auto auto/, "the card never returns to the row's six cells")
  assert.doesNotMatch(styles, /\.side-menu-panel \.worker-item \{/, "the phone keeps the card's own inset")
  assert.doesNotMatch(styles, /\.side-menu-panel \.worker-stop \{/, "the stop stays in the meta line on the phone")
})
