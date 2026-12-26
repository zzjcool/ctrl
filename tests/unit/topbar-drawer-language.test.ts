import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { createSheetDrawer, prepareSheet, sheetOpen } from "../../src/web/public/drawer.js"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const read = (file: string): string => readFileSync(path.join(repoRoot, file), "utf8")

function between(source: string, start: string, end: string): string {
  const from = source.indexOf(start)
  assert.notEqual(from, -1, `${start} is missing`)
  const to = source.indexOf(end, from + start.length)
  assert.notEqual(to, -1, `${end} is missing after ${start}`)
  return source.slice(from, to)
}

function rule(css: string, selector: string): string {
  return between(css, `${selector} {`, "}")
}

test("all desktop headers share one 48px height, inset, rule and title face", () => {
  const sheet = read("src/web/public/sheet.css")
  const wide = between(sheet, "@media (min-width: 901px) {", ".sheet:focus")
  const headers = rule(wide, ".work-head,\n  .preview-panel-head,\n  .bar")
  const side = rule(wide, ".side-head")
  for (const declaration of [
    "height: var(--space-7);",
    "min-height: var(--space-7);",
    "padding: 0 var(--space-4);",
    "border-bottom: 1px solid var(--line);",
    "background: var(--bg);",
  ]) {
    assert.equal(headers.includes(declaration), true, `work/preview/bar carry ${declaration}`)
    assert.equal(side.includes(declaration), true, `side-head carries ${declaration}`)
  }
  assert.match(headers, /backdrop-filter: none;/, "the header is one opaque surface, not a blurred bar")
  const titles = rule(wide, ".work-name,\n  .preview-panel-name,\n  .agent-name")
  assert.match(titles, /font-size: var\(--text-small\);/)
  assert.match(titles, /font-weight: var\(--weight-semibold\);/)
  assert.match(wide, /\.preview-back \{\n {4}order: 3;\n {2}\}/, "the preview close sits at the trailing edge like the sheet close")
})

test("close controls wear X and true close labels while work back keeps its arrow", () => {
  const html = read("src/web/public/index.html")
  const collapse = html.slice(html.indexOf('id="rail-collapse"'), html.indexOf("</button>", html.indexOf('id="rail-collapse"')))
  assert.match(collapse, /aria-label="收起侧栏"/)
  assert.match(collapse, /title="收起侧栏"/)
  assert.match(collapse, /data-icon="x"/)
  assert.equal(collapse.includes("chevron-left"), false)
  const sideClose = html.slice(html.indexOf('id="side-close"'), html.indexOf("</button>", html.indexOf('id="side-close"')))
  assert.match(sideClose, /aria-label="关闭导航"/)
  assert.match(sideClose, /data-icon="x"/)
  const previewClose = html.slice(html.indexOf('id="preview-back"'), html.indexOf("</button>", html.indexOf('id="preview-back"')))
  assert.match(previewClose, /aria-label="关闭预览"/)
  assert.match(previewClose, /title="关闭预览"/)
  assert.match(previewClose, /data-icon="x"/)
  assert.equal(previewClose.includes("chevron-left"), false)
  const head = between(html, '<header class="preview-panel-head">', "</header>")
  assert.ok(head.indexOf("preview-panel-name") < head.indexOf("preview-open-tab"))
  assert.ok(head.indexOf("preview-open-tab") < head.indexOf("preview-max"))
  assert.ok(head.indexOf("preview-max") < head.indexOf("preview-reload"))
  assert.ok(head.indexOf("preview-reload") < head.indexOf("preview-back"))
  const workBack = html.slice(html.indexOf('id="work-back"'), html.indexOf("</button>", html.indexOf('id="work-back"')))
  assert.match(workBack, /aria-label="返回"/)
  assert.match(workBack, /data-icon="chevron-left"/)
})

test("both sheets share one drawer module, grip, backdrop and scrim dismissal", () => {
  const app = read("src/web/public/app.js")
  const preview = read("src/web/public/preview.js")
  for (const source of [app, preview]) {
    assert.match(source, /import \{ createSheetDrawer, prepareSheet \} from "\.\/drawer\.js"/)
    assert.match(source, /createSheetDrawer\(\{/)
    assert.match(source, /prepareSheet\(/)
    assert.equal(source.includes("createOverlay"), false, "neither entry point builds its own overlay")
  }
  const html = read("src/web/public/index.html")
  assert.equal(html.split('class="sheet-grip"').length - 1, 2, "both sheet heads carry the same grip")
  const sheet = read("src/web/public/sheet.css")
  assert.doesNotMatch(read("scripts/build-web.mjs"), /^\s*"sheet\.css",$/m, "production keeps sheet chrome in critical CSS before the first drawer paint")
  assert.match(sheet, /\.sheet-grip \{\n {4}position: absolute;\n {4}top: var\(--space-4\);\n {4}left: 50%;\n {4}width: 36px;\n {4}height: 4px;/)
  assert.match(sheet, /body\.sheet-open \.panel-backdrop \{\n {4}visibility: visible;\n {4}opacity: 1;\n {4}pointer-events: auto;/)
  assert.match(read("src/web/public/overlay.js"), /if \(topOverlay\(\) !== handle\) return/)
})

test("the phone sheet adds a 24px handle band and centres every head control in the 48px row", () => {
  const sheet = read("src/web/public/sheet.css")
  const phone = between(sheet, "@media (max-width: 919px) {", "\n@media (prefers-reduced-motion")
  const head = rule(phone, ".sheet-head,\n  .side-head,\n  .preview-panel-head")
  for (const declaration of [
    "height: calc(var(--space-7) + var(--space-5));",
    "min-height: calc(var(--space-7) + var(--space-5));",
    "padding: var(--space-5) var(--space-4) 0;",
    "align-items: center;",
  ]) {
    assert.equal(head.includes(declaration), true, `the sheet head carries ${declaration}`)
  }
  const controls = rule(phone, ".sheet-head .icon-btn,\n  .work-head .icon-btn,\n  .sheet-close")
  for (const declaration of [
    "display: inline-flex;",
    "align-items: center;",
    "justify-content: center;",
    "width: 44px;",
    "height: 44px;",
    "margin: 0;",
    "padding: 0;",
  ]) {
    assert.equal(controls.includes(declaration), true, `every sheet control carries ${declaration}`)
  }
  const close = rule(phone, ".side-head .side-close")
  assert.match(close, /top: var\(--space-5\);/)
  assert.match(close, /bottom: 0;/)
  assert.match(close, /margin: auto 0;/)
  const workHead = rule(phone, '.aside[data-view="work"] .work-head')
  assert.match(workHead, /top: var\(--space-5\);/)
  assert.match(workHead, /height: calc\(var\(--space-7\) - 1px\);/)
})

test("prepareSheet adds shared chrome once and createSheetDrawer refcounts one body class", () => {
  const classes = new Set<string>()
  let grip: { className: string; setAttribute: (name: string, value: string) => void } | null = null
  const head = { classList: { add: (name: string) => classes.add(`head:${name}`), contains: (name: string) => classes.has(`head:${name}`) } }
  const close = { classList: { add: (name: string) => classes.add(`close:${name}`), contains: (name: string) => classes.has(`close:${name}`) } }
  const surface = {
    classList: { add: (name: string) => classes.add(name), contains: (name: string) => classes.has(name) },
    firstElementChild: null,
    querySelector: (selector: string) => (selector.includes("head") || selector === ".side-head" ? head : selector.includes("back") ? close : grip),
    appendChild: (node: { className: string; setAttribute: (name: string, value: string) => void }) => {
      grip = node
      return node
    },
  }
  const doc = {
    body: { classList: { toggle: (name: string, force?: boolean) => (force ? classes.add(name) : classes.delete(name)) } },
    createElement: () => ({ className: "", setAttribute: () => undefined }),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }
  const chrome = prepareSheet(doc as unknown as Parameters<typeof prepareSheet>[0], surface as unknown as Parameters<typeof prepareSheet>[1], { head: ".side-head", close: "#preview-back" })
  assert.ok(chrome?.grip, "a missing grip is created")
  assert.equal(classes.has("sheet"), true)
  assert.equal(classes.has("head:sheet-head"), true)
  assert.equal(classes.has("close:sheet-close"), true)
  assert.ok(grip !== null)
  const closed: string[] = []
  const nav = createSheetDrawer({
    id: "nav",
    doc: doc as unknown as Parameters<typeof createSheetDrawer>[0] extends { doc?: infer D } ? D : never,
    surface: () => ({ set hidden(_value: boolean) {} }) as unknown as ReturnType<NonNullable<NonNullable<Parameters<typeof createSheetDrawer>[0]>["surface"]>>,
    closeDelay: 0,
    onClose: () => closed.push("nav"),
  })
  const preview = createSheetDrawer({
    id: "preview",
    doc: doc as unknown as Parameters<typeof createSheetDrawer>[0] extends { doc?: infer D } ? D : never,
    surface: () => ({ set hidden(_value: boolean) {} }) as unknown as ReturnType<NonNullable<NonNullable<Parameters<typeof createSheetDrawer>[0]>["surface"]>>,
    closeDelay: 0,
    onClose: () => closed.push("preview"),
  })
  nav.open()
  assert.equal(sheetOpen(doc as unknown as Parameters<typeof sheetOpen>[0]), true)
  preview.open()
  assert.equal(sheetOpen(doc as unknown as Parameters<typeof sheetOpen>[0]), true, "two open sheets keep one body class until both close")
  preview.close()
  assert.equal(sheetOpen(doc as unknown as Parameters<typeof sheetOpen>[0]), true, "closing the top sheet keeps the one beneath open")
  nav.close()
  assert.equal(sheetOpen(doc as unknown as Parameters<typeof sheetOpen>[0]), false)
  assert.deepEqual(closed, ["preview", "nav"])
})
