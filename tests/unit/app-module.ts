interface FakeClassList {
  contains: (name: string) => boolean
  add: (...names: string[]) => void
  remove: (...names: string[]) => void
  toggle: (name: string, force?: boolean) => boolean
  readonly length: number
}

type Handler = (...args: any[]) => any

export interface FakeElement {
  [key: string]: unknown
  id: string
  tagName: string
  className: string
  textContent: string
  innerHTML: string
  value: string
  title: string
  hidden: boolean
  disabled: boolean
  placeholder: string
  dataset: Record<string, string>
  style: Record<string, string>
  classList: FakeClassList
  children: unknown[]
  attributes: Map<string, string>
  handlers: Map<string, Handler[]>
  setAttribute: (name: string, value: unknown) => void
  getAttribute: (name: string) => string | null
  removeAttribute: (name: string) => void
  hasAttribute: (name: string) => boolean
  addEventListener: (type: string, handler: Handler) => void
  removeEventListener: (type: string, handler: Handler) => void
  querySelector: (selector: string) => FakeElement | null
  querySelectorAll: (selector: string) => FakeElement[]
  appendChild: (child: unknown) => unknown
  append: (...nodes: unknown[]) => void
  replaceChildren: (...nodes: unknown[]) => void
  lastElementChild: FakeElement | null
  parentElement: FakeElement | null
  childElementCount: number
}

function realClassList(element: FakeElement): FakeClassList {
  const read = (): string[] => element.className.split(/\s+/).filter((name) => name !== "")
  const write = (names: string[]): void => {
    element.className = [...new Set(names)].join(" ")
  }
  return {
    contains: (name: string) => read().includes(name),
    add: (...added: string[]) => write([...read(), ...added]),
    remove: (...removed: string[]) => write(read().filter((name) => !removed.includes(name))),
    toggle: (name: string, force?: boolean) => {
      const next = force === undefined ? !read().includes(name) : force === true
      if (next) write([...read(), name])
      else write(read().filter((entry) => entry !== name))
      return next
    },
    get length() {
      return read().length
    },
  }
}

export class FakeNode {}

export function isElement(node: unknown): node is FakeElement {
  return Boolean(node) && typeof node === "object" && typeof (node as FakeElement).className === "string"
}

export function flatText(value: unknown): string {
  if (!isElement(value)) return ""
  const parts = [typeof value.textContent === "string" ? value.textContent : ""]
  for (const child of Array.isArray(value.children) ? value.children : []) parts.push(flatText(child))
  return parts.filter((part) => part !== "").join(" ").trim()
}

function matchesSimple(node: FakeElement, selector: string): boolean {
  const pieces = selector.split(".")
  const tag = pieces[0]
  if (tag !== "" && node.tagName.toLowerCase() !== tag.toLowerCase()) return false
  const names = node.className.split(/\s+/)
  for (const name of pieces.slice(1)) if (!names.includes(name)) return false
  return true
}

function closestOf(node: FakeElement, selector: string): FakeElement | null {
  let current: FakeElement | null = node
  while (current !== null) {
    if (matchesSelector(current, selector)) return current
    current = current.parentElement
  }
  return null
}

function matchesSelector(node: FakeElement, selector: string): boolean {
  return selector
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "")
    .some((part) => matchesSimple(node, part))
}

function matchClass(node: FakeElement, selector: string): boolean {
  if (!selector.startsWith(".")) return false
  return node.className.split(/\s+/).includes(selector.slice(1))
}

function findClass(node: FakeElement, selector: string): FakeElement | null {
  for (const child of node.children) {
    if (!isElement(child)) continue
    if (matchClass(child, selector)) return child
    const deeper = findClass(child, selector)
    if (deeper) return deeper
  }
  return null
}

export function fakeElement(id: string, tagName = "div"): FakeElement {
  const element: FakeElement = Object.assign(Object.create(FakeNode.prototype), {
    id,
    tagName: tagName.toUpperCase(),
    className: "",
    textContent: "",
    innerHTML: "",
    value: "",
    title: "",
    hidden: false,
    disabled: false,
    placeholder: "",
    scrollHeight: 0,
    scrollTop: 0,
    clientHeight: 0,
    scrollWidth: 0,
    clientWidth: 0,
    offsetHeight: 0,
    dataset: {},
    style: {},
    children: [],
    attributes: new Map(),
    handlers: new Map(),
    classList: undefined as unknown as FakeClassList,
    setAttribute: (name: string, value: unknown) => {
      element.attributes.set(name, String(value))
    },
    getAttribute: (name: string) => element.attributes.get(name) ?? null,
    removeAttribute: (name: string) => {
      element.attributes.delete(name)
    },
    hasAttribute: (name: string) => element.attributes.has(name),
    addEventListener: (type: string, handler: Handler) => {
      const list = element.handlers.get(type) ?? []
      list.push(handler)
      element.handlers.set(type, list)
    },
    removeEventListener: (type: string, handler: Handler) => {
      const list = element.handlers.get(type) ?? []
      element.handlers.set(
        type,
        list.filter((entry) => entry !== handler),
      )
    },
    dispatchEvent: () => true,
    appendChild: (child: unknown) => {
      element.children.push(child)
      if (isElement(child)) child.parentElement = element
      return child
    },
    append: (...nodes: unknown[]) => {
      for (const node of nodes) {
        if (Array.isArray(node)) {
          for (const entry of node) element.append(entry)
          continue
        }
        if (node === null || node === undefined) continue
        element.children.push(node)
        if (isElement(node)) node.parentElement = element
      }
    },
    remove: () => {
      const parent: FakeElement | null = element.parentElement
      if (!parent) return
      parent.children = parent.children.filter((child) => child !== element)
      element.parentElement = null
    },
    insertBefore: (node: unknown, reference: unknown) => {
      const at = reference === null || reference === undefined ? -1 : element.children.indexOf(reference)
      if (at < 0) element.children.push(node)
      else element.children.splice(at, 0, node)
      if (isElement(node)) node.parentElement = element
      return node
    },
    replaceChildren: (...nodes: unknown[]) => {
      element.children = [...nodes]
      for (const node of nodes) if (isElement(node)) node.parentElement = element
    },
    querySelector: (selector: string) => findClass(element, selector),
    querySelectorAll: (selector: string) => {
      const found: FakeElement[] = []
      for (const entry of element.children) {
        if (!isElement(entry)) continue
        const child: FakeElement = entry
        if (matchClass(child, selector)) found.push(child)
        found.push(...(child.querySelectorAll(selector) as FakeElement[]))
      }
      return found
    },
    focus: () => undefined,
    blur: () => undefined,
    click: () => undefined,
    close: () => undefined,
    showModal: () => undefined,
    setSelectionRange: () => undefined,
    scrollIntoView: () => undefined,
    getBoundingClientRect: () => ({ top: 0, bottom: 0, height: 0, width: 0, left: 0, right: 0 }),
    cloneNode: () => fakeElement(id, tagName),
    matches: (selector: string) => matchesSelector(element, selector),
    contains: () => false,
    closest: (selector: string) => closestOf(element, selector),
    firstElementChild: null,
    lastElementChild: null,
    childElementCount: 0,
    nextElementSibling: null,
    parentElement: null,
  }) as FakeElement
  element.classList = realClassList(element)
  Object.defineProperty(element, "childElementCount", {
    get: () => element.children.filter(isElement).length,
  })
  Object.defineProperty(element, "lastElementChild", {
    get: () => {
      const elements = element.children.filter((child) => child && typeof child === "object")
      return (elements[elements.length - 1] as FakeElement | undefined) ?? null
    },
  })
  return element
}

function stubEventTarget(): Record<string, unknown> {
  return {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => true,
  }
}

const registry = new Map<string, FakeElement>()
const byId = (id: string): FakeElement => {
  const found = registry.get(id)
  if (found) return found
  const created = fakeElement(id)
  registry.set(id, created)
  return created
}

export function element(id: string): FakeElement | undefined {
  return registry.get(id)
}

export function ensureElement(id: string, tagName = "div"): FakeElement {
  const found = registry.get(id)
  if (found) return found
  const created = fakeElement(id, tagName)
  registry.set(id, created)
  return created
}

export const storage = {
  reads: [] as string[],
  writes: [] as { kind: "set" | "remove" | "clear"; key: string; value?: string }[],
  fail: false,
  reset: () => {
    storage.reads.length = 0
    storage.writes.length = 0
    storage.fail = false
  },
}

const stored = new Map<string, string>()

const memoryStorage = {
  getItem: (key: string) => {
    storage.reads.push(key)
    if (storage.fail) throw new Error("storage blocked")
    return stored.get(key) ?? null
  },
  setItem: (key: string, value: string) => {
    storage.writes.push({ kind: "set", key, value: String(value) })
    if (storage.fail) throw new Error("storage blocked")
    stored.set(key, String(value))
  },
  removeItem: (key: string) => {
    storage.writes.push({ kind: "remove", key })
    if (storage.fail) throw new Error("storage blocked")
    stored.delete(key)
  },
  clear: () => {
    storage.writes.push({ kind: "clear", key: "" })
    if (storage.fail) throw new Error("storage blocked")
    stored.clear()
  },
}

export type TimerKind = "timeout" | "interval" | "raf"

export interface FakeTimer {
  id: number
  kind: TimerKind
  ms: number
  due: number
  fn: Handler
}

let clock = 0

let nextTimerId = 1

const armed: FakeTimer[] = []

class FakeTimeoutHandle {
  id: number
  constructor(id: number) {
    this.id = id
  }
  unref(): this {
    return this
  }
  ref(): this {
    return this
  }
  hasRef(): boolean {
    return false
  }
  refresh(): this {
    return this
  }
  valueOf(): number {
    return this.id
  }
  [Symbol.toPrimitive](): number {
    return this.id
  }
}

function arm(kind: TimerKind, fn: Handler, ms: number): FakeTimeoutHandle {
  const delay = kind === "raf" ? 16 : Number.isFinite(ms) ? Math.max(0, Number(ms)) : 0
  const timer: FakeTimer = { id: nextTimerId, kind, ms: delay, due: clock + delay, fn }
  nextTimerId += 1
  armed.push(timer)
  return new FakeTimeoutHandle(timer.id)
}

function disarm(id: unknown): void {
  const index = armed.findIndex((timer) => timer.id === Number(id))
  if (index >= 0) armed.splice(index, 1)
}

export function pendingTimers(): readonly FakeTimer[] {
  return armed.map((timer) => ({ ...timer }))
}

function runDue(until: number): void {
  for (let guard = 0; guard < 10_000; guard += 1) {
    const ready = armed
      .filter((timer) => timer.due <= until)
      .sort((left, right) => (left.due === right.due ? left.id - right.id : left.due - right.due))[0]
    if (!ready) return
    if (ready.kind !== "interval") armed.splice(armed.indexOf(ready), 1)
    else ready.due = until + ready.ms
    clock = Math.max(clock, ready.due)
    ready.fn()
  }
  throw new Error("the fake clock ran 10000 timers without settling")
}

export function flushTimers(ms?: number): void {
  const limit = ms === undefined ? Number.POSITIVE_INFINITY : Number(ms)
  const ready = armed
    .filter((timer) => timer.ms <= limit)
    .sort((left, right) => left.id - right.id)
  for (const timer of ready) {
    disarm(timer.id)
    if (timer.kind === "interval") armed.push({ ...timer, due: clock + timer.ms })
    timer.fn()
  }
}

export function tick(ms: number): void {
  const target = clock + Math.max(0, Number(ms) || 0)
  runDue(target)
  clock = target
}

export function resetTimers(): void {
  armed.length = 0
  clock = 0
  nextTimerId = 1
}

export interface DomWrite {
  id: string
  property: string
  value: unknown
}

const trail: DomWrite[] = []

const watched = new Map<string, Map<string, unknown>>()

export function watchWrites(id: string, properties: string[]): void {
  const target = byId(id)
  let store = watched.get(id)
  if (!store) {
    store = new Map<string, unknown>()
    watched.set(id, store)
  }
  for (const property of properties) {
    if (store.has(property)) continue
    const record = store
    record.set(property, (target as unknown as Record<string, unknown>)[property])
    Object.defineProperty(target, property, {
      configurable: true,
      enumerable: true,
      get: () => record.get(property),
      set: (value: unknown) => {
        record.set(property, value)
        trail.push({ id, property, value })
      },
    })
  }
}

export function watchLog(): readonly DomWrite[] {
  return trail.map((entry) => ({ ...entry }))
}

export function resetWrites(): void {
  trail.length = 0
}

export interface FetchCall {
  path: string
  init: Record<string, unknown>
}

export const requests: FetchCall[] = []

let responder: (call: FetchCall) => unknown = () => new Promise(() => undefined)

export function respondWith(handler: ((call: FetchCall) => unknown) | null): void {
  responder = handler ?? (() => new Promise(() => undefined))
}

export function resetRequests(): void {
  requests.length = 0
}

export function reply(payload: unknown, status = 200): Record<string, unknown> {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (payload === undefined ? "" : JSON.stringify(payload)),
    json: async () => payload,
  }
}

export interface FakeMediaQueryList extends FakeElement {
  query: string
  matches: boolean
  fire: (matches: boolean) => void
}

export const mediaQueries: FakeMediaQueryList[] = []

export function mediaQuery(query: string): FakeMediaQueryList | undefined {
  return mediaQueries.find((entry) => entry.query === query)
}

function createMediaQueryList(query: string): FakeMediaQueryList {
  const list = fakeElement(query, "media") as unknown as FakeMediaQueryList
  list.query = query
  list.matches = false
  list.fire = (matches: boolean) => {
    list.matches = matches
    for (const handler of [...(list.handlers.get("change") ?? [])]) handler({ matches })
  }
  mediaQueries.push(list)
  return list
}

export const documentHandlers = new Map<string, Handler[]>()

export function documentHandlersOf(type: string): Handler[] {
  return [...(documentHandlers.get(type) ?? [])]
}

function fakeCreatedElement(tag: string): FakeElement {
  const node = fakeElement(tag, tag)
  if (String(tag).toLowerCase() !== "link") return node
  const listen = node.addEventListener
  node.addEventListener = (type: string, handler: Handler) => {
    listen(type, handler)
    if (type !== "load") return
    const onload = node.onload as Handler | undefined
    if (typeof onload === "function") onload({ target: node, type: "load" })
    else handler({ target: node, type: "load" })
  }
  return node
}

function installFakeDom(): void {
  const documentElement = byId("html")
  const fakeDocument = {
    ...stubEventTarget(),
    documentElement,
    getElementById: (id: string) => byId(id),
    createElement: (tag: string) => fakeCreatedElement(tag),
    createTextNode: (text: string) => ({ ...fakeElement("text", "text"), textContent: text }),
    createDocumentFragment: () => fakeElement("fragment"),
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementsByClassName: () => [],
    body: byId("body"),
    head: byId("head"),
    activeElement: null,
    visibilityState: "visible",
    readyState: "complete",
    cookie: "",
    open: () => undefined,
    close: () => undefined,
    execCommand: () => true,
    addEventListener: (type: string, handler: Handler) => {
      const list = documentHandlers.get(type) ?? []
      list.push(handler)
      documentHandlers.set(type, list)
    },
    removeEventListener: (type: string, handler: Handler) => {
      documentHandlers.set(type, (documentHandlers.get(type) ?? []).filter((entry) => entry !== handler))
    },
  }
  const fakeWindow = {
    ...stubEventTarget(),
    matchMedia: (query: string) => {
      const found = mediaQuery(query)
      if (found) return found
      return createMediaQueryList(query)
    },
    setTimeout: (fn: Handler, ms?: number) => arm("timeout", fn, Number(ms)),
    clearTimeout: (id: unknown) => disarm(id),
    setInterval: (fn: Handler, ms?: number) => arm("interval", fn, Number(ms)),
    clearInterval: (id: unknown) => disarm(id),
    requestAnimationFrame: (fn: Handler) => arm("raf", fn, 0),
    cancelAnimationFrame: (id: unknown) => disarm(id),
    queueMicrotask: (fn: Handler) => {
      fn()
    },
    localStorage: memoryStorage,
    sessionStorage: memoryStorage,
    location: {
      href: "http://127.0.0.1/",
      origin: "http://127.0.0.1",
      protocol: "http:",
      pathname: "/",
      search: "",
      hash: "",
      reload: () => undefined,
      assign: () => undefined,
    },
    history: { pushState: () => undefined, replaceState: () => undefined, scrollRestoration: "auto" },
    navigator: { userAgent: "node", clipboard: { writeText: async () => undefined } },
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    scrollY: 0,
    scrollTo: () => undefined,
    innerHeight: 900,
    innerWidth: 1280,
    devicePixelRatio: 1,
    fetch: (path: string, init: Record<string, unknown>) => {
      const call: FetchCall = { path: String(path), init: init ?? {} }
      requests.push(call)
      return responder(call)
    },
  }
  const scope = globalThis as unknown as Record<string, unknown>
  scope.document = fakeDocument
  scope.window = fakeWindow
  scope.history = fakeWindow.history
  scope.location = fakeWindow.location
  scope.localStorage = fakeWindow.localStorage
  scope.sessionStorage = fakeWindow.sessionStorage
  scope.matchMedia = fakeWindow.matchMedia
  scope.getComputedStyle = fakeWindow.getComputedStyle
  scope.requestAnimationFrame = fakeWindow.requestAnimationFrame
  scope.cancelAnimationFrame = fakeWindow.cancelAnimationFrame
  scope.queueMicrotask = fakeWindow.queueMicrotask
  scope.addEventListener = () => undefined
  scope.removeEventListener = () => undefined
  scope.scrollTo = () => undefined
  scope.fetch = fakeWindow.fetch
  Object.defineProperty(scope, "navigator", {
    value: fakeWindow.navigator,
    configurable: true,
    writable: true,
  })
  Object.assign(scope, fakeWindow)
}

let pending: Promise<Record<string, any>> | null = null

export async function loadApp(): Promise<Record<string, any>> {
  if (pending) return pending
  installFakeDom()
  ;(globalThis as unknown as Record<string, unknown>).Element = FakeNode
  const target = new URL("../../src/web/public/app.js", import.meta.url).href
  pending = import(target).then(async (module: { __testOnly?: Record<string, any>; __testOnlyReady?: PromiseLike<unknown> }) => {
    if (module.__testOnlyReady !== undefined) await module.__testOnlyReady
    const exported = module.__testOnly
    if (!exported) throw new Error("src/web/public/app.js must publish __testOnly for the unit suite")
    return exported
  })
  return pending
}
