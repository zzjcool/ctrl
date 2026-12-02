interface FakeElement {
  [key: string]: unknown
  id: string
  textContent: string
  value: string
  title: string
  hidden: boolean
  disabled: boolean
  placeholder: string
  dataset: Record<string, string>
  style: Record<string, string>
  classList: Record<string, unknown>
}

function fakeElement(id: string): FakeElement {
  const element: FakeElement = {
    id,
    textContent: "",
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
    classList: {
      contains: () => false,
      add: () => undefined,
      remove: () => undefined,
      toggle: () => false,
    },
    setAttribute: () => undefined,
    getAttribute: () => null,
    removeAttribute: () => undefined,
    hasAttribute: () => false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => true,
    appendChild: () => undefined,
    append: () => undefined,
    remove: () => undefined,
    insertBefore: () => undefined,
    replaceChildren: () => undefined,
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
    cloneNode: () => fakeElement(id),
    matches: () => false,
    contains: () => false,
    closest: () => null,
    firstElementChild: null,
    lastElementChild: null,
    nextElementSibling: null,
    parentElement: null,
  }
  return element
}

function stubEventTarget(): Record<string, unknown> {
  return {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => true,
  }
}

function installFakeDom(): void {
  const registry = new Map<string, FakeElement>()
  const byId = (id: string): FakeElement => {
    const found = registry.get(id)
    if (found) return found
    const created = fakeElement(id)
    registry.set(id, created)
    return created
  }
  const fakeDocument = {
    ...stubEventTarget(),
    getElementById: (id: string) => byId(id),
    createElement: (tag: string) => fakeElement(tag),
    createTextNode: (text: string) => ({ ...fakeElement("text"), textContent: text }),
    createDocumentFragment: () => fakeElement("fragment"),
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementsByClassName: () => [],
    body: fakeElement("body"),
    documentElement: fakeElement("html"),
    head: fakeElement("head"),
    activeElement: null,
    visibilityState: "visible",
    readyState: "complete",
    cookie: "",
    open: () => undefined,
    close: () => undefined,
    execCommand: () => true,
  }
  const fakeWindow = {
    ...stubEventTarget(),
    matchMedia: () => ({ ...stubEventTarget(), matches: false, media: "" }),
    setTimeout: () => 0,
    clearTimeout: () => undefined,
    setInterval: () => 0,
    clearInterval: () => undefined,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => undefined,
    queueMicrotask: () => undefined,
    localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
    sessionStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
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
