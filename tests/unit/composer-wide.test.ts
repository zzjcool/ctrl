import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { composerExpanded } from "../../src/web/public/composer-shape.js"
import { appSources, moduleText } from "./app-source.ts"

const repoRoot = path.resolve(import.meta.dirname, "../..")
const read = (file: string): string => readFileSync(path.join(repoRoot, file), "utf8")

const appJs = appSources()
const html = moduleText("index.html")
const compact = moduleText("composer.css")
const styles = moduleText("styles.css")

interface Field {
  style: Record<string, string>
  scrollHeight: number
}

function functionSource(name: string): string {
  const marker = `function ${name}(`
  const at = appJs.indexOf(marker)
  assert.ok(at >= 0, `the web modules are missing function ${name}`)
  const open = appJs.indexOf("{", at)
  let depth = 0
  for (let index = open; index < appJs.length; index += 1) {
    if (appJs[index] === "{") depth += 1
    if (appJs[index] === "}") depth -= 1
    if (depth === 0) return appJs.slice(at, index + 1)
  }
  assert.fail(`function ${name} never closes`)
}

function autosized(field: Field, cap: number, wide: boolean): { height: string; overflow: string; syncs: number } {
  const source = [functionSource("autosize"), "return autosize"].join("\n\n")
  const build = new Function("els", "inputMaxHeight", "composerShape", source) as (
    els: { input: Field },
    cap: (input: Field) => number,
    shape: { sync: () => void; snapshot: () => unknown; isWide: () => boolean },
  ) => () => void
  let syncs = 0
  const run = build({ input: field }, () => cap, {
    sync: () => {
      syncs += 1
    },
    snapshot: () => ({ height: 0, line: 0, attach: { left: 0, top: 0 }, send: { left: 0, top: 0 } }),
    isWide: () => wide,
  })
  run()
  return { height: String(field.style.height), overflow: String(field.style.overflowY), syncs }
}

function splitMedia(source: string): { base: string; media: Array<{ query: string; body: string }> } {
  const media: Array<{ query: string; body: string }> = []
  let base = ""
  let cursor = 0
  const opener = /@media\s*([^{]+)\{/g
  for (let match = opener.exec(source); match; match = opener.exec(source)) {
    const open = source.indexOf("{", match.index)
    let depth = 0
    let index = open
    for (; index < source.length; index += 1) {
      if (source[index] === "{") depth += 1
      if (source[index] === "}") depth -= 1
      if (depth === 0) break
    }
    base += source.slice(cursor, match.index)
    media.push({ query: (match[1] ?? "").replace(/\s+/g, " ").trim(), body: source.slice(open + 1, index) })
    cursor = index + 1
    opener.lastIndex = cursor
  }
  return { base: base + source.slice(cursor), media }
}

test("the toolbar carries one control that unfolds the field, and it names the state it holds", () => {
  const expand = html.slice(html.indexOf('id="expand"') - 120, html.indexOf('id="expand"') + 400)
  assert.match(expand, /class="icon-btn btn-expand"/, "the control is the toolbar's own ghost button")
  assert.match(expand, /type="button"/, "it never submits the form it sits in")
  assert.match(expand, /aria-expanded="false"/, "the resting state is named before the first press")
  assert.match(expand, /aria-controls="input"/, "and it points at the field it unfolds")
  assert.match(expand, /aria-label="展开编辑区"/, "a screen reader hears what the press does")
  const attach = html.indexOf('id="attach"')
  const toggle = html.indexOf('id="expand"')
  const send = html.indexOf('id="send"')
  assert.ok(attach >= 0 && attach < toggle && toggle < send, "it stands beside the attach control, ahead of send")
  assert.match(moduleText("store.js"), /expand: document\.getElementById\("expand"\)/, "store.js resolves the control")
  assert.match(html, /data-icon="maximize"/, "the resting mark is the one that opens a box")
})

test("the same press folds it back, and so does Escape", () => {
  const composer = moduleText("composer.js")
  assert.match(composer, /function toggleWide\(\) \{\s*setWide\(!wideOpen\(\)\)/, "one control toggles")
  assert.match(composer, /classList\.toggle\("is-wide", next\)/, "the state lives on the form as one class")
  assert.match(composer, /setAttribute\("aria-expanded", open \? "true" : "false"\)/, "every press repaints the named state")
  assert.match(composer, /button\.innerHTML = iconMarkup\(mark\.icon\)/, "the mark is swapped at runtime, because the boot pass hydrates once")
  assert.match(composer, /wide: \{ icon: "compress"/, "an unfolded field offers the compress mark")
  assert.match(composer, /narrow: \{ icon: "maximize"/, "and a folded one offers maximize")
  assert.match(composer, /event\.key === "Escape" && wideOpen\(\)/, "Escape is the second way back")
  assert.match(moduleText("app.js"), /els\.expand\.addEventListener\("click"/, "app.js binds the press")
})

test("a press unfolds an empty field, and text still unfolds it as before", () => {
  assert.equal(composerExpanded({ value: "" }, false, false, false, true), true, "the control unfolds even an empty field")
  assert.equal(composerExpanded({ value: "" }, false, false, false, false), false, "nothing else does")
  assert.equal(composerExpanded({ value: " " }, false, false, false, false), true, "a space is still text")
  assert.equal(composerExpanded({ value: "line" }, false, false, false, true), true, "a manual unfold and text agree on the same state")
  assert.match(
    moduleText("composer-shape.js"),
    /deps\.form\.classList\.contains\(COMPOSER_WIDE_CLASS\)/,
    "the shape reads the manual state from the form, as it reads the drag and the chips",
  )
})

test("the unfolded field fills the wide cap instead of shrinking back to its text", () => {
  const narrow = autosized({ style: {}, scrollHeight: 60 }, 100, false)
  assert.equal(narrow.height, "60px", "at rest the field is as tall as its text")
  assert.equal(narrow.syncs, 1, "and the shape still hears about every edit")

  const wide = autosized({ style: {}, scrollHeight: 60 }, 388, true)
  assert.equal(wide.height, "388px", "unfolded, three lines of text still stand in the whole editing area")
  assert.equal(wide.overflow, "hidden", "with room to spare, nothing scrolls")

  const long = autosized({ style: {}, scrollHeight: 900 }, 388, true)
  assert.equal(long.height, "388px", "a long text stops at the wide cap")
  assert.equal(long.overflow, "auto", "and rolls inside it")

  const back = autosized({ style: {}, scrollHeight: 60 }, 100, false)
  assert.equal(back.height, "60px", "folding back gives the extra height to the transcript again")
})

test("expanding while the reader follows the latest keeps the timeline at the bottom", () => {
  const composer = moduleText("composer.js")
  const follow = composer.indexOf("const follow = state.stickToBottom === true")
  const toggle = composer.indexOf('classList.toggle("is-wide", next)')
  assert.ok(follow >= 0 && follow < toggle, "the reader's intent is read before the box starts moving")
  assert.match(composer, /restickWhileBoxMoves\(follow\)/, "the press hands that intent to the follow loop")
  assert.match(composer, /stickToLatest\(\)/, "every frame of the box's move re-asserts the bottom, because clamping a shrinking band drops the old stick")
  assert.match(moduleText("app.js"), /stickToLatest: jumpToLatest/, "jumpToLatest owns what the latest means")
})

test("the wide cap is one token, read by the composer at every width", () => {
  assert.equal(styles.split("--clamp-composer-wide:").length - 1, 1, "the cap is written once in :root")
  assert.match(styles, /--clamp-composer-wide: min\(44dvh, 30em\);/, "a viewport-relative ceiling with a text-relative floor")
  for (const block of splitMedia(styles).media) {
    assert.doesNotMatch(block.body, /--clamp-composer-wide/, `@media ${block.query} re-caps the unfolded field`)
  }
  assert.match(
    compact,
    /\.composer\.is-wide \.composer-input \{\s*max-height: var\(--clamp-composer-wide\);\s*\}/,
    "the composer raises its own ceiling through the token autosize already reads",
  )
  const { base, media } = splitMedia(compact)
  assert.match(base, /\.composer\.is-wide \.btn-expand \{/, "the pressed control reads as pressed at every width")
  for (const block of media) {
    assert.doesNotMatch(block.body, /\.composer\.is-wide/, `@media ${block.query} restricts the unfolded field to one width`)
  }
  assert.match(read("DESIGN.md"), /--clamp-composer-wide/, "the clamp index names it")
})
