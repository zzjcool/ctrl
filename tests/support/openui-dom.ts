export class FakeText {
  readonly nodeType = 3
  readonly tagName = "#text"
  parentNode: FakeElement | null = null
  data: string

  constructor(data: string) {
    this.data = data
  }

  get textContent(): string {
    return this.data
  }

  set textContent(value: string) {
    this.data = String(value)
  }

  remove(): void {
    if (!this.parentNode) return
    this.parentNode.removeChild(this)
  }
}

export class FakeEvent {
  readonly type: string
  target: unknown = null
  defaultPrevented = false

  constructor(type: string) {
    this.type = type
  }

  preventDefault(): void {
    this.defaultPrevented = true
  }
}

type FakeChild = FakeElement | FakeText
type Listener = (event: FakeEvent) => void

function matchesSimple(node: FakeElement, selector: string): boolean {
  const parts = selector.trim().split(/\s+/)
  if (parts.length === 0) return false
  const last = parts[parts.length - 1] ?? ""
  if (matchesCompound(node, last)) {
    if (parts.length === 1) return true
    const prefix = parts.slice(0, -1).join(" ")
    let parent = node.parentElement
    while (parent) {
      if (matchesSelector(parent, prefix)) return true
      parent = parent.parentElement
    }
  }
  return false
}

function matchesSelector(node: FakeElement, selector: string): boolean {
  return selector
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "")
    .some((part) => matchesSimple(node, part))
}

function matchesCompound(node: FakeElement, compound: string): boolean {
  const tokens = compound.match(/(?:#[\w-]+|\.[\w-]+|\[[^\]]+\]|^[a-zA-Z][\w-]*)/g) ?? []
  if (tokens.length === 0) return false
  for (const token of tokens) {
    if (token.startsWith("#")) {
      if (node.getAttribute("id") !== token.slice(1)) return false
      continue
    }
    if (token.startsWith(".")) {
      if (!node.className.split(/\s+/).includes(token.slice(1))) return false
      continue
    }
    if (token.startsWith("[")) {
      const inner = token.slice(1, -1)
      const eq = inner.indexOf("=")
      if (eq < 0) {
        if (!node.hasAttribute(inner.trim())) return false
        continue
      }
      const name = inner.slice(0, eq).trim()
      const raw = inner.slice(eq + 1).trim()
      const wanted = raw.replace(/^["']|["']$/g, "")
      if (node.getAttribute(name) !== wanted) return false
      continue
    }
    if (node.tagName.toLowerCase() !== token.toLowerCase()) return false
  }
  return true
}

export class FakeElement {
  readonly nodeType = 1
  readonly tagName: string
  readonly namespaceURI: string | null
  ownerDocument: FakeDocument | null = null
  parentNode: FakeElement | null = null
  readonly children: FakeChild[] = []
  readonly attributes = new Map<string, string>()
  readonly listeners = new Map<string, Listener[]>()
  hidden = false
  disabled = false
  value = ""
  checked = false

  constructor(tag: string, namespaceURI: string | null = null) {
    this.tagName = tag.toUpperCase()
    this.namespaceURI = namespaceURI
  }

  get parentElement(): FakeElement | null {
    return this.parentNode
  }

  get childNodes(): FakeChild[] {
    return this.children
  }

  get firstChild(): FakeChild | null {
    return this.children[0] ?? null
  }

  get firstElementChild(): FakeElement | null {
    return this.children.find((child): child is FakeElement => child.nodeType === 1) ?? null
  }

  get className(): string {
    return this.attributes.get("class") ?? ""
  }

  set className(value: string) {
    this.setAttribute("class", String(value))
  }

  get id(): string {
    return this.attributes.get("id") ?? ""
  }

  set id(value: string) {
    this.setAttribute("id", String(value))
  }

  get textContent(): string {
    return this.children.map((child) => child.textContent).join("")
  }

  set textContent(value: string) {
    for (const child of this.children) child.parentNode = null
    this.children.length = 0
    const text = String(value)
    if (text !== "") this.appendChild(new FakeText(text))
  }

  setAttribute(name: string, value: unknown): void {
    this.attributes.set(name, String(value))
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name)
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name)
  }

  appendChild<T extends FakeChild>(node: T): T {
    if (node.parentNode) node.parentNode.removeChild(node)
    node.parentNode = this
    if (node.nodeType === 1) (node as FakeElement).ownerDocument = this.ownerDocument
    this.children.push(node)
    return node
  }

  removeChild<T extends FakeChild>(node: T): T {
    const at = this.children.indexOf(node)
    if (at >= 0) this.children.splice(at, 1)
    node.parentNode = null
    return node
  }

  insertBefore<T extends FakeChild>(node: T, reference: FakeChild | null): T {
    if (node.parentNode) node.parentNode.removeChild(node)
    node.parentNode = this
    if (node.nodeType === 1) (node as FakeElement).ownerDocument = this.ownerDocument
    if (reference === null) {
      this.children.push(node)
      return node
    }
    const at = this.children.indexOf(reference)
    if (at < 0) this.children.push(node)
    else this.children.splice(at, 0, node)
    return node
  }

  replaceChildren(...nodes: FakeChild[]): void {
    for (const child of this.children) child.parentNode = null
    this.children.length = 0
    for (const node of nodes) {
      if (node === null || node === undefined) continue
      this.appendChild(node)
    }
  }

  remove(): void {
    if (this.parentNode) this.parentNode.removeChild(this)
  }

  addEventListener(type: string, listener: Listener): void {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
  }

  removeEventListener(type: string, listener: Listener): void {
    const list = this.listeners.get(type) ?? []
    this.listeners.set(
      type,
      list.filter((entry) => entry !== listener),
    )
  }

  dispatchEvent(event: FakeEvent): boolean {
    event.target = this
    for (const listener of this.listeners.get(event.type) ?? []) listener(event)
    return !event.defaultPrevented
  }

  click(): void {
    this.dispatchEvent(new FakeEvent("click"))
  }

  matches(selector: string): boolean {
    return matchesSelector(this, selector)
  }

  closest(selector: string): FakeElement | null {
    let current: FakeElement | null = this
    while (current) {
      if (current.matches(selector)) return current
      current = current.parentElement
    }
    return null
  }

  querySelectorAll(selector: string): FakeElement[] {
    const found: FakeElement[] = []
    const walk = (node: FakeElement): void => {
      for (const child of node.children) {
        if (child.nodeType !== 1) continue
        const element = child as FakeElement
        if (element.matches(selector)) found.push(element)
        walk(element)
      }
    }
    walk(this)
    return found
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

export class FakeDocument {
  readonly defaultView: FakeWindow
  body: FakeElement

  constructor() {
    this.defaultView = new FakeWindow(this)
    this.body = new FakeElement("body")
    this.body.ownerDocument = this
  }

  createElement(tag: string): FakeElement {
    const node = new FakeElement(tag)
    node.ownerDocument = this
    return node
  }

  createElementNS(namespaceURI: string, tag: string): FakeElement {
    const node = new FakeElement(tag, namespaceURI)
    node.ownerDocument = this
    return node
  }

  createTextNode(text: string): FakeText {
    return new FakeText(String(text))
  }
}

export class FakeWindow {
  readonly doc: FakeDocument
  readonly location = { hash: "" }
  readonly openCalls: Array<{ url: string; target: string; features: string }> = []

  constructor(doc: FakeDocument) {
    this.doc = doc
  }

  open(url: string, target: string, features: string): object {
    this.openCalls.push({ url, target, features })
    return {}
  }

  setTimeout(run: () => void, ms: number): number {
    return setTimeout(run, ms) as unknown as number
  }

  clearTimeout(id: number): void {
    clearTimeout(id)
  }
}

export function makeDocument(): { doc: FakeDocument; view: FakeWindow } {
  const doc = new FakeDocument()
  return { doc, view: doc.defaultView }
}

export function openuiHost(source: string, options: { streaming?: boolean; doc?: FakeDocument } = {}): {
  host: FakeElement
  doc: FakeDocument
  view: FakeWindow
} {
  const doc = options.doc ?? makeDocument().doc
  const host = doc.createElement("div")
  host.setAttribute("class", "fence fence-openui")
  host.setAttribute("data-openui-state", "pending")
  host.setAttribute("data-openui-streaming", options.streaming === true ? "1" : "0")
  host.setAttribute("data-openui-src", source)
  doc.body.appendChild(host)
  return { host, doc, view: doc.defaultView }
}

export function fireEvent(node: FakeElement, type: string): FakeEvent {
  const event = new FakeEvent(type)
  node.dispatchEvent(event)
  return event
}
