import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import type { ShapeTimers } from "../../src/web/public/composer-shape.js"
import { composerExpanded, createComposerShape } from "../../src/web/public/composer-shape.js"

const repoRoot = path.resolve(import.meta.dirname, "../..")
const publicDir = path.join(repoRoot, "src/web/public")
const read = (file: string): string => readFileSync(path.join(repoRoot, file), "utf8")

interface FakeNode {
  style: Record<string, string>
  readonly offsetHeight: number
  heightOf: (expanded: boolean) => number
  boxOf: (expanded: boolean) => { left: number; top: number }
  expanded: () => boolean
  seen: Array<Record<string, string>>
  handlers: Array<(event: unknown) => void>
  getBoundingClientRect: () => { left: number; top: number }
  addEventListener: (type: string, handler: (event: unknown) => void) => void
}

function inlineStyle(): Record<string, string> {
  const values: Record<string, string> = {}
  return new Proxy(values, {
    set: (target, key, value: string) => {
      if (value === "") delete target[key as string]
      else target[key as string] = value
      return true
    },
  })
}

function node(): FakeNode {
  const fake = {
    style: inlineStyle(),
    heightOf: () => 0,
    boxOf: () => ({ left: 0, top: 0 }),
    expanded: () => false,
    seen: [],
    handlers: [],
    getBoundingClientRect: () => fake.boxOf(fake.expanded()),
    addEventListener: (type: string, handler: (event: unknown) => void) => {
      if (type === "transitionend") fake.handlers.push(handler)
    },
  } as unknown as FakeNode
  Object.defineProperty(fake, "offsetHeight", {
    get: () => {
      fake.seen.push({ ...fake.style })
      const pinned = Number.parseFloat(fake.style.height ?? "")
      return Number.isFinite(pinned) ? pinned : fake.heightOf(fake.expanded())
    },
  })
  return fake
}

function fakeTimers(): ShapeTimers & { run: () => void; pending: () => number } {
  let queue: Array<{ run: () => void; at: number }> = []
  let now = 0
  let next = 1
  return {
    setTimeout: (run, ms) => {
      queue.push({ run, at: now + ms })
      next += 1
      return next
    },
    clearTimeout: (id) => {
      queue = queue.filter((entry, index) => index + 2 !== id)
    },
    run: () => {
      const due = queue
      queue = []
      for (const entry of due) entry.run()
    },
    pending: () => queue.length,
  }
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
  const timers = fakeTimers()
  let watcher: (() => void) | null = null
  const shape = createComposerShape({
    form,
    box,
    attach,
    send,
    input,
    desktop: () => options.desktop !== false,
    reducedMotion: () => options.reduced === true,
    motionMs: () => 170,
    timers,
    watch: (run) => {
      watcher = run
    },
  })
  const settle = () => {
    for (const handler of box.handlers) handler({ target: box, propertyName: "height" })
  }
  return { form, input, box, attach, send, timers, shape, watcher: () => watcher, seen: (target: FakeNode) => target.seen, settle }
}

test("the composer is expanded by text or by an image dragged over it, and by nothing else", () => {
  assert.equal(composerExpanded({ value: "" }, false), false)
  assert.equal(composerExpanded({ value: " " }, true), true, "dragging expands even an empty field")
  assert.equal(composerExpanded({ value: "你好" }, false), true)
  assert.equal(composerExpanded({ value: "[image:/tmp/a.png]" }, false), true, "a pasted image is text to the field")
})

test("the first sync names the resting state without touching a single inline style", () => {
  const ui = harness()
  assert.equal(ui.shape.sync(), true)
  assert.equal(ui.form.classList.contains("is-expanded"), false)
  assert.deepEqual(ui.box.style, {})
  assert.deepEqual(ui.attach.style, {})
  assert.equal(ui.shape.sync(), false, "nothing to do when nothing changed")
})

test("text arriving unfolds the box from its measured height and lets the controls travel from where they were", () => {
  const ui = harness()
  ui.shape.sync()
  ui.input.value = "你"
  assert.equal(ui.shape.sync(), true)
  assert.equal(ui.form.classList.contains("is-expanded"), true)
  assert.equal(ui.box.style.height, "98px", "the box is pinned to the height it is growing into")
  assert.equal(ui.box.style.transition, "height var(--motion-base) ease")
  assert.equal(ui.seen(ui.box)[ui.seen(ui.box).length - 1]?.height, "64px", "and it starts from the height it had")
  assert.equal(ui.attach.style.transform, undefined, "the image control ends at its own place")
  assert.equal(ui.seen(ui.attach)[0]?.transform, "translate(448px, -38px)", "after starting where the line kept it")
  assert.equal(ui.seen(ui.send)[0]?.transform, "translate(16px, -38px)", "the send control only moves down and a little left, its right edge stays")
  assert.equal(ui.attach.style.transition, "transform var(--motion-base) ease")
  assert.equal(ui.timers.pending(), 1, "a fallback release is armed")
})

test("deleting the text folds the box back the same way", () => {
  const ui = harness()
  ui.shape.sync()
  ui.input.value = "你"
  ui.shape.sync()
  ui.settle()
  ui.input.value = ""
  assert.equal(ui.shape.sync(), true)
  assert.equal(ui.form.classList.contains("is-expanded"), false)
  assert.equal(ui.seen(ui.box)[ui.seen(ui.box).length - 1]?.height, "98px", "it folds from the height it had reached")
  assert.equal(ui.box.style.height, "64px")
  assert.equal(ui.seen(ui.attach)[ui.seen(ui.attach).length - 1]?.transform, "translate(-448px, 38px)")
})

test("the box's own height transition ending releases every inline style", () => {
  const ui = harness()
  ui.shape.sync()
  ui.input.value = "你"
  ui.shape.sync()
  for (const handler of ui.box.handlers) handler({ target: ui.box, propertyName: "transform" })
  assert.equal(ui.box.style.height, "98px", "another property's ending is not the box's")
  for (const handler of ui.box.handlers) handler({ target: ui.attach, propertyName: "height" })
  assert.equal(ui.box.style.height, "98px", "another element's ending is not the box's")
  for (const handler of ui.box.handlers) handler({ target: ui.box, propertyName: "height" })
  assert.deepEqual(ui.box.style, {})
  assert.deepEqual(ui.attach.style, {})
  assert.deepEqual(ui.send.style, {})
  assert.equal(ui.timers.pending(), 0, "the fallback is disarmed once the real ending arrived")
})

test("a transitionend that never comes is covered by the fallback timer", () => {
  const ui = harness()
  ui.shape.sync()
  ui.input.value = "你"
  ui.shape.sync()
  ui.timers.run()
  assert.deepEqual(ui.box.style, {})
  assert.deepEqual(ui.send.style, {})
})

test("a reader who asked for less motion, or a screen under the desktop breakpoint, gets the new shape in one step", () => {
  for (const options of [{ reduced: true }, { desktop: false }]) {
    const ui = harness(options)
    ui.shape.sync()
    ui.input.value = "你"
    ui.shape.sync()
    assert.equal(ui.form.classList.contains("is-expanded"), true)
    assert.deepEqual(ui.box.style, {})
    assert.deepEqual(ui.attach.style, {})
    assert.equal(ui.timers.pending(), 0)
  }
})

test("an image dragged over the empty field unfolds it too, through the class watcher", () => {
  const ui = harness()
  ui.shape.sync()
  assert.equal(typeof ui.watcher(), "function")
  ui.form.classList.toggle("is-dragging", true)
  ui.watcher()?.()
  assert.equal(ui.form.classList.contains("is-expanded"), true)
  assert.equal(ui.box.style.height, "98px")
  ui.form.classList.toggle("is-dragging", false)
  ui.watcher()?.()
  assert.equal(ui.form.classList.contains("is-expanded"), false, "a drag that leaves folds it back")
})

test("the app feeds the shape from autosize, which every keystroke and every programmatic edit goes through", () => {
  const app = read("src/web/public/app.js")
  const autosize = app.slice(app.indexOf("function autosize() {"), app.indexOf("const narrowViewport"))
  assert.match(autosize, /composerShape\.sync\(\)/)
  assert.match(app, /const composerShape = mountComposerShape\(els, revealReducedMotion\)/)
})

test("the compact rules live beside styles.css, linked after it and served without a login", () => {
  const html = read("src/web/public/index.html")
  const styles = html.indexOf('href="/styles.css"')
  const compact = html.indexOf('href="/composer.css"')
  assert.ok(styles >= 0 && compact > styles, "composer.css overrides, so it loads after styles.css")
  assert.match(read("src/server/auth.ts"), /"\/composer\.css",/, "the pairing page must be able to load it")
})

test("the compact state is one line with the toolbar beside the field, and nothing under 621px changes", () => {
  const css = read("src/web/public/composer.css")
  const wide = css.slice(css.indexOf("@media (min-width: 621px)"), css.indexOf("@media (max-width: 900px)"))
  assert.match(wide, /\.composer:not\(\.is-expanded\) \.composer-line \{\s*display: grid;\s*grid-template-columns: minmax\(0, 1fr\) auto;\s*align-items: center;/)
  assert.match(wide, /\.composer:not\(\.is-expanded\) \.composer-row \{\s*grid-column: 2;\s*grid-row: 1;\s*min-height: 0;/)
  assert.match(wide, /\.composer:not\(\.is-expanded\) \.btn-send \{\s*min-width: 40px;\s*max-width: 40px;/, "the send control rests as the image control's square")
  assert.doesNotMatch(css, /\.btn-send-label[^{]*\{[^}]*display: none/, "the label stays in the control and is clipped, never removed")
  assert.match(css, /@media \(max-width: 900px\) \{\s*\.composer \.btn-send \{\s*transition: background var\(--motion-fast\) ease, transform var\(--motion-fast\) ease;/, "below the desktop the control keeps only its hover fade")
  assert.doesNotMatch(css, /\b\d*\.?\d+(?:ms|s)\b/, "every duration is a motion token")
  assert.doesNotMatch(read("src/web/public/styles.css"), /is-expanded/, "the resting shape is a state on top of the base rules, not a rewrite of them")
})
