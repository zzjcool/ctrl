import assert from "node:assert/strict"
import { test } from "node:test"
import { buildLayout, createVirtualList, findScrollParent, rangeFor } from "../../src/web/public/virtual-list.js"

interface RectLike {
  top: number
  height: number
  width: number
}

class FakeClassList {
  private readonly node: FakeNode
  constructor(node: FakeNode) {
    this.node = node
  }
  private set(): Set<string> {
    return new Set(this.node.className.split(/\s+/).filter(Boolean))
  }
  add(name: string): void {
    const names = this.set()
    names.add(name)
    this.node.className = Array.from(names).join(" ")
  }
  remove(name: string): void {
    const names = this.set()
    names.delete(name)
    this.node.className = Array.from(names).join(" ")
  }
  toggle(name: string, force?: boolean): boolean {
    const names = this.set()
    const on = force === undefined ? !names.has(name) : force
    if (on) names.add(name)
    else names.delete(name)
    this.node.className = Array.from(names).join(" ")
    return on
  }
  contains(name: string): boolean {
    return this.set().has(name)
  }
}

class FakeStyle {
  private readonly values = new Map<string, string>()
  setProperty(name: string, value: string): void {
    this.values.set(name, String(value))
  }
  getPropertyValue(name: string): string {
    return this.values.get(name) || ""
  }
}

let elementSeq = 0

class FakeNode {
  readonly id = ++elementSeq
  readonly tagName: string
  className = ""
  hidden = false
  tabIndex = -1
  dataset: Record<string, string> = {}
  attributes = new Map<string, string>()
  children: FakeNode[] = []
  parentElement: FakeNode | null = null
  parentNode: FakeNode | null = null
  handlers = new Map<string, Array<(event?: unknown) => void>>()
  style = new FakeStyle()
  clientWidth = 0
  clientHeight = 0
  scrollWidth = 0
  scrollHeight = 0
  scrollTop = 0
  offsetHeight = 0
  isConnected = true
  readonly classList = new FakeClassList(this)
  private rectValue: RectLike
  private rectFn: (() => RectLike) | null = null
  textValue = ""
  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
    this.rectValue = { top: 0, height: 0, width: 0 }
  }
  get textContent(): string {
    return this.textValue
  }
  set textContent(value: string) {
    this.textValue = String(value)
    if (value === "") this.clear()
  }
  get nextSibling(): FakeNode | null {
    const parent = this.parentElement
    if (!parent) return null
    const at = parent.children.indexOf(this)
    return at >= 0 ? parent.children[at + 1] ?? null : null
  }
  setRect(rect: RectLike): void {
    this.rectValue = rect
  }
  setRectFn(fn: (() => RectLike) | null): void {
    this.rectFn = fn
  }
  getBoundingClientRect(): RectLike {
    return this.rectFn ? this.rectFn() : this.rectValue
  }
  clear(): void {
    for (const child of this.children) {
      child.parentElement = null
      child.parentNode = null
    }
    this.children = []
  }
  appendChild(node: FakeNode): FakeNode {
    if (node.parentElement) node.parentElement.removeChild(node)
    node.parentElement = this
    node.parentNode = this
    this.children.push(node)
    return node
  }
  insertBefore(node: FakeNode, reference: FakeNode | null): FakeNode {
    if (node.parentElement) node.parentElement.removeChild(node)
    const at = reference ? this.children.indexOf(reference) : -1
    if (at < 0) this.children.push(node)
    else this.children.splice(at, 0, node)
    node.parentElement = this
    node.parentNode = this
    return node
  }
  removeChild(node: FakeNode): void {
    const at = this.children.indexOf(node)
    if (at >= 0) this.children.splice(at, 1)
    if (node.parentElement === this) node.parentElement = null
    if (node.parentNode === this) node.parentNode = null
  }
  remove(): void {
    if (this.parentElement) this.parentElement.removeChild(this)
  }
  replaceChildren(...nodes: FakeNode[]): void {
    this.clear()
    for (const node of nodes) this.appendChild(node)
  }
  contains(target: unknown): boolean {
    let node = target as FakeNode | null
    while (node) {
      if (node === this) return true
      node = node.parentElement
    }
    return false
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value))
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name)
  }
  addEventListener(type: string, handler: (event?: unknown) => void): void {
    const list = this.handlers.get(type) ?? []
    list.push(handler)
    this.handlers.set(type, list)
  }
  removeEventListener(type: string, handler: (event?: unknown) => void): void {
    const list = this.handlers.get(type) ?? []
    this.handlers.set(type, list.filter((entry) => entry !== handler))
  }
  dispatch(type: string): void {
    for (const handler of [...(this.handlers.get(type) ?? [])]) handler({ type, target: this })
  }
  handlerCount(type: string): number {
    return (this.handlers.get(type) ?? []).length
  }
}

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = []
  readonly targets = new Set<FakeNode>()
  disconnected = false
  private readonly callback: (entries: Array<{ target: FakeNode }>) => void
  constructor(callback: (entries: Array<{ target: FakeNode }>) => void) {
    this.callback = callback
    FakeResizeObserver.instances.push(this)
  }
  observe(target: FakeNode): void {
    this.targets.add(target)
  }
  unobserve(target: FakeNode): void {
    this.targets.delete(target)
  }
  disconnect(): void {
    this.disconnected = true
    this.targets.clear()
  }
  fire(target: FakeNode): void {
    this.callback([{ target }])
  }
}

class FakeWindow {
  readonly rafQueue: Array<() => void> = []
  readonly ResizeObserver = FakeResizeObserver
  visualViewport = null as null | { addEventListener: () => void; removeEventListener: () => void }
  getComputedStyle(node: FakeNode): { rowGap: string; gap: string; overflowY: string } {
    return {
      rowGap: String(node.style.getPropertyValue("row-gap") || node.style.getPropertyValue("gap") || node.style.getPropertyValue("--test-gap") || ""),
      gap: "",
      overflowY: String(node.style.getPropertyValue("overflow-y") || ""),
    }
  }
  requestAnimationFrame(fn: () => void): number {
    this.rafQueue.push(fn)
    return this.rafQueue.length
  }
  cancelAnimationFrame(): void {}
  addEventListener(): void {}
  removeEventListener(): void {}
  runRaf(): void {
    const queued = this.rafQueue.splice(0)
    for (const fn of queued) fn()
  }
}

class FakeDocument {
  activeElement: FakeNode | null = null
  readonly defaultView = new FakeWindow()
  createElement(tag: string): FakeNode {
    return new FakeNode(tag)
  }
}

interface Fixture {
  doc: FakeDocument
  win: FakeWindow
  scroller: FakeNode
  host: FakeNode
  items: Array<{ id: string; height: number }>
  heights: Map<string, number>
  nodes: Map<string, FakeNode>
}

function fixture(): Fixture {
  const doc = new FakeDocument()
  const win = doc.defaultView
  const scroller = new FakeNode("div")
  scroller.clientHeight = 400
  scroller.clientWidth = 300
  scroller.scrollHeight = 100000
  scroller.setRect({ top: 0, height: 400, width: 300 })
  const host = new FakeNode("ul")
  host.setRectFn(() => ({ top: 100 - scroller.scrollTop, height: 0, width: 300 }))
  host.style.setProperty("--test-gap", "4px")
  scroller.appendChild(host)
  const heights = new Map<string, number>()
  const nodes = new Map<string, FakeNode>()
  const items = Array.from({ length: 200 }, (_, index) => ({ id: `item-${index}`, height: 40 + (index % 5) * 20 }))
  return { doc, win, scroller, host, items, heights, nodes }
}

function makeList(f: Fixture, options: Record<string, unknown> = {}): { list: ReturnType<typeof createVirtualList>; host: FakeNode; scroller: FakeNode } {
  const host = f.host
  const renderItem = (item: unknown, index: number, key: string): FakeNode => {
    const value = item as { id: string; height: number }
    const row = f.doc.createElement("li")
    row.className = "row"
    row.dataset.id = value.id
    row.textContent = `${value.id}:${index}`
    row.setRect({ top: 0, height: f.heights.get(key) ?? value.height, width: 300 })
    f.nodes.set(key, row)
    return row
  }
  const list = createVirtualList({
    doc: f.doc as unknown,
    win: f.win as unknown,
    host: host as unknown,
    scroller: f.scroller as unknown,
    threshold: 10,
    overscan: 3,
    estimateHeight: 50,
    keyOf: (item: unknown) => (item as { id: string }).id,
    renderItem: renderItem as never,
    ...options,
  })
  return { list, host, scroller: f.scroller }
}

function itemNodes(host: FakeNode): FakeNode[] {
  return host.children.filter((node) => node.className.split(/\s+/).includes("row"))
}

function spacerNodes(host: FakeNode): FakeNode[] {
  return host.children.filter((node) => node.className.split(/\s+/).includes("virtual-list-spacer"))
}

test("buildLayout and rangeFor follow variable heights and gaps", () => {
  const layout = buildLayout([40, 80, 20], 4)
  assert.deepEqual(layout.offsets, [0, 44, 128, 148])
  assert.equal(layout.total, 148)
  assert.deepEqual(rangeFor(layout.offsets, 0, 40), { start: 0, end: 1 })
  assert.deepEqual(rangeFor(layout.offsets, 45, 123), { start: 1, end: 2 })
  assert.deepEqual(rangeFor(layout.offsets, 150, 200), { start: 0, end: 0 })
  assert.deepEqual(rangeFor([0], 0, 100), { start: 0, end: 0 })
})

test("short lists stay in plain mode with every real child mounted", () => {
  const f = fixture()
  const { list, host } = makeList(f, { threshold: 40 })
  const items = f.items.slice(0, 20)
  list.sync(items, { immediate: true })
  assert.equal(list.stats().plain, true)
  assert.equal(list.stats().virtualized, false)
  assert.equal(host.children.length, 20)
  assert.equal(spacerNodes(host).length, 0)
  assert.equal(host.classList.contains("is-virtualized"), false)
  assert.equal(f.nodes.get("item-0")?.textContent, "item-0:0")
  list.destroy()
})

test("long lists mount only the visible window plus overscan and spacers", () => {
  const f = fixture()
  const { list, host } = makeList(f)
  list.sync(f.items, { immediate: true })
  const stats = list.stats()
  assert.equal(stats.virtualized, true)
  assert.equal(stats.count, 200)
  assert.ok(stats.rendered > 0 && stats.rendered <= 14, `rendered ${stats.rendered}`)
  assert.ok(host.children.length < 25, `dom ${host.children.length}`)
  assert.equal(itemNodes(host).length, stats.rendered)
  assert.ok(spacerNodes(host).length >= 1)
  assert.equal(host.classList.contains("is-virtualized"), true)
  assert.equal(host.style.getPropertyValue("gap"), "0")
  const first = itemNodes(host)[0]
  assert.equal(first?.getAttribute("aria-setsize"), "200")
  assert.equal(first?.getAttribute("aria-posinset"), "1")
  assert.equal(spacerNodes(host)[0]?.getAttribute("aria-hidden"), "true")
  list.destroy()
})

test("scrolling to the middle windows around the new viewport and back to the top", () => {
  const f = fixture()
  const { list, host, scroller } = makeList(f)
  list.sync(f.items, { immediate: true })
  scroller.scrollTop = 1600
  scroller.dispatch("scroll")
  f.win.runRaf()
  const stats = list.stats()
  assert.ok(stats.first > 4, `first ${stats.first}`)
  assert.ok(stats.last >= stats.first + 3, `last ${stats.last}`)
  assert.ok(itemNodes(host).some((node) => node.dataset.id === `item-${stats.first}`))
  scroller.scrollTop = 0
  scroller.dispatch("scroll")
  f.win.runRaf()
  assert.equal(list.stats().first, 0)
  list.destroy()
})

test("dynamic overscan functions can widen or tighten the window", () => {
  const f = fixture()
  if (f.host.children.length) f.host.clear()
  let calls = 0
  const { list, host } = makeList(f, {
    overscan: (info: { direction: number; start: number; end: number }) => {
      calls += 1
      return info.direction < 0 ? { before: 0, after: 0 } : { before: 0, after: 0 }
    },
    threshold: 10,
  })
  list.sync(f.items, { immediate: true })
  assert.ok(calls > 0)
  const tight = itemNodes(host).length
  list.destroy()
  const f2 = fixture()
  const wide = makeList(f2, { overscan: () => ({ before: 20, after: 20 }) })
  wide.list.sync(f2.items, { immediate: true })
  assert.ok(itemNodes(wide.host).length > tight)
  wide.list.destroy()
})

test("height updates from ResizeObserver adjust offsets and preserve the anchor", () => {
  const f = fixture()
  const { list, host, scroller } = makeList(f, { threshold: 10, overscan: 8 })
  list.sync(f.items, { immediate: true })
  scroller.scrollTop = 1800
  scroller.dispatch("scroll")
  f.win.runRaf()
  const before = list.stats()
  const anchorKey = before.anchorKey
  const anchorIndex = Number(String(anchorKey).split("-")[1])
  const target = itemNodes(host).find((node) => Number(String(node.dataset.id).split("-")[1]) < anchorIndex)
  assert.ok(target, "an overscan row above the viewport is mounted")
  const topBefore = scroller.scrollTop
  target.style.setProperty("height", "200px")
  target.setRect({ top: 0, height: 200, width: 300 })
  const observer = FakeResizeObserver.instances[FakeResizeObserver.instances.length - 1]
  assert.ok(observer)
  observer.fire(target)
  list.flush()
  assert.equal(list.stats().anchorKey, anchorKey)
  assert.ok(scroller.scrollTop > topBefore, `scrollTop ${topBefore} -> ${scroller.scrollTop}`)
  list.destroy()
})

test("prepending and appending keep the anchor and reuse measured heights", () => {
  const f = fixture()
  const { list, host, scroller } = makeList(f)
  list.sync(f.items, { immediate: true })
  scroller.scrollTop = 2000
  scroller.dispatch("scroll")
  f.win.runRaf()
  const anchor = list.stats().anchorKey
  const top = scroller.scrollTop
  const prepended = [{ id: "new-head-0", height: 90 }, { id: "new-head-1", height: 90 }, ...f.items]
  list.sync(prepended, { immediate: true })
  assert.equal(list.stats().anchorKey, anchor)
  assert.ok(scroller.scrollTop > top)
  const topAfter = scroller.scrollTop
  const appended = [...prepended, { id: "tail-0", height: 70 }, { id: "tail-1", height: 70 }]
  list.sync(appended, { immediate: true })
  assert.equal(list.stats().count, 204)
  assert.ok(Math.abs(scroller.scrollTop - topAfter) <= 1)
  assert.ok(list.stats().domNodes < 40)
  assert.ok(host.children.some((node) => node.dataset.id === anchor))
  list.destroy()
})

test("focused rows and keepMounted rows are never unmounted", () => {
  const f = fixture()
  const { list, host, scroller } = makeList(f)
  list.sync(f.items, { immediate: true })
  const focused = itemNodes(host)[0]
  const button = f.doc.createElement("button")
  focused.appendChild(button)
  f.doc.activeElement = button
  scroller.scrollTop = 4000
  scroller.dispatch("scroll")
  f.win.runRaf()
  assert.ok(host.children.includes(focused), "focused row remains mounted after scrolling away")
  assert.equal(f.doc.activeElement, button)
  assert.ok(spacerNodes(host).length >= 2)
  f.doc.activeElement = null
  scroller.scrollTop = 6000
  scroller.dispatch("scroll")
  f.win.runRaf()
  assert.equal(host.children.includes(focused), false)
  list.destroy()
})

test("external item expansion grows the layout without moving the viewport top", () => {
  const f = fixture()
  const { list, host, scroller } = makeList(f)
  list.sync(f.items, { immediate: true })
  const rows = itemNodes(host)
  const first = rows[0]
  const beforeTop = scroller.scrollTop
  const beforeTotal = list.stats().totalHeight
  first.setRect({ top: 0, height: 160, width: 300 })
  const observer = FakeResizeObserver.instances[FakeResizeObserver.instances.length - 1]
  observer.fire(first)
  list.flush()
  assert.equal(scroller.scrollTop, beforeTop)
  assert.ok(list.stats().totalHeight > beforeTotal + 50)
  list.destroy()
})

test("scrollToKey, scrollToIndex and scrollToTop reach their targets", () => {
  const f = fixture()
  const { list, host, scroller } = makeList(f)
  list.sync(f.items, { immediate: true })
  assert.equal(list.scrollToKey("item-120", "center"), true)
  assert.ok(itemNodes(host).some((node) => node.dataset.id === "item-120"))
  list.scrollToIndex(10)
  assert.ok(itemNodes(host).some((node) => node.dataset.id === "item-10"))
  list.scrollToTop()
  assert.equal(scroller.scrollTop, 0)
  assert.equal(list.stats().first, 0)
  list.destroy()
})

test("data resets clear height caches and reset the list", () => {
  const f = fixture()
  const { list, host, scroller } = makeList(f)
  list.sync(f.items, { immediate: true })
  scroller.scrollTop = 1000
  scroller.dispatch("scroll")
  f.win.runRaf()
  const next = Array.from({ length: 80 }, (_, index) => ({ id: `other-${index}`, height: 64 }))
  scroller.scrollTop = 0
  list.reset(next)
  assert.equal(list.stats().count, 80)
  assert.ok(list.stats().rendered < 30)
  assert.ok(itemNodes(host).some((node) => node.dataset.id === "other-0"))
  assert.equal(host.children.some((node) => String(node.dataset.id).startsWith("item-")), false)
  list.destroy()
})

test("rapid sync calls coalesce into one animation frame", () => {
  const f = fixture()
  const { list, host } = makeList(f)
  list.sync(f.items, { immediate: true })
  const first = f.items.slice(0, 100)
  const second = f.items.slice(0, 120)
  const third = f.items.slice(0, 140)
  list.sync(first)
  list.sync(second)
  list.sync(third)
  assert.equal(f.win.rafQueue.length, 1)
  assert.equal(list.stats().count, 140)
  assert.equal(itemNodes(host)[0]?.getAttribute("aria-setsize"), "200")
  f.win.runRaf()
  assert.ok(itemNodes(host).every((node) => node.getAttribute("aria-setsize") === "140"))
  assert.equal(f.win.rafQueue.length, 0)
  list.destroy()
})

test("destroy removes listeners, observers, spacers and virtual classes", () => {
  const f = fixture()
  const { list, host, scroller } = makeList(f)
  list.sync(f.items, { immediate: true })
  assert.equal(scroller.handlerCount("scroll"), 1)
  const observer = FakeResizeObserver.instances[FakeResizeObserver.instances.length - 1]
  assert.ok(observer)
  list.destroy()
  assert.equal(scroller.handlerCount("scroll"), 0)
  assert.equal(observer.disconnected, true)
  assert.equal(host.classList.contains("is-virtualized"), false)
  assert.equal(spacerNodes(host).length, 0)
  assert.equal(host.style.getPropertyValue("gap"), "")
  scroller.scrollTop = 900
  scroller.dispatch("scroll")
  assert.equal(f.win.rafQueue.length, 0)
})

test("findScrollParent walks to the nearest vertical scroll container", () => {
  const f = fixture()
  const inner = f.doc.createElement("div")
  inner.style.setProperty("overflow-y", "auto")
  f.scroller.appendChild(inner)
  const outer = f.doc.createElement("div")
  outer.style.setProperty("overflow-y", "scroll")
  inner.appendChild(outer)
  const leaf = f.doc.createElement("span")
  outer.appendChild(leaf)
  assert.equal(findScrollParent(leaf as never, f.win as never), outer)
  const middle = f.doc.createElement("span")
  inner.appendChild(middle)
  assert.equal(findScrollParent(middle as never, f.win as never), inner)
})
