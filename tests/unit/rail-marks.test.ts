import assert from "node:assert/strict"
import { test } from "node:test"
import {
  hideRailTip,
  mountRailMarks,
  paintPendingDot,
  paintUnreadBadge,
  railRowLabel,
  unreadBadgeText,
} from "../../src/web/public/rail-marks.js"

class FakeNode {
  id: string
  className: string
  attributes: Record<string, string> = {}
  dataset: Record<string, string> = {}
  children: FakeNode[] = []
  hidden = false
  textContent = ""
  title = ""
  style: Record<string, string> = {}
  listeners = new Map<string, Array<(event: any) => void>>()
  rect = { left: 8, top: 104, right: 55, bottom: 148, width: 47, height: 44 }

  constructor(id = "", className = "") {
    this.id = id
    this.className = className
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value
  }

  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null
  }

  hasAttribute(name: string): boolean {
    return Object.hasOwn(this.attributes, name)
  }

  removeAttribute(name: string): void {
    delete this.attributes[name]
  }

  addEventListener(name: string, handler: (event: any) => void): void {
    const list = this.listeners.get(name) ?? []
    list.push(handler)
    this.listeners.set(name, list)
  }

  emit(name: string, event: any = {}): void {
    for (const handler of this.listeners.get(name) ?? []) handler(event)
  }

  append(...nodes: FakeNode[]): void {
    this.children.push(...nodes)
  }

  querySelector(selector: string): FakeNode | null {
    const wantClass = selector.startsWith(".") ? selector.slice(1) : ""
    for (const node of this.children) {
      if (node.className.split(" ").includes(wantClass)) return node
      const nested = node.querySelector(selector)
      if (nested !== null) return nested
    }
    return null
  }

  parentRow: FakeNode | null = null

  closest(selector: string): FakeNode | null {
    if (selector.includes(`data-work-open='focus'`) && this.parentRow !== null) return this.parentRow
    if (selector.includes(`data-work-open='focus'`) && this.dataset.workOpen === "focus") return this
    return null
  }

  contains(target: unknown): boolean {
    if (target === this) return true
    return this.children.some((child) => child.contains(target))
  }

  getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number } {
    return this.rect
  }
}

function focusRow(): { row: FakeNode; pill: FakeNode; dot: FakeNode; icon: FakeNode; name: FakeNode } {
  const row = new FakeNode("focus-entry", "side-title side-entry")
  row.dataset.workOpen = "focus"
  row.dataset.label = "focus"
  row.setAttribute("aria-label", "focus")
  const icon = new FakeNode("", "icon")
  const name = new FakeNode("", "side-name")
  name.textContent = "focus"
  const pill = new FakeNode("focus-unread-pill", "side-unread is-mono")
  pill.dataset.workOpen = "focus"
  pill.hidden = true
  const dot = new FakeNode("focus-dot", "side-dot")
  dot.dataset.workOpen = "focus"
  dot.hidden = true
  pill.parentRow = row
  dot.parentRow = row
  row.append(icon, name, pill, dot)
  return { row, pill, dot, icon, name }
}

function fakeDoc(options: { desktop?: boolean; open?: boolean } = {}): { doc: any; win: any; tip: FakeNode; rows: FakeNode[]; docListeners: Map<string, Array<(event: any) => void>> } {
  const tip = new FakeNode("rail-tip", "rail-tip")
  tip.hidden = true
  tip.rect = { left: 0, top: 0, right: 180, bottom: 24, width: 180, height: 24 }
  const { row: focus, pill, dot } = focusRow()
  paintUnreadBadge(pill, 95)
  paintPendingDot(dot, 2)
  const roles = new FakeNode("", "side-title side-entry")
  roles.dataset.workOpen = "roles"
  roles.dataset.label = "角色"
  roles.rect = { left: 8, top: 152, right: 55, bottom: 196, width: 47, height: 44 }
  const rows = [focus, roles]
  const docListeners = new Map<string, Array<(event: any) => void>>()
  const doc = {
    documentElement: {
      getAttribute: (name: string) => (name === "data-rail-open" && options.open === true ? "true" : "false"),
    },
    hidden: false,
    activeElement: null as unknown,
    getElementById: (id: string) => (id === "rail-tip" ? tip : null),
    querySelectorAll: (selector: string) => (selector === "[data-work-open]" ? rows : []),
    addEventListener: (name: string, handler: (event: any) => void) => {
      const list = docListeners.get(name) ?? []
      list.push(handler)
      docListeners.set(name, list)
    },
  }
  const win = {
    innerWidth: 1280,
    innerHeight: 900,
    addEventListener: (_name: string, _handler: (event: any) => void) => {},
    matchMedia: (_query: string) => ({ matches: options.desktop !== false }),
  }
  const emitDoc = (name: string, event: any = {}) => {
    for (const handler of docListeners.get(name) ?? []) handler(event)
  }
  return { doc, win, tip, rows, docListeners: docListeners as any, ...({ emitDoc } as any) } as any
}

test("unreadBadgeText hides zero, dashes unknown values and caps above 99", () => {
  assert.equal(unreadBadgeText(0), "")
  assert.equal(unreadBadgeText(null), "—")
  assert.equal(unreadBadgeText(undefined), "—")
  assert.equal(unreadBadgeText(Number.NaN), "—")
  assert.equal(unreadBadgeText(1), "1")
  assert.equal(unreadBadgeText(99), "99")
  assert.equal(unreadBadgeText(100), "99+")
  assert.equal(unreadBadgeText(1234), "99+")
  assert.equal(unreadBadgeText(2.9), "2", "fractions floor rather than rendering a decimal")
})

test("paintUnreadBadge and paintPendingDot keep separate marks and summarize the row without a native title", () => {
  const { row, pill, dot } = focusRow()
  assert.equal(paintUnreadBadge(pill, 95), "95")
  assert.equal(pill.textContent, "95")
  assert.equal(pill.hidden, false)
  assert.equal(pill.dataset.count, "95")
  assert.equal(pill.hasAttribute("title"), false)
  assert.equal(row.getAttribute("aria-label"), "focus · 95 条未读")

  paintPendingDot(dot, 1)
  assert.equal(dot.hidden, false)
  assert.equal(row.dataset.pending, "1")
  assert.equal(row.getAttribute("aria-label"), "focus · 95 条未读 · 1 项待处理")
  assert.equal(railRowLabel(row), "focus · 95 条未读 · 1 项待处理")

  paintUnreadBadge(pill, 120)
  assert.equal(pill.textContent, "99+")
  assert.equal(pill.dataset.count, "120")
  assert.equal(row.getAttribute("aria-label"), "focus · 120 条未读 · 1 项待处理", "the summary reads the exact count while the badge caps")

  paintPendingDot(dot, 0)
  assert.equal(dot.hidden, true)
  assert.equal(row.dataset.pending, undefined)
  assert.equal(row.getAttribute("aria-label"), "focus · 120 条未读")

  paintUnreadBadge(pill, 0)
  assert.equal(pill.hidden, true)
  assert.equal(pill.textContent, "")
  assert.equal(row.getAttribute("aria-label"), "focus")

  paintUnreadBadge(pill, null)
  assert.equal(pill.hidden, false)
  assert.equal(pill.textContent, "—")
  assert.equal(row.getAttribute("aria-label"), "focus · 未读 —")

  paintPendingDot(dot, 3)
  assert.equal(row.getAttribute("aria-label"), "focus · 未读 — · 3 项待处理")
})

test("railRowLabel falls back to the visible name and skips rows without labels", () => {
  const row = new FakeNode("", "side-entry")
  const name = new FakeNode("", "side-name")
  name.textContent = "记忆"
  row.append(name)
  assert.equal(railRowLabel(row), "记忆")
  assert.equal(railRowLabel(new FakeNode()), "")
  assert.equal(railRowLabel(null), "")
})

test("the collapsed rail shows one tooltip beside the hovered row with the status summary and closes on every exit", () => {
  const env = fakeDoc()
  const { doc, win, tip, rows } = env
  mountRailMarks(doc, win)
  const focus = rows[0] as FakeNode
  const roles = rows[1] as FakeNode
  focus.emit("pointerenter", { pointerType: "mouse" })
  assert.equal(tip.hidden, false)
  assert.equal(tip.textContent, "focus · 95 条未读 · 2 项待处理")
  assert.equal(focus.getAttribute("aria-describedby"), "rail-tip")
  const left = Number.parseInt(tip.style.left ?? "", 10)
  const top = Number.parseInt(tip.style.top ?? "", 10)
  assert.ok(left >= focus.rect.right + 8, `tooltip starts ${left}px, leaving an 8px gap past the row's ${focus.rect.right}px edge`)
  assert.equal(left, 63)
  assert.equal(top, 114, "the tooltip is vertically centred on the row")
  assert.ok(left > focus.rect.right, "the tooltip never sits over the icon or badge")

  focus.emit("pointerenter", { pointerType: "touch" })
  assert.equal(tip.hidden, false, "a touch pointer does not open a hover tip")
  roles.emit("pointerenter", { pointerType: "mouse" })
  assert.equal(tip.textContent, "角色")
  assert.equal(focus.getAttribute("aria-describedby"), null)
  assert.equal(roles.getAttribute("aria-describedby"), "rail-tip")

  roles.emit("keydown", { key: "Escape" })
  ;(env as any).emitDoc("keydown", { key: "Escape" })
  assert.equal(tip.hidden, true)
  assert.equal(roles.getAttribute("aria-describedby"), null)

  roles.emit("pointerenter", { pointerType: "mouse" })
  assert.equal(tip.hidden, false)
  ;(env as any).emitDoc("pointerdown", { target: roles })
  assert.equal(tip.hidden, false, "a press inside the active row leaves the tooltip to the click")
  ;(env as any).emitDoc("pointerdown", { target: focus })
  assert.equal(tip.hidden, true, "a press on another row closes the tooltip")

  focus.emit("focus")
  assert.equal(tip.hidden, false)
  focus.emit("pointerleave")
  assert.equal(tip.hidden, false, "a keyboard-focused row keeps its tip when the pointer leaves")
  doc.activeElement = null
  focus.emit("blur")
  assert.equal(tip.hidden, true, "blur closes the tooltip")

  focus.emit("focus")
  focus.emit("click")
  assert.equal(tip.hidden, true, "clicking the row closes the tooltip before navigation")
})

test("scroll, resize, visibility and an expanded or phone rail hide the tooltip", () => {
  const env = fakeDoc()
  const { doc, win, tip, rows } = env
  mountRailMarks(doc, win)
  const focus = rows[0] as FakeNode
  focus.emit("pointerenter", { pointerType: "mouse" })
  assert.equal(tip.hidden, false)
  ;(env as any).emitDoc("scroll")
  assert.equal(tip.hidden, true, "scroll hides the fixed tooltip")
  focus.emit("pointerenter", { pointerType: "mouse" })
  ;(env as any).emitDoc("visibilitychange")
  doc.hidden = true
  ;(env as any).emitDoc("visibilitychange")
  assert.equal(tip.hidden, true, "the tooltip hides when the tab is hidden")
  doc.hidden = false
  focus.emit("pointerenter", { pointerType: "mouse" })
  hideRailTip()
  assert.equal(tip.hidden, true)

  const expanded = fakeDoc({ open: true })
  mountRailMarks(expanded.doc, expanded.win)
  ;(expanded.rows[0] as FakeNode).emit("pointerenter", { pointerType: "mouse" })
  assert.equal(expanded.tip.hidden, true, "the expanded rail shows labels instead of a duplicate tooltip")

  const phone = fakeDoc({ desktop: false })
  mountRailMarks(phone.doc, phone.win)
  ;(phone.rows[0] as FakeNode).emit("pointerenter", { pointerType: "mouse" })
  assert.equal(phone.tip.hidden, true, "the phone drawer shows labels and no tooltip")
})

test("the tooltip flips to the row's left when its right side would leave the viewport", () => {
  const env = fakeDoc()
  const { doc, win, tip, rows } = env
  mountRailMarks(doc, win)
  const focus = rows[0] as FakeNode
  focus.rect = { left: 860, top: 104, right: 907, bottom: 148, width: 47, height: 44 }
  win.innerWidth = 920
  focus.emit("pointerenter", { pointerType: "mouse" })
  assert.equal(tip.hidden, false)
  const left = Number.parseInt(tip.style.left ?? "", 10)
  assert.equal(left, 672, "the flipped tip ends 8px left of the row and stays inside the viewport")
  assert.ok(left + tip.rect.width < focus.rect.left)
})
