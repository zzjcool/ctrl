import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import vm from "node:vm"
import "../../src/web/public/splitter-track.js"
import {
  SPLITTER_BOUNDS,
  SPLITTER_KEYS,
  clampWidth,
  forgetTrack,
  mountSplitters,
  registerTrack,
  trackIds,
  trackOf,
  type SplitterTrack,
} from "../../src/web/public/splitter.js"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

function read(file: string): string {
  return readFileSync(path.join(repoRoot, file), "utf8")
}

function rule(css: string, selector: string): string {
  const at = css.indexOf(`${selector} {`)
  assert.notEqual(at, -1, `${selector} has no rule`)
  const open = css.indexOf("{", at)
  const close = css.indexOf("}", open)
  return css.slice(open + 1, close)
}

function between(source: string, start: string, end: string): string {
  const from = source.indexOf(start)
  assert.notEqual(from, -1, `${start} is missing`)
  const to = source.indexOf(end, from + start.length)
  assert.notEqual(to, -1, `${end} is missing after ${start}`)
  return source.slice(from, to)
}

function mediaBody(css: string, query: string): string {
  const at = css.indexOf(`@media ${query} {`)
  assert.notEqual(at, -1, `@media ${query} is missing`)
  const open = css.indexOf("{", at)
  let depth = 0
  for (let index = open; index < css.length; index += 1) {
    if (css[index] === "{") depth += 1
    if (css[index] === "}") {
      depth -= 1
      if (depth === 0) return css.slice(open + 1, index)
    }
  }
  assert.fail(`@media ${query} never closes`)
}

type Handler = (event: Record<string, unknown>) => void

interface FakeStyle {
  inline: Map<string, string>
  setProperty: (name: string, value: string) => void
  getPropertyValue: (name: string) => string
  removeProperty: (name: string) => void
}

interface FakeClassList {
  contains: (name: string) => boolean
  add: (name: string) => void
  remove: (name: string) => void
}

interface FakeNode {
  style: FakeStyle
  classList: FakeClassList
  hidden: boolean
  attributes: Map<string, string>
  handlers: Map<string, Handler[]>
  querySelector: (selector: string) => FakeNode | null
  getAttribute: (name: string) => string | null
  setAttribute: (name: string, value: string) => void
  addEventListener: (type: string, handler: Handler) => void
  removeEventListener: (type: string, handler: Handler) => void
  setPointerCapture: (id: number) => void
  fire: (type: string, event?: Record<string, unknown>) => void
}

interface FakeMedia {
  matches: boolean
  handlers: Handler[]
  addEventListener: (type: string, handler: Handler) => void
  fire: (next: boolean) => void
}

function makeStyle(defaults: Record<string, string> = {}): FakeStyle {
  const inline = new Map<string, string>()
  return {
    inline,
    setProperty: (name, value) => {
      inline.set(name, value)
    },
    getPropertyValue: (name) => inline.get(name) ?? defaults[name] ?? "",
    removeProperty: (name) => {
      inline.delete(name)
    },
  }
}

function makeClassList(names: string[] = []): FakeClassList {
  const set = new Set(names)
  return {
    contains: (name) => set.has(name),
    add: (name) => {
      set.add(name)
    },
    remove: (name) => {
      set.delete(name)
    },
  }
}

function makeNode(defaults: Record<string, string> = {}, classes: string[] = []): FakeNode {
  const attributes = new Map<string, string>()
  const handlers = new Map<string, Handler[]>()
  const created: FakeNode = {
    style: makeStyle(defaults),
    classList: makeClassList(classes),
    hidden: false,
    attributes,
    handlers,
    querySelector: () => null,
    getAttribute: (name) => attributes.get(name) ?? null,
    setAttribute: (name, value) => {
      attributes.set(name, String(value))
    },
    addEventListener: (type, handler) => {
      const list = handlers.get(type) ?? []
      list.push(handler)
      handlers.set(type, list)
    },
    removeEventListener: (type, handler) => {
      handlers.set(
        type,
        (handlers.get(type) ?? []).filter((entry) => entry !== handler),
      )
    },
    setPointerCapture: () => undefined,
    fire: (type, event = {}) => {
      for (const handler of [...(handlers.get(type) ?? [])]) handler({ preventDefault: () => undefined, ...event })
    },
  }
  return created
}

const observers: FakeObserver[] = []

class FakeObserver {
  callback: () => void
  constructor(callback: () => void) {
    this.callback = callback
    observers.push(this)
  }
  observe(): void {
    return undefined
  }
  disconnect(): void {
    return undefined
  }
}

function flush(): void {
  for (const observer of [...observers]) observer.callback()
}

interface Session {
  root: FakeNode
  page: FakeNode
  stage: FakeNode
  rail: FakeNode
  work: FakeNode
  pane: FakeNode
  writes: { kind: string; key: string; value?: string }[]
  close: () => void
}

interface OpenOptions {
  storage?: Record<string, string>
  matches?: Record<string, boolean>
  work?: boolean
  preview?: boolean
  max?: boolean
  railOpen?: boolean
  innerWidth?: number
  raf?: boolean
}

const HANDLE_KINDS = ["rail", "work", "pane"] as const

type Handles = Record<(typeof HANDLE_KINDS)[number], FakeNode>

function makeHandles(): Handles {
  const handles: Handles = { rail: makeNode(), work: makeNode(), pane: makeNode() }
  for (const kind of HANDLE_KINDS) handles[kind].attributes.set("data-splitter", kind)
  return handles
}

function makeDoc(options: OpenOptions, handles: Handles) {
  const root = makeNode({ "--rail": "320px", "--rail-full": "260px", "--pane": "400px" })
  root.attributes.set("data-rail-open", options.railOpen === true ? "true" : "false")
  const stageClasses = [...(options.preview === true ? ["has-preview"] : []), ...(options.max === true ? ["has-preview-max"] : [])]
  const pageClasses = [...(options.work === true ? ["has-work"] : []), ...(options.preview === true ? ["has-preview"] : [])]
  const stage = makeNode({}, stageClasses)
  const page = makeNode({ "--work": options.work === true ? "440px" : "0px" }, pageClasses)
  page.querySelector = (selector) => (selector === ".stage" ? stage : null)
  const doc = {
    documentElement: root,
    querySelector: (selector: string) => (selector === ".page" ? page : null),
    querySelectorAll: (selector: string) => (selector === ".splitter" ? Object.values(handles) : []),
  }
  return { doc, root, page, stage }
}

function makeWin(options: OpenOptions) {
  const store = new Map<string, string>(Object.entries(options.storage ?? {}))
  const writes: { kind: string; key: string; value?: string }[] = []
  const lists = new Map<string, FakeMedia>()
  const matches = options.matches ?? {}
  const frames: (() => void)[] = []
  const win = {
    innerWidth: options.innerWidth,
    requestAnimationFrame: options.raf === true ? (callback: () => void) => frames.push(callback) : undefined,
    cancelAnimationFrame: options.raf === true ? (id: number) => {
      frames[id - 1] = () => undefined
    } : undefined,
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        writes.push({ kind: "set", key, value })
        store.set(key, String(value))
      },
      removeItem: (key: string) => {
        writes.push({ kind: "remove", key })
        store.delete(key)
      },
    },
    matchMedia: (query: string) => {
      const found = lists.get(query)
      if (found) return found
      const entry: FakeMedia = {
        matches: matches[query] === true,
        handlers: [],
        addEventListener: (type, handler) => {
          if (type === "change") entry.handlers.push(handler)
        },
        fire: (next) => {
          entry.matches = next
          for (const handler of [...entry.handlers]) handler({ matches: next })
        },
      }
      lists.set(query, entry)
      return entry
    },
    getComputedStyle: (element: FakeNode) => ({
      getPropertyValue: (name: string) => element.style.getPropertyValue(name),
    }),
    MutationObserver: FakeObserver,
    addEventListener: () => undefined,
  }
  return { win, writes }
}

function open(options: OpenOptions = {}): Session {
  observers.length = 0
  const handles = makeHandles()
  const { doc, root, page, stage } = makeDoc(options, handles)
  const { win, writes } = makeWin(options)
  const session = mountSplitters(doc, win)
  assert.notEqual(session, null, "the splitters must mount over the page")
  return {
    root,
    page,
    stage,
    rail: handles.rail,
    work: handles.work,
    pane: handles.pane,
    writes,
    close: () => {
      observers.length = 0
    },
  }
}


test("splitter.js exports the drag entry and the three bounds the CSS clamps to", () => {
  const source = read("src/web/public/splitter.js")
  assert.match(source, /export function mountSplitters\(doc, win\)/, "the module exposes one mount entry")
  assert.match(source, /export const SPLITTER_BOUNDS = Object\.fromEntries\(/, "the bounds are read off the registry")
  assert.match(source, /export const SPLITTER_KEYS = Object\.fromEntries\(/, "and so are the storage keys")
  assert.match(source, /export function registerTrack\(\{ id, cssVar, min, max, defaultPx, storageKey, handle, host, moving, sign, prePaint \}\)/, "one entry registers a track")
  assert.match(source, /addEventListener\("pointerdown"/, "a handle starts on pointerdown")
  assert.match(source, /setPointerCapture/, "the drag keeps receiving moves over the page")
  assert.match(source, /"pointercancel"/, "a cancelled pointer still settles the width")
  assert.match(source, /addEventListener\("keydown"/, "the handle is reviewable from the keyboard")
  assert.match(source, /addEventListener\("dblclick"/, "a double-click restores the default")
  assert.deepEqual(SPLITTER_BOUNDS, { rail: [240, 420], work: [320, 640], pane: [360, 560] })
  assert.deepEqual(SPLITTER_KEYS, { rail: "ctrl-rail-w", work: "ctrl-work-w", pane: "ctrl-pane-w" })
})

test("a width past a bound stops at the bound instead of passing through it", () => {
  assert.equal(clampWidth("pane", 900), 560, "the preview stops at 560")
  assert.equal(clampWidth("pane", 100), 360, "and at 360 on the way back")
  assert.equal(clampWidth("pane", 511.6), 512, "a fractional drag lands on a whole pixel")
  assert.equal(clampWidth("rail", 420), 420)
  assert.equal(clampWidth("rail", 421), 420, "one pixel past the rail ceiling is the ceiling")
  assert.equal(clampWidth("rail", 239), 240)
  assert.equal(clampWidth("work", 320), 320)
  assert.equal(clampWidth("work", 641), 640)
  assert.equal(clampWidth("work", 319), 320)
  assert.equal(clampWidth("rail", Number.NaN), 240, "unreadable input falls back to the floor")
  assert.equal(clampWidth("unknown", 500), 0, "an unknown handle owns no width")
})

test("the page carries the splitter geometry, and the phone paints none of it", () => {
  const styles = read("src/web/public/styles.css")
  assert.match(rule(styles, ".page"), /position: relative;/, "the handles hang off the page's own box")
  const splitter = rule(styles, ".splitter")
  assert.match(splitter, /position: absolute;/, "a handle is not a fourth grid item")
  assert.match(splitter, /width: 5px;/, "the grab strip is 5px")
  assert.match(splitter, /cursor: col-resize;/)
  assert.match(splitter, /touch-action: none;/, "a drag on a touch screen does not scroll the page")
  assert.match(styles, /\.splitter\[data-splitter="rail"\] \{ left: calc\(var\(--rail\) - 2px\); \}/)
  assert.match(styles, /\.splitter\[data-splitter="work"\] \{ left: calc\(var\(--rail\) \+ var\(--work\) - 2px\); \}/)
  assert.match(
    styles,
    /\.splitter\[data-splitter="pane"\] \{ right: calc\(min\(var\(--pane, 400px\), max\(360px, 100vw - var\(--rail\) - 560px\)\) - 2px\); \}/,
    "the preview handle sits on the panel column's left edge",
  )
  assert.match(mediaBody(read("src/web/public/work.css"), "(max-width: 919px)"), /\n {2}\.splitter \{\n {4}display: none;\n {2}\}/, "a phone has nothing to drag")
  assert.match(between(styles, ":root {", "}"), /--pane: 400px;/, "the preview token has a declared default")
  assert.match(styles, /body\.is-splitting \.preview-panel-body \.html-frame \{\s*pointer-events: none;\s*\}/, "the preview frame ignores the pointer while a splitter drags")
  assert.match(read("src/web/public/splitter.js"), /body\.classList\.add\("is-splitting"\)/, "a drag marks the body so the frame cannot swallow events")
})

test("the preview column reads --pane, keeps a 560px chat floor and defaults to 400px", () => {
  const css = read("src/web/public/preview.css")
  assert.match(
    rule(css, ".stage.has-preview"),
    /grid-template-columns: minmax\(0, 1fr\) min\(var\(--pane, 400px\), max\(360px, 100vw - var\(--rail\) - 560px\)\);/,
    "the untouched rule still draws the baseline split",
  )
  assert.match(
    mediaBody(css, "(min-width: 920px)"),
    /\.stage\.has-preview \{\n {4}grid-template-columns: minmax\(0, 1fr\) min\(var\(--pane, 400px\), max\(360px, 100vw - var\(--rail\) - 560px\)\);\n {2}\}/,
    "a dragged preview repeats the same 560px chat floor and falls back to 400px",
  )
  assert.match(mediaBody(css, "(max-width: 919px)"), /\.stage\.has-preview \{\n {4}grid-template-columns: minmax\(0, 1fr\);\n {2}\}/, "the phone break is untouched")
  assert.equal(css.includes("--preview"), false, "the panel width is not smuggled into a new custom property")
})

test("index.html ships three separators inside the page, each starting closed where it must", () => {
  const html = read("src/web/public/index.html")
  assert.equal((html.match(/class="splitter"/g) ?? []).length, 3, "three handles, one per column edge")
  assert.equal((html.match(/role="separator"/g) ?? []).length, 3)
  for (const [kind, label] of [
    ["rail", "调整侧栏宽度"],
    ["work", "调整界面列宽度"],
    ["pane", "调整预览宽度"],
  ]) {
    const at = html.indexOf(`data-splitter="${kind}"`)
    assert.notEqual(at, -1, `${kind} has no handle`)
    const tag = html.slice(html.lastIndexOf("<div", at), html.indexOf(">", at) + 1)
    assert.match(tag, /class="splitter"/)
    assert.match(tag, /role="separator"/)
    assert.match(tag, /aria-orientation="vertical"/)
    assert.match(tag, /tabindex="0"/, "the handle is reachable without a pointer")
    assert.equal(tag.includes(`aria-label="${label}"`), true, `${kind} names what it sizes`)
  }
  const pageEnd = html.indexOf('</div>\n    <script type="module"')
  assert.notEqual(pageEnd, -1, "the page closes right before the boot module")
  assert.ok(html.indexOf('data-splitter="pane"') < pageEnd, "the handles live inside .page, not outside it")
  const app = read("src/web/public/app.js")
  assert.match(app, /import "\.\/splitter\.js"/, "the boot module loads the splitters")
  assert.match(read("src/web/public/splitter.js"), /\nif \(typeof document !== "undefined" && typeof window !== "undefined"\) mountSplitters\(document, window\)\n/, "and the module mounts itself once the page exists")
})

test("a drag writes the width the stylesheet reads, on the element that owns it", () => {
  const page = open({ work: true, railOpen: true })
  try {
    assert.equal(page.work.hidden, false, "an open work column offers its handle")
    assert.equal(page.rail.hidden, false)
    assert.equal(page.pane.hidden, true, "a closed preview offers none")

    page.rail.fire("pointerdown", { clientX: 300, pointerId: 1 })
    page.rail.fire("pointermove", { clientX: 480, pointerId: 1 })
    assert.equal(page.root.style.inline.get("--rail"), "420px", "the rail stops at 420 instead of following the pointer")
    assert.equal(page.root.style.inline.get("--rail-full"), "420px", "the rail element is as wide as the track it sits in")
    assert.equal(page.page.style.inline.get("transition"), "none", "the drag does not fight the 220ms grid transition")
    page.rail.fire("pointerup", { clientX: 480, pointerId: 1 })
    assert.equal(page.page.style.inline.has("transition"), false, "the transition comes back on release")
    assert.deepEqual(page.writes.at(-1), { kind: "set", key: "ctrl-rail-w", value: "420" })

    page.work.fire("pointerdown", { clientX: 400, pointerId: 2 })
    page.work.fire("pointermove", { clientX: 500, pointerId: 2 })
    page.work.fire("pointercancel", { pointerId: 2 })
    assert.equal(page.page.style.inline.get("--work"), "540px", "the work column grows toward the stage")
    assert.equal(page.root.style.inline.has("--work"), false, ".page carries --work, so an inline :root value would lose")
    assert.deepEqual(page.writes.at(-1), { kind: "set", key: "ctrl-work-w", value: "540" })
  } finally {
    page.close()
  }
})

test("the preview handle moves the panel edge in the opposite direction and keeps its floor", () => {
  const session = open({ preview: true })
  try {
    assert.equal(session.pane.hidden, false)
    session.pane.fire("pointerdown", { clientX: 600, pointerId: 3 })
    session.pane.fire("pointermove", { clientX: 500, pointerId: 3 })
    assert.equal(session.root.style.inline.get("--pane"), "500px", "dragging left widens the panel")
    session.pane.fire("pointermove", { clientX: 100, pointerId: 3 })
    assert.equal(session.root.style.inline.get("--pane"), "560px", "the panel stops at 560")
    session.pane.fire("pointermove", { clientX: 900, pointerId: 3 })
    assert.equal(session.root.style.inline.get("--pane"), "360px", "and at 360 on the way back")
    session.pane.fire("pointerup", { pointerId: 3 })
    assert.deepEqual(session.writes.at(-1), { kind: "set", key: "ctrl-pane-w", value: "360" })
  } finally {
    session.close()
  }
})

test("the keyboard steps 16px, Shift steps 64px, and both stop at the bounds", () => {
  const session = open({ work: true, railOpen: true })
  try {
    session.rail.fire("keydown", { key: "ArrowRight" })
    assert.equal(session.root.style.inline.get("--rail"), "336px")
    session.rail.fire("keydown", { key: "ArrowRight", shiftKey: true })
    assert.equal(session.root.style.inline.get("--rail"), "400px", "Shift moves four steps at once")
    session.rail.fire("keydown", { key: "ArrowRight", shiftKey: true })
    assert.equal(session.root.style.inline.get("--rail"), "420px", "the bound holds from the keyboard too")
    session.rail.fire("keydown", { key: "ArrowLeft", shiftKey: true })
    assert.equal(session.root.style.inline.get("--rail"), "356px")
    session.rail.fire("keydown", { key: "Enter" })
    assert.equal(session.root.style.inline.get("--rail"), "356px", "any other key leaves the width alone")
    assert.deepEqual(session.writes.at(-1), { kind: "set", key: "ctrl-rail-w", value: "356" })
    assert.equal(session.rail.getAttribute("aria-valuemin"), "240")
    assert.equal(session.rail.getAttribute("aria-valuemax"), "420")
    assert.equal(session.rail.getAttribute("aria-valuenow"), "356", "the separator speaks the width the keyboard just set")
  } finally {
    session.close()
  }
})

test("mount syncs each separator's aria values to its track bounds and stored width", () => {
  const session = open({ storage: { "ctrl-rail-w": "400" }, work: true, railOpen: true })
  try {
    assert.equal(session.rail.getAttribute("aria-valuenow"), "400")
    assert.equal(session.work.getAttribute("aria-valuemin"), "320")
    assert.equal(session.work.getAttribute("aria-valuemax"), "640")
    assert.equal(session.work.getAttribute("aria-valuenow"), "440", "an unstopped track reports the width the stylesheet paints")
    assert.equal(session.pane.getAttribute("aria-valuemin"), "360")
    assert.equal(session.pane.getAttribute("aria-valuemax"), "560")
    assert.equal(session.pane.getAttribute("aria-valuenow"), "400")
  } finally {
    session.close()
  }
})

test("a double-click forgets the width, the storage and the inline property", () => {
  const session = open({ storage: { "ctrl-rail-w": "400", "ctrl-work-w": "500" }, work: true, railOpen: true })
  try {
    assert.equal(session.root.style.inline.get("--rail"), "400px", "boot paints the stored width")
    assert.equal(session.page.style.inline.get("--work"), "500px")
    session.rail.fire("dblclick")
    assert.equal(session.root.style.inline.has("--rail"), false, "the rail falls back to its 320px default")
    assert.equal(session.root.style.inline.has("--rail-full"), false, "and so does the width of the rail element")
    assert.deepEqual(session.writes.at(-1), { kind: "remove", key: "ctrl-rail-w" })
    session.work.fire("dblclick")
    assert.equal(session.page.style.inline.has("--work"), false, "the work column falls back to 440px")
    assert.deepEqual(session.writes.at(-1), { kind: "remove", key: "ctrl-work-w" })
  } finally {
    session.close()
  }
})

test("stored widths are clamped on the way back in, and junk is ignored", () => {
  const session = open({
    storage: { "ctrl-rail-w": "9999", "ctrl-work-w": "100", "ctrl-pane-w": "nonsense" },
    work: true,
    railOpen: true,
  })
  try {
    assert.equal(session.root.style.inline.get("--rail"), "420px")
    assert.equal(session.page.style.inline.get("--work"), "320px")
    assert.equal(session.root.style.inline.has("--pane"), false, "an unreadable key leaves the 400px default in place")
  } finally {
    session.close()
  }
})

test("a phone hides every handle, drops the rail width, and refuses a drag", () => {
  const session = open({
    storage: { "ctrl-rail-w": "400" },
    work: true,
    preview: true,
    matches: { "(max-width: 919px)": true, "(max-width: 900px)": true },
  })
  try {
    assert.equal(session.rail.hidden, true, "the rail handle is not painted on a phone")
    assert.equal(session.work.hidden, true, "nor the work handle")
    assert.equal(session.pane.hidden, true, "nor the preview handle")
    assert.equal(session.root.style.inline.has("--rail"), false, "the sheet's own 0px rail is not overridden")
    assert.equal(session.root.style.inline.has("--rail-full"), false, "and the rail element keeps the sheet's width")
    session.rail.fire("pointerdown", { clientX: 300, pointerId: 4 })
    session.rail.fire("pointermove", { clientX: 500, pointerId: 4 })
    assert.equal(session.root.style.inline.has("--rail"), false, "a hidden handle starts nothing")
  } finally {
    session.close()
  }
})

test("the handle follows the column it sizes as the layout opens and closes", () => {
  const session = open({ storage: { "ctrl-work-w": "520" } })
  try {
    assert.equal(session.work.hidden, true, "a closed column has no edge to grab")
    assert.equal(session.page.style.inline.has("--work"), false, "and no inline track survives its close")
    session.page.classList.add("has-work")
    flush()
    assert.equal(session.work.hidden, false, "opening the column brings the handle back")
    assert.equal(session.page.style.inline.get("--work"), "520px", "with the width the user had")
    session.page.classList.add("has-preview")
    flush()
    assert.equal(session.work.hidden, true, "a preview makes the work track flexible, so its handle steps aside")
    assert.equal(session.page.style.inline.has("--work"), false, "and the stylesheet's 0px can win again")
    session.stage.classList.add("has-preview")
    flush()
    assert.equal(session.pane.hidden, false, "the preview's own handle appears with it")
    session.stage.classList.add("has-preview-max")
    flush()
    assert.equal(session.pane.hidden, true, "a fullscreen preview has no panel edge to drag")
  } finally {
    session.close()
  }
})

test("a mid-width rail turns off the rail handle and drops its inline width", () => {
  const session = open({ storage: { "ctrl-rail-w": "380" }, work: true, railOpen: true, matches: { "(max-width: 1180px)": true } })
  try {
    assert.equal(session.rail.hidden, true, "the icon rail is not a draggable track")
    assert.equal(session.work.hidden, false, "the work column keeps its own handle")
    assert.equal(session.root.style.inline.has("--rail"), false, "a stored drag width cannot stretch the 64px rail")
    assert.equal(session.root.style.inline.has("--rail-full"), false)
    session.rail.fire("pointerdown", { clientX: 300, pointerId: 4 })
    session.rail.fire("pointermove", { clientX: 500, pointerId: 4 })
    assert.equal(session.root.style.inline.has("--rail"), false, "the hidden rail handle refuses the drag")
  } finally {
    session.close()
  }
})

test("a collapsed rail hides its handle and keeps the stored width for when it expands", () => {
  const session = open({ storage: { "ctrl-rail-w": "380" }, railOpen: false })
  try {
    assert.equal(session.rail.hidden, true, "a collapsed icon rail offers no handle")
    assert.equal(session.root.style.inline.has("--rail"), false, "the icon rail keeps its 64px width")
    session.root.attributes.set("data-rail-open", "true")
    flush()
    assert.equal(session.rail.hidden, false)
    assert.equal(session.root.style.inline.get("--rail"), "380px", "the stored width returns with the expanded rail")
  } finally {
    session.close()
  }
})

test("the preview ceiling keeps a 560px middle column at every desktop width", () => {
  const collapsed = open({ preview: true, innerWidth: 1280 })
  try {
    collapsed.pane.fire("pointerdown", { clientX: 600, pointerId: 5 })
    collapsed.pane.fire("pointermove", { clientX: 100, pointerId: 5 })
    assert.equal(collapsed.root.style.inline.get("--pane"), "560px")
    assert.equal(collapsed.pane.getAttribute("aria-valuemax"), "560")
  } finally {
    collapsed.close()
  }
  const tight = open({ preview: true, innerWidth: 1024, storage: { "ctrl-pane-w": "500" } })
  try {
    tight.pane.fire("pointerdown", { clientX: 600, pointerId: 6 })
    tight.pane.fire("pointermove", { clientX: 100, pointerId: 6 })
    assert.equal(tight.root.style.inline.get("--pane"), "400px", "1024 clamps a stored 500px preview to 400px to leave 560px for the middle column")
    assert.equal(tight.pane.getAttribute("aria-valuemax"), "400")
    assert.equal(tight.pane.getAttribute("aria-valuenow"), "400")
  } finally {
    tight.close()
  }
  const expanded = open({ preview: true, innerWidth: 1024, railOpen: true })
  try {
    expanded.pane.fire("pointerdown", { clientX: 600, pointerId: 7 })
    expanded.pane.fire("pointermove", { clientX: 900, pointerId: 7 })
    assert.equal(expanded.root.style.inline.get("--pane"), "360px", "an expanded 260px rail still leaves the preview its floor")
  } finally {
    expanded.close()
  }
})

test("between 920 and 1023 the preview handle hides and refuses the drag", () => {
  const session = open({ preview: true, storage: { "ctrl-pane-w": "500" }, matches: { "(max-width: 1023px)": true } })
  try {
    assert.equal(session.pane.hidden, true, "the narrow desktop has no docked preview handle")
    assert.equal(session.root.style.inline.has("--pane"), false, "the stored pane width does not paint outside three-pane")
    session.pane.fire("pointerdown", { clientX: 600, pointerId: 8 })
    session.pane.fire("pointermove", { clientX: 500, pointerId: 8 })
    assert.equal(session.root.style.inline.has("--pane"), false)
  } finally {
    session.close()
  }
})

test("a drag coalesces moves through rAF and flushes the final width on release", () => {
  const session = open({ preview: true, raf: true })
  try {
    session.pane.fire("pointerdown", { clientX: 600, pointerId: 9 })
    session.pane.fire("pointermove", { clientX: 500, pointerId: 9 })
    assert.equal(session.root.style.inline.has("--pane"), false, "the move waits for the frame")
    session.pane.fire("pointerup", { clientX: 500, pointerId: 9 })
    assert.equal(session.root.style.inline.get("--pane"), "500px", "the release flushes the last position")
    assert.deepEqual(session.writes.at(-1), { kind: "set", key: "ctrl-pane-w", value: "500" })
  } finally {
    session.close()
  }
})

const bootSource = read("src/web/public/widths.js")

interface BootOptions {
  storage?: Record<string, string>
  blocked?: boolean
  phone?: boolean
  mid?: boolean
  railOpen?: boolean
}

function bootWidths(options: BootOptions = {}): Record<string, string> {
  const written = new Map<string, string>()
  const store = new Map<string, string>(Object.entries(options.storage ?? {}))
  const attributes = new Map<string, string>()
  if (options.railOpen === true) attributes.set("data-rail-open", "true")
  const sandbox = {
    window: {
      localStorage: {
        getItem: (key: string) => {
          if (options.blocked === true) throw new Error("storage blocked")
          return store.get(key) ?? null
        },
      },
      matchMedia: (query: string) => ({
        matches:
          (options.phone === true && query === "(max-width: 919px)") ||
          (options.mid === true && query === "(max-width: 1180px)"),
      }),
    },
    document: {
      documentElement: {
        getAttribute: (name: string) => attributes.get(name) ?? null,
        style: {
          setProperty: (name: string, value: string) => {
            written.set(name, value)
          },
        },
      },
    },
  }
  const context = vm.createContext(sandbox)
  vm.runInContext(read("src/web/public/splitter-track.js"), context)
  vm.runInContext(bootSource, context)
  return Object.fromEntries(written)
}

test("the head applies the stored widths before the stylesheet paints", () => {
  const html = read("src/web/public/index.html")
  const boot = html.indexOf('src="/widths.js"')
  assert.ok(boot >= 0, "index.html no longer loads widths.js")
  assert.ok(boot > html.indexOf('src="/rail.js"'), "widths.js reads the rail state rail.js writes, so it runs after it")
  assert.ok(
    boot < html.indexOf('href="/styles.css"'),
    "widths.js must run before styles.css or the first frame flashes the 320px default",
  )
})

test("the boot script writes the stored width on the root, on the same properties a drag writes", () => {
  assert.deepEqual(bootWidths({ storage: { "ctrl-rail-w": "260" }, railOpen: true }), { "--rail": "260px", "--rail-full": "260px" })
  assert.deepEqual(bootWidths({ storage: { "ctrl-pane-w": "500" } }), { "--pane": "500px" })
  assert.deepEqual(bootWidths({ storage: { "ctrl-rail-w": "284.4" }, railOpen: true }), { "--rail": "284px", "--rail-full": "284px" })
  assert.deepEqual(bootWidths({ storage: { "ctrl-rail-w": "284.4" }, railOpen: false }), {}, "a collapsed rail leaves the 64px token in place")
})

test("the boot script keeps the bounds the splitters clamp to and drops anything else", () => {
  for (const kind of ["rail", "pane"] as const) {
    const [low, high] = SPLITTER_BOUNDS[kind]
    const property = kind === "rail" ? "--rail" : "--pane"
    const key = SPLITTER_KEYS[kind]
    const open = kind === "rail" ? { railOpen: true } : {}
    assert.equal(bootWidths({ storage: { [key]: String(low) }, ...open })[property], `${low}px`, `${key} at the floor paints`)
    assert.equal(bootWidths({ storage: { [key]: String(high) }, ...open })[property], `${high}px`, `${key} at the ceiling paints`)
    for (const junk of ["", "nonsense", "260px", String(low - 1), String(high + 1)]) {
      assert.deepEqual(bootWidths({ storage: { [key]: junk }, ...open }), {}, `${key}=${JSON.stringify(junk)} leaves the stylesheet's default in place`)
    }
  }
  assert.deepEqual(
    bootWidths({ storage: { "ctrl-work-w": "520" } }),
    {},
    "the work track belongs to .page, which does not exist when the head runs",
  )
})

test("the boot script leaves a collapsed rail and the phone's sheet to the stylesheet", () => {
  assert.deepEqual(bootWidths({ storage: { "ctrl-rail-w": "260" }, railOpen: false }), {})
  assert.deepEqual(bootWidths({ storage: { "ctrl-rail-w": "260" }, phone: true, railOpen: true }), {})
  assert.deepEqual(bootWidths({ storage: { "ctrl-rail-w": "260" }, mid: true, railOpen: true }), {}, "the mid rail keeps its fixed 260px")
  assert.deepEqual(
    bootWidths({ storage: { "ctrl-rail-w": "260" }, mid: true, phone: false, railOpen: true }),
    {},
    "above 919 and at or below 1180 a stored drag width stays out",
  )
  assert.deepEqual(bootWidths({ storage: { "ctrl-pane-w": "500" }, phone: true }), { "--pane": "500px" })
})

test("blocked storage boots on the stylesheet's default instead of throwing", () => {
  assert.deepEqual(bootWidths({ storage: { "ctrl-rail-w": "260" }, blocked: true, railOpen: true }), {})
})

function track(id: string): SplitterTrack {
  const found = trackOf(id)
  assert.notEqual(found, null, `${id} is not registered`)
  return found as SplitterTrack
}

test("the three rails are registry rows, and the stylesheet defaults carry the same numbers", () => {
  assert.deepEqual(trackIds(), ["rail", "work", "pane"], "the page paints three tracks")
  assert.deepEqual(track("rail").vars, ["--rail", "--rail-full"])
  assert.deepEqual(track("work").vars, ["--work"])
  assert.deepEqual(track("pane").vars, ["--pane"])
  assert.equal(track("work").host, "page", "the work track rides on .page, which does not exist in the head")
  assert.equal(track("rail").prePaint, true, "the head repaints the rail before styles.css lands")
  assert.equal(track("work").prePaint, false, "and leaves the work track to the module")
  assert.equal(track("pane").sign, -1, "the preview widens as its handle moves left")
  assert.equal(trackOf("nothing"), null)
  const styles = read("src/web/public/styles.css")
  const work = read("src/web/public/work.css")
  assert.equal(track("rail").defaultPx, Number(/--rail-full: (\d+)px/.exec(styles)?.[1]), "one rail default")
  assert.equal(track("pane").defaultPx, Number(/--pane: (\d+)px/.exec(styles)?.[1]), "one preview default")
  assert.equal(track("work").defaultPx, Number(/--work: (\d+)px/.exec(work)?.[1]), "one work default")
  for (const kind of ["rail", "work", "pane"] as const) {
    assert.equal(SPLITTER_KEYS[kind], track(kind).storageKey, `${kind} stores its width under the registry's key`)
  }
})

test("the head loads the one track table before the boot script and the module reads it too", () => {
  const html = read("src/web/public/index.html")
  const table = html.indexOf('src="/splitter-track.js"')
  assert.ok(table >= 0, "index.html no longer loads the track table")
  assert.ok(table < html.indexOf('src="/widths.js"'), "the boot script needs the table before it runs")
  assert.ok(table < html.indexOf('href="/styles.css"'), "and so does the first frame")
  const boot = read("src/web/public/widths.js")
  assert.match(boot, /globalThis\.CTRL_SPLIT_TRACKS/, "the boot script reads the table instead of its own copy")
  assert.equal(/240/.test(boot), false, "no rail floor survives in the boot script")
  assert.equal(/720/.test(boot), false, "no preview ceiling survives either")
  const moduleSource = read("src/web/public/splitter.js")
  assert.equal(moduleSource.includes("splitter-track.js"), false, "the head already loaded the table, so the module does not import it a second time")
  assert.match(moduleSource, /globalThis\.CTRL_SPLIT_TRACKS/, "the module reads the table the head registered")
})

test("a fourth track registers its own bounds without touching the primitive", () => {
  const track = registerTrack({ id: "probe", cssVar: "--probe", min: 128, max: 512, defaultPx: 256, storageKey: "ctrl-probe-w" })
  try {
    assert.deepEqual(track.bounds, [128, 512])
    assert.deepEqual(track.vars, ["--probe"])
    assert.equal(track.handle, "probe")
    assert.equal(track.host, "root")
    assert.equal(clampWidth("probe", 900), 512, "a registered track clamps to its own ceiling")
    assert.equal(clampWidth("probe", 16), 128, "and to its own floor")
    assert.deepEqual(trackIds(), ["rail", "work", "pane", "probe"])
  } finally {
    forgetTrack("probe")
  }
  assert.equal(trackOf("probe"), null, "a forgotten track owns no width again")
  assert.deepEqual(trackIds(), ["rail", "work", "pane"])
})
