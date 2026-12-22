import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import vm from "node:vm"
import { BREAKPOINTS, railCompact } from "../../src/web/public/layout.js"
import { mountSideRail, RAIL_MODE_QUERY, RAIL_OPEN_ATTR, railOpenOf } from "../../src/web/public/side-rail.js"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const read = (name: string): string => readFileSync(path.join(repoRoot, "src/web/public", name), "utf8")
const html = read("index.html")
const railCss = read("rail.css")
const revampCss = read("revamp.css")
const styles = read("styles.css")

function declarations(body: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const chunk of body.split(";")) {
    const colon = chunk.indexOf(":")
    if (colon <= 0) continue
    found.set(chunk.slice(0, colon).trim(), chunk.slice(colon + 1).trim())
  }
  return found
}

function rule(css: string, selector: string): Map<string, string> {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const match = new RegExp(`(?:^|[}{])\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(css)
  assert.ok(match !== null, `${selector} has no rule`)
  return declarations(match[1] ?? "")
}

interface FakeNode {
  attributes: Map<string, string>
  handlers: Map<string, Array<(...args: any[]) => void>>
  focused: number
  setAttribute(name: string, value: string): void
  getAttribute(name: string): string | null
  removeAttribute(name: string): void
  addEventListener(type: string, handler: (...args: any[]) => void): void
  emit(type: string, event?: Record<string, unknown>): void
  focus(): void
}

function node(attributes: Record<string, string> = {}): FakeNode {
  const attrs = new Map(Object.entries(attributes))
  const handlers = new Map<string, Array<(...args: any[]) => void>>()
  const created: FakeNode = {
    attributes: attrs,
    handlers,
    focused: 0,
    setAttribute(name, value) {
      attrs.set(name, String(value))
    },
    getAttribute(name) {
      return attrs.get(name) ?? null
    },
    removeAttribute(name) {
      attrs.delete(name)
    },
    addEventListener(type, handler) {
      const list = handlers.get(type) ?? []
      list.push(handler)
      handlers.set(type, list)
    },
    emit(type, event = {}) {
      for (const handler of [...(handlers.get(type) ?? [])]) handler(event)
    },
    focus() {
      created.focused += 1
    },
  }
  return created
}

interface MediaStub {
  matches: boolean
  handler: (() => void) | null
  addEventListener(type: string, handler: () => void): void
  fire(matches: boolean): void
}

function media(matches: boolean): MediaStub {
  const created: MediaStub = {
    matches,
    handler: null,
    addEventListener(type, handler) {
      if (type === "change") created.handler = handler
    },
    fire(next) {
      created.matches = next
      created.handler?.()
    },
  }
  return created
}

function harness(matches = true) {
  const page = node({ [RAIL_OPEN_ATTR]: "false" })
  const expand = node({ "aria-expanded": "false" })
  const collapse = node({})
  const rows = [
    node({ title: "focus", "aria-current": "false" }),
    node({ title: "记忆", "aria-current": "false" }),
    node({ title: "观测", "aria-current": "false" }),
    node({ title: "设置", "aria-current": "false" }),
  ]
  const keydown: Array<(event: Record<string, unknown>) => void> = []
  const doc = {
    getElementById: (id: string) => (id === "page" ? page : id === "rail-expand" ? expand : id === "rail-collapse" ? collapse : null),
    querySelectorAll: (selector: string) => (selector === "[data-work-open]" ? rows : []),
    addEventListener: (type: string, handler: (event: Record<string, unknown>) => void) => {
      if (type === "keydown") keydown.push(handler)
    },
  }
  const list = media(matches)
  const win = { matchMedia: (query: string) => (query === RAIL_MODE_QUERY ? list : null) }
  const view = mountSideRail(doc, win)
  assert.ok(view !== null, "mountSideRail returns a controller")
  return { page, expand, collapse, rows, list, keydown, view: view as NonNullable<typeof view> }
}

test("the rail mode covers every desktop width above the phone break", () => {
  assert.equal(BREAKPOINTS.phone, 919)
  assert.equal(railCompact(919), false, "a phone keeps the drawer")
  assert.equal(railCompact(920), true, "920 is the first icon rail width")
  assert.equal(railCompact(1000), true)
  assert.equal(railCompact(1180), true)
  assert.equal(railCompact(1181), true)
  assert.equal(railCompact(1280), true)
  assert.equal(railCompact(Number.NaN), false)
  assert.equal(RAIL_MODE_QUERY, "(min-width: 920px)")
})

test("index.html puts the expand and collapse controls in the head, never in a row", () => {
  const head = html.slice(html.indexOf('<div class="side-head">'), html.indexOf('<div class="aside-scroll">'))
  const scroll = html.slice(html.indexOf('<div class="aside-scroll">'), html.indexOf("</aside>"))
  assert.match(head, /<img class="side-logo-mark" src="\/icon\.svg" alt="" \/>/, "the rail carries the mark")
  assert.match(head, /id="side-conn" title="连接中" aria-label="连接中"/, "the connection dot keeps its words")
  assert.match(head, /id="rail-expand"[^>]*aria-label="展开侧栏"[^>]*aria-expanded="false"[^>]*aria-controls="aside"[^>]*title="展开侧栏"/)
  assert.match(head, /id="rail-collapse"[^>]*aria-label="收起侧栏"[^>]*aria-controls="aside"[^>]*title="收起侧栏"/)
  assert.match(head, /data-icon="chevron-right"/)
  assert.match(head, /data-icon="x"/, "collapse closes the rail with an X, not a back arrow")
  assert.equal(scroll.includes("aria-expanded"), false, "no navigation row expands a panel")
  assert.equal(scroll.includes("aria-controls"), false)
  assert.match(html, /<div class="page" id="page" data-rail-open="false">/, "the page starts collapsed in rail mode")
  for (const [name, label] of [["focus", "focus"], ["memory", "记忆"], ["observe", "观测"], ["settings", "设置"]] as const) {
    assert.match(html, new RegExp(`data-work-open="${name}"[^>]*data-label="${label}"`), `${name} carries its data label`)
  }
  assert.equal(scroll.includes("title="), false, "no navigation row carries a native title bubble")
})

test("rail.css declares the icon rail, one count corner and inline expansion", () => {
  assert.match(html, /<link rel="stylesheet" href="\/rail\.css" \/>/, "index.html links rail.css")
  assert.match(styles, /--rail-full: 260px; --rail-icon: 64px;/, "both rail widths are root tokens")
  assert.match(railCss, /@media \(min-width: 920px\) \{/, "the icon rail applies at every desktop width")
  const root = rule(railCss, ":root")
  assert.equal(root.get("--rail"), "var(--rail-icon)", "the desktop rail track is 64px by default")
  const page = rule(railCss, ".page")
  assert.equal(page.get("grid-template-columns"), "var(--rail-icon) var(--work) minmax(0, 1fr)", "the collapsed rail width is explicit")
  const expanded = rule(railCss, ':root[data-rail-open="true"] .page')
  assert.equal(expanded.get("grid-template-columns"), "var(--rail-full) var(--work) minmax(0, 1fr)", "opening pushes the middle column inline")
  const toggle = rule(railCss, ".panel-toggle")
  assert.equal(toggle.get("display"), "none", "desktop has one sidebar control: its own toggle")
  const collapsedAside = rule(railCss, ':root:not([data-rail-open="true"]) .page .aside')
  assert.equal(collapsedAside.get("padding"), "0 0 var(--space-3)", "the rail head keeps one top edge and the scroll owns the side gutters")
  const collapsedScroll = rule(railCss, ':root:not([data-rail-open="true"]) .page .aside-scroll')
  assert.equal(collapsedScroll.get("padding-top"), "var(--space-7)", "the collapsed scroll starts below the 48px head")
  assert.equal(collapsedScroll.get("padding-left"), "var(--space-2)", "the collapsed rail spends equal 8px gutters on both sides")
  assert.equal(collapsedScroll.get("padding-right"), "var(--space-2)")
  const entry = rule(railCss, ':root:not([data-rail-open="true"]) .page .side-entry')
  assert.equal(entry.get("padding"), "var(--space-2) 0", "the icon row drops its horizontal padding so flex centering owns the axis")
  assert.equal(entry.get("justify-content"), "center", "the icon row centers its icon in the rail")
  const name = rule(railCss, ':root:not([data-rail-open="true"]) .page .side-name')
  assert.equal(name.get("max-width"), "0")
  assert.equal(name.get("opacity"), "0")
  const marks = rule(railCss, ".side-entry > .side-marks")
  assert.equal(marks.get("margin-left"), "auto")
  assert.equal(marks.get("display"), "inline-flex")
  assert.equal(marks.get("align-items"), "center")
  assert.equal(marks.get("gap"), "var(--space-1)")
  assert.equal(marks.get("min-height"), "16px")
  assert.equal(marks.get("pointer-events"), "none")
  const unread = rule(railCss, ".side-unread")
  assert.equal(unread.get("display"), "inline-flex")
  assert.equal(unread.get("min-width"), "16px")
  assert.equal(unread.get("height"), "16px")
  assert.equal(unread.get("padding"), "0 var(--space-1)")
  assert.equal(unread.get("border-radius"), "var(--radius-sm)")
  assert.equal(unread.get("background"), "var(--fg)")
  assert.equal(unread.get("color"), "var(--bg)")
  assert.equal(unread.get("font-size"), "var(--text-micro)")
  assert.equal(unread.get("font-weight"), "var(--weight-semibold)")
  const pinned = rule(railCss, ':root:not([data-rail-open="true"]) .page .side-entry > .side-marks')
  assert.equal(pinned.get("position"), "absolute")
  assert.equal(pinned.get("top"), "-8px")
  assert.equal(pinned.get("right"), "0")
  assert.equal(pinned.get("align-items"), "flex-end")
  const staticDot = rule(railCss, ".side-marks .side-dot")
  assert.equal(staticDot.get("position"), "static")
  assert.equal(staticDot.get("transform"), "none")
  assert.match(railCss, /\.page \.side-entry \{\s*overflow: visible;/, "the row lets the marks sit above the icon")
  assert.equal(railCss.includes(".side-unread::after"), false, "the old 新 suffix is gone")
  assert.equal(railCss.includes(":has(.side-unread"), false, "the old corner replacement rule is gone")
  assert.equal(railCss.includes(".side-count"), false, "no collapsed focus count rule survives")
  assert.equal(railCss.includes(".side-workers"), false, "the rail carries no separate worker badge")
  assert.equal(html.includes("worker-count"), false)
  assert.equal(html.includes("focus-count"), false)
  const conn = rule(railCss, ':root:not([data-rail-open="true"]) .page .side-conn')
  assert.equal(conn.get("position"), "absolute", "the connection dot attaches to the logo instead of floating under it")
  assert.equal(conn.get("top"), "var(--space-5)")
  assert.equal(conn.get("right"), "var(--space-1)")
  assert.equal(conn.get("width"), "8px")
  assert.equal(conn.get("height"), "8px")
  const expand = rule(railCss, ':root:not([data-rail-open="true"]) .page .rail-expand')
  assert.equal(expand.get("display"), "inline-flex")
  const collapse = rule(railCss, ':root[data-rail-open="true"] .page .rail-collapse')
  assert.equal(collapse.get("display"), "inline-flex")
  assert.equal(collapse.get("position"), "absolute")
  const aside = rule(railCss, ".aside")
  assert.match(String(aside.get("transition")), /padding var\(--motion-base\) var\(--ease-out\)/, "the icon glides with the track")
  assert.match(railCss, /\.side-name \{\s*max-width: 200px;\s*transition: max-width var\(--motion-base\) var\(--ease-out\)/, "labels wipe instead of wrapping")
  assert.equal(railCss.includes("radial-gradient") || railCss.includes("linear-gradient"), false)
})

test("the selected row wears one centered accent tint and no left bar", () => {
  assert.doesNotMatch(revampCss, /\.side-title\[aria-current="page"\]::before/, "the old selected left bar is gone")
  assert.doesNotMatch(revampCss + railCss, /\.side-(?:title|entry)\[aria-current="page"\][^{]*\{[^}]*border-left/, "no selected row paints a left border")
  assert.match(revampCss, /\.side-title\[aria-current="page"\] \{\s*background: var\(--accent-soft\);\s*color: var\(--fg\);\s*\}/)
  assert.match(revampCss, /\.side-title\[aria-current="page"\] \.icon \{\s*color: var\(--accent\);\s*\}/)
  assert.match(railCss, /:root:not\(\[data-rail-open="true"\]\) \.page \.side-entry\[aria-current="page"\] > \.icon:first-child \{\s*color: var\(--accent\);\s*\}/)
})

test("mounting in the rail width labels the rows and keeps the rail closed until asked", () => {
  const view = harness(true)
  assert.equal(view.page.getAttribute(RAIL_OPEN_ATTR), "false")
  assert.equal(view.expand.getAttribute("aria-expanded"), "false")
  assert.deepEqual(view.rows.map((row) => row.getAttribute("aria-label")), ["focus", "记忆", "观测", "设置"], "collapsed icons keep accessible names")
  view.expand.emit("click")
  assert.equal(view.page.getAttribute(RAIL_OPEN_ATTR), "true")
  assert.equal(view.expand.getAttribute("aria-expanded"), "true")
  assert.equal(view.collapse.focused, 1, "expanding hands focus to collapse")
  assert.deepEqual(view.rows.map((row) => row.getAttribute("aria-label")), [null, null, null, null], "expanded rows read their own text")
  view.collapse.emit("click")
  assert.equal(view.page.getAttribute(RAIL_OPEN_ATTR), "false")
  assert.equal(view.expand.getAttribute("aria-expanded"), "false")
  assert.equal(view.expand.focused, 1, "collapsing hands focus back")
  assert.equal(view.rows[0]?.getAttribute("aria-label"), "focus")
})

test("Escape collapses an open rail once and leaves a prevented or closed one alone", () => {
  const view = harness(true)
  view.expand.emit("click")
  const first: boolean[] = []
  for (const handler of view.keydown) handler({ key: "Escape", defaultPrevented: false, preventDefault: () => first.push(true) })
  assert.equal(view.page.getAttribute(RAIL_OPEN_ATTR), "false")
  assert.equal(view.expand.focused, 1, "Escape returns focus to the expand toggle")
  assert.deepEqual(first, [true])

  view.expand.emit("click")
  const second: boolean[] = []
  for (const handler of view.keydown) handler({ key: "Escape", defaultPrevented: true, preventDefault: () => second.push(true) })
  assert.equal(view.page.getAttribute(RAIL_OPEN_ATTR), "true", "the inner layer owns Escape first")
  assert.deepEqual(second, [], "a handled Escape is not stolen")

  view.collapse.emit("click")
  view.expand.emit("click")
  const third: boolean[] = []
  for (const handler of view.keydown) handler({ key: "Escape", defaultPrevented: false, preventDefault: () => third.push(true) })
  assert.equal(view.page.getAttribute(RAIL_OPEN_ATTR), "false")
  assert.deepEqual(third, [true], "one handled collapse is enough")
  for (const handler of view.keydown) handler({ key: "Enter" })
  assert.equal(view.page.getAttribute(RAIL_OPEN_ATTR), "false")
})

test("a breakpoint change keeps the chosen rail state and refreshes the labels", () => {
  const view = harness(true)
  view.expand.emit("click")
  view.list.fire(false)
  assert.equal(view.page.getAttribute(RAIL_OPEN_ATTR), "true", "crossing to the phone keeps the desktop preference")
  assert.deepEqual(view.rows.map((row) => row.getAttribute("aria-label")), [null, null, null, null], "phone rows read their own content")
  view.list.fire(true)
  assert.equal(view.page.getAttribute(RAIL_OPEN_ATTR), "true", "coming back restores the expanded choice")
  assert.deepEqual(view.rows.map((row) => row.getAttribute("aria-label")), [null, null, null, null])
  view.collapse.emit("click")
  assert.deepEqual(view.rows.map((row) => row.getAttribute("aria-label")), ["focus", "记忆", "观测", "设置"])

  const phone = harness(false)
  assert.equal(phone.page.getAttribute(RAIL_OPEN_ATTR), "false", "a phone starts collapsed")
  assert.equal(phone.expand.getAttribute("aria-expanded"), "false")
  assert.deepEqual(phone.rows.map((row) => row.getAttribute("aria-label")), [null, null, null, null])
  assert.equal(railOpenOf(null), false)
})

test("an expanded rail keeps the page a click opens, so rows navigate without collapsing", () => {
  const view = harness(true)
  view.expand.emit("click")
  view.rows[2]?.setAttribute("aria-current", "page")
  assert.equal(view.page.getAttribute(RAIL_OPEN_ATTR), "true", "row clicks belong to work.js and leave the rail open")
  assert.equal(view.view.open(), true)
})

test("counts hide zero unread, cap 99+ and add no memory or worker badge", async () => {
  const counts = (await import(new URL("../../src/web/public/counts.js", import.meta.url).href)) as {
    renderCounts: (els: Record<string, unknown>, payload: unknown, publish?: unknown) => unknown
  }
  const els = {
    focusUnreadPill: { textContent: "", hidden: false, title: "", dataset: {} as Record<string, string> },
  }
  const payload = (unread: number | null) => ({
    focus: { count: 4, known: true },
    workers: { count: 2, known: true },
    memories: { count: 42, known: true },
    focusUnread: { count: unread, known: true },
  })
  counts.renderCounts(els, payload(3))
  assert.equal(els.focusUnreadPill.textContent, "3", "the capsule carries one number without a 新 suffix")
  assert.equal(els.focusUnreadPill.hidden, false)
  assert.equal(els.focusUnreadPill.title, "", "no native title bubble")
  assert.equal(els.focusUnreadPill.dataset.count, "3")
  assert.equal(html.includes("memory-btn-count"), false, "the memory row carries no badge node, not even an empty one")
  const memory = html.slice(html.indexOf('data-work-open="memory"'), html.indexOf("</button>", html.indexOf('data-work-open="memory"')))
  assert.equal(memory.includes("side-count"), false, "the memory row carries no informational count in any rail shape")

  counts.renderCounts(els, payload(0))
  assert.equal(els.focusUnreadPill.textContent, "", "a zero unread count paints no badge")
  assert.equal(els.focusUnreadPill.hidden, true, "acknowledging everything clears the badge")
  assert.equal(els.focusUnreadPill.dataset.count, undefined)

  counts.renderCounts(els, payload(null))
  assert.equal(els.focusUnreadPill.textContent, "—", "an unread count the server could not read still says so")
  assert.equal(els.focusUnreadPill.hidden, false)

  counts.renderCounts(els, payload(120))
  assert.equal(els.focusUnreadPill.textContent, "99+", "the badge caps at 99+")
  assert.equal(els.focusUnreadPill.dataset.count, "120", "the exact count stays on the data attribute")
})
function bootWidthsAt(width: number, open = true): Record<string, string> {
  const written = new Map<string, string>()
  const store = new Map<string, string>([["ctrl-rail-w", "320"]])
  const sandbox = {
    window: {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
      },
      matchMedia: (query: string) => {
        const match = /^\(max-width: (\d+)px\)$/.exec(query)
        return { matches: match === null ? false : width <= Number(match[1]) }
      },
    },
    document: {
      documentElement: {
        getAttribute: (name: string) => (name === "data-rail-open" && open ? "true" : null),
        style: {
          setProperty: (name: string, value: string) => {
            written.set(name, value)
          },
        },
      },
    },
  }
  const context = vm.createContext(sandbox)
  vm.runInContext(read("splitter-track.js"), context)
  vm.runInContext(read("widths.js"), context)
  return Object.fromEntries(written)
}

test("stored splitter widths stay out of the closed icon rail and return when expanded above 1180", () => {
  assert.deepEqual(bootWidthsAt(1000), {}, "a 64px icon rail never paints a dragged 320px width")
  assert.deepEqual(bootWidthsAt(920), {})
  assert.deepEqual(bootWidthsAt(1180), {})
  assert.deepEqual(bootWidthsAt(1181), { "--rail": "320px", "--rail-full": "320px" }, "the drag width returns in the expanded sidebar")
  assert.deepEqual(bootWidthsAt(1280), { "--rail": "320px", "--rail-full": "320px" })
  assert.deepEqual(bootWidthsAt(1280, false), {}, "the default collapsed rail ignores a stored drag width")
  assert.deepEqual(bootWidthsAt(900), {}, "the phone sheet keeps its own width")
})
