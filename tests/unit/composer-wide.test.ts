import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { composerExpanded } from "../../src/web/public/composer-shape.js"
import { appSources, moduleSlice, moduleText } from "./app-source.ts"
import { installSnippetT } from "./i18n-snippet.ts"
installSnippetT()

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
  const expand = moduleSlice("index.html", 'class="icon-btn btn-expand"', "</button>")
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
  assert.doesNotMatch(functionSource("paintWide"), /innerHTML/, "no press rewrites the mark: the two glyphs are in the markup and the boot pass hydrates both")
  assert.match(composer, /wide: \{ label: "收起编辑区", title: "收起编辑区" \}/, "an unfolded field offers the way back by name")
  assert.match(composer, /narrow: \{ label: "展开编辑区", title: "展开编辑长文本" \}/, "and a folded one offers the unfold by name")
  assert.match(composer, /event\.key === "Escape" && wideOpen\(\)/, "Escape is the second way back")
  assert.match(moduleText("app.js"), /els\.expand\.addEventListener\("click"/, "app.js binds the press")
})

test("a press or focus unfolds an empty field, and text still unfolds it as before", () => {
  assert.equal(composerExpanded({ value: "" }, false, false, false, true), true, "the control unfolds even an empty field")
  assert.equal(composerExpanded({ value: "" }, false, false, false, false, true), true, "focus unfolds an empty field without typing")
  assert.equal(composerExpanded({ value: "" }, false, false, false, false), false, "nothing else does")
  assert.equal(composerExpanded({ value: " " }, false, false, false, false), true, "a space is still text")
  assert.equal(composerExpanded({ value: "line" }, false, false, false, true), true, "a manual unfold and text agree on the same state")
  assert.equal(composerExpanded({ value: "line" }, false, false, false, false, false), true, "text keeps the box open after blur")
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

function toggleHarness() {
  const source = [
    functionSource("wideOpen"),
    functionSource("sendTitle"),
    functionSource("hintText"),
    functionSource("restickWhileBoxMoves"),
    functionSource("paintWide"),
    functionSource("setWide"),
    functionSource("toggleWide"),
    "return { toggleWide, wideOpen }",
  ].join("\n\n")
  const classes = new Set<string>()
  const attrs = new Map<string, string>()
  const button = {
    title: "",
    setAttribute: (name: string, value: string) => attrs.set(name, value),
  }
  let focusTarget = ""
  const input = {
    style: {} as Record<string, string>,
    scrollHeight: 60,
    focus: () => {
      focusTarget = "input"
    },
  }
  const els = {
    composer: {
      classList: {
        contains: (name: string) => classes.has(name),
        toggle: (name: string, force: boolean) => {
          if (force) classes.add(name)
          else classes.delete(name)
        },
      },
    },
    expand: button,
    send: { title: "" },
    hint: { textContent: "" },
    input,
  }
  const state = { stickToBottom: false }
  const marks = {
    wide: { label: "收起编辑区", title: "收起编辑区" },
    narrow: { label: "展开编辑区", title: "展开编辑长文本" },
  }
  const build = new Function(
    "els",
    "state",
    "composerShape",
    "WIDE_MARKS",
    "inputMaxHeight",
    "scheduleStickToBottom",
    "stickToLatest",
    source,
  ) as (
    els: unknown,
    state: { stickToBottom: boolean },
    shape: { sync: () => void; snapshot: () => unknown },
    marks: unknown,
    cap: (input: unknown) => number,
    schedule: () => void,
    stick: () => void,
  ) => { toggleWide: () => void; wideOpen: () => boolean }
  const built = build(
    els,
    state,
    { sync: () => {}, snapshot: () => ({}) },
    marks,
    () => 100,
    () => {},
    () => {},
  )
  return { ...built, classes, attrs, button, focus: () => focusTarget }
}

test("a touch press marks the button while held and every pointer release clears it", () => {
  const composer = moduleText("composer.js")
  assert.match(composer, /els\.composer\.addEventListener\("pointerdown", markPressed\)/, "the composer hears the press that a finger sends")
  assert.match(composer, /classList\.add\("is-pressed"\)/, "the pressed control takes the same feedback class as the active state")
  assert.match(composer, /window\.addEventListener\("pointerup", clearPressed\)/, "lifting the finger clears the press")
  assert.match(composer, /window\.addEventListener\("pointercancel", clearPressed\)/, "a cancelled touch clears the press")
  assert.match(composer, /window\.addEventListener\("blur", clearPressed\)/, "losing the window clears the press")
  assert.match(moduleText("styles.css"), /\.icon-btn:active,\s*\.icon-btn\.is-pressed\s*\{/, "the press class shares the active pill")
  assert.match(moduleText("styles.css"), /\.btn-send:active:not\(:disabled\),\s*\.btn-send\.is-pressed:not\(:disabled\)\s*\{/, "send shares its press ground")
})

test("pressing unfold twice folds back without leaving a pressed class, aria or background", () => {
  const ui = toggleHarness()
  ui.toggleWide()
  assert.equal(ui.wideOpen(), true, "the first press unfolds")
  assert.equal(ui.attrs.get("aria-expanded"), "true", "the first press announces the open state")
  assert.equal(ui.classes.has("is-wide"), true, "the open state rides the form class")
  assert.equal(ui.focus(), "input", "the press leaves focus in the field, never on the button")
  ui.toggleWide()
  assert.equal(ui.wideOpen(), false, "the second press folds back")
  assert.equal(ui.attrs.get("aria-expanded"), "false", "the second press clears the open announcement")
  assert.equal(ui.classes.has("is-wide"), false, "the second press clears the open class")
  assert.equal(ui.attrs.has("class"), false, "the control keeps no pressed class")
  assert.equal(ui.attrs.has("aria-pressed"), false, "the control keeps no pressed aria")
  assert.equal(ui.focus(), "input", "focus stays in the field after folding")
  const resting = /\.icon-btn \{[^}]*background: ([^;]+);/.exec(styles)?.[1]
  assert.equal(resting, "transparent", "a collapsed resting icon button computes to the transparent ground")
  const opened = /\.composer\.is-wide \.btn-expand \{[^}]*background: ([^;]+);/.exec(compact)?.[1]
  assert.equal(opened, "var(--surface-soft)", "only the unfolded toggle paints the soft pill")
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

test("the two marks stand in the markup and dissolve into each other on the motion tokens", () => {
  const expand = moduleSlice("index.html", 'class="icon-btn btn-expand"', "</button>")
  const narrow = expand.indexOf("expand-mark-narrow")
  const wide = expand.indexOf("expand-mark-wide")
  assert.ok(narrow >= 0 && wide > narrow, "the folded mark is declared first, the unfolded one after it")
  assert.equal(expand.match(/class="expand-mark /g)?.length, 2, "one host per mark, and no third")
  assert.match(expand, /data-icon="maximize"/, "the folded mark is the box-opening one")
  assert.match(expand, /data-icon="compress"/, "the unfolded mark is the way back")
  assert.doesNotMatch(
    expand,
    /<span class="(?!icon")[^"]*" data-icon=/,
    "a class that rides the data-icon host itself is dead: the boot pass replaces that host with a bare .icon",
  )

  const { base, media } = splitMedia(compact)
  assert.match(base, /\.expand-mark \{[^}]*position: absolute;[^}]*inset: 0;/, "both marks share one box over the button, so a press never resizes it")
  assert.match(base, /\.expand-mark \{[^}]*opacity: 0;[^}]*transform: scale\(0\.6\);/, "the mark waiting offstage is faded and a little small")
  assert.match(
    base,
    /transition:\s*opacity var\(--motion-fast\) var\(--ease-soft\),\s*transform var\(--motion-fast\) var\(--ease-soft\);/,
    "the dissolve is the fast register on the morph curve: a control changing state, never size, over the curve the toolbar's travel rides",
  )
  const markRules = base.slice(base.indexOf(".expand-mark {"))
  assert.doesNotMatch(markRules, /\b\d+(?:\.\d+)?m?s\b/, "the dissolve invents no duration of its own")
  assert.match(
    base,
    /\.btn-expand:not\(\[aria-expanded="true"\]\) \.expand-mark-narrow,\s*\.btn-expand\[aria-expanded="true"\] \.expand-mark-wide \{\s*opacity: 1;\s*transform: none;\s*transition: transform var\(--motion-fast\) var\(--ease-soft\);\s*\}/,
    "the announced state alone says which mark is drawn, and the drawn mark is drawn from the frame of the press: its opacity never leaves 1 — a hairline glyph at half weight is no glyph on a 44px touch target — so only its scale rides in",
  )
  assert.match(
    base,
    /\.expand-mark \{[^}]*transition:\s*opacity var\(--motion-fast\) var\(--ease-soft\),\s*transform var\(--motion-fast\) var\(--ease-soft\);/,
    "the mark being replaced is the one that dissolves: it keeps the opacity leg of the transition the drawn rule drops",
  )
  for (const block of media) {
    assert.doesNotMatch(block.body, /expand-mark/, `@media ${block.query} restates the mark's dissolve instead of leaving one rule for every width`)
  }
  assert.match(
    styles,
    /@media \(prefers-reduced-motion: reduce\) \{\s*\* \{\s*animation-duration: 1ms !important;\s*animation-iteration-count: 1 !important;\s*transition-duration: 0s !important;/,
    "the reduced-motion switch zeroes the dissolve with every other transition",
  )
  assert.match(read("DESIGN.md"), /hand-off/, "the motion index names the hand-off")
})
