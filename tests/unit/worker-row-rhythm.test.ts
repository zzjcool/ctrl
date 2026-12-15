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
const treeCss = read("src/web/public/agent-tree.css")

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

test("the card's head holds the worker agent layer, id and state on one line", () => {
  const head = rule(styles, ".worker-head")
  assert.equal(declared(head, "display"), "flex")
  assert.equal(declared(head, "gap"), "8px")
  assert.equal(declared(head, "align-items"), "baseline", "the layer, id and state share one baseline")
  assert.equal(declared(rule(treeCss, '.worker-item[data-live="1"] .worker-head'), "padding-right"), "40px", "a live card keeps the stop's lane clear")
  const layer = rule(treeCss, ".worker-layer")
  assert.equal(declared(layer, "font-size"), "var(--text-micro)")
  assert.equal(declared(layer, "line-height"), "16px")
  assert.equal(declared(rule(treeCss, ".worker-id"), "color"), "var(--accent)")
  const state = rule(treeCss, ".worker-focus-state")
  assert.equal(declared(state, "font-size"), "var(--text-micro)")
  assert.equal(declared(state, "line-height"), "16px")
})

test("the task and the last line are two single-line rows of one card", () => {
  const task = rule(styles, ".worker-task")
  assert.equal(declared(task, "margin"), "0")
  assert.equal(declared(task, "font-size"), "var(--text-small)")
  assert.equal(declared(task, "line-height"), "20px", "the task keeps the card's line height")
  assert.equal(declared(task, "white-space"), "nowrap")
  const out = rule(treeCss, ".worker-out")
  assert.equal(declared(out, "line-height"), "20px")
  assert.equal(declared(out, "white-space"), "nowrap", "the last line is one line with an ellipsis")
  assert.equal(declared(out, "text-overflow"), "ellipsis")
  assert.equal(declared(out, "font-size"), "var(--text-micro)")
  assert.equal(workCss.includes(".worker-focus {"), false, "the old focus chip rule left with the chip")
})

test("the meta line wraps every value it has and the stop sits on the card corner", () => {
  const meta = rule(styles, ".worker-meta")
  assert.equal(declared(meta, "display"), "flex")
  assert.equal(declared(meta, "flex-wrap"), "wrap", "a phone wraps the meta values instead of clipping them")
  assert.equal(declared(meta, "gap"), "4px 8px")
  assert.equal(declared(meta, "font-size"), "var(--text-micro)")
  const stop = rule(workCss, ".worker-stop")
  assert.equal(declared(stop, "position"), "absolute", "the stop leaves the meta's flow")
  assert.equal(declared(stop, "top"), "8px")
  assert.equal(declared(stop, "right"), "8px")
  assert.equal(declared(stop, "width"), "32px")
  assert.equal(declared(stop, "min-height"), "44px", "a thumb still gets 44px")
  assert.equal(declared(stop, "border"), "0", "no outline, no radius-drawn box")
  assert.equal(declared(rule(styles, ".worker-task"), "padding-right"), "40px", "the task keeps the same lane clear")
  const value = rule(styles, ".worker-meta > span")
  assert.equal(declared(value, "white-space"), "nowrap", "each value stays one word")
  assert.equal(declared(value, "text-overflow"), "ellipsis", "a value too long for the line clips instead of wrapping mid-word")
})

test("a focus agent root block hangs its worker agent cards on a 1px trunk and stub", () => {
  const branch = rule(treeCss, ".worker-branch")
  assert.equal(declared(branch, "display"), "grid")
  assert.equal(declared(branch, "gap"), "8px")
  const root = rule(treeCss, ".worker-root")
  assert.equal(declared(root, "background"), "var(--surface-soft)")
  assert.equal(declared(root, "padding"), "12px")
  assert.equal(declared(root, "border-radius"), "var(--radius-sm)")
  assert.equal(declared(root, "min-height"), "44px")
  assert.equal(treeCss.includes(".worker-root::before"), false, "the card carries no second status dot beside the one in its state chip")
  const dot = rule(treeCss, ".worker-dot")
  assert.equal(declared(dot, "width"), "8px")
  assert.equal(declared(dot, "height"), "8px")
  assert.equal(declared(dot, "border-radius"), "var(--radius-xs)")
  const twigs = rule(treeCss, ".worker-twigs")
  assert.equal(declared(twigs, "margin"), "0 0 0 16px")
  assert.equal(declared(twigs, "padding"), "0 0 0 20px")
  assert.equal(declared(twigs, "border-left"), "1px solid var(--line-strong)")
  const stub = rule(treeCss, ".worker-twigs > .worker-item::before")
  assert.equal(declared(stub, "left"), "-20px")
  assert.equal(declared(stub, "top"), "20px")
  assert.equal(declared(stub, "width"), "16px")
  assert.equal(declared(stub, "border-top"), "1px solid var(--line-strong)")
  assert.match(treeCss, /@media \(max-width: 919px\) \{\n  \.worker-twigs \{ padding-left: 16px; \}/)
  assert.match(treeCss, /\.worker-twigs > \.worker-item::before \{ left: -16px; width: 12px; \}/)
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
  assert.doesNotMatch(treeCss, /\.worker-root \{[^}]*-webkit-line-clamp: 1;/, "the root title stays one line")
  assert.doesNotMatch(styles, /\.worker-item \{[^}]*grid-template-columns: auto auto/, "the card never returns to the row's six cells")
  assert.doesNotMatch(styles, /\.side-menu-panel \.worker-item \{/, "the phone keeps the card's own inset")
  assert.doesNotMatch(styles, /\.side-menu-panel \.worker-stop \{/, "the stop stays on the card on the phone")
})

test("focus groups sit apart on the list gap alone and the card carries no jump icon or empty line", () => {
  const list = rule(styles, ".worker-list")
  assert.equal(declared(list, "gap"), "var(--space-2)")
  assert.equal(treeCss.includes(".worker-branch + .worker-branch"), false, "the 8px list step alone sets the rhythm between folded groups")
  assert.equal(treeCss.includes(".worker-root-open"), false, "no separate jump icon button exists")
  assert.equal(treeCss.includes(".worker-twigs-empty"), false, "no empty placeholder line exists")
})

test("a finished focus group mutes its card and the worker cards under it", () => {
  assert.equal(declared(rule(treeCss, '.worker-branch[data-ended="1"] .worker-root-title'), "color"), "var(--fg-muted)")
  assert.equal(declared(rule(treeCss, '.worker-branch[data-ended="1"] .worker-root:hover .worker-root-title'), "color"), "var(--fg-dim)")
  const meta = '.worker-branch[data-ended="1"] .worker-focus-state,\n.worker-branch[data-ended="1"] .worker-root-count,\n.worker-branch[data-ended="1"] .worker-root-summary,\n.worker-branch[data-ended="1"] .worker-root-usage'
  assert.equal(declared(rule(treeCss, meta), "color"), "var(--fg-faint)")
  const cards = '.worker-branch[data-ended="1"] .worker-id,\n.worker-branch[data-ended="1"] .worker-task'
  assert.equal(declared(rule(treeCss, cards), "color"), "var(--fg-muted)")
})
