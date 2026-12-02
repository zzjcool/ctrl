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
  appendChild: (child: unknown) => unknown
  append: (...nodes: unknown[]) => void
  replaceChildren: (...nodes: unknown[]) => void
  lastElementChild: FakeElement | null
}

function realClassList(element: FakeElement): FakeClassList {
  const names = new Set<string>()
  const read = (): string[] => [...names]
  return {
    contains: (name: string) => names.has(name),
    add: (...added: string[]) => {
      for (const name of added) names.add(name)
      element.className = read().join(" ")
    },
    remove: (...removed: string[]) => {
      for (const name of removed) names.delete(name)
      element.className = read().join(" ")
    },
    toggle: (name: string, force?: boolean) => {
      const next = force === undefined ? !names.has(name) : force
      if (next) names.add(name)
      else names.delete(name)
      element.className = read().join(" ")
      return next
    },
    get length() {
      return names.size
    },
  }
}

export function fakeElement(id: string, tagName = "div"): FakeElement {
  const element: FakeElement = {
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
      }
    },
    remove: () => undefined,
    insertBefore: () => undefined,
    replaceChildren: (...nodes: unknown[]) => {
      element.children = [...nodes]
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    focus: () => undefined,
    blur: () => undefined,
    click: () => undefined,
    close: () => undefined,
    showModal: () => undefined,
    setSelectionRange: () => undefined,
    scrollIntoView: () => undefined,
    getBoundingClientRect: () => ({ top: 0, bottom: 0, height: 0, width: 0, left: 0, right: 0 }),
    cloneNode: () => fakeElement(id, tagName),
    matches: () => false,
    contains: () => false,
    closest: () => null,
    firstElementChild: null,
    lastElementChild: null,
    nextElementSibling: null,
    parentElement: null,
  }
  element.classList = realClassList(element)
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

function installFakeDom(): void {
  const documentElement = byId("html")
  const fakeDocument = {
    ...stubEventTarget(),
    documentElement,
    getElementById: (id: string) => byId(id),
    createElement: (tag: string) => fakeElement(tag, tag),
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
      const list = documentHandlers.get(type) ?? []
      documentHandlers.set(
        type,
        list.filter((entry) => entry !== handler),
      )
    },
  }
  const fakeWindow = {
    ...stubEventTarget(),
    matchMedia: (query: string) => {
      const found = mediaQuery(query)
      if (found) return found
      return createMediaQueryList(query)
    },
    setTimeout: () => 0,
    clearTimeout: () => undefined,
    setInterval: () => 0,
    clearInterval: () => undefined,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => undefined,
    queueMicrotask: () => undefined,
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
    fetch: () => new Promise(() => undefined),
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
  const target = new URL("../../src/web/public/app.js", import.meta.url).href
  pending = import(target).then((module: { __testOnly?: Record<string, any> }) => {
    const exported = module.__testOnly
    if (!exported) throw new Error("src/web/public/app.js must publish __testOnly for the unit suite")
    return exported
  })
  return pending
}
