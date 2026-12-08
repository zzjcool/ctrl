import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { composerExpanded, createComposerShape, mountComposerShape } from "../../src/web/public/composer-shape.js"

const repoRoot = path.resolve(import.meta.dirname, "../..")
const read = (file: string): string => readFileSync(path.join(repoRoot, file), "utf8")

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

interface Flight {
  keyframes: Array<Record<string, string>>
  options: { duration: number; easing: string }
  cancelled: number
}

interface FakeNode {
  readonly offsetHeight: number
  heightOf: (expanded: boolean) => number
  boxOf: (expanded: boolean) => { left: number; top: number }
  expanded: () => boolean
  flights: Flight[]
  getBoundingClientRect: () => { left: number; top: number }
  animate: (keyframes: Array<Record<string, string>>, options: { duration: number; easing: string }) => { finished: Promise<unknown>; cancel: () => void }
}

function node(): FakeNode {
  const fake = {
    heightOf: () => 0,
    boxOf: () => ({ left: 0, top: 0 }),
    expanded: () => false,
    flights: [] as Flight[],
    getBoundingClientRect: () => fake.boxOf(fake.expanded()),
    animate: (keyframes: Array<Record<string, string>>, options: { duration: number; easing: string }) => {
      const flight: Flight = { keyframes, options, cancelled: 0 }
      fake.flights.push(flight)
      return { finished: Promise.resolve(), cancel: () => {
        flight.cancelled += 1
      } }
    },
  } as unknown as FakeNode
  Object.defineProperty(fake, "offsetHeight", {
    get: () => fake.heightOf(fake.expanded()),
  })
  return fake
}

function harness(options: { desktop?: boolean; reduced?: boolean } = {}) {
  const form = {
    classes: new Set<string>(),
    classList: {
      contains: (name: string) => form.classes.has(name),
      toggle: (name: string, force: boolean) => {
        if (force) form.classes.add(name)
        else form.classes.delete(name)
      },
    },
  }
  const input = { value: "" }
  const expanded = () => form.classes.has("is-expanded")
  const box = node()
  const attach = node()
  const send = node()
  for (const target of [box, attach, send]) target.expanded = expanded
  box.heightOf = (open) => (open ? 98 : 64)
  attach.boxOf = (open) => (open ? { left: 12, top: 50 } : { left: 460, top: 12 })
  send.boxOf = (open) => (open ? { left: 492, top: 50 } : { left: 508, top: 12 })
  let watcher: (() => void) | null = null
  const toggles: boolean[] = []
  const shape = createComposerShape({
    form,
    box,
    attach,
    send,
    input,
    desktop: () => options.desktop !== false,
    reducedMotion: () => options.reduced === true,
    motionMs: () => 170,
    watch: (run) => {
      watcher = run
    },
    onToggle: (next) => toggles.push(next),
  })
  return { form, input, box, attach, send, shape, toggles, watcher: () => watcher }
}

test("the composer is expanded by text, by an image dragged over it or being uploaded into it, and by nothing else", () => {
  assert.equal(composerExpanded({ value: "" }, false, false), false)
  assert.equal(composerExpanded({ value: "" }, true, false), true, "dragging expands even an empty field")
  assert.equal(composerExpanded({ value: "" }, false, true), true, "so does an upload in flight")
  assert.equal(composerExpanded({ value: " " }, false, false), true, "a space is text")
  assert.equal(composerExpanded({ value: "[image:/tmp/a.png]" }, false, false), true, "a pasted image is text to the field")
})

test("the first sync names the resting state and flies nothing", () => {
  const ui = harness()
  assert.equal(ui.shape.sync(), true)
  assert.equal(ui.form.classList.contains("is-expanded"), false)
  assert.deepEqual(ui.box.flights, [])
  assert.deepEqual(ui.toggles, [false])
  assert.equal(ui.shape.sync(), false, "nothing to do when nothing changed")
})

test("text arriving grows the box from its measured height and lets the controls travel from where they were", () => {
  const ui = harness()
  ui.shape.sync()
  ui.input.value = "你"
  assert.equal(ui.shape.sync(), true)
  assert.equal(ui.form.classList.contains("is-expanded"), true)
  assert.deepEqual(ui.box.flights[0]?.keyframes, [{ height: "64px" }, { height: "98px" }])
  assert.deepEqual(ui.box.flights[0]?.options, { duration: 170, easing: "ease" }, "a structural move wears the base register and its curve")
  assert.deepEqual(ui.attach.flights[0]?.keyframes, [{ transform: "translate(448px, -38px)" }, { transform: "none" }], "the image control starts where the line kept it")
  assert.deepEqual(ui.send.flights[0]?.keyframes, [{ transform: "translate(16px, -38px)" }, { transform: "none" }], "the send control moves down and a little left; its width is the stylesheet's business")
  assert.deepEqual(ui.toggles, [false, true])
})

test("deleting the text folds the box back the same way", () => {
  const ui = harness()
  ui.shape.sync()
  ui.input.value = "你"
  ui.shape.sync()
  ui.input.value = ""
  assert.equal(ui.shape.sync(), true)
  assert.equal(ui.form.classList.contains("is-expanded"), false)
  assert.deepEqual(ui.box.flights[1]?.keyframes, [{ height: "98px" }, { height: "64px" }])
  assert.deepEqual(ui.attach.flights[1]?.keyframes, [{ transform: "translate(-448px, 38px)" }, { transform: "none" }])
  assert.equal(ui.attach.flights[0]?.cancelled, 1, "a flight still in the air is cancelled before the next one takes off")
})

test("a change that lands while the previous one is still flying measures the shape it is flying into, not the pinned one", () => {
  const ui = harness()
  ui.shape.sync()
  ui.input.value = "你"
  ui.shape.sync()
  assert.equal(ui.box.flights.length, 1)
  ui.input.value = ""
  assert.equal(ui.shape.sync(), true)
  assert.equal(ui.box.flights.length, 2)
  assert.deepEqual(ui.box.flights[1]?.keyframes, [{ height: "98px" }, { height: "64px" }], "the target is the natural folded height")
})

test("release cancels every flight in the air", () => {
  const ui = harness()
  ui.shape.sync()
  ui.input.value = "你"
  ui.shape.sync()
  ui.shape.release()
  assert.equal(ui.box.flights[0]?.cancelled, 1)
  assert.equal(ui.attach.flights[0]?.cancelled, 1)
  assert.equal(ui.send.flights[0]?.cancelled, 1)
})

test("a reader who asked for less motion, or a screen under the desktop breakpoint, gets the new shape in one step", () => {
  for (const options of [{ reduced: true }, { desktop: false }]) {
    const ui = harness(options)
    ui.shape.sync()
    ui.input.value = "你"
    ui.shape.sync()
    assert.equal(ui.form.classList.contains("is-expanded"), true)
    assert.deepEqual(ui.box.flights, [])
    assert.deepEqual(ui.attach.flights, [])
  }
})

test("a motion token that cannot be read falls back to a plain duration", () => {
  const form = { classes: new Set<string>(), classList: { contains: () => false, toggle: () => {} } }
  const box = node()
  const input = { value: "" }
  const shape = createComposerShape({ form, box, attach: node(), send: node(), input, desktop: () => true, reducedMotion: () => false })
  shape.sync()
  input.value = "你"
  shape.sync()
  assert.deepEqual(box.flights[0]?.options, { duration: 200, easing: "ease" })
  shape.release()
})

test("an image dragged over the empty field unfolds it too, through the class watcher, and an upload keeps it open", () => {
  const ui = harness()
  ui.shape.sync()
  assert.equal(typeof ui.watcher(), "function")
  ui.form.classList.toggle("is-dragging", true)
  ui.watcher()?.()
  assert.equal(ui.form.classList.contains("is-expanded"), true)
  ui.form.classList.toggle("is-dragging", false)
  ui.form.classList.toggle("is-attaching", true)
  ui.watcher()?.()
  assert.equal(ui.form.classList.contains("is-expanded"), true, "the drop itself does not fold the box")
  ui.input.value = "[image:/tmp/a.png]"
  ui.form.classList.toggle("is-attaching", false)
  ui.shape.sync()
  assert.equal(ui.form.classList.contains("is-expanded"), true, "and the uploaded image keeps it open")
  ui.input.value = ""
  ui.shape.sync()
  assert.equal(ui.form.classList.contains("is-expanded"), false, "with nothing held it folds")
})

test("the app feeds the shape from autosize, which every keystroke and every programmatic edit goes through", () => {
  const app = read("src/web/public/app.js")
  const composer = read("src/web/public/composer.js")
  const autosize = composer.slice(composer.indexOf("function autosize() {"), composer.indexOf("function updateComposer() {"))
  assert.match(autosize, /composerShape\.sync\(\)/)
  assert.match(app, /const composerShape = mountComposerShape\(els, revealReducedMotion, \{ onToggle: scheduleStickToBottom \}\)/, "the timeline re-sticks to the bottom when the composer changes height")
  const attach = composer.slice(composer.indexOf("async function attachFiles(list) {"), composer.indexOf("function pastedImages"))
  assert.match(attach, /classList\.add\("is-attaching"\)/)
  assert.match(attach, /classList\.remove\("is-attaching"\)/, "released after the last upload, failed or not")
})

test("mounting wires the browser pieces and reports every toggle to the app", () => {
  const calls: boolean[] = []
  const watchers: Array<() => void> = []
  const classes = new Set<string>()
  const form = {
    classList: {
      contains: (name: string) => classes.has(name),
      toggle: (name: string, force: boolean) => {
        if (force) classes.add(name)
        else classes.delete(name)
      },
      add: (name: string) => classes.add(name),
      remove: (name: string) => classes.delete(name),
    },
  }
  const input = { value: "" }
  const flights: Flight[] = []
  const fake = (height: number) => ({
    offsetHeight: height,
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
    animate: (keyframes: Array<Record<string, string>>, options: { duration: number; easing: string }) => {
      flights.push({ keyframes, options, cancelled: 0 })
      return { finished: Promise.resolve(), cancel: () => {} }
    },
  })
  const els = { composer: form, composerBox: fake(64), attach: fake(40), send: fake(40), input }
  const globe = globalThis as { window?: unknown; getComputedStyle?: unknown; MutationObserver?: unknown }
  const before = { window: globe.window, getComputedStyle: globe.getComputedStyle, MutationObserver: globe.MutationObserver }
  globe.window = { matchMedia: () => ({ matches: true }) }
  globe.getComputedStyle = () => ({ getPropertyValue: () => "170ms" })
  globe.MutationObserver = class {
    run: () => void
    constructor(run: () => void) {
      this.run = run
    }
    observe() {
      watchers.push(this.run)
    }
  }
  try {
    const shape = mountComposerShape(els, () => false, { onToggle: (next) => calls.push(next) })
    assert.deepEqual([...classes], [], "nothing is expanded on mount")
    input.value = "你"
    assert.equal(shape.sync(), true)
    assert.deepEqual(calls, [false, true])
    assert.equal(flights.length, 3, "the mount's desktop gate is the 901px media query, and it is open here")
    assert.deepEqual(flights[0]?.options, { duration: 170, easing: "ease" }, "the duration is read from the --motion-base token")
    assert.equal(watchers.length, 1, "the class watcher is installed")
    form.classList.remove("is-dragging")
    input.value = ""
    shape.sync()
    assert.equal(classes.has("is-expanded"), false, "with nothing held and nothing dragged the mount folds it again")
    assert.deepEqual(calls, [false, true, false], "every toggle is reported")
    shape.release()
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete (globe as Record<string, unknown>)[key]
      else (globe as Record<string, unknown>)[key] = value
    }
  }
})

test("the compact rules live beside styles.css, linked after it and served without a login", () => {
  const html = read("src/web/public/index.html")
  const styles = html.indexOf('href="/styles.css"')
  const compact = html.indexOf('href="/composer.css"')
  assert.ok(styles >= 0 && compact > styles, "composer.css overrides, so it loads after styles.css")
  assert.match(read("src/server/auth.ts"), /"\/composer\.css",/, "the pairing page must be able to load it")
})

test("the compact state is one line with the toolbar beside the field at every width", () => {
  const css = read("src/web/public/composer.css")
  const { base, media } = splitMedia(css)
  assert.match(base, /\.composer:not\(\.is-expanded\) \.composer-line \{\s*display: grid;\s*grid-template-columns: minmax\(0, 1fr\) auto;\s*align-items: center;/, "the resting band is a grid declared outside every media query, so a 390px page folds on the same rule as the desktop")
  assert.match(base, /\.composer:not\(\.is-expanded\) \.composer-row \{\s*grid-column: 2;\s*grid-row: 1;\s*min-height: 0;/, "the toolbar rides the field's own band at every width")
  assert.doesNotMatch(base, /\.composer:not\(\.is-expanded\) \.btn-send/, "the resting square is the width's own control, so no base rule may size it")
  for (const block of media) {
    assert.doesNotMatch(block.body, /\.composer:not\(\.is-expanded\) \.composer-(?:line|row)/, `@media ${block.query} restacks the resting composer instead of leaving the base rule alone`)
  }
  const wide = media.find((block) => block.query === "(min-width: 621px)")
  assert.ok(wide !== undefined, "composer.css names the desktop register once")
  assert.match(wide.body, /\.composer:not\(\.is-expanded\) \.btn-send \{\s*min-width: 40px;\s*max-width: 40px;/, "the send control rests as the desktop image control's square; the phone keeps the 44px one it already takes")
  assert.match(wide.body, /\.composer \.btn-send \{[^}]*overflow: hidden;[^}]*transition: min-width var\(--motion-base\) ease, max-width var\(--motion-base\) ease, padding var\(--motion-base\) ease/, "the label is clipped by the control and the width is interpolated by the stylesheet, in the base register")
  assert.match(read("src/web/public/styles.css"), /@media \(max-width: 620px\) \{[\s\S]*?\.btn-send \{\s*flex-shrink: 0;\s*white-space: nowrap;\s*width: 44px;\s*min-width: 44px;\s*height: 44px;/, "the phone's resting send is the 44px square its own block declares")
  assert.doesNotMatch(css, /\.btn-send-label[^{]*\{[^}]*display: none/, "the label stays in the control and is clipped, never removed")
  assert.match(css, /@media \(max-width: 900px\) \{\s*\.composer \.btn-send \{\s*transition: background var\(--motion-fast\) ease, transform var\(--motion-fast\) ease;/, "below the desktop the control keeps only its hover fade")
  assert.doesNotMatch(css, /\b\d*\.?\d+(?:ms|s)\b/, "every duration is a motion token")
  assert.doesNotMatch(read("src/web/public/styles.css"), /is-expanded/, "the resting shape is a state on top of the base rules, not a rewrite of them")
})
