import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { mountSideRail, RAIL_OPEN_ATTR, RAIL_MODE_QUERY, RAIL_OVERLAY_QUERY } from "../../src/web/public/side-rail.js"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const railCss = readFileSync(path.join(repoRoot, "src/web/public/rail.css"), "utf8")

function media(matches: boolean) {
  const handlers: Array<() => void> = []
  return {
    matches,
    addEventListener(type: string, handler: () => void) {
      if (type === "change") handlers.push(handler)
    },
    fire(next: boolean) {
      this.matches = next
      for (const handler of handlers) handler()
    },
  }
}

function fakeNode(options: { attrs?: Record<string, string>; classes?: string[]; tag?: string } = {}) {
  const attributes = new Map(Object.entries(options.attrs ?? {}))
  const classes = new Set(options.classes ?? [])
  const handlers = new Map<string, Array<(...args: any[]) => void>>()
  const node = {
    tagName: options.tag ?? "DIV",
    focused: 0,
    attributes,
    classList: {
      contains: (name: string) => classes.has(name),
      add: (name: string) => classes.add(name),
      remove: (name: string) => classes.delete(name),
    },
    setAttribute: (name: string, value: string) => {
      attributes.set(name, String(value))
    },
    getAttribute: (name: string) => attributes.get(name) ?? null,
    removeAttribute: (name: string) => {
      attributes.delete(name)
    },
    addEventListener: (type: string, handler: (...args: any[]) => void) => {
      const list = handlers.get(type) ?? []
      list.push(handler)
      handlers.set(type, list)
    },
    emit: (type: string, event: Record<string, any> = {}) => {
      for (const handler of [...(handlers.get(type) ?? [])]) handler(event)
    },
    focus: () => {
      node.focused += 1
    },
    contains: (_target: unknown) => false,
    closest: (_selector: string) => null as unknown,
  }
  return node
}

function harness(options: { overlay?: boolean; work?: boolean; preview?: boolean } = {}) {
  const page = fakeNode({
    attrs: { [RAIL_OPEN_ATTR]: "false" },
    classes: ["page", ...(options.work === false ? [] : ["has-work"]), ...(options.preview === false ? [] : ["has-preview"])],
  })
  const aside = fakeNode({ attrs: { id: "aside" } })
  const expand = fakeNode({ attrs: { "aria-expanded": "false" } })
  const collapse = fakeNode({})
  const row = fakeNode({ attrs: { title: "角色" } })
  row.closest = (selector: string) => (selector === "[data-work-open]" ? row : null)
  aside.contains = (target: unknown) => target === row || target === collapse || target === expand
  const listeners = new Map<string, Array<(...args: any[]) => void>>()
  const keydown: Array<(event: Record<string, any>) => void> = []
  const doc = {
    body: fakeNode({ tag: "BODY" }),
    documentElement: undefined,
    activeElement: null as any,
    getElementById: (id: string) => (id === "page" ? page : id === "aside" ? aside : id === "rail-expand" ? expand : id === "rail-collapse" ? collapse : null),
    querySelectorAll: (selector: string) => (selector === "[data-work-open]" ? [row] : []),
    addEventListener: (type: string, handler: (...args: any[]) => void, capture?: boolean) => {
      const list = listeners.get(`${type}:${capture === true ? "capture" : "bubble"}`) ?? []
      list.push(handler)
      listeners.set(`${type}:${capture === true ? "capture" : "bubble"}`, list)
      if (type === "keydown") keydown.push(handler)
    },
  }
  const railMode = media(true)
  const overlayMedia = media(options.overlay === true)
  const win = {
    matchMedia: (query: string) => {
      if (query === RAIL_MODE_QUERY) return railMode
      if (query === RAIL_OVERLAY_QUERY) return overlayMedia
      return null
    },
  }
  const view = mountSideRail(doc, win)
  assert.ok(view !== null)
  return { page, aside, expand, collapse, row, doc, listeners, keydown, railMode, overlayMedia, view }
}

function dispatch(harnessValue: ReturnType<typeof harness>, type: "click" | "keydown" | "focusin", event: Record<string, any>, capture = true) {
  const key = `${type}:${capture ? "capture" : "bubble"}`
  for (const handler of harnessValue.listeners.get(key) ?? []) handler(event)
}

function outsideTarget(focusable: boolean) {
  const target: any = {
    closest: (selector: string) => (focusable && selector.includes("button") ? target : null),
  }
  return target
}

test("rail.css declares the narrow three-column floating overlay in the registered range", () => {
  assert.equal(RAIL_OVERLAY_QUERY, "(min-width: 1024px) and (max-width: 1599px)")
  assert.match(railCss, /@media \(min-width: 1024px\) and \(max-width: 1599px\) \{/)
  assert.match(
    railCss,
    /\.page\.has-work\.has-preview \.aside \{\s*position: fixed;\s*top: 0;\s*bottom: 0;\s*left: 0;\s*z-index: 45;\s*width: var\(--rail-icon\);/,
    "the three-column rail is fixed at the collapsed icon width until it opens",
  )
  assert.match(
    railCss,
    /:root\[data-rail-open="true"\] \.page\.has-work\.has-preview \.aside \{\s*width: var\(--rail-full\);\s*border-right-color: var\(--line-strong\);\s*border-radius: 0 var\(--radius-lg\) var\(--radius-lg\) 0;\s*box-shadow: var\(--shadow-overlay\);/,
    "the open floating rail takes the full rail width with token radius and shadow",
  )
  assert.match(
    railCss,
    /:root\[data-rail-open="true"\] \.page\.has-work\.has-preview \{\s*grid-template-columns: var\(--rail-icon\) clamp\(240px, calc\(100vw - var\(--rail-icon\) - var\(--pane, 400px\) - 480px\), var\(--work\)\) minmax\(0, 1fr\);/,
    "the open floating rail leaves the three-column grid on the collapsed rail icon track",
  )
  assert.match(
    railCss,
    /:root\[data-rail-open="true"\] \.page\.has-work\.has-preview \.stage\.has-preview \{\s*grid-template-columns: minmax\(0, 1fr\) min\(var\(--pane, 400px\), max\(360px, 100vw - var\(--rail-icon\) - 560px\)\);/,
    "the chat and preview columns keep the collapsed rail width formula",
  )
  assert.match(
    railCss,
    /:root\[data-rail-open="true"\] \.page\.has-work\.has-preview \.preview-panel \{\s*width: min\(var\(--pane, 400px\), max\(360px, 100vw - var\(--rail-icon\) - 560px\)\);/,
    "the preview panel keeps its collapsed rail width formula",
  )
})

test("Escape closes an open floating rail once, stops inner Escape listeners, and returns focus", () => {
  const value = harness({ overlay: true })
  value.expand.emit("click")
  assert.equal(value.page.getAttribute(RAIL_OPEN_ATTR), "true")
  assert.equal(value.collapse.focused, 1)
  const prevented: boolean[] = []
  const stopped: boolean[] = []
  dispatch(value, "keydown", { key: "Escape", defaultPrevented: false, preventDefault: () => prevented.push(true), stopImmediatePropagation: () => stopped.push(true) }, true)
  assert.equal(value.page.getAttribute(RAIL_OPEN_ATTR), "false")
  assert.equal(value.expand.focused, 1)
  assert.deepEqual(prevented, [true])
  assert.deepEqual(stopped, [true])
})

test("clicking outside or choosing a row closes the floating rail and returns focus to the trigger", () => {
  const value = harness({ overlay: true })
  value.expand.emit("click")
  value.doc.activeElement = value.collapse
  dispatch(value, "click", { target: outsideTarget(false) })
  assert.equal(value.page.getAttribute(RAIL_OPEN_ATTR), "false")
  assert.equal(value.expand.focused, 1)

  value.expand.emit("click")
  value.doc.activeElement = value.collapse
  dispatch(value, "click", { target: value.row })
  assert.equal(value.page.getAttribute(RAIL_OPEN_ATTR), "false")
  assert.equal(value.expand.focused, 2)

  value.expand.emit("click")
  const clickable = outsideTarget(true)
  value.doc.activeElement = clickable
  dispatch(value, "click", { target: clickable })
  assert.equal(value.page.getAttribute(RAIL_OPEN_ATTR), "false")
  assert.equal(value.expand.focused, 2, "an interactive outside target keeps its own focus")
})

test("outside click leaves the inline rail open when the overlay range or preview is absent", () => {
  const wide = harness({ overlay: false })
  wide.expand.emit("click")
  dispatch(wide, "click", { target: outsideTarget(false) })
  assert.equal(wide.page.getAttribute(RAIL_OPEN_ATTR), "true")
  dispatch(wide, "click", { target: wide.row })
  assert.equal(wide.page.getAttribute(RAIL_OPEN_ATTR), "true")

  const twoColumn = harness({ overlay: true, preview: false })
  twoColumn.expand.emit("click")
  dispatch(twoColumn, "click", { target: outsideTarget(false) })
  assert.equal(twoColumn.page.getAttribute(RAIL_OPEN_ATTR), "true")

  const noWork = harness({ overlay: true, work: false })
  noWork.expand.emit("click")
  dispatch(noWork, "click", { target: outsideTarget(false) })
  assert.equal(noWork.page.getAttribute(RAIL_OPEN_ATTR), "true")
})

test("focus entering the preview iframe closes the floating rail without stealing focus", () => {
  const value = harness({ overlay: true })
  value.expand.emit("click")
  const iframe = fakeNode({ tag: "IFRAME" })
  dispatch(value, "focusin", { target: iframe }, false)
  assert.equal(value.page.getAttribute(RAIL_OPEN_ATTR), "false")
  assert.equal(value.expand.focused, 0, "the iframe keeps its own focus")
})
