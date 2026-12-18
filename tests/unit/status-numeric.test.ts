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

function fakeWindow(options: { reduced?: boolean; raf?: boolean } = {}) {
  const timers = new Map<number, { fn: () => void; ms: number }>()
  const frames = new Map<number, (timestamp: number) => void>()
  let nextTimer = 1
  let nextFrame = 1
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
  const win: any = {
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
  if (options.raf !== false) {
    win.requestAnimationFrame = (callback: (timestamp: number) => void) => {
      const id = nextFrame
      nextFrame += 1
      frames.set(id, callback)
      return id
    }
    win.cancelAnimationFrame = (id: number) => {
      frames.delete(id)
    }
  }
  return { win, timers, frames, FakeObserver }
}

function rollingCells(element: any): any[] {
  return element.querySelectorAll(".num-cell").filter((cell: any) => cell.classList.contains("is-rolling"))
}

function ghostCells(element: any): any[] {
  return element.querySelectorAll(".num-cell").filter((cell: any) => cell.getAttribute("data-old") !== null)
}

function fireFrame(frames: Map<number, (timestamp: number) => void>, timestamp: number): number {
  const pending = [...frames.entries()]
  frames.clear()
  for (const [, callback] of pending) callback(timestamp)
  return pending.length
}

function fireTimers(timers: Map<number, { fn: () => void; ms: number }>): number {
  let count = 0
  for (const [id, timer] of [...timers.entries()]) {
    timers.delete(id)
    timer.fn()
    count += 1
  }
  return count
}

function numericOf(text: string): number {
  const number = text.split(" ")[0] ?? ""
  if (number.endsWith("k")) return Number(number.slice(0, -1)) * 1000
  return Number(number)
}

function trajectory(element: any, frames: Map<number, (timestamp: number) => void>, step = 16): string[] {
  const samples = [element.textContent]
  for (let timestamp = 0; timestamp <= DIGIT_ROLL_MS; timestamp += step) {
    if (frames.size === 0) break
    fireFrame(frames, timestamp)
    samples.push(element.textContent)
  }
  return samples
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
  assert.ok(DIGIT_ROLL_MS >= 220 && DIGIT_ROLL_MS <= 300, `tween wait ${DIGIT_ROLL_MS}ms stays in the motion band`)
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
  const { win, frames, timers, FakeObserver } = fakeWindow()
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
  assert.equal(frames.size, 0)
  assert.equal(timers.size, 0)
  const observer = FakeObserver.instances[0]
  assert.equal(observer.target, element)
  assert.deepEqual(observer.options, { childList: true, characterData: true, subtree: true })
})

test("a rising count tweens through intermediate values up and settles on the target", () => {
  const doc = fakeDocument()
  const { win, frames, FakeObserver } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "100"
  attachNumeric(element, { window: win, document: doc })
  const observer = FakeObserver.instances[0]
  element.textContent = "200"
  observer.fire()
  assert.equal(element.textContent, "100", "the old value stays painted until frames advance")
  assert.equal(element.getAttribute("data-dir"), "up")
  assert.equal(element.getAttribute("data-len"), "3")
  assert.equal(rollingCells(element).length, 3)
  assert.equal(rollingCells(element).every((cell: any) => cell.getAttribute("data-dir") === "up"), true)
  assert.equal(frames.size, 1)
  const samples = trajectory(element, frames)
  const values = samples.map(numericOf)
  assert.ok(values.every((value) => value >= 100 && value <= 200), `up samples stay in range: ${samples.join(",")}`)
  assert.ok(values.every((value, index) => index === 0 || value >= values[index - 1]), `up samples are monotonic: ${samples.join(",")}`)
  const intermediate = [...new Set(values.filter((value) => value > 100 && value < 200))]
  assert.ok(intermediate.length >= 6, `expected many intermediate values, got ${samples.join(",")}`)
  assert.equal(element.textContent, "200")
  assert.equal(element.getAttribute("data-dir"), "up")
  assert.equal(rollingCells(element).length, 0)
  assert.equal(ghostCells(element).length, 0)
  assert.equal(frames.size, 0)
})

test("a falling count tweens downward through intermediate values", () => {
  const doc = fakeDocument()
  const { win, frames, FakeObserver } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "200"
  attachNumeric(element, { window: win, document: doc })
  const observer = FakeObserver.instances[0]
  element.textContent = "100"
  observer.fire()
  assert.equal(element.getAttribute("data-dir"), "down")
  assert.equal(rollingCells(element).length, 3)
  assert.equal(rollingCells(element).every((cell: any) => cell.getAttribute("data-dir") === "down"), true)
  const samples = trajectory(element, frames)
  const values = samples.map(numericOf)
  assert.ok(values.every((value) => value >= 100 && value <= 200), `down samples stay in range: ${samples.join(",")}`)
  assert.ok(values.every((value, index) => index === 0 || value <= values[index - 1]), `down samples are monotonic: ${samples.join(",")}`)
  const intermediate = [...new Set(values.filter((value) => value > 100 && value < 200))]
  assert.ok(intermediate.length >= 6, `expected many intermediate values, got ${samples.join(",")}`)
  assert.equal(element.textContent, "100")
  assert.equal(element.getAttribute("data-dir"), "down")
  assert.equal(rollingCells(element).length, 0)
  assert.equal(ghostCells(element).length, 0)
  assert.equal(frames.size, 0)
})

test("a small jump still visits the intervening integer and follows direction", () => {
  const doc = fakeDocument()
  const { win, frames, FakeObserver } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "1"
  attachNumeric(element, { window: win, document: doc })
  const observer = FakeObserver.instances[0]
  element.textContent = "3"
  observer.fire()
  const upSamples = trajectory(element, frames)
  const upValues = upSamples.map(numericOf)
  assert.deepEqual([...new Set(upValues)].sort((a, b) => a - b), [1, 2, 3])
  assert.equal(element.getAttribute("data-dir"), "up")
  element.textContent = "1"
  observer.fire()
  const downSamples = trajectory(element, frames)
  const downValues = downSamples.map(numericOf)
  assert.deepEqual([...new Set(downValues)].sort((a, b) => a - b), [1, 2, 3])
  assert.equal(element.getAttribute("data-dir"), "down")
  assert.equal(element.textContent, "1")
})

test("digit-count changes update data-len during the tween without changing slots", () => {
  const doc = fakeDocument()
  const { win, frames, FakeObserver } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "99"
  attachNumeric(element, { window: win, document: doc })
  const observer = FakeObserver.instances[0]
  element.textContent = "100"
  observer.fire()
  assert.equal(element.getAttribute("data-len"), "2")
  const seen: Array<[string, string | null, number]> = []
  for (let timestamp = 0; timestamp <= DIGIT_ROLL_MS; timestamp += 16) {
    if (frames.size === 0) break
    fireFrame(frames, timestamp)
    seen.push([element.textContent, element.getAttribute("data-len"), element.querySelector(".num-part")?.querySelectorAll(".num-cell").length ?? 0])
  }
  assert.equal(element.textContent, "100")
  assert.equal(element.getAttribute("data-dir"), "up")
  assert.equal(element.getAttribute("data-len"), "3")
  assert.equal(element.querySelector(".num-part")?.querySelectorAll(".num-cell").length, 3)
  assert.ok(seen.every(([text, len]) => text === "99" ? len === "2" : len === "3"), `data-len follows visible text: ${JSON.stringify(seen)}`)
  element.textContent = "99"
  observer.fire()
  assert.equal(element.getAttribute("data-dir"), "down")
  assert.equal(element.getAttribute("data-len"), "3")
  const downSamples: string[] = []
  for (let timestamp = 0; timestamp <= DIGIT_ROLL_MS; timestamp += 16) {
    if (frames.size === 0) break
    fireFrame(frames, timestamp)
    downSamples.push(element.textContent)
  }
  assert.equal(element.textContent, "99")
  assert.equal(element.getAttribute("data-len"), "2")
  assert.equal(element.querySelector(".num-part")?.querySelectorAll(".num-cell").length, 2)
  assert.ok(downSamples.some((text) => text.length === 3))
})

test("compact tps values tween across suffixes while updating data-len and keeping the unit", () => {
  const doc = fakeDocument()
  const { win, frames, FakeObserver } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "999 tok/s"
  attachNumeric(element, { window: win, document: doc })
  const observer = FakeObserver.instances[0]
  element.textContent = "1.2k tok/s"
  observer.fire()
  assert.equal(element.getAttribute("data-dir"), "up")
  const upSamples: string[] = []
  const lenByText = new Map<string, string | null>()
  for (let timestamp = 0; timestamp <= DIGIT_ROLL_MS; timestamp += 16) {
    if (frames.size === 0) break
    fireFrame(frames, timestamp)
    upSamples.push(element.textContent)
    lenByText.set(element.textContent, element.getAttribute("data-len"))
  }
  assert.equal(element.textContent, "1.2k tok/s")
  assert.equal(element.getAttribute("data-len"), "4")
  assert.equal(element.querySelector(".num-part")?.getAttribute("data-len"), "4")
  assert.equal(element.querySelector(".num-unit")?.textContent, "tok/s")
  const upValues = upSamples.map((text) => numericOf(text))
  assert.ok(upValues.every((value, index) => index === 0 || value >= upValues[index - 1]))
  assert.ok(upValues.some((value) => value > 999 && value < 1200))
  assert.ok(upSamples.some((text) => text.includes("k tok/s")))
  assert.equal(lenByText.get("1.2k tok/s"), "4")
  element.textContent = "999 tok/s"
  observer.fire()
  assert.equal(element.getAttribute("data-dir"), "down")
  const downSamples: string[] = []
  for (let timestamp = 0; timestamp <= DIGIT_ROLL_MS; timestamp += 4) {
    if (frames.size === 0) break
    fireFrame(frames, timestamp)
    downSamples.push(element.textContent)
  }
  assert.equal(element.textContent, "999 tok/s")
  assert.equal(element.getAttribute("data-dir"), "down")
  assert.equal(element.getAttribute("data-len"), "3")
  const downValues = downSamples.map((text) => numericOf(text))
  assert.ok(downValues.every((value, index) => index === 0 || value <= downValues[index - 1]))
  assert.ok(downSamples.some((text) => text.includes("k tok/s")))
  assert.ok(downSamples.some((text) => text.startsWith("1.0k tok/s")))
  assert.ok(downSamples.every((text) => !text.startsWith("1000 tok/s")), `compact tps never renders 1000 tok/s: ${JSON.stringify(downSamples)}`)
  element.textContent = "10.0k tok/s"
  observer.fire()
  const tall = trajectory(element, frames)
  assert.equal(element.textContent, "10.0k tok/s")
  assert.equal(element.getAttribute("data-dir"), "up")
  assert.equal(element.getAttribute("data-len"), "5")
  assert.equal(element.querySelector(".num-part")?.getAttribute("data-len"), "5")
  assert.ok(tall.some((text) => text.includes("k tok/s")))
})

test("a new target interrupts the running tween and restarts from the displayed value", () => {
  const doc = fakeDocument()
  const { win, frames, FakeObserver } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "100"
  const controller = attachNumeric(element, { window: win, document: doc })
  assert.ok(controller)
  element.textContent = "200"
  FakeObserver.instances[0].fire()
  fireFrame(frames, 0)
  fireFrame(frames, 80)
  const midText = element.textContent
  const midValue = numericOf(midText)
  assert.ok(midValue > 100 && midValue < 200, `mid value ${midText}`)
  assert.equal(frames.size, 1)
  assert.equal(controller.update("150"), true)
  assert.equal(frames.size, 1, "old frame was cancelled, not queued")
  assert.equal(element.textContent, midText, "new tween starts from the displayed value")
  assert.equal(element.getAttribute("data-dir"), "down")
  fireFrame(frames, 80)
  fireFrame(frames, 120)
  const afterFrame = numericOf(element.textContent)
  assert.ok(afterFrame <= midValue && afterFrame >= 150, `interrupt path ${midText} -> ${element.textContent}`)
  for (let timestamp = 160; timestamp <= 160 + DIGIT_ROLL_MS; timestamp += 16) {
    if (frames.size < 1) break
    fireFrame(frames, timestamp)
  }
  assert.equal(element.textContent, "150")
  assert.equal(element.getAttribute("data-dir"), "down")
  assert.equal(frames.size, 0)
  assert.equal(rollingCells(element).length, 0)
  assert.equal(controller.update("150"), false)
})

test("rapid 2Hz-style updates keep at most one pending frame and converge on the latest target", () => {
  const doc = fakeDocument()
  const { win, frames, FakeObserver } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "0 tok/s"
  const controller = attachNumeric(element, { window: win, document: doc })
  assert.ok(controller)
  FakeObserver.instances[0].fire()
  const targets = ["120 tok/s", "228 tok/s", "180 tok/s", "300 tok/s"]
  let timestamp = 0
  for (const target of targets) {
    assert.equal(controller.update(target), true)
    assert.ok(frames.size <= 1, `one pending frame after targeting ${target}`)
    for (let step = 0; step < 4; step += 1) {
      if (frames.size === 0) break
      timestamp += 16
      fireFrame(frames, timestamp)
      assert.ok(frames.size <= 1, `one pending frame while stepping to ${target}`)
    }
  }
  for (let step = 0; step < 40 && frames.size > 0; step += 1) {
    timestamp += 16
    fireFrame(frames, timestamp)
  }
  assert.equal(element.textContent, "300 tok/s")
  assert.equal(element.getAttribute("data-dir"), "up")
  assert.equal(frames.size, 0)
  assert.equal(rollingCells(element).length, 0)
  assert.equal(controller.update("300 tok/s"), false)
})

test("rewriting the same target during a tween does not interrupt it", () => {
  const doc = fakeDocument()
  const { win, frames, timers, FakeObserver } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "100"
  const controller = attachNumeric(element, { window: win, document: doc })
  assert.ok(controller)
  FakeObserver.instances[0].fire()
  element.textContent = "200"
  FakeObserver.instances[0].fire()
  fireFrame(frames, 0)
  fireFrame(frames, 64)
  const cellsBefore = element.querySelectorAll(".num-cell")
  const midValue = numericOf(element.textContent)
  assert.ok(midValue > 100 && midValue < 200)
  element.textContent = "200"
  FakeObserver.instances[0].fire()
  assert.equal(numericOf(element.textContent), midValue, "same target write kept the current tween position")
  assert.equal(element.querySelectorAll(".num-cell")[0], cellsBefore[0], "cells were not rebuilt")
  assert.equal(frames.size, 1)
  assert.equal(controller.update("200"), false)
  const samples = trajectory(element, frames)
  assert.equal(element.textContent, "200")
  assert.ok(samples.some((text) => numericOf(text) > 100 && numericOf(text) < 200))
  assert.equal(frames.size, 0)
  assert.equal(timers.size, 0)
})

test("equal values never tween, even when the formatting changes", () => {
  const doc = fakeDocument()
  const { win, frames, timers, FakeObserver } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "1.0k tok/s"
  const controller = attachNumeric(element, { window: win, document: doc })
  assert.ok(controller)
  FakeObserver.instances[0].fire()
  assert.equal(controller.update("1.0k tok/s"), false)
  assert.equal(frames.size, 0)
  assert.equal(timers.size, 0)
  element.textContent = "1000 tok/s"
  FakeObserver.instances[0].fire()
  assert.equal(element.textContent, "1000 tok/s")
  assert.equal(element.getAttribute("data-dir"), null)
  assert.equal(frames.size, 0)
  assert.equal(rollingCells(element).length, 0)
  assert.equal(ghostCells(element).length, 0)
  assert.equal(element.querySelectorAll(".num-cell").length, 10)
})

test("reduced motion jumps straight to the target in both directions", () => {
  const doc = fakeDocument()
  const { win, frames, timers, FakeObserver } = fakeWindow({ reduced: true })
  const element = doc.createElement("span")
  element.textContent = "100"
  attachNumeric(element, { window: win, document: doc })
  const observer = FakeObserver.instances[0]
  element.textContent = "200"
  observer.fire()
  assert.equal(element.textContent, "200")
  assert.equal(element.getAttribute("data-dir"), "up")
  assert.equal(frames.size, 0)
  assert.equal(timers.size, 0)
  assert.equal(rollingCells(element).length, 0)
  assert.equal(ghostCells(element).length, 0)
  element.textContent = "50"
  observer.fire()
  assert.equal(element.textContent, "50")
  assert.equal(element.getAttribute("data-dir"), "down")
  assert.equal(element.getAttribute("data-len"), "2")
  assert.equal(frames.size, 0)
  element.textContent = "1.2k tok/s"
  observer.fire()
  element.textContent = "999 tok/s"
  observer.fire()
  assert.equal(element.textContent, "999 tok/s")
  assert.equal(element.getAttribute("data-dir"), "down")
  assert.equal(element.getAttribute("data-len"), "3")
  assert.equal(frames.size, 0)
})

test("non-numeric starts keep the one-step glyph roll and settle timer", () => {
  const doc = fakeDocument()
  const { win, frames, timers, FakeObserver } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "—"
  attachNumeric(element, { window: win, document: doc })
  const observer = FakeObserver.instances[0]
  element.textContent = "42"
  observer.fire()
  assert.equal(element.textContent, "42")
  assert.equal(element.getAttribute("data-dir"), "up")
  assert.equal(frames.size, 0)
  assert.equal(timers.size, 1)
  assert.ok(rollingCells(element).length > 0)
  fireTimers(timers)
  assert.equal(rollingCells(element).length, 0)
  assert.equal(ghostCells(element).length, 0)
})

test("the timer fallback drives the tween when requestAnimationFrame is unavailable", () => {
  const doc = fakeDocument()
  const { win, timers, FakeObserver } = fakeWindow({ raf: false })
  const element = doc.createElement("span")
  element.textContent = "0"
  attachNumeric(element, { window: win, document: doc })
  const observer = FakeObserver.instances[0]
  element.textContent = "100"
  observer.fire()
  assert.equal(element.textContent, "0")
  assert.equal(timers.size, 1)
  const samples: string[] = []
  for (let step = 0; step < 30 && timers.size > 0; step += 1) {
    fireTimers(timers)
    samples.push(element.textContent)
  }
  assert.equal(element.textContent, "100")
  const values = samples.map(numericOf)
  assert.ok(values.some((value) => value > 0 && value < 100), `fallback intermediate values ${samples.join(",")}`)
  assert.equal(timers.size, 0)
  assert.equal(rollingCells(element).length, 0)
  assert.equal(element.getAttribute("data-dir"), "up")
})

test("disconnect cancels active tween frames and observers", () => {
  const doc = fakeDocument()
  const { win, frames, FakeObserver } = fakeWindow()
  const first = doc.createElement("span")
  const second = doc.createElement("span")
  first.textContent = "0"
  second.textContent = "9"
  const controllers = wireStatusDigits([first, null, second], { window: win, document: doc })
  assert.equal(controllers.length, 2)
  assert.equal(frames.size, 0)
  first.textContent = "5"
  FakeObserver.instances[0].fire()
  assert.equal(frames.size, 1)
  controllers[0].disconnect()
  assert.equal(frames.size, 0)
  assert.equal(FakeObserver.instances[0].disconnected, true)
  assert.equal(second.classList.contains("status-num"), true)
})
