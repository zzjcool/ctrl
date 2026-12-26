import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { renderMarkdown } from "../../src/web/public/markdown.js"
import { appSources } from "./app-source.ts"
import { installSnippetT } from "./i18n-snippet.ts"
installSnippetT()

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const appJs = appSources()
const mermaidJs = readFileSync(path.join(repoRoot, "src/web/public/mermaid.js"), "utf8")
const stylesCss = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")
const timeoutDecl = appJs.match(/const MERMAID_TIMEOUT_MS = \d+/)?.[0] ?? ""
const timeoutMs = Number(timeoutDecl.match(/\d+/)?.[0] ?? 0)

const MERMAID_PATH = "/vendor/mermaid/";
const MERMAID_URL = `${MERMAID_PATH}mermaid.esm.min.mjs`

const voidTags = new Set(["br", "hr", "img", "input", "link", "meta", "source", "wbr"])

class FakeText {
  readonly nodeType = 3
  parent: FakeEl | null = null
  data: string

  constructor(data: string) {
    this.data = data
  }

  get textContent(): string {
    return this.data
  }

  set textContent(value: string) {
    this.data = value
  }

  remove(): void {
    if (this.parent) this.parent.drop(this)
    this.parent = null
  }
}

class FakeEl {
  readonly nodeType = 1
  readonly tagName: string
  className = ""
  parent: FakeEl | null = null
  readonly attributes = new Map<string, string>()
  readonly children: Array<FakeEl | FakeText> = []

  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
  }

  get isConnected(): boolean {
    return this.parent !== null || this.tagName === "DIV"
  }

  get classList(): string[] {
    return this.className.split(/\s+/).filter((part) => part.length > 0)
  }

  get firstChild(): FakeEl | FakeText | null {
    return this.children[0] ?? null
  }

  get firstElementChild(): FakeEl | null {
    for (const child of this.children) if (child.nodeType === 1) return child as FakeEl
    return null
  }

  get dataset(): { mermaidSrc?: string } {
    return { mermaidSrc: this.getAttribute("data-mermaid-src") ?? undefined }
  }

  get textContent(): string {
    return this.children.map((child) => child.textContent).join("")
  }

  set textContent(value: string) {
    this.children.length = 0
    this.attach(new FakeText(value))
  }

  set innerHTML(html: string) {
    this.children.length = 0
    for (const node of parseMarkup(html)) this.attach(node)
  }

  attach(node: FakeEl | FakeText): void {
    node.parent = this
    this.children.push(node)
  }

  drop(node: FakeEl | FakeText): void {
    const at = this.children.indexOf(node)
    if (at >= 0) this.children.splice(at, 1)
  }

  appendChild(node: FakeEl | FakeText): FakeEl | FakeText {
    this.attach(node)
    return node
  }

  insertBefore(node: FakeEl | FakeText, reference: FakeEl | FakeText | null): void {
    const at = reference ? this.children.indexOf(reference) : -1
    node.parent = this
    if (at < 0) {
      this.children.push(node)
      return
    }
    this.children.splice(at, 0, node)
  }

  replaceChildren(...nodes: Array<FakeEl | FakeText>): void {
    this.children.length = 0
    for (const node of nodes) this.attach(node)
  }

  remove(): void {
    if (this.parent) this.parent.drop(this)
    this.parent = null
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value))
    if (name === "class") this.className = String(value)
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

  querySelectorAll(selector: string): FakeEl[] {
    const wanted = selector.split(",").map((part) => part.trim()).filter((part) => part.length > 0)
    const found: FakeEl[] = []
    const walk = (node: FakeEl): void => {
      for (const child of node.children) {
        if (child.nodeType !== 1) continue
        const element = child as FakeEl
        if (wanted.some((part) => matches(element, part))) found.push(element)
        walk(element)
      }
    }
    walk(this)
    return found
  }

  querySelector(selector: string): FakeEl | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

function matches(node: FakeEl, selector: string): boolean {
  if (selector.startsWith("[") && selector.endsWith("]")) return node.hasAttribute(selector.slice(1, -1))
  if (selector.startsWith(".")) return node.classList.includes(selector.slice(1))
  return node.tagName.toLowerCase() === selector.toLowerCase()
}

function parseMarkup(html: string): Array<FakeEl | FakeText> {
  const roots: Array<FakeEl | FakeText> = []
  const stack: FakeEl[] = []
  const put = (node: FakeEl | FakeText): void => {
    const top = stack[stack.length - 1]
    if (top) top.attach(node)
    else roots.push(node)
  }
  const tags = /<\/?[A-Za-z][^>]*>/g
  let at = 0
  let match: RegExpExecArray | null = tags.exec(html)
  while (match) {
    if (match.index > at) put(new FakeText(html.slice(at, match.index)))
    const tag = match[0]
    at = match.index + tag.length
    if (tag.startsWith("</")) {
      stack.pop()
    } else {
      const name = /^<([A-Za-z][-A-Za-z0-9]*)/.exec(tag)?.[1] ?? "div"
      const node = new FakeEl(name)
      for (const attribute of tag.matchAll(/([A-Za-z_:][-A-Za-z0-9_:.]*)="([^"]*)"/g)) {
        node.setAttribute(attribute[1] ?? "", attribute[2] ?? "")
      }
      put(node)
      if (!tag.endsWith("/>") && !voidTags.has(name.toLowerCase())) stack.push(node)
    }
    match = tags.exec(html)
  }
  if (at < html.length) put(new FakeText(html.slice(at)))
  return roots
}

let fakeRoot: FakeEl | null = null

const fakeDocument = {
  roots: [] as FakeEl[],
  get documentElement(): FakeEl | null {
    return fakeRoot
  },
  createElement(tag: string): FakeEl {
    return new FakeEl(tag)
  },
  getElementById(): null {
    return null
  },
  querySelectorAll(selector: string): FakeEl[] {
    const found: FakeEl[] = []
    for (const root of fakeDocument.roots) {
      if (matches(root, selector)) found.push(root)
      for (const node of root.querySelectorAll(selector)) found.push(node)
    }
    return found
  },
}

const fakeTimers = {
  setTimeout(handler: () => void, ms: number): unknown {
    return setTimeout(handler, ms)
  },
  clearTimeout(handle: unknown): void {
    clearTimeout(handle as ReturnType<typeof setTimeout>)
  },
}

interface ColorScheme {
  matchMedia: (query: string) => {
    matches: boolean
    media: string
    addEventListener: (type: string, handler: () => void) => void
    removeEventListener: (type: string, handler: () => void) => void
  }
  setLight: (light: boolean) => void
  fire: () => void
  listeners: () => number
}

function fakeColorScheme(light: boolean): ColorScheme {
  const lists = new Map<string, Array<() => void>>()
  const state = { light }
  const handlersFor = (query: string): Array<() => void> => {
    const seen = lists.get(query)
    if (seen) return seen
    const fresh: Array<() => void> = []
    lists.set(query, fresh)
    return fresh
  }
  const all = (): Array<() => void> => [...lists.values()].flat()
  return {
    matchMedia(query: string) {
      const handlers = handlersFor(query)
      return {
        get matches(): boolean {
          return state.light
        },
        media: query,
        addEventListener(_type: string, handler: () => void): void {
          handlers.push(handler)
        },
        removeEventListener(_type: string, handler: () => void): void {
          const at = handlers.indexOf(handler)
          if (at >= 0) handlers.splice(at, 1)
        },
      }
    },
    setLight(next: boolean): void {
      state.light = next
    },
    fire(): void {
      for (const handler of all()) handler()
    },
    listeners(): number {
      return all().length
    },
  }
}

function functionSource(name: string): string {
  const start = appJs.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `app.js is missing function ${name}`)
  const open = appJs.indexOf("{", start)
  let depth = 0
  for (let index = open; index < appJs.length; index += 1) {
    const char = appJs[index]
    if (char === "{") depth += 1
    if (char === "}") depth -= 1
    if (depth === 0) return appJs.slice(start, index + 1)
  }
  assert.fail(`function ${name} never closes`)
}

function sliceBetween(source: string, from: string, until: string): string {
  const start = source.indexOf(from)
  assert.ok(start >= 0, `app.js is missing ${from}`)
  const end = source.indexOf(until, start)
  assert.ok(end > start, `app.js is missing ${until} after ${from}`)
  return source.slice(start, end)
}

const realEl = new Function("document", `${functionSource("el")}\nreturn el`)(fakeDocument) as (
  tag: string,
  className?: string,
  text?: string,
) => FakeEl

const realNoteSkeleton = new Function(
  "el",
  `${functionSource("skeletonLine")}\n${functionSource("noteSkeleton")}\nreturn noteSkeleton`,
)(realEl) as (label: string) => FakeEl

interface Sandbox {
  classifyMermaidError: (error: unknown) => "unavailable" | "invalid"
  mermaidOfflineNote: (error: unknown) => string
  mermaidPaint: (host: FakeEl) => void
  setDownload: (fn: (url: string) => Promise<unknown>) => void
  loadFailed: () => string
  theme: () => string
  setLight: (light: boolean) => void
  fireColorScheme: () => void
  themeListeners: () => number
  setTokens: (next: Record<string, string>) => void
  setTheme: (mode: "auto" | "light" | "dark") => void
  setPalette: (name: string | null) => void
  themeObservers: () => number
  themeFilter: () => string[]
}

function sandbox(options: { timeoutMs?: number; light?: boolean } = {}): Sandbox {
  let block = sliceBetween(mermaidJs, "const MERMAID_CDN", "\nexport {")
  if (options.timeoutMs !== undefined) {
    const marker = timeoutDecl
    assert.ok(block.includes(marker), "app.js must cap the library load with its own deadline")
    block = block.replace(marker, `const MERMAID_TIMEOUT_MS = ${options.timeoutMs}`)
  }
  const colorScheme = fakeColorScheme(options.light === true)
  const root = new FakeEl("html")
  fakeRoot = root
  const tokens: Record<string, string> = {}
  const runs: Array<() => void> = []
  const filters: string[][] = []
  class FakeObserver {
    constructor(run: () => void) {
      runs.push(run)
    }

    observe(_target: unknown, records: { attributeFilter?: string[] } = {}): void {
      filters.push(records.attributeFilter ?? [])
    }
  }
  const fakeWindow = {
    ...fakeTimers,
    matchMedia: colorScheme.matchMedia,
    MutationObserver: FakeObserver,
    getComputedStyle: () => ({ getPropertyValue: (name: string) => tokens[name] ?? "" }),
  }
  const factory = new Function(
    "document",
    "window",
    "el",
    "noteSkeleton",
    `${block}\nreturn { classifyMermaidError, mermaidOfflineNote, mermaidPaint, setDownload: (fn) => { mermaidDownload = fn }, loadFailed: () => mermaidLoadFailed, theme: () => mermaidTheme() }`,
  )
  const made = factory(fakeDocument, fakeWindow, realEl, realNoteSkeleton) as Omit<
    Sandbox,
    "setLight" | "fireColorScheme" | "themeListeners" | "setTokens" | "setTheme" | "setPalette" | "themeObservers" | "themeFilter"
  >
  const settle = (): void => {
    for (const run of runs) run()
  }
  return {
    ...made,
    setLight: colorScheme.setLight,
    fireColorScheme: colorScheme.fire,
    themeListeners: colorScheme.listeners,
    setTokens(next: Record<string, string>): void {
      for (const key of Object.keys(tokens)) delete tokens[key]
      Object.assign(tokens, next)
    },
    setTheme(mode: "auto" | "light" | "dark"): void {
      root.setAttribute("data-theme-mode", mode)
      if (mode === "auto") root.removeAttribute("data-theme")
      else root.setAttribute("data-theme", mode)
      settle()
    },
    setPalette(name: string | null): void {
      if (name === null) root.removeAttribute("data-palette")
      else root.setAttribute("data-palette", name)
      settle()
    },
    themeObservers: () => runs.length,
    themeFilter: () => filters[0] ?? [],
  }
}

function fenceHost(source: string): FakeEl {
  const container = new FakeEl("div")
  container.innerHTML = renderMarkdown("```mermaid\n" + source + "\n```")
  const host = container.querySelector("[data-mermaid-src]")
  assert.ok(host, "a closed mermaid fence must carry data-mermaid-src")
  fakeDocument.roots.push(container)
  return host
}

function stateOf(host: FakeEl): string | null {
  return host.getAttribute("data-mermaid-state")
}

async function waitForSettled(host: FakeEl, why: string): Promise<void> {
  const deadline = Date.now() + 2000
  while (stateOf(host) === "pending" || stateOf(host) === null) {
    if (Date.now() > deadline) assert.fail(`${why}: still ${String(stateOf(host))}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function waitUntil(ready: () => boolean, why: string): Promise<void> {
  const deadline = Date.now() + 2000
  while (!ready()) {
    if (Date.now() > deadline) assert.fail(why)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function library(options: { render: (id: string, source: string) => Promise<{ svg: string }> }): unknown {
  return {
    default: {
      initialize(): void {},
      render: options.render,
    },
  }
}

test("the classifier sends module and network failures to unavailable, and parse failures to invalid", () => {
  const box = sandbox()
  const deadline = new Error(`mermaid library did not arrive within ${timeoutMs} ms`)
  ;(deadline as Error & { code?: string }).code = "mermaid-load-timeout"
  const shape = new Error("the mermaid module arrived without a usable render function")
  ;(shape as Error & { code?: string }).code = "mermaid-module-shape"

  const unavailable: unknown[] = [
    new TypeError(`Failed to fetch dynamically imported module: ${MERMAID_URL}`),
    new TypeError("Importing a module script failed."),
    new TypeError("Failed to fetch"),
    new TypeError("Load failed"),
    new TypeError("error loading dynamically imported module"),
    new Error("net::ERR_INTERNET_DISCONNECTED"),
    new Error("net::ERR_NAME_NOT_RESOLVED"),
    new Error("NetworkError when attempting to fetch resource."),
    new Error("a network error occurred while loading the module"),
    new Error("ChunkLoadError: Loading chunk 412 failed."),
    new Error("The network connection was lost."),
    deadline,
    shape,
  ]
  for (const error of unavailable) {
    assert.equal(box.classifyMermaidError(error), "unavailable", String(error))
  }

  const invalid: unknown[] = [
    new Error("Parse error on line 2:\ngraph TD;\nA-->B\n-----^\nExpecting 'SEMI', got 'EOF'"),
    new Error("Parse error"),
    new Error("Lexical error on line 1. Unrecognized text.\nA-->"),
    new Error("Syntax error in text"),
    new Error("No diagram type detected matching given configuration"),
  ]
  for (const error of invalid) {
    assert.equal(box.classifyMermaidError(error), "invalid", String(error))
  }
  assert.equal(box.classifyMermaidError("Parse error"), "invalid")
  assert.equal(box.classifyMermaidError(undefined), "invalid")
  assert.equal(box.classifyMermaidError(null), "invalid")
  assert.equal(box.classifyMermaidError({}), "invalid")
})

test("a diagram whose own text names fetch or a timeout is still a diagram error", () => {
  const box = sandbox()
  const echo = new Error("Parse error on line 2:\nA-->fetch\ntimeout --> B\n-----^\nExpecting 'SEMI'")
  assert.equal(box.classifyMermaidError(echo), "invalid")
  const echoed = new Error("Parse error on line 1:\nnetwork error --> C\nExpecting 'NEWLINE'")
  assert.equal(box.classifyMermaidError(echoed), "invalid")
})

test("a library that never arrives is marked unavailable, says so and keeps the source", async () => {
  const box = sandbox()
  box.setDownload(async () => {
    throw new TypeError(`Failed to fetch dynamically imported module: ${MERMAID_URL}`)
  })
  const host = fenceHost("graph TD;\nA-->B")
  box.mermaidPaint(host)
  await waitForSettled(host, "the failed load never settled")

  assert.equal(stateOf(host), "unavailable")
  const note = host.querySelector(".fence-note")
  assert.ok(note, "an unavailable diagram must explain itself")
  assert.match(note.textContent, /加载/)
  assert.doesNotMatch(note.textContent, /网络/)
  assert.ok(host.querySelector("pre"), "the source has to stay visible")
  assert.equal(host.hasAttribute("data-mermaid-src"), false)
})

test("a main entry that fails for a plain network reason reads as a load failure, not a diagram failure", async () => {
  const box = sandbox()
  box.setDownload(async () => {
    throw new TypeError("Load failed")
  })
  const host = fenceHost("A-->B")
  box.mermaidPaint(host)
  await waitForSettled(host, "the failed load never settled")
  assert.equal(stateOf(host), "unavailable")
  const note = host.querySelector(".fence-note")
  assert.ok(note)
  assert.match(note.textContent, /渲染库加载失败/)
  assert.doesNotMatch(note.textContent, /语法/)
})

test("a diagram the parser rejects is marked invalid and points at the diagram, not the network", async () => {
  const box = sandbox()
  box.setDownload(async () =>
    library({
      render: async () => {
        throw new Error("Parse error on line 2:\ngraph TD;\nA-->B\n-----^\nExpecting 'SEMI'")
      },
    }),
  )
  const host = fenceHost("graph TD;\nA-->B")
  box.mermaidPaint(host)
  await waitForSettled(host, "the failed parse never settled")

  assert.equal(stateOf(host), "invalid")
  const note = host.querySelector(".fence-note")
  assert.ok(note)
  assert.match(note.textContent, /语法/)
  assert.doesNotMatch(note.textContent, /网络/)
  assert.ok(host.querySelector("pre"))
})

test("a chunk that fails to load is network trouble even though it surfaces inside render", async () => {
  const box = sandbox()
  box.setDownload(async () =>
    library({
      render: async () => {
        throw new TypeError(`Importing a module script failed: ${MERMAID_URL.replace("mermaid.esm.min.mjs", "chunks/x.mjs")}`)
      },
    }),
  )
  const host = fenceHost("A-->B")
  box.mermaidPaint(host)
  await waitForSettled(host, "the failed chunk never settled")
  assert.equal(stateOf(host), "unavailable")
  const note = host.querySelector(".fence-note")
  assert.ok(note)
  assert.match(note.textContent, /加载/)
  assert.doesNotMatch(note.textContent, /语法/)
})

test("a diagram that draws is marked done and shows the svg instead of the code", async () => {
  const box = sandbox()
  box.setDownload(async () =>
    library({ render: async () => ({ svg: '<svg viewBox="0 0 10 10"><text>A</text></svg>' }) }),
  )
  const host = fenceHost("A-->B")
  box.mermaidPaint(host)
  await waitForSettled(host, "the draw never settled")

  assert.equal(stateOf(host), "done")
  const drawn = host.querySelector("svg")
  assert.ok(drawn, "a finished diagram shows an svg")
  assert.equal(drawn.tagName, "SVG")
  assert.equal(host.querySelector(".fence-note"), null)
  assert.equal(host.querySelector("pre"), null)
})

test("an empty drawing is reported as a diagram problem rather than a finished diagram", async () => {
  const box = sandbox()
  box.setDownload(async () => library({ render: async () => ({ svg: "   " }) }))
  const host = fenceHost("A-->B")
  box.mermaidPaint(host)
  await waitForSettled(host, "the empty draw never settled")
  assert.equal(stateOf(host), "invalid")
  assert.ok(host.querySelector("pre"))
})

test("every failure state keeps the original pre and code on screen", async () => {
  const failures: Array<[string, (url: string) => Promise<unknown>, string]> = [
    [
      "the entry never loads",
      async () => {
        throw new TypeError("Failed to fetch dynamically imported module: " + MERMAID_URL)
      },
      "unavailable",
    ],
    [
      "a chunk never loads",
      async () =>
        library({
          render: async () => {
            throw new TypeError("Importing a module script failed.")
          },
        }),
      "unavailable",
    ],
    [
      "the diagram does not parse",
      async () =>
        library({
          render: async () => {
            throw new Error("Parse error on line 1: A-->")
          },
        }),
      "invalid",
    ],
  ]
  for (const [why, download, expected] of failures) {
    const box = sandbox()
    box.setDownload(download)
    const host = fenceHost("graph TD;\nA-->B")
    box.mermaidPaint(host)
    await waitForSettled(host, why)
    assert.equal(stateOf(host), expected, why)
    const pre = host.querySelector("pre")
    assert.ok(pre, `${why}: the pre has to survive`)
    const code = host.querySelector("code")
    assert.ok(code, `${why}: the code has to survive`)
    assert.match(code.textContent, /graph TD;/, why)
    assert.match(code.textContent, /A--&gt;B/, why)
    assert.ok(host.querySelector(".fence-note"), `${why}: the state has to be explained`)
  }
})

test("a page that already failed to load the library never asks the cdn twice", async () => {
  const box = sandbox()
  let calls = 0
  box.setDownload(async () => {
    calls += 1
    throw new TypeError("Load failed")
  })
  const first = fenceHost("A-->B")
  box.mermaidPaint(first)
  await waitForSettled(first, "the first load never settled")
  assert.equal(calls, 1)
  assert.equal(stateOf(first), "unavailable")
  assert.ok(box.loadFailed().length > 0, "the module level flag has to remember the failure")

  const second = fenceHost("C-->D")
  box.mermaidPaint(second)
  await waitForSettled(second, "the second block never settled")
  assert.equal(calls, 1, "556 chunks must never turn into a request storm")
  assert.equal(stateOf(second), "unavailable")
  assert.ok(second.querySelector("pre"))

  box.mermaidPaint(second)
  assert.equal(calls, 1)
})

test("the timeout is a load failure, and the block says it timed out", async () => {
  const box = sandbox({ timeoutMs: 25 })
  box.setDownload(() => new Promise(() => {}))
  const host = fenceHost("A-->B")
  box.mermaidPaint(host)
  await waitForSettled(host, "the timeout never fired")
  assert.equal(stateOf(host), "unavailable")
  const note = host.querySelector(".fence-note")
  assert.ok(note)
  assert.match(note.textContent, /超时/)
  assert.doesNotMatch(note.textContent, /网络/)
  assert.ok(host.querySelector("pre"))
})

test("a block shows pending while the library is still on its way", async () => {
  const box = sandbox()
  let release: (value: unknown) => void = () => {}
  box.setDownload(() => new Promise((resolve) => (release = resolve)))
  const host = fenceHost("A-->B")
  box.mermaidPaint(host)
  assert.equal(stateOf(host), "pending")
  const note = host.querySelector(".fence-note")
  assert.ok(note)
  assert.match(note.textContent, /加载/)

  release(library({ render: async () => ({ svg: "<svg><text>A</text></svg>" }) }))
  await waitForSettled(host, "the released load never settled")
  assert.equal(stateOf(host), "done")
})

test("a mermaid fence arrives as a pending block with its source and its code", () => {
  const html = renderMarkdown("```mermaid\ngraph TD;\nA-->B\n```")
  assert.ok(html.includes('class="fence fence-mermaid"'), html)
  assert.ok(html.includes('data-mermaid-state="pending"'), html)
  assert.ok(html.includes("data-mermaid-src="), html)
  assert.ok(html.includes('<pre><code class="fence-code">graph TD;\nA--&gt;B</code></pre>'), html)
  assert.ok(html.endsWith("</code></pre></div>"), html)
})

test("the mermaid tag is matched without regard to case or padding", () => {
  for (const tag of ["Mermaid", "MERMAID", "mErMaiD", "mermaid ", " mermaid"]) {
    const html = renderMarkdown("```" + tag + "\nA-->B\n```")
    assert.ok(html.includes('class="fence fence-mermaid"'), tag)
    assert.ok(html.includes('data-mermaid-state="pending"'), tag)
    assert.ok(html.includes('data-mermaid-src="A--&gt;B"'), tag)
  }
})

test("a fence the model is still writing stays a plain code block", () => {
  const open = renderMarkdown("```mermaid\ngraph TD;\nA-->")
  assert.ok(!open.includes("data-mermaid-src"), open)
  assert.ok(!open.includes("data-mermaid-state"), open)
  assert.equal(
    open,
    '<div class="fence"><div class="fence-lang">mermaid</div><pre><code class="fence-code">graph TD;\nA--&gt;</code></pre></div>',
  )
})

test("every other language renders the exact bytes it rendered before mermaid was known", () => {
  const unchanged: Array<[string, string]> = [
    ["```js\nconst a = 1 < 2 && 3 > 2\n```", '<div class="fence"><div class="fence-lang">js</div><pre><code class="fence-code">const a = 1 &lt; 2 &amp;&amp; 3 &gt; 2</code></pre></div>'],
    ["```ts\nconst x: number = 1\n```", '<div class="fence"><div class="fence-lang">ts</div><pre><code class="fence-code">const x: number = 1</code></pre></div>'],
    ["```\nplain body\n```", '<div class="fence fence-plain"><pre><code class="fence-code">plain body</code></pre></div>'],
    ["``` \nspace body\n```", '<div class="fence fence-plain"><pre><code class="fence-code">space body</code></pre></div>'],
    ["```python\nprint('a')\n```", '<div class="fence"><div class="fence-lang">python</div><pre><code class="fence-code">print(&#39;a&#39;)</code></pre></div>'],
    ['```js\nA["x"] --> B & C\n```', '<div class="fence"><div class="fence-lang">js</div><pre><code class="fence-code">A[&quot;x&quot;] --&gt; B &amp; C</code></pre></div>'],
    ["```mermaid-free\ntext\n```", '<div class="fence"><div class="fence-lang">mermaid-free</div><pre><code class="fence-code">text</code></pre></div>'],
    ["```js\nconst a = 1", '<div class="fence"><div class="fence-lang">js</div><pre><code class="fence-code">const a = 1</code></pre></div>'],
  ]
  for (const [input, expected] of unchanged) assert.equal(renderMarkdown(input), expected, input)
})

test("the escaped source comes back character for character and never breaks the attribute", () => {
  const source = 'A["x"] & <script>alert(1)</script>'
  const html = renderMarkdown("```mermaid\n" + source + "\n```")
  const raw = / data-mermaid-src="([^"]*)"/.exec(html)?.[1] ?? ""
  assert.ok(!raw.includes('"'), raw)
  assert.ok(!raw.includes("<"), raw)
  assert.ok(!raw.includes(">"), raw)
  assert.equal((html.match(/<script/g) ?? []).length, 0)
  assert.equal((html.match(/data-mermaid-src="/g) ?? []).length, 1)
})

test("the stylesheet tells the four states apart", () => {
  for (const state of ["pending", "done", "unavailable", "invalid"]) {
    assert.ok(stylesCss.includes(`.fence-mermaid[data-mermaid-state="${state}"]`), state)
  }
  for (const selector of [".fence-mermaid {", ".mermaid-diagram {", ".fence-note {"]) {
    assert.ok(stylesCss.includes(selector), selector)
  }
})

test("app.js paints after render, ships the library from this machine and keeps one import seam", () => {
  assert.ok(appJs.includes(`const MERMAID_CDN = "${MERMAID_PATH}`), "the library comes off this machine under /vendor/")
  assert.ok(!appJs.includes("jsdelivr"), "nothing the page loads reaches for a cdn")
  assert.ok(timeoutMs >= 3000 && timeoutMs <= 10000, `the deadline stays in a sane band, saw ${timeoutMs}`)
  assert.ok(appJs.includes("mermaidDownload(MERMAID_CDN)"), "the module comes in through the one seam")
  assert.ok(appJs.includes("let mermaidDownload = (url) => import(url)"), "the seam is a dynamic import")
  assert.ok(!/<script[^>]*mermaid/i.test(appJs), "the library is imported, never injected as a script tag")
  assert.equal((appJs.match(/mermaidLoad \?\?=/g) ?? []).length, 1, "one shared module level promise")
  assert.ok(appJs.includes('securityLevel: "strict"'), "model output is parsed at the strict security level")
  assert.ok(appJs.includes("startOnLoad: false"), "mermaid must not walk the document on its own")
  assert.ok(appJs.includes("MERMAID_TIMEOUT_MS"), "the load keeps a deadline of its own")
  assert.ok(appJs.includes('container.querySelectorAll("[data-mermaid-src]")'), "renderProse post processes its own blocks")
  assert.equal((appJs.match(/const html = renderMarkdown\(/g) ?? []).length, 1, "renderProse renders markdown once")
  assert.equal((appJs.match(/container\.innerHTML = html/g) ?? []).length, 1, "renderProse keeps a single assignment")
})

function recordingLibrary(options: {
  initialize?: (config: Record<string, unknown>) => void
  render?: (id: string, source: string) => Promise<{ svg: string }>
}): unknown {
  return {
    default: {
      initialize: options.initialize ?? (() => {}),
      render: options.render ?? (async () => ({ svg: '<svg data-theme="x"><text>A</text></svg>' })),
    },
  }
}

function configsOf(): { list: Array<Record<string, unknown>>; initialize: (config: Record<string, unknown>) => void } {
  const list: Array<Record<string, unknown>> = []
  return {
    list,
    initialize(config: Record<string, unknown>): void {
      list.push(config)
    },
  }
}

test("a light system gets a light mermaid theme", async () => {
  const box = sandbox({ light: true })
  const spy = configsOf()
  box.setDownload(async () => recordingLibrary({ initialize: spy.initialize }))
  const host = fenceHost("graph TD;\nA-->B")
  box.mermaidPaint(host)
  await waitForSettled(host, "the draw never settled")

  assert.equal(stateOf(host), "done")
  assert.equal(spy.list.length, 1, "the library is initialized exactly once on load")
  assert.equal(spy.list[0]?.theme, "default")
  assert.equal(box.theme(), "default")
})

test("a dark system gets a dark mermaid theme", async () => {
  const box = sandbox({ light: false })
  const spy = configsOf()
  box.setDownload(async () => recordingLibrary({ initialize: spy.initialize }))
  const host = fenceHost("graph TD;\nA-->B")
  box.mermaidPaint(host)
  await waitForSettled(host, "the draw never settled")

  assert.equal(stateOf(host), "done")
  assert.equal(spy.list[0]?.theme, "dark")
  assert.equal(box.theme(), "dark")
})

test("the theme choice never loosens the strict security level", async () => {
  for (const light of [true, false]) {
    const box = sandbox({ light })
    const spy = configsOf()
    box.setDownload(async () => recordingLibrary({ initialize: spy.initialize }))
    const host = fenceHost("graph TD;\nA-->B")
    box.mermaidPaint(host)
    await waitForSettled(host, "the draw never settled")

    const config = spy.list[0] ?? {}
    assert.equal(config.securityLevel, "strict", `light=${String(light)}`)
    assert.equal(config.startOnLoad, false, `light=${String(light)}`)
    assert.equal(config.fontFamily, "inherit", `light=${String(light)}`)
    assert.equal(
      Object.keys(config).sort().join(","),
      "fontFamily,securityLevel,startOnLoad,theme",
      "a page with no tokens configures the theme alone",
    )
  }

  const box = sandbox({ light: false })
  const spy = configsOf()
  box.setTokens({ "--panel-2": "#101014", "--fg": "#F2F2F5" })
  box.setDownload(async () => recordingLibrary({ initialize: spy.initialize }))
  const host = fenceHost("graph TD;\nA-->B")
  box.mermaidPaint(host)
  await waitForSettled(host, "the draw never settled")

  const config = spy.list[0] ?? {}
  assert.equal(config.securityLevel, "strict", "a token never loosens the sandbox")
  assert.equal(
    Object.keys(config).sort().join(","),
    "fontFamily,securityLevel,startOnLoad,theme,themeVariables",
    "the diagram wears the page tokens on top of the theme",
  )
})

function themeRecorder(): { drawn: Array<string>; library: () => unknown } {
  const drawn: string[] = []
  let theme = ""
  return {
    drawn,
    library: (): unknown =>
      recordingLibrary({
        initialize(config: Record<string, unknown>): void {
          theme = String(config.theme ?? "")
        },
        render: async () => {
          drawn.push(theme)
          return { svg: `<svg data-theme="${theme}"><text>A</text></svg>` }
        },
      }),
  }
}

test("switching the color scheme draws the diagrams already on screen again", async () => {
  const box = sandbox({ light: false })
  const recorder = themeRecorder()
  box.setDownload(async () => recorder.library())
  const host = fenceHost("A-->B")
  box.mermaidPaint(host)
  await waitForSettled(host, "the first draw never settled")
  assert.deepEqual(recorder.drawn, ["dark"])
  const before = host.querySelector("svg")
  assert.ok(before)

  box.setLight(true)
  box.fireColorScheme()
  await waitUntil(() => recorder.drawn.length >= 2, "a color scheme change has to redraw what is already on screen")

  assert.deepEqual(recorder.drawn, ["dark", "default"])
  assert.equal(stateOf(host), "done")
  const after = host.querySelector("svg")
  assert.ok(after)
  assert.equal(after.getAttribute("data-theme"), "default")
})

test("the user's pinned theme beats the system, and pinning it again redraws what is on screen", async () => {
  const box = sandbox({ light: true })
  const recorder = themeRecorder()
  box.setDownload(async () => recorder.library())
  box.setTheme("dark")
  assert.equal(box.theme(), "dark", "a dark pin wins on a light system")

  const host = fenceHost("A-->B")
  box.mermaidPaint(host)
  await waitForSettled(host, "the first draw never settled")
  assert.deepEqual(recorder.drawn, ["dark"])

  box.setLight(false)
  box.fireColorScheme()
  await waitUntil(() => recorder.drawn.length >= 2, "a system change still redraws what is on screen")
  assert.deepEqual(recorder.drawn, ["dark", "dark"], "the system is not allowed to overrule the pinned choice")

  box.setTheme("light")
  await waitUntil(() => recorder.drawn.length >= 3, "a pinned switch has to redraw what is already on screen")
  assert.deepEqual(recorder.drawn, ["dark", "dark", "default"])
  assert.equal(box.theme(), "default")
  assert.equal(stateOf(host), "done")
  const after = host.querySelector("svg")
  assert.ok(after)
  assert.equal(after.getAttribute("data-theme"), "default")
})

test("a palette change redraws the diagrams with the tokens of the new palette", async () => {
  const box = sandbox({ light: false })
  const drawn: Array<Record<string, string> | undefined> = []
  let variables: Record<string, string> | undefined
  box.setTokens({ "--panel-2": "#101014", "--fg": "#F2F2F5" })
  box.setDownload(async () =>
    recordingLibrary({
      initialize(config: Record<string, unknown>): void {
        variables = config.themeVariables as Record<string, string> | undefined
      },
      render: async () => {
        drawn.push(variables)
        return { svg: "<svg><text>A</text></svg>" }
      },
    }),
  )
  const host = fenceHost("A-->B")
  box.mermaidPaint(host)
  await waitForSettled(host, "the first draw never settled")
  assert.equal(drawn.length, 1)
  assert.equal(drawn[0]?.background, "#101014")
  assert.equal(drawn[0]?.textColor, "#F2F2F5")

  box.setTokens({ "--panel-2": "#1A1208", "--fg": "#FBF0E4", "--line-strong": "#4A3A28" })
  box.setPalette("forest")
  await waitUntil(() => drawn.length >= 2, "a palette change has to redraw what is already on screen")
  assert.equal(drawn[1]?.background, "#1A1208", "the new surface reaches the diagram")
  assert.equal(drawn[1]?.textColor, "#FBF0E4")
  assert.equal(drawn[1]?.lineColor, "#4A3A28", "so does the new border")
  assert.equal(stateOf(host), "done")
})

test("the diagram wears the page tokens and never a theme's own colors", async () => {
  const box = sandbox({ light: false })
  const spy = configsOf()
  box.setTokens({ "--panel-2": "#101014", "--panel": "#17171C", "--fg": "#F2F2F5", "--line-strong": "#3A3A42" })
  box.setDownload(async () => recordingLibrary({ initialize: spy.initialize }))
  const host = fenceHost("graph TD;\nA-->B")
  box.mermaidPaint(host)
  await waitForSettled(host, "the draw never settled")

  assert.deepEqual(spy.list[0]?.themeVariables, {
    background: "#101014",
    primaryColor: "#17171C",
    mainBkg: "#17171C",
    primaryTextColor: "#F2F2F5",
    textColor: "#F2F2F5",
    titleColor: "#F2F2F5",
    primaryBorderColor: "#3A3A42",
    nodeBorder: "#3A3A42",
    clusterBkg: "#101014",
    clusterBorder: "#3A3A42",
    lineColor: "#3A3A42",
    edgeLabelBackground: "#101014",
    useGradient: false,
  })
})

test("a token that is not a color never reaches the diagram", async () => {
  const box = sandbox({ light: false })
  const spy = configsOf()
  box.setTokens({ "--panel-2": "#101014", "--fg": "#000}</style><script>alert(1)</script>" })
  box.setDownload(async () => recordingLibrary({ initialize: spy.initialize }))
  const host = fenceHost("graph TD;\nA-->B")
  box.mermaidPaint(host)
  await waitForSettled(host, "the draw never settled")

  const variables = (spy.list[0]?.themeVariables ?? {}) as Record<string, string>
  assert.equal(variables.background, "#101014", "a color token still arrives")
  assert.equal("textColor" in variables, false, "a token carrying markup is dropped, never escaped into the svg")
  assert.equal("primaryTextColor" in variables, false)
  assert.equal(variables.useGradient, false, "the dark theme's gradient border is off, so every border is the page's own line token")
})

test("a color scheme change leaves a diagram the parser rejected marked invalid", async () => {
  const box = sandbox({ light: false })
  let draws = 0
  box.setDownload(async () =>
    recordingLibrary({
      render: async () => {
        draws += 1
        throw new Error("Parse error on line 1:\nA-->\n-----^\nExpecting 'SEMI'")
      },
    }),
  )
  const host = fenceHost("A-->B")
  box.mermaidPaint(host)
  await waitForSettled(host, "the failed parse never settled")
  assert.equal(stateOf(host), "invalid")

  box.setLight(true)
  box.fireColorScheme()
  await new Promise((resolve) => setTimeout(resolve, 40))

  assert.equal(draws, 1, "an invalid diagram must not be drawn again for a color scheme change")
  assert.equal(stateOf(host), "invalid")
  const note = host.querySelector(".fence-note")
  assert.ok(note)
  assert.match(note.textContent, /语法/)
  assert.equal(host.querySelector("svg"), null)
  assert.ok(host.querySelector("pre"))
})

test("the color scheme listener is wired once however many diagrams render", async () => {
  const box = sandbox({ light: false })
  box.setDownload(async () => recordingLibrary({}))
  for (const source of ["A-->B", "C-->D", "E-->F"]) {
    const host = fenceHost(source)
    box.mermaidPaint(host)
    await waitForSettled(host, "the draw never settled")
    assert.equal(stateOf(host), "done")
  }
  assert.equal(box.themeListeners(), 1, "a listener per diagram would leak")
})

test("the theme attributes are watched once, next to the system preference", async () => {
  const box = sandbox({ light: false })
  box.setDownload(async () => recordingLibrary({}))
  for (const source of ["A-->B", "C-->D"]) {
    const host = fenceHost(source)
    box.mermaidPaint(host)
    await waitForSettled(host, "the draw never settled")
    assert.equal(stateOf(host), "done")
  }
  box.setPalette("forest")
  assert.equal(box.themeObservers(), 1, "one observer, attached at load, whatever else renders")
  assert.deepEqual(box.themeFilter(), ["data-theme", "data-theme-mode", "data-palette"])
  assert.equal(box.themeListeners(), 1, "the system preference listener stays wired beside it")
})
