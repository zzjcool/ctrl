import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import {
  previewAnimated,
  previewCloseMs,
  previewConceal,
  previewContentBusy,
  previewDeadline,
  previewEnterContent,
  previewHideDone,
  previewLeaveContent,
  previewReduced,
  previewReveal,
  previewSleep,
} from "../../src/web/public/preview-motion.js"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

function read(file: string): string {
  return readFileSync(path.join(repoRoot, file), "utf8")
}

function classNode(initial: string[] = []) {
  const set = new Set(initial)
  return {
    set,
    classList: {
      contains: (name: string) => set.has(name),
      add: (name: string) => set.add(name),
      remove: (name: string) => set.delete(name),
    },
  }
}

function fakeNode(initial: string[] = []) {
  const base = classNode(initial)
  const tail: any[] = []
  return {
    ...base,
    hidden: false,
    children: tail,
    getBoundingClientRect: () => ({ width: 0, height: 0 }),
    replaceChildren: () => {
      tail.length = 0
    },
  }
}

function fakeWindow(options: { reduced?: boolean; wide?: boolean; fast?: string } = {}) {
  const timers = new Map<number, { fn: () => void; ms: number }>()
  let id = 0
  return {
    timers,
    innerWidth: options.wide === false ? 390 : 1280,
    matchMedia: (query: string) => ({
      matches: query.includes("reduced-motion") ? options.reduced === true : query.includes("min-width") ? options.wide !== false : false,
    }),
    getComputedStyle: () => ({
      getPropertyValue: (name: string) => (name === "--motion-fast" ? options.fast ?? "120ms" : ""),
    }),
    setTimeout: (fn: () => void, ms: number) => {
      id += 1
      const wrapped = () => {
        timers.delete(id)
        fn()
      }
      timers.set(id, { fn: wrapped, ms })
      return id
    },
    clearTimeout: (timer: number) => {
      timers.delete(timer)
    },
  }
}

function fakeDoc(options: { reduced?: boolean; wide?: boolean; fast?: string } = {}) {
  const win = fakeWindow(options)
  const body = fakeNode()
  const doc = {
    defaultView: win,
    documentElement: {},
    body,
    getElementById: (id: string) => (id === "preview-panel-body" ? body : null),
  }
  return { doc, win, body }
}

test("desktop reveal forces one layout read before adding is-open so the slide can interpolate", () => {
  const { doc } = fakeDoc()
  const panel = { ...classNode(["is-closing"]), hidden: true, reads: 0, getBoundingClientRect() { this.reads += 1 } }
  previewReveal(panel, doc)
  assert.equal(panel.hidden, true)
  assert.equal(panel.reads, 1, "the closed transform is committed before the open class lands")
  assert.equal(panel.set.has("is-open"), true)
  assert.equal(panel.set.has("is-closing"), false)
})

test("phone reveal commits the closed sheet offset before opening so the bottom sheet slides on its own axis", () => {
  const { doc } = fakeDoc({ wide: false })
  const panel = { ...classNode(), hidden: false, reads: 0, getBoundingClientRect() { this.reads += 1 } }
  previewReveal(panel, doc)
  assert.equal(panel.reads, 1)
  assert.equal(panel.set.has("is-open"), true)
})

test("reduced motion skips forced layout but still lands the open state", () => {
  const { doc } = fakeDoc({ reduced: true })
  const panel = { ...classNode(), reads: 0, getBoundingClientRect() { this.reads += 1 } }
  previewReveal(panel, doc)
  assert.equal(panel.reads, 0)
  assert.equal(panel.set.has("is-open"), true)
  assert.equal(previewReduced(doc), true)
  assert.equal(previewAnimated(doc), false)
  assert.equal(previewCloseMs(doc), 0)
})

test("conceal and hide keep content mounted until the slide finishes, then clear it", () => {
  const { doc, body } = fakeDoc()
  const panel = { ...classNode(["is-open"]), hidden: false }
  const old = fakeNode()
  body.children.push(old)
  previewConceal(panel)
  assert.equal(panel.set.has("is-closing"), true)
  assert.equal(panel.set.has("is-open"), false)
  assert.equal(panel.hidden, false)
  assert.equal(previewContentBusy(body), true, "closing does not empty the body at the start")
  previewHideDone(panel, doc)
  assert.equal(panel.hidden, true)
  assert.equal(panel.set.has("is-closing"), false)
  assert.equal(previewContentBusy(body), false, "the body is cleared when the panel hides")
})

test("switch leave and enter mark content with distinct classes and wait on motion tokens", () => {
  const { doc, body } = fakeDoc({ fast: "120ms" })
  const old = fakeNode()
  body.children.push(old)
  const leave = previewLeaveContent(body, doc)
  assert.equal(leave, 120, "leave wait reads the fast motion token")
  assert.equal(old.set.has("is-leaving"), true)
  old.classList.remove("is-leaving")
  body.children.length = 0
  const next = fakeNode()
  body.children.push(next)
  assert.equal(previewEnterContent(body, doc), true)
  assert.equal(next.set.has("is-entering"), false, "the entering start state is committed and released for transition")
  const reduced = fakeDoc({ reduced: true })
  reduced.body.children.push(fakeNode())
  assert.equal(previewLeaveContent(reduced.body, reduced.doc), 0)
  assert.equal(previewEnterContent(reduced.body, reduced.doc), false)
})

test("sleep and deadline honor the document timers and disarm cleanly", async () => {
  const { win } = fakeDoc()
  const pending = previewSleep({ defaultView: win }, 50)
  const timer = [...win.timers.entries()][0]
  assert.equal(timer[1].ms, 50)
  timer[1].fn()
  await pending
  assert.equal(win.timers.size, 0)
  const controller = { aborted: false, abort() { this.aborted = true } }
  const deadline = previewDeadline(win, controller, 500)
  const first = [...win.timers.entries()][0]
  first[1].fn()
  await assert.rejects(deadline.deadline)
  assert.equal(controller.aborted, true)
  deadline.disarm()
  assert.equal(win.timers.size, 0)
})

test("the panel handoff styles use the fast close register and preserve content until hidden", () => {
  const css = read("src/web/public/preview.css")
  assert.match(css, /\.preview-panel \{\n  grid-column: 2;[\s\S]*?opacity: 0;\n  pointer-events: none;\n  transform: translateX\(100%\);/)
  assert.match(css, /\.preview-panel\.is-open \{\n  opacity: 1;\n  pointer-events: auto;\n  transition: transform var\(--motion-base\) var\(--ease-out\), opacity var\(--motion-base\) var\(--ease-out\);\n\}/)
  assert.match(css, /\.preview-panel\.is-closing \{\n  opacity: 0;\n  pointer-events: none;\n  transition: transform var\(--motion-fast\) var\(--ease-out\), opacity var\(--motion-fast\) var\(--ease-out\);\n\}/)
  assert.match(css, /\.preview-panel-body > \.is-leaving \{\n  opacity: 0\.12;[\s\S]*?transition-duration: var\(--motion-fast\);\n\}/)
  assert.match(css, /\.preview-panel-body > \.is-entering \{\n  opacity: 0\.15;[\s\S]*?transition: none;\n\}/)
  assert.equal(css.includes("body .page.has-work"), false, "preview.css no longer overrides the page grid for a work column")
  assert.equal(css.includes("body .page.has-work.has-preview"), false, "preview.css no longer lays the page out as three columns")
  assert.equal(/\.page[^{]*\{[^}]*grid-template-columns\s*:/.test(css), false, "the page grid belongs to work.css and rail.css, never preview.css")
  assert.equal(css.includes("@media (min-width: 1024px)"), false, "the wide three-pane rule lives in work.css and rail.css, not the preview sheet")
  assert.match(
    css,
    /\.stage\.has-preview \{\n  grid-template-columns: minmax\(0, 1fr\) min\(var\(--pane, 400px\), max\(360px, 100vw - var\(--rail\) - 560px\)\);\n\}/,
    "the stage keeps its chat plus preview two columns",
  )
  assert.equal(/transition:[^;]*grid-template-columns/.test(css), false, "the stage columns snap without a layout transition")
  assert.equal(css.includes("blur("), false, "preview content arrives on opacity and transform without a blur filter")
  assert.equal(/\.(?:page|stage)[^{]*\{[^}]*display:\s*none/.test(css), false, "preview.css never hides the page or stage with display:none")
  assert.equal(/\.stage\s*>\s*:not\(\.preview-panel\)[^{]*\{[^}]*display:\s*none/.test(css), false, "preview.css never hides the chat column while a preview is open")
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\n  \.preview-panel \{\n    transition: none;\n  \}\n\}/)
})
