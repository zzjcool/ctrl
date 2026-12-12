import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { appSources } from "./app-source.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")
const styles = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")
const appJs = appSources()

const MUTED_INK = ["var(--fg-faint)", "var(--fg-muted)", "var(--fg-dim)"]
const TEXT_RUNGS = ["var(--text-small)", "var(--text-micro)"]

function declarations(body: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const chunk of body.split(";")) {
    const colon = chunk.indexOf(":")
    if (colon <= 0) continue
    found.set(chunk.slice(0, colon).trim().toLowerCase(), chunk.slice(colon + 1).trim())
  }
  return found
}

function panelEmpty(): Map<string, string> {
  const at = styles.indexOf(".panel-empty {")
  assert.ok(at >= 0, ".panel-empty has no rule")
  const open = styles.indexOf("{", at)
  const close = styles.indexOf("}", open)
  return declarations(styles.slice(open + 1, close))
}

function emptyStateMarkup(): string {
  const hit = /<p class="([^"]*)" id="focus-empty"[^>]*>([^<]*)<\/p>/.exec(html)
  assert.ok(hit !== null, "index.html has no focus empty state")
  return hit[2].trim()
}

test("the empty focus panel says how to create the first item", () => {
  const text = emptyStateMarkup()
  assert.match(text, /没有 focus/u, "the empty state still reports that the list is empty")
  assert.match(text, /回车|Enter/u, `the empty state must name the key that saves, got: ${text}`)
  assert.match(text, /上方|输入/u, `the empty state must point at the field above it, got: ${text}`)
  assert.equal(text.includes("\n"), false, "the empty state stays one short line")
  assert.ok(text.length <= 24, `an empty state is one short line, got ${text.length} characters: ${text}`)
})

test("the empty state is plain faint copy, never a second button or a glyph standing in for one", () => {
  const hit = /<p class="([^"]*)" id="focus-empty"/.exec(html)
  assert.ok(hit !== null)
  assert.equal(hit[1].trim(), "panel-empty", "the empty state keeps the class that means 'nothing here yet'")
  const text = emptyStateMarkup()
  for (const glyph of ["→", "↵", "⏎", "＋", "+", "«", "↑"]) {
    assert.equal(text.includes(glyph), false, `the empty state must not draw ${glyph} as an icon`)
  }
  const around = html.slice(html.indexOf('id="focus-add"'), html.indexOf('id="focus-empty"'))
  const buttons = around.match(/<button\b[^>]*>/gu) ?? []
  assert.deepEqual(
    buttons,
    ['<button class="focus-submit" type="submit">', '<button class="focus-unread-all" id="focus-unread-all" type="button">'],
    "the panel above the empty line carries the field's own submit and the unread area's 全部已读, and no third control: an empty state never grows a call to action",
  )
  assert.equal(appJs.includes("focusEmpty.textContent"), false, "the copy lives in the markup, js only toggles visibility")
  assert.ok(appJs.includes("els.focusEmpty.hidden"), "the panel hides the empty state once a row exists")
})

test("the empty state uses a muted rung of the scale, never the accent", () => {
  const declarationsOf = panelEmpty()
  assert.ok(
    TEXT_RUNGS.includes(declarationsOf.get("font-size") ?? ""),
    `the empty state must sit on the small or micro rung, got: ${declarationsOf.get("font-size")}`,
  )
  const ink = declarationsOf.get("color") ?? ""
  assert.ok(MUTED_INK.includes(ink), `the empty state must use a muted ink, got: ${ink}`)
  assert.notEqual(ink, "var(--accent)", "the accent marks the primary action, not an empty list")
  assert.notEqual(ink, "var(--fail)", "an empty list is not a failure")
  assert.notEqual(ink, "var(--fg)", "an empty list is not body copy")
  assert.equal(declarationsOf.get("background"), undefined, "the empty state paints no plate of its own")
})

test("the field the guidance promises really is right above the empty list", () => {
  const input = html.indexOf('id="focus-input"')
  const list = html.indexOf('id="focus-list"')
  const empty = html.indexOf('id="focus-empty"')
  assert.ok(input >= 0 && list >= 0 && empty >= 0)
  assert.ok(input < list && list < empty, "the input, then the list, then the empty state")
  const placeholder = /id="focus-input"[\s\S]{0,400}?placeholder="([^"]*)"/.exec(html)
  assert.ok(placeholder !== null, "the focus field carries a placeholder")
  assert.match(placeholder[1], /Enter|回车/u, `the field already promises the same key, got: ${placeholder[1]}`)
})
