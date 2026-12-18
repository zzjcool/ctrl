import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { DIGIT_ROLL_MS, attachNumeric, wireStatusDigits } from "../../src/web/public/status-digits.js"
import { formatTokenSpeed } from "../../src/web/public/speed.js"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

function publicText(name: string): string {
  return readFileSync(path.join(repoRoot, "src/web/public", name), "utf8")
}

class FakeClassList {
  owner: FakeElement

  constructor(owner: FakeElement) {
    this.owner = owner
  }

  values(): string[] {
    return this.owner.className.split(/\s+/).filter(Boolean)
  }

  add(...names: string[]): void {
    const set = new Set([...this.values(), ...names])
    this.owner.className = [...set].join(" ")
  }

  remove(...names: string[]): void {
    this.owner.className = this.values().filter((name) => !names.includes(name)).join(" ")
  }

  contains(name: string): boolean {
    return this.values().includes(name)
  }
}

class FakeElement {
  tagName: string
  ownerDocument: unknown
  children: FakeElement[]
  className: string
  classList: FakeClassList
  attrs: Map<string, string>
  _text: string

  constructor(tag: string, doc: unknown) {
    this.tagName = tag
    this.ownerDocument = doc
    this.children = []
    this.className = ""
    this.classList = new FakeClassList(this)
    this.attrs = new Map()
    this._text = ""
  }

  get textContent(): string {
    if (this.children.length === 0) return this._text
    return this.children.map((child) => child.textContent).join("")
  }

  set textContent(value: string) {
    this.children = []
    this._text = String(value)
  }

  appendChild(child: any): any {
    if (child && child.isFragment) {
      for (const node of child.children) this.children.push(node)
      child.children = []
      return child
    }
    this.children.push(child)
    return child
  }

  replaceChildren(...nodes: any[]): void {
    this.children = []
    this._text = ""
    for (const node of nodes) this.appendChild(node)
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value))
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name)
  }

  querySelectorAll(selector: string): FakeElement[] {
    const found: FakeElement[] = []
    const wanted = selector.startsWith(".") ? selector.slice(1) : null
    const walk = (node: FakeElement): void => {
      for (const child of node.children ?? []) {
        if (child instanceof FakeElement) {
          if (wanted !== null && child.classList.contains(wanted)) found.push(child)
          walk(child)
        }
      }
    }
    walk(this)
    return found
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

function fakeDocument(): any {
  const doc: any = {
    createElement: (tag: string) => new FakeElement(tag, doc),
    createDocumentFragment: () => ({
      isFragment: true,
      children: [] as any[],
      appendChild(child: any) {
        this.children.push(child)
        return child
      },
    }),
  }
  return doc
}

function fakeWindow(options: { reduced?: boolean } = {}) {
  const timers = new Map<number, { fn: () => void; ms: number }>()
  let nextTimer = 1
  class FakeObserver {
    static instances: FakeObserver[] = []
    callback: (records: unknown[], observer: FakeObserver) => void
    target: unknown
    options: unknown
    disconnected: boolean

    constructor(callback: (records: unknown[], observer: FakeObserver) => void) {
      this.callback = callback
      this.target = null
      this.options = null
      this.disconnected = false
      FakeObserver.instances.push(this)
    }

    observe(target: unknown, observeOptions: unknown): void {
      this.target = target
      this.options = observeOptions
    }

    disconnect(): void {
      this.disconnected = true
    }

    fire(): void {
      if (this.disconnected) return
      this.callback([], this)
    }
  }
  const win = {
    MutationObserver: FakeObserver,
    matchMedia: () => ({ matches: options.reduced === true }),
    setTimeout: (fn: () => void, ms: number) => {
      const id = nextTimer
      nextTimer += 1
      timers.set(id, { fn, ms })
      return id
    },
    clearTimeout: (id: number) => {
      timers.delete(id)
    },
  }
  return { win, timers, FakeObserver }
}

function rollingCells(element: any): any[] {
  return element.querySelectorAll(".num-cell").filter((cell: any) => cell.classList.contains("is-rolling"))
}

function ghostCells(element: any): any[] {
  return element.querySelectorAll(".num-cell").filter((cell: any) => cell.getAttribute("data-old") !== null)
}

function fireTimers(timers: Map<number, { fn: () => void; ms: number }>): void {
  for (const [id, timer] of [...timers.entries()]) {
    timers.delete(id)
    timer.fn()
  }
}

test("fixed width slots cover every numeric status item with tabular numerals", () => {
  const css = publicText("speed.css")
  const ids = ["status-events", "status-workers", "status-focus", "status-proposals", "status-memory", "status-window", "status-speed"]
  for (const id of ids) {
    assert.match(css, new RegExp(`\\.bar-items #${id}`), `${id} has no fixed width rule`)
  }
  assert.match(css, /#status-speed\s*\{[^}]*width:\s*calc\(8ch \+ 4px\)/)
  assert.match(css, /#status-speed\s*\{[^}]*min-width:\s*calc\(8ch \+ 4px\)/)
  assert.match(css, /#status-speed\s*\{[^}]*max-width:\s*calc\(8ch \+ 4px\)/)
  for (const id of ids.slice(0, 6)) {
    assert.match(css, new RegExp(`#${id}[\\s\\S]*?width:\\s*calc\\(3ch\\)`), `${id} narrows to 3ch`)
    assert.match(css, new RegExp(`#${id}[\\s\\S]*?min-width:\\s*calc\\(3ch\\)`), `${id} min-width stays 3ch`)
    assert.match(css, new RegExp(`#${id}[\\s\\S]*?max-width:\\s*calc\\(3ch\\)`), `${id} max-width stays 3ch`)
  }
  assert.doesNotMatch(css, /width:\s*calc\(4ch\)/, "mobile counts keep the same 3ch slot")
  assert.doesNotMatch(css, /width:\s*calc\(5ch\);\s*min-width:\s*calc\(5ch\)/, "count slots no longer reserve 5ch")
  assert.match(css, /font-variant-numeric:\s*tabular-nums/)
  assert.match(css, /\.status-num \.num-part\s*\{[^}]*width:\s*100%/)
  assert.match(css, /#status-speed \.num-part\s*\{[^}]*width:\s*calc\(3ch\)/)
  assert.match(css, /\.status-num \.num-unit\s*\{[^}]*width:\s*calc\(5ch\)/)
  assert.match(css, /\.status-num \.num-cell\s*\{[^}]*width:\s*calc\(1ch\)/)
  assert.match(css, /\.status-num \.num-cell\s*\{[^}]*overflow:\s*hidden/)
  assert.match(css, /\.status-num \.num-cell\s*\{[^}]*height:\s*calc\(var\(--text-micro\) \* 1\.5\)/)
  assert.match(css, /\.status-num \.num-cell\.is-space\s*\{[^}]*width:\s*4px/)
  assert.match(css, /\.status-num \.num-part\[data-len="4"\] \.num-cell\s*\{[^}]*font-size:\s*var\(--text-num-4\)/)
  assert.match(css, /\.status-num \.num-part\[data-len="5"\] \.num-cell\s*\{[^}]*font-size:\s*var\(--text-num-5\)/)
  for (const key of ["4", "5", "6", "7", "8"]) {
    const rule = new RegExp(`\\.status-num \\.num-part\\[data-len="${key}"\\] \\.num-cell\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? ""
    assert.ok(rule.length > 0, `data-len ${key} has a compact rule`)
    assert.match(rule, /font-size:\s*var\(--text-num-/, `data-len ${key} shrinks via a text token`)
    assert.doesNotMatch(rule, /width|min-width|max-width/, `data-len ${key} never widens the slot`)
  }
  const styles = publicText("styles.css")
  for (const key of ["4", "5", "6", "7", "8"]) assert.match(styles, new RegExp(`--text-num-${key}:\\s*\\d+px;`))
  assert.match(css, /\.bar-items\s*\{[^}]*gap:\s*var\(--space-2\)/)
  assert.match(css, /\.bar-items \.status-item\s*\{[^}]*gap:\s*var\(--space-1\)/)
  assert.match(css, /@media \(max-width:\s*620px\)\s*\{[\s\S]*?\.bar-items\s*\{[^}]*gap:\s*var\(--space-1\)/)
  assert.match(css, /\.num-cell\.is-rolling \.num-glyph\s*\{[^}]*animation:\s*status-digit-in var\(--motion-base\)/)
  assert.match(css, /\.num-cell\[data-old\]::before\s*\{[^}]*animation:\s*status-digit-out var\(--motion-base\)/)
  assert.match(css, /\[data-dir="down"\] \.num-cell\.is-rolling \.num-glyph\s*\{[^}]*animation:\s*status-digit-in-down var\(--motion-base\)/)
  assert.match(css, /\[data-dir="down"\] \.num-cell\[data-old\]::before\s*\{[^}]*animation:\s*status-digit-out-down var\(--motion-base\)/)
  assert.match(css, /@keyframes status-digit-in\s*\{[\s\S]*?translateY\(0\.9em\)[\s\S]*?opacity:\s*0/)
  assert.match(css, /@keyframes status-digit-out\s*\{[\s\S]*?translateY\(-0\.9em\)[\s\S]*?opacity:\s*0/)
  assert.match(css, /@keyframes status-digit-in-down\s*\{[\s\S]*?translateY\(-0\.9em\)[\s\S]*?opacity:\s*0[\s\S]*?translateY\(0\)/)
  assert.match(css, /@keyframes status-digit-out-down\s*\{[\s\S]*?translateY\(0\)[\s\S]*?translateY\(0\.9em\)[\s\S]*?opacity:\s*0/)
  assert.match(css, /@media \(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.num-cell\.is-rolling \.num-glyph[\s\S]*?\[data-dir="down"\][\s\S]*?animation:\s*none/)
  assert.match(css, /@media \(max-width:\s*900px\)\s*\{[\s\S]*?\.bar-items \.status-speed\s*\{[^}]*display:\s*inline-flex/)
  assert.ok(DIGIT_ROLL_MS >= 180 && DIGIT_ROLL_MS <= 260, `roll wait ${DIGIT_ROLL_MS}ms stays in the motion band`)
})

test("app wires every numeric status value through the same animation component", () => {
  const app = publicText("app.js")
  assert.match(app, /import \{ wireStatusDigits \} from "\.\/status-digits\.js"/)
  assert.match(
    app,
    /wireStatusDigits\(\[els\.events, els\.workers, els\.focusStatus, els\.speed, els\.proposalsValue, els\.memoryValue, els\.windowValue\]\)/,
  )
  assert.match(publicText("status-digits.js"), /element\.classList\.add\("status-num"\)/)
})

test("token speed formatting caps extreme rates inside the fixed slot", () => {
  assert.equal(formatTokenSpeed(999), "999 tok/s")
  assert.equal(formatTokenSpeed(1250), "1.3k tok/s")
  assert.equal(formatTokenSpeed(9999), "10.0k tok/s")
  for (const rate of [100000, 999999, 5_000_000, 9_000_000_000]) {
    const text = formatTokenSpeed(rate)
    assert.ok(text.endsWith(" tok/s"), `${rate} keeps its unit`)
    const number = text.slice(0, -" tok/s".length)
    assert.ok(number.length <= 5, `${rate} formatted as ${number} fits the 3ch number slot with compact type`)
  }
  assert.equal(formatTokenSpeed(9_000_000_000), "999k tok/s")
})

test("attachNumeric builds fixed character cells without animating the first paint", () => {
  const doc = fakeDocument()
  const { win, FakeObserver } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "0 tok/s"
  const controller = attachNumeric(element, { window: win, document: doc })
  assert.ok(controller)
  assert.equal(element.classList.contains("status-num"), true)
  const cells: any[] = element.querySelectorAll(".num-cell")
  assert.equal(cells.length, 7)
  assert.equal(element.textContent, "0 tok/s")
  assert.equal(element.getAttribute("data-len"), "1")
  assert.equal(element.querySelector(".num-part")?.getAttribute("data-len"), "1")
  assert.equal(element.querySelector(".num-part")?.querySelectorAll(".num-cell").length, 1)
  assert.equal(element.querySelector(".num-unit")?.querySelectorAll(".num-cell").length, 5)
  assert.equal(element.querySelector(".is-space")?.textContent, " ")
  assert.equal(cells.some((cell: any) => cell.classList.contains("is-rolling")), false)
  assert.equal(cells.some((cell: any) => cell.getAttribute("data-old") !== null), false)
  const observer = FakeObserver.instances[0]
  assert.equal(observer.target, element)
  assert.deepEqual(observer.options, { childList: true, characterData: true, subtree: true })
})

test("a value change animates only changed digits while non-digits stay static", () => {
  const doc = fakeDocument()
  const { win, timers, FakeObserver } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "0 tok/s"
  attachNumeric(element, { window: win, document: doc })
  const observer = FakeObserver.instances[0]
  element.textContent = "228 tok/s"
  observer.fire()
  assert.equal(element.textContent, "228 tok/s")
  assert.equal(element.querySelectorAll(".num-cell").length, 9)
  assert.equal(element.getAttribute("data-dir"), "up")
  const rolling = rollingCells(element)
  assert.deepEqual(
    rolling.map((cell) => cell.textContent),
    ["2", "2", "8"],
    "the three digits roll in; units and spaces stay static",
  )
  for (const cell of rolling) assert.equal(cell.getAttribute("data-dir"), "up")
  assert.deepEqual(
    ghostCells(element).map((cell) => [cell.textContent, cell.getAttribute("data-old")]),
    [["8", "0"]],
    "only the digit with a previous digit at the same right-aligned position gets a ghost",
  )
  const staticText = element
    .querySelectorAll(".num-cell")
    .filter((cell: any) => !cell.classList.contains("is-rolling"))
    .map((cell: any) => cell.textContent)
    .join("")
  assert.equal(staticText, " tok/s")
  assert.equal(timers.size, 1)
  const [timer] = [...timers.values()]
  assert.equal(timer.ms, DIGIT_ROLL_MS)
  fireTimers(timers)
  assert.equal(rollingCells(element).length, 0)
  assert.equal(ghostCells(element).length, 0)
  assert.equal(element.textContent, "228 tok/s")
})

test("same value updates never restart an animation", () => {
  const doc = fakeDocument()
  const { win, timers, FakeObserver } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "67 tok/s"
  const controller = attachNumeric(element, { window: win, document: doc })
  const observer = FakeObserver.instances[0]
  assert.equal(controller?.update("67 tok/s"), false)
  assert.equal(rollingCells(element).length, 0)
  assert.equal(timers.size, 0)
  element.textContent = "67 tok/s"
  observer.fire()
  assert.equal(rollingCells(element).length, 0)
  assert.equal(ghostCells(element).length, 0)
  assert.equal(timers.size, 0)
  assert.equal(element.textContent, "67 tok/s")
  assert.equal(element.querySelectorAll(".num-cell").length, 8)
})

test("rewriting the same value preserves the running animation and its cells", () => {
  const doc = fakeDocument()
  const { win, timers, FakeObserver } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "0 tok/s"
  attachNumeric(element, { window: win, document: doc })
  const observer = FakeObserver.instances[0]
  element.textContent = "228 tok/s"
  observer.fire()
  const cellsBefore = element.querySelectorAll(".num-cell")
  assert.equal(rollingCells(element).length, 3)
  assert.equal(timers.size, 1)
  element.textContent = "228 tok/s"
  observer.fire()
  const cellsAfter = element.querySelectorAll(".num-cell")
  assert.equal(element.textContent, "228 tok/s")
  assert.equal(cellsAfter.length, 9)
  assert.equal(cellsAfter[0], cellsBefore[0], "the same-value write did not rebuild the cells")
  assert.equal(rollingCells(element).length, 3, "the running roll is not cut short")
  assert.equal(timers.size, 1)
})

test("rapid updates replace the running animation without stacking timers or nodes", () => {
  const doc = fakeDocument()
  const { win, timers, FakeObserver } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "0 tok/s"
  attachNumeric(element, { window: win, document: doc })
  const observer = FakeObserver.instances[0]
  const sequence = ["7 tok/s", "67 tok/s", "999 tok/s", "1.2k tok/s"]
  for (const value of sequence) {
    element.textContent = value
    observer.fire()
    assert.equal(element.textContent, value)
    assert.ok(timers.size <= 1, `one timer survives after ${value}`)
    const cells = element.querySelectorAll(".num-cell")
    assert.equal(cells.length, value.length)
    for (const cell of cells) assert.equal(cell.querySelectorAll(".num-glyph").length, 1, "a cell holds exactly one glyph")
  }
  assert.equal(element.textContent, "1.2k tok/s")
  const rolling = rollingCells(element)
  assert.ok(rolling.length > 0)
  fireTimers(timers)
  assert.equal(rollingCells(element).length, 0)
  assert.equal(timers.size, 0)
})

test("reduced motion paints the new value directly with no animation or timer", () => {
  const doc = fakeDocument()
  const { win, timers, FakeObserver } = fakeWindow({ reduced: true })
  const element = doc.createElement("span")
  element.textContent = "0 tok/s"
  attachNumeric(element, { window: win, document: doc })
  const observer = FakeObserver.instances[0]
  element.textContent = "228 tok/s"
  observer.fire()
  assert.equal(element.textContent, "228 tok/s")
  assert.equal(rollingCells(element).length, 0)
  assert.equal(ghostCells(element).length, 0)
  assert.equal(timers.size, 0)
  assert.equal(element.querySelectorAll(".num-cell").length, 9)
})

test("wireStatusDigits connects only provided numeric elements and returns controllers", () => {
  const doc = fakeDocument()
  const { win, FakeObserver } = fakeWindow()
  const first = doc.createElement("span")
  const second = doc.createElement("span")
  first.textContent = "0"
  second.textContent = "9"
  const controllers = wireStatusDigits([first, null, second], { window: win, document: doc })
  assert.equal(controllers.length, 2)
  assert.equal(first.classList.contains("status-num"), true)
  assert.equal(second.classList.contains("status-num"), true)
  assert.equal(FakeObserver.instances.length, 2)
  controllers[0].disconnect()
  assert.equal(FakeObserver.instances[0].disconnected, true)
})

test("an overall increase rolls every changed digit up even when a digit drops", () => {
  const doc = fakeDocument()
  const { win, timers, FakeObserver } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "19"
  attachNumeric(element, { window: win, document: doc })
  const observer = FakeObserver.instances[0]
  element.textContent = "20"
  observer.fire()
  assert.equal(element.getAttribute("data-dir"), "up")
  const rolling = rollingCells(element)
  assert.deepEqual(
    rolling.map((cell: any) => cell.textContent),
    ["2", "0"],
  )
  for (const cell of rolling) assert.equal(cell.getAttribute("data-dir"), "up")
  assert.deepEqual(
    ghostCells(element).map((cell: any) => [cell.textContent, cell.getAttribute("data-old")]),
    [["2", "1"], ["0", "9"]],
  )
  assert.equal(timers.size, 1)
  fireTimers(timers)
  assert.equal(rollingCells(element).length, 0)
  assert.equal(element.getAttribute("data-dir"), "up")
})

test("an overall decrease rolls every changed digit down", () => {
  const doc = fakeDocument()
  const { win, timers, FakeObserver } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "228 tok/s"
  attachNumeric(element, { window: win, document: doc })
  const observer = FakeObserver.instances[0]
  element.textContent = "67 tok/s"
  observer.fire()
  assert.equal(element.getAttribute("data-dir"), "down")
  const rolling = rollingCells(element)
  assert.deepEqual(
    rolling.map((cell: any) => cell.textContent),
    ["6", "7"],
  )
  for (const cell of rolling) assert.equal(cell.getAttribute("data-dir"), "down")
  assert.deepEqual(
    ghostCells(element).map((cell: any) => [cell.textContent, cell.getAttribute("data-old")]),
    [["6", "2"], ["7", "8"]],
  )
  assert.equal(element.querySelector(".num-unit")?.querySelectorAll(".is-rolling").length, 0)
  assert.equal(timers.size, 1)
  fireTimers(timers)
  assert.equal(rollingCells(element).length, 0)
  assert.equal(ghostCells(element).length, 0)
  assert.equal(element.textContent, "67 tok/s")
})

test("direction follows the whole value across digit-count and compact formatting changes", () => {
  const doc = fakeDocument()
  const { win, FakeObserver } = fakeWindow()
  const count = doc.createElement("span")
  count.textContent = "99"
  attachNumeric(count, { window: win, document: doc })
  const countObserver = FakeObserver.instances[0]
  count.textContent = "100"
  countObserver.fire()
  assert.equal(count.getAttribute("data-dir"), "up")
  assert.equal(count.getAttribute("data-len"), "3")
  assert.equal(rollingCells(count).length, 3)
  count.textContent = "99"
  countObserver.fire()
  assert.equal(count.getAttribute("data-dir"), "down")
  assert.equal(count.getAttribute("data-len"), "2")
  assert.equal(rollingCells(count).length, 2)
  const speed = doc.createElement("span")
  speed.textContent = "999 tok/s"
  attachNumeric(speed, { window: win, document: doc })
  const speedObserver = FakeObserver.instances[1]
  speed.textContent = "1.2k tok/s"
  speedObserver.fire()
  assert.equal(speed.getAttribute("data-dir"), "up")
  assert.equal(speed.getAttribute("data-len"), "4")
  speed.textContent = "999 tok/s"
  speedObserver.fire()
  assert.equal(speed.getAttribute("data-dir"), "down")
  assert.equal(speed.getAttribute("data-len"), "3")
  speed.textContent = "10.0k tok/s"
  speedObserver.fire()
  assert.equal(speed.getAttribute("data-dir"), "up")
  assert.equal(speed.getAttribute("data-len"), "5")
  speed.textContent = "1.2k tok/s"
  speedObserver.fire()
  assert.equal(speed.getAttribute("data-dir"), "down")
  assert.equal(speed.getAttribute("data-len"), "4")
  assert.equal(rollingCells(speed).every((cell: any) => cell.getAttribute("data-dir") === "down"), true)
})

test("equal numeric values do not roll even when the text format changes", () => {
  const doc = fakeDocument()
  const { win, timers, FakeObserver } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "1.0k tok/s"
  attachNumeric(element, { window: win, document: doc })
  const observer = FakeObserver.instances[0]
  element.textContent = "1000 tok/s"
  observer.fire()
  assert.equal(element.textContent, "1000 tok/s")
  assert.equal(element.getAttribute("data-dir"), null)
  assert.equal(rollingCells(element).length, 0)
  assert.equal(ghostCells(element).length, 0)
  assert.equal(timers.size, 0)
  assert.equal(element.querySelectorAll(".num-cell").length, 10)
})

test("reduced motion skips downward rolls as well as upward rolls", () => {
  const doc = fakeDocument()
  const { win, timers, FakeObserver } = fakeWindow({ reduced: true })
  const element = doc.createElement("span")
  element.textContent = "228 tok/s"
  attachNumeric(element, { window: win, document: doc })
  const observer = FakeObserver.instances[0]
  element.textContent = "67 tok/s"
  observer.fire()
  assert.equal(element.textContent, "67 tok/s")
  assert.equal(element.getAttribute("data-dir"), "down")
  assert.equal(rollingCells(element).length, 0)
  assert.equal(ghostCells(element).length, 0)
  assert.equal(timers.size, 0)
  assert.equal(element.querySelector(".num-cell")?.getAttribute("data-dir"), null)
})

test("four and five character numbers shrink inside the same slot via data-len", () => {
  const doc = fakeDocument()
  const { win, FakeObserver } = fakeWindow()
  const count = doc.createElement("span")
  count.textContent = "0"
  attachNumeric(count, { window: win, document: doc })
  const countObserver = FakeObserver.instances[0]
  count.textContent = "1000"
  countObserver.fire()
  assert.equal(count.getAttribute("data-len"), "4")
  assert.equal(count.querySelector(".num-part")?.getAttribute("data-len"), "4")
  assert.equal(count.querySelector(".num-part")?.querySelectorAll(".num-cell").length, 4)
  count.textContent = "10000"
  countObserver.fire()
  assert.equal(count.getAttribute("data-len"), "5")
  assert.equal(count.querySelector(".num-part")?.getAttribute("data-len"), "5")
  const speed = doc.createElement("span")
  speed.textContent = "392 tok/s"
  attachNumeric(speed, { window: win, document: doc })
  const speedObserver = FakeObserver.instances[1]
  speed.textContent = "1.2k tok/s"
  speedObserver.fire()
  assert.equal(speed.getAttribute("data-len"), "4")
  assert.equal(speed.querySelector(".num-part")?.getAttribute("data-len"), "4")
  assert.equal(speed.querySelector(".num-part")?.querySelectorAll(".num-cell").length, 4)
  assert.deepEqual(
    speed.querySelector(".num-unit")?.querySelectorAll(".num-cell").map((cell: any) => cell.textContent),
    ["t", "o", "k", "/", "s"],
  )
  speed.textContent = "10.0k tok/s"
  speedObserver.fire()
  assert.equal(speed.getAttribute("data-len"), "5")
  assert.equal(speed.querySelector(".num-part")?.getAttribute("data-len"), "5")
  assert.equal(speed.textContent, "10.0k tok/s")
})

test("compact numbers keep rolling digits and ghost glyphs without touching the unit", () => {
  const doc = fakeDocument()
  const { win, timers, FakeObserver } = fakeWindow()
  const speed = doc.createElement("span")
  speed.textContent = "999 tok/s"
  attachNumeric(speed, { window: win, document: doc })
  const observer = FakeObserver.instances[0]
  speed.textContent = "1.2k tok/s"
  observer.fire()
  assert.equal(speed.querySelector(".num-part")?.getAttribute("data-len"), "4")
  assert.deepEqual(
    rollingCells(speed).map((cell: any) => cell.textContent),
    ["1", "2"],
  )
  assert.deepEqual(
    ghostCells(speed).map((cell: any) => [cell.textContent, cell.getAttribute("data-old")]),
    [["2", "9"]],
  )
  assert.equal(speed.querySelector(".num-unit")?.querySelectorAll(".is-rolling").length, 0)
  assert.equal(speed.querySelector(".num-unit")?.querySelectorAll(".num-cell").filter((cell: any) => cell.getAttribute("data-old") !== null).length, 0)
  assert.equal(timers.size, 1)
  fireTimers(timers)
  assert.equal(rollingCells(speed).length, 0)
  assert.equal(ghostCells(speed).length, 0)
  assert.equal(speed.textContent, "1.2k tok/s")
})
