import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { DIGIT_ROLL_MS, STATUS_SAMPLE_MS, attachNumeric, wireStatusDigits } from "../../src/web/public/status-digits.js"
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
  style: { transform: string }
  _text: string

  constructor(tag: string, doc: unknown) {
    this.tagName = tag
    this.ownerDocument = doc
    this.children = []
    this.className = ""
    this.classList = new FakeClassList(this)
    this.attrs = new Map()
    this.style = { transform: "" }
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
  const cancelled: number[] = []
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
      cancelled.push(id)
      frames.delete(id)
    }
  }
  return { win, timers, frames, cancelled, FakeObserver }
}

function partCells(element: any): any[] {
  const part = element.querySelector(".num-part")
  return part ? part.querySelectorAll(".num-cell") : []
}

function cellDigit(cell: any): string {
  const digit = cell.getAttribute("data-digit")
  return digit !== null ? digit : cell.textContent
}

function cellDigits(element: any): string[] {
  return partCells(element).map(cellDigit)
}

function cellStates(element: any): Array<{ digit: string; offset: string | null; rolling: boolean; wheel: boolean; dir: string | null; transform: string; empty: boolean }> {
  return partCells(element).map((cell: any) => {
    const wheel = cell.querySelector(".num-wheel")
    return {
      digit: cellDigit(cell),
      offset: cell.getAttribute("data-offset"),
      rolling: cell.classList.contains("is-rolling"),
      wheel: wheel !== null,
      dir: cell.getAttribute("data-dir"),
      transform: wheel ? wheel.style.transform : "",
      empty: cell.classList.contains("is-empty"),
    }
  })
}

function unitText(element: any): string {
  const unit = element.querySelector(".num-unit")
  return unit ? unit.textContent : ""
}

function visibleNumber(element: any): string {
  return String(element.textContent).split(" ")[0]
}

function lenKeyOf(text: string): string {
  return String(Math.max(1, Math.min(8, text.length)))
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

function trajectory(element: any, frames: Map<number, (timestamp: number) => void>, step = 16) {
  const sample = (ts: number) => ({
    ts,
    text: String(element.textContent),
    digits: cellDigits(element),
    states: cellStates(element),
    len: element.getAttribute("data-len"),
  })
  const samples = [sample(-1)]
  for (let timestamp = 0; frames.size > 0 && timestamp <= 500; timestamp += step) {
    fireFrame(frames, timestamp)
    samples.push(sample(timestamp))
  }
  return samples
}

function numericTrajectory(element: any, frames: Map<number, (timestamp: number) => void>, step = 16) {
  return trajectory(element, frames, step)
    .map((sample) => ({ ...sample, value: Number(sample.text.split(" ")[0].replace("k", "")) * (sample.text.includes("k") ? 1000 : 1) }))
    .filter((sample) => Number.isFinite(sample.value))
}

function measuredDuration(frames: Map<number, (timestamp: number) => void>, step = 10): number {
  let timestamp = 0
  while (frames.size > 0 && timestamp <= 1000) {
    fireFrame(frames, timestamp)
    if (frames.size === 0) return timestamp
    timestamp += step
  }
  return timestamp
}

function hideEmpty(element: any): string[] {
  return partCells(element)
    .filter((cell: any) => cell.classList.contains("is-empty"))
    .map(cellDigit)
}

function uniqueInOrder(values: string[]): string[] {
  const out: string[] = []
  for (const value of values) if (out[out.length - 1] !== value) out.push(value)
  return out
}

function scrollOf(values: string[], digits: readonly string[]): string[] {
  return values.filter((value) => digits.includes(value))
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
  assert.match(css, /font-variant-numeric:\s*tabular-nums/)
  assert.match(css, /\.status-num \.num-part\s*\{[^}]*width:\s*100%/)
  assert.match(css, /#status-speed \.num-part\s*\{[^}]*width:\s*calc\(3ch\)/)
  assert.match(css, /\.status-num \.num-unit\s*\{[^}]*width:\s*calc\(5ch\)/)
  assert.match(css, /\.status-num \.num-cell\s*\{[^}]*width:\s*calc\(1ch\)/)
  assert.match(css, /\.status-num \.num-cell\s*\{[^}]*overflow:\s*hidden/)
  assert.match(css, /\.status-num \.num-cell\s*\{[^}]*height:\s*calc\(var\(--text-micro\) \* 1\.5\)/)
  assert.match(css, /\.status-num \.num-cell\.is-space\s*\{[^}]*width:\s*4px/)
  assert.match(css, /\.status-num \.num-cell\.is-empty\s*\{[^}]*width:\s*0/)
  assert.match(css, /\.status-num \.num-wheel\s*\{[^}]*display:\s*block/)
  assert.match(css, /\.status-num \.num-wheel\s*\{[^}]*width:\s*100%/)
  assert.match(css, /\.status-num \.num-wheel \.num-digit\s*\{[^}]*display:\s*block/)
  assert.match(css, /\.status-num \.num-wheel \.num-digit\s*\{[^}]*height:\s*calc\(var\(--text-micro\) \* 1\.5\)/)
  assert.doesNotMatch(css, /status-digit-in|status-digit-out/, "old whole-value glyph roll keyframes are gone")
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
  assert.match(css, /@media \(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.num-wheel\s*\{[\s\S]*?transform:\s*none[\s\S]*?animation:\s*none/)
  assert.match(css, /@media \(max-width:\s*900px\)\s*\{[\s\S]*?\.bar-items \.status-speed\s*\{[^}]*display:\s*inline-flex/)
  assert.ok(DIGIT_ROLL_MS >= 220 && DIGIT_ROLL_MS <= 260, `digit roll ${DIGIT_ROLL_MS}ms stays in the motion band`)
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
  assert.equal(partCells(element).length, 1)
  assert.equal(element.querySelector(".num-unit")?.querySelectorAll(".num-cell").length, 5)
  assert.equal(element.querySelector(".is-space")?.textContent, " ")
  assert.equal(cells.some((cell: any) => cell.classList.contains("is-rolling")), false)
  assert.equal(element.querySelectorAll(".num-wheel").length, 0)
  assert.equal(cellDigit(partCells(element)[0]), "0")
  assert.equal(partCells(element)[0].getAttribute("data-offset"), "0")
  assert.equal(frames.size, 0)
  assert.equal(timers.size, 0)
  const observer = FakeObserver.instances[0]
  assert.equal(observer.target, element)
  assert.deepEqual(observer.options, { childList: true, characterData: true, subtree: true })
  assert.equal(wireStatusDigits(element).length, 1)
})

test("323 to 350 rolls hundreds still, tens through 3,4,5 and ones through 27 cells every frame", () => {
  const doc = fakeDocument()
  const { win, frames, FakeObserver } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "323"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "350"
  assert.equal(element.textContent, "323")
  assert.equal(element.getAttribute("data-dir"), "up")
  const start = cellStates(element)
  assert.equal(start.length, 3)
  assert.equal(start[0].digit, "3")
  assert.equal(start[0].rolling, false)
  assert.equal(start[0].wheel, false)
  assert.equal(start[1].rolling, true)
  assert.equal(start[1].wheel, true)
  assert.equal(start[1].digit, "2")
  assert.equal(start[2].rolling, true)
  assert.equal(start[2].wheel, true)
  assert.equal(start[2].digit, "3")
  assert.equal(start[1].dir, "up")
  assert.equal(start[2].dir, "up")
  assert.equal(frames.size, 1)
  const samples = trajectory(element, frames)
  const active = samples.filter((sample) => sample.ts >= 0 && sample.states.some((state) => state.rolling))
  assert.ok(active.length >= 12, `active frames ${active.length}`)
  assert.ok(samples.every((sample) => sample.states[0].digit === "3"), "hundred digit stays 3")
  assert.ok(samples.every((sample) => !sample.states[0].rolling && !sample.states[0].wheel), "hundred digit never rolls")
  assert.ok(samples.every((sample) => sample.states[0].offset === "0" && sample.states[0].transform === ""), "hundred digit has zero displacement")
  const tens = active.map((sample) => Number(sample.states[1].offset))
  const ones = active.map((sample) => Number(sample.states[2].offset))
  assert.ok(tens.every((offset, index) => index === 0 || offset > tens[index - 1]), "tens offset grows every frame")
  assert.ok(ones.every((offset, index) => index === 0 || offset > ones[index - 1]), "ones offset grows every frame")
  assert.equal(tens[0], 0)
  assert.equal(tens[tens.length - 1], 3)
  assert.equal(ones[ones.length - 1], 27)
  assert.deepEqual(uniqueInOrder(active.map((sample) => sample.states[1].digit)), ["2", "3", "4", "5"])
  const tensTransforms = uniqueInOrder(active.map((sample) => sample.states[1].transform))
  assert.equal(tensTransforms.length, active.length, "tens wheel transform changes every active frame")
  assert.ok(active.filter((sample) => sample.states[1].rolling).every((sample) => sample.states[1].dir === "up"))
  assert.ok(active.filter((sample) => sample.states[2].rolling).every((sample) => sample.states[2].dir === "up"))
  const last = samples[samples.length - 1]
  assert.equal(last.text, "350")
  assert.ok(last.states.every((state) => !state.rolling && !state.wheel))
  assert.deepEqual(cellDigits(element), ["3", "5", "0"])
  assert.equal(element.getAttribute("data-len"), "3")
  assert.equal(frames.size, 0)
  assert.equal(FakeObserver.instances[0].disconnected, false)
})

test("200 to 201 moves only the last digit by one wheel cell", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "200"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "201"
  const start = cellStates(element)
  assert.equal(start[0].rolling, false)
  assert.equal(start[1].rolling, false)
  assert.equal(start[2].rolling, true)
  assert.equal(start[0].wheel, false)
  assert.equal(start[1].wheel, false)
  assert.equal(start[2].wheel, true)
  assert.equal(start[0].digit, "2")
  assert.equal(start[1].digit, "0")
  assert.equal(start[2].digit, "0")
  const samples = trajectory(element, frames)
  const active = samples.filter((sample) => sample.ts >= 0 && sample.states[2].rolling)
  assert.ok(samples.every((sample) => sample.states[0].digit === "2" && sample.states[1].digit === "0"))
  assert.ok(samples.every((sample) => !sample.states[0].rolling && !sample.states[1].rolling))
  assert.ok(samples.every((sample) => sample.states[0].offset === "0" && sample.states[1].offset === "0"))
  assert.ok(active.length >= 12)
  const offsets = active.map((sample) => Number(sample.states[2].offset))
  assert.ok(offsets.every((offset, index) => index === 0 || offset > offsets[index - 1]))
  assert.equal(offsets[0], 0)
  assert.equal(offsets[offsets.length - 1], 1)
  assert.deepEqual(uniqueInOrder(active.map((sample) => sample.states[2].digit)), ["0", "1"])
  assert.ok(active.every((sample) => sample.states[2].dir === "up"))
  assert.equal(element.textContent, "201")
  assert.deepEqual(cellDigits(element), ["2", "0", "1"])
  assert.equal(frames.size, 0)
})

test("350 to 323 rolls tens 5,4,3,2 and ones 27 cells downward every frame while hundred stays still", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "350"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "323"
  assert.equal(element.getAttribute("data-dir"), "down")
  const start = cellStates(element)
  assert.equal(start[0].rolling, false)
  assert.equal(start[0].wheel, false)
  assert.equal(start[1].rolling, true)
  assert.equal(start[1].dir, "down")
  assert.equal(start[2].rolling, true)
  assert.equal(start[2].dir, "down")
  assert.equal(start[1].transform, "translateY(-270.00px)")
  assert.equal(start[2].transform, "translateY(-180.00px)")
  const samples = trajectory(element, frames)
  assert.ok(samples.every((sample) => sample.states[0].digit === "3" && !sample.states[0].rolling))
  assert.ok(samples.every((sample) => sample.states[0].offset === "0" && sample.states[0].transform === ""))
  const active = samples.filter((sample) => sample.ts >= 0 && sample.states.some((state) => state.rolling))
  assert.ok(active.length >= 12)
  const tens = active.map((sample) => Number(sample.states[1].offset))
  const ones = active.map((sample) => Number(sample.states[2].offset))
  assert.ok(tens.every((offset, index) => index === 0 || offset < tens[index - 1]))
  assert.ok(ones.every((offset, index) => index === 0 || offset < ones[index - 1]))
  assert.equal(tens[tens.length - 1], -3)
  assert.equal(ones[ones.length - 1], -27)
  assert.deepEqual(uniqueInOrder(active.map((sample) => sample.states[1].digit)), ["5", "4", "3", "2"])
  assert.equal(uniqueInOrder(active.map((sample) => sample.states[1].transform)).length, active.length)
  assert.ok(active.every((sample) => sample.states[1].wheel && sample.states[2].wheel))
  assert.ok(active.every((sample) => sample.states[1].dir === "down" && sample.states[2].dir === "down"))
  const last = samples[samples.length - 1]
  assert.equal(last.text, "323")
  assert.ok(last.states.every((state) => !state.rolling && !state.wheel))
  assert.deepEqual(cellDigits(element), ["3", "2", "3"])
  assert.equal(frames.size, 0)
})

test("120 to 228 keeps the unchanged tens digit still while hundred and ones roll the whole tween", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "120"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "228"
  assert.equal(element.getAttribute("data-dir"), "up")
  const start = cellStates(element)
  assert.equal(start.length, 3)
  assert.equal(start[0].rolling, true)
  assert.equal(start[0].wheel, true)
  assert.equal(start[0].digit, "1")
  assert.equal(start[1].digit, "2")
  assert.equal(start[1].rolling, false)
  assert.equal(start[1].wheel, false)
  assert.equal(start[1].transform, "")
  assert.equal(start[2].rolling, true)
  assert.equal(start[2].wheel, true)
  assert.equal(start[2].digit, "0")
  const samples = trajectory(element, frames)
  const active = samples.filter((sample) => sample.ts >= 0 && sample.states.some((state) => state.rolling))
  assert.ok(active.length >= 12)
  assert.ok(samples.every((sample) => sample.states[1].digit === "2" && !sample.states[1].rolling && !sample.states[1].wheel && sample.states[1].offset === "0"))
  const hundred = active.map((sample) => Number(sample.states[0].offset))
  const ones = active.map((sample) => Number(sample.states[2].offset))
  assert.ok(hundred.every((offset, index) => index === 0 || offset > hundred[index - 1]))
  assert.ok(ones.every((offset, index) => index === 0 || offset > ones[index - 1]))
  assert.equal(hundred[0], 0)
  assert.equal(hundred[hundred.length - 1], 1)
  assert.equal(ones[0], 0)
  assert.equal(ones[ones.length - 1], 108)
  assert.equal(uniqueInOrder(active.map((sample) => sample.states[0].transform)).length, active.length)
  assert.deepEqual(uniqueInOrder(active.map((sample) => sample.states[0].digit)), ["1", "2"])
  assert.ok(active.every((sample) => sample.states[0].wheel && sample.states[2].wheel && sample.states[0].dir === "up" && sample.states[2].dir === "up"))
  assert.equal(element.textContent, "228")
  assert.deepEqual(cellDigits(element), ["2", "2", "8"])
  assert.equal(frames.size, 0)
})

test("199 to 200 and 19 to 20 roll every changed place through the wrap together", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "199"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "200"
  assert.equal(element.getAttribute("data-dir"), "up")
  const samples = trajectory(element, frames)
  const active = samples.filter((sample) => sample.ts >= 0 && sample.states.some((state) => state.rolling))
  assert.ok(active.length >= 12)
  for (const index of [0, 1, 2]) {
    const offsets = active.map((sample) => Number(sample.states[index].offset))
    assert.ok(offsets.every((offset, i) => i === 0 || offset > offsets[i - 1]), `cell ${index} moves every frame`)
    assert.equal(offsets[0], 0)
    assert.equal(offsets[offsets.length - 1], 1)
    assert.equal(uniqueInOrder(active.map((sample) => sample.states[index].transform)).length, active.length)
    assert.ok(active.every((sample) => sample.states[index].wheel && sample.states[index].dir === "up"))
  }
  assert.deepEqual(uniqueInOrder(active.map((sample) => sample.states[0].digit)), ["1", "2"])
  assert.deepEqual(uniqueInOrder(active.map((sample) => sample.states[1].digit)), ["9", "0"])
  assert.deepEqual(uniqueInOrder(active.map((sample) => sample.states[2].digit)), ["9", "0"])
  assert.equal(element.textContent, "200")
  assert.equal(frames.size, 0)

  element.textContent = "19"
  assert.equal(element.textContent, "200")
  fireFrame(frames, 0)
  fireFrame(frames, 500)
  assert.equal(element.textContent, "19")
  assert.equal(frames.size, 1)
  fireFrame(frames, 500)
  assert.equal(frames.size, 0)
  element.textContent = "20"
  assert.equal(element.getAttribute("data-dir"), "up")
  const pair = trajectory(element, frames)
  const pairActive = pair.filter((sample) => sample.ts >= 0 && sample.states.some((state) => state.rolling))
  assert.ok(pairActive.length >= 12)
  assert.equal(pairActive[0].states.length, 2)
  assert.deepEqual(uniqueInOrder(pairActive.map((sample) => sample.states[0].digit)), ["1", "2"])
  assert.deepEqual(uniqueInOrder(pairActive.map((sample) => sample.states[1].digit)), ["9", "0"])
  assert.equal(Number(pairActive[pairActive.length - 1].states[0].offset), 1)
  assert.equal(Number(pairActive[pairActive.length - 1].states[1].offset), 1)
  assert.equal(element.textContent, "20")
  assert.equal(frames.size, 0)
})

test("1 to 3 and back visits each intermediate wheel digit", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "1"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "3"
  const up = trajectory(element, frames)
  const upActive = up.filter((sample) => sample.ts >= 0 && sample.states[0].rolling)
  assert.deepEqual(uniqueInOrder(upActive.map((sample) => sample.states[0].digit)), ["1", "2", "3"])
  assert.equal(Number(upActive[upActive.length - 1].states[0].offset), 2)
  assert.equal(element.getAttribute("data-dir"), "up")
  assert.equal(element.textContent, "3")
  element.textContent = "1"
  assert.equal(element.getAttribute("data-dir"), "down")
  const down = trajectory(element, frames)
  const downActive = down.filter((sample) => sample.ts >= 0 && sample.states[0].rolling)
  assert.deepEqual(uniqueInOrder(downActive.map((sample) => sample.states[0].digit)), ["3", "2", "1"])
  assert.equal(Number(downActive[downActive.length - 1].states[0].offset), -2)
  assert.equal(element.textContent, "1")
  assert.equal(frames.size, 0)
})

test("1 to 100 and 100 to 1 move every place continuously with leading slots appearing as needed", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "1"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "100"
  assert.equal(element.getAttribute("data-dir"), "up")
  assert.equal(element.textContent, "1")
  assert.equal(element.getAttribute("data-len"), "1")
  const start = cellStates(element)
  assert.equal(start.length, 3)
  assert.equal(start[0].empty, true)
  assert.equal(start[1].empty, true)
  assert.equal(start[2].empty, false)
  assert.equal(start[2].digit, "1")
  assert.ok(start.every((state) => state.rolling && state.wheel))
  const samples = trajectory(element, frames)
  const active = samples.filter((sample) => sample.ts >= 0 && sample.states.some((state) => state.rolling))
  assert.ok(active.length >= 14)
  const hundred = active.map((sample) => Number(sample.states[0].offset))
  const tens = active.map((sample) => Number(sample.states[1].offset))
  const ones = active.map((sample) => Number(sample.states[2].offset))
  assert.ok(hundred.every((offset, index) => index === 0 || offset > hundred[index - 1]))
  assert.ok(tens.every((offset, index) => index === 0 || offset > tens[index - 1]))
  assert.ok(ones.every((offset, index) => index === 0 || offset > ones[index - 1]))
  assert.equal(hundred[hundred.length - 1], 1)
  assert.equal(tens[tens.length - 1], 10)
  assert.equal(ones[ones.length - 1], 99)
  assert.ok(samples.every((sample) => sample.len === lenKeyOf(sample.text)), "data-len follows the displayed length")
  assert.ok(active.some((sample) => sample.states[0].empty))
  assert.ok(active.some((sample) => !sample.states[0].empty))
  assert.ok(active.filter((sample) => sample.states[0].rolling).every((sample) => sample.states[0].dir === "up"))
  assert.ok(active.filter((sample) => sample.states[1].rolling).every((sample) => sample.states[1].dir === "up"))
  assert.ok(active.filter((sample) => sample.states[2].rolling).every((sample) => sample.states[2].dir === "up"))
  assert.equal(element.textContent, "100")
  assert.equal(element.getAttribute("data-len"), "3")
  assert.deepEqual(cellDigits(element), ["1", "0", "0"])
  assert.equal(cellStates(element).every((state) => !state.rolling && !state.wheel), true)
  assert.equal(frames.size, 0)

  element.textContent = "1"
  assert.equal(element.getAttribute("data-dir"), "down")
  assert.equal(element.textContent, "100")
  const down = trajectory(element, frames)
  const downActive = down.filter((sample) => sample.ts >= 0 && sample.states.some((state) => state.rolling))
  assert.ok(downActive.length >= 14)
  for (const [index, total] of [[0, -1], [1, -10], [2, -99]]) {
    const offsets = downActive.map((sample) => Number(sample.states[index].offset))
    assert.ok(offsets.every((offset, i) => i === 0 || offset < offsets[i - 1]))
    assert.equal(offsets[offsets.length - 1], total)
    assert.ok(downActive.every((sample) => sample.states[index].dir === "down"))
  }
  assert.ok(down.every((sample) => sample.len === lenKeyOf(sample.text)))
  assert.ok(downActive.some((sample) => sample.states[0].empty || sample.states[1].empty))
  assert.equal(element.textContent, "1")
  assert.equal(element.getAttribute("data-len"), "1")
  assert.deepEqual(cellDigits(element), ["1"])
  assert.equal(frames.size, 0)
})

test("crossing 9 to 10, 99 to 100 and 100 to 99 rolls every changed place over the full tween", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "9"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "10"
  assert.equal(element.getAttribute("data-dir"), "up")
  const ten = trajectory(element, frames)
  const tenActive = ten.filter((sample) => sample.ts >= 0 && sample.states.some((state) => state.rolling))
  assert.ok(tenActive.length >= 12)
  assert.equal(tenActive[0].states.length, 2)
  assert.deepEqual(uniqueInOrder(tenActive.map((sample) => sample.states[0].digit)), ["0", "1"])
  assert.deepEqual(uniqueInOrder(tenActive.map((sample) => sample.states[1].digit)), ["9", "0"])
  assert.equal(Number(tenActive[tenActive.length - 1].states[0].offset), 1)
  assert.equal(Number(tenActive[tenActive.length - 1].states[1].offset), 1)
  assert.equal(element.textContent, "10")
  assert.equal(frames.size, 0)

  element.textContent = "99"
  assert.equal(element.textContent, "10")
  fireFrame(frames, 0)
  fireFrame(frames, 500)
  assert.equal(element.textContent, "99")
  assert.equal(frames.size, 1)
  fireFrame(frames, 500)
  assert.equal(frames.size, 0)
  element.textContent = "100"
  assert.equal(element.getAttribute("data-dir"), "up")
  const up = trajectory(element, frames)
  const upActive = up.filter((sample) => sample.ts >= 0 && sample.states.some((state) => state.rolling))
  assert.ok(upActive.length >= 12)
  assert.equal(upActive[0].states.length, 3)
  assert.deepEqual(uniqueInOrder(upActive.map((sample) => sample.states[0].digit)), ["0", "1"])
  assert.deepEqual(uniqueInOrder(upActive.map((sample) => sample.states[1].digit)), ["9", "0"])
  assert.deepEqual(uniqueInOrder(upActive.map((sample) => sample.states[2].digit)), ["9", "0"])
  for (const index of [0, 1, 2]) assert.equal(Number(upActive[upActive.length - 1].states[index].offset), 1)
  assert.ok(up.every((sample) => sample.len === lenKeyOf(sample.text)))
  assert.equal(element.textContent, "100")
  assert.equal(element.getAttribute("data-len"), "3")
  assert.equal(frames.size, 0)

  element.textContent = "99"
  assert.equal(element.getAttribute("data-dir"), "down")
  assert.equal(element.textContent, "100")
  const down = trajectory(element, frames)
  const downActive = down.filter((sample) => sample.ts >= 0 && sample.states.some((state) => state.rolling))
  assert.ok(downActive.length >= 12)
  for (const index of [0, 1, 2]) assert.equal(Number(downActive[downActive.length - 1].states[index].offset), -1)
  assert.ok(down.every((sample) => sample.len === lenKeyOf(sample.text)))
  assert.equal(element.textContent, "99")
  assert.equal(element.getAttribute("data-len"), "2")
  assert.deepEqual(cellDigits(element), ["9", "9"])
  assert.equal(frames.size, 0)
})

test("compact tps 999 to 1.2k switches representation, shrinks in place, and rolls the tenths wheel", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "999 tok/s"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "1.2k tok/s"
  assert.equal(element.getAttribute("data-dir"), "up")
  assert.equal(element.textContent, "999 tok/s")
  assert.equal(element.getAttribute("data-len"), "3")
  const samples = trajectory(element, frames)
  const texts = uniqueInOrder(samples.map((sample) => sample.text))
  assert.equal(texts[0], "999 tok/s")
  assert.equal(texts[texts.length - 1], "1.2k tok/s")
  const numeric = samples.map((sample) => {
    const number = String(sample.text).split(" ")[0]
    return number.endsWith("k") ? Number(number.slice(0, -1)) * 1000 : Number(number)
  })
  assert.ok(numeric.every((value, index) => index === 0 || value >= numeric[index - 1]))
  const compact = samples.filter((sample) => String(sample.text).split(" ")[0].endsWith("k"))
  assert.ok(compact.length >= 5)
  assert.ok(compact.every((sample) => sample.len === "4"))
  const wheelSamples = samples.filter((sample) => sample.states.length === 4 && sample.states[2].rolling)
  assert.ok(wheelSamples.length >= 5)
  assert.ok(wheelSamples.every((sample) => sample.states[0].digit === "1"))
  assert.ok(wheelSamples.every((sample) => !sample.states[0].rolling && sample.states[0].wheel === false))
  assert.ok(wheelSamples.every((sample) => sample.states[1].digit === "." && !sample.states[1].rolling))
  assert.ok(wheelSamples.every((sample) => sample.states[3].digit === "k" && !sample.states[3].rolling))
  assert.ok(wheelSamples.every((sample) => sample.states[2].dir === "up"))
  const offsets = wheelSamples.map((sample) => Number(sample.states[2].offset))
  assert.ok(offsets.every((offset, index) => index === 0 || offset >= offsets[index - 1] - 1e-9))
  assert.ok(Math.max(...offsets) <= 2 + 1e-9, "1.0k to 1.2k is two tenths-of-k wheel steps")
  assert.ok(compact.some((sample) => sample.text === "1.0k tok/s"))
  assert.ok(compact.some((sample) => sample.text === "1.1k tok/s") || compact.some((sample) => sample.text === "1.2k tok/s"))
  assert.ok(samples.every((sample) => unitText(element) === "tok/s"))
  assert.equal(element.textContent, "1.2k tok/s")
  assert.equal(element.getAttribute("data-len"), "4")
  assert.equal(element.querySelectorAll(".is-rolling").length, 0)
  assert.equal(element.querySelectorAll(".num-wheel").length, 0)
  assert.equal(frames.size, 0)
})

test("compact tps 1.2k back to 999 rolls down then restores the plain integer slot", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "1.2k tok/s"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "999 tok/s"
  assert.equal(element.getAttribute("data-dir"), "down")
  assert.equal(element.textContent, "1.2k tok/s")
  const samples = trajectory(element, frames)
  const numeric = samples.map((sample) => {
    const number = String(sample.text).split(" ")[0]
    return number.endsWith("k") ? Number(number.slice(0, -1)) * 1000 : Number(number)
  })
  assert.ok(numeric.every((value, index) => index === 0 || value <= numeric[index - 1]))
  assert.equal(numeric[numeric.length - 1], 999)
  const compact = samples.filter((sample) => String(sample.text).split(" ")[0].endsWith("k"))
  assert.ok(compact.length >= 5)
  assert.ok(compact.every((sample) => sample.len === "4"))
  const wheelSamples = samples.filter((sample) => sample.states.length === 4 && sample.states[2].rolling)
  assert.ok(wheelSamples.length >= 5)
  assert.ok(wheelSamples.every((sample) => sample.states[2].dir === "down"))
  assert.ok(wheelSamples.every((sample) => !sample.states[0].rolling && sample.states[1].digit === "." && sample.states[3].digit === "k"))
  const offsets = wheelSamples.map((sample) => Number(sample.states[2].offset))
  assert.ok(offsets.every((offset, index) => index === 0 || offset <= offsets[index - 1] + 1e-9))
  assert.ok(Math.min(...offsets) >= -2 - 1e-9)
  assert.ok(compact.some((sample) => sample.text === "1.1k tok/s") || compact.some((sample) => sample.text === "1.0k tok/s"))
  assert.ok(samples.some((sample) => sample.text === "999 tok/s" && sample.len === "3"))
  assert.ok(samples.every((sample) => unitText(element) === "tok/s"))
  assert.equal(element.textContent, "999 tok/s")
  assert.equal(element.getAttribute("data-len"), "3")
  assert.equal(element.querySelectorAll(".is-rolling").length, 0)
  assert.equal(frames.size, 0)
})

test("compact 9.9k to 10.0k grows its mantissa and data-len without moving punctuation", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "9.9k tok/s"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "10.0k tok/s"
  assert.equal(element.getAttribute("data-dir"), "up")
  assert.equal(element.getAttribute("data-len"), "4")
  const samples = trajectory(element, frames)
  const numeric = samples.map((sample) => Number(String(sample.text).split(" ")[0].slice(0, -1)) * 1000)
  assert.ok(numeric.every((value, index) => index === 0 || value >= numeric[index - 1]))
  assert.equal(element.textContent, "10.0k tok/s")
  assert.equal(element.getAttribute("data-len"), "5")
  const states = cellStates(element)
  assert.equal(states.every((state) => !state.rolling && !state.wheel), true)
  assert.equal(states.filter((state) => state.digit === "." || state.digit === "k").length, 2)
  assert.equal(frames.size, 0)
})

test("equal numeric values never roll even when their text formatting differs", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "1.0k tok/s"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "1000 tok/s"
  assert.equal(element.textContent, "1000 tok/s")
  assert.equal(element.getAttribute("data-dir"), null)
  assert.equal(element.getAttribute("data-len"), "4")
  assert.equal(element.querySelectorAll(".is-rolling").length, 0)
  assert.equal(element.querySelectorAll(".num-wheel").length, 0)
  assert.equal(frames.size, 0)
  element.textContent = "1.0k tok/s"
  assert.equal(element.textContent, "1.0k tok/s")
  assert.equal(element.getAttribute("data-dir"), null)
  assert.equal(frames.size, 0)
})

test("a new target interrupts the running count and restarts from the displayed value", () => {
  const doc = fakeDocument()
  const { win, frames, cancelled } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "323"
  const controller = attachNumeric(element, { window: win, document: doc })
  assert.ok(controller)
  element.textContent = "350"
  fireFrame(frames, 0)
  fireFrame(frames, 80)
  const midText = element.textContent
  const midDigits = cellDigits(element)
  assert.notEqual(midText, "323")
  const oldCallbacks = [...frames.values()]
  assert.equal(oldCallbacks.length, 1)
  const oldId = [...frames.keys()][0]
  element.textContent = "336"
  assert.equal(cancelled.includes(oldId), true)
  assert.equal(frames.size, 1)
  assert.equal(element.textContent, midText)
  assert.deepEqual(cellDigits(element), midDigits)
  const restart = cellStates(element)
  assert.equal(restart[0].rolling, false)
  assert.equal(restart[2].rolling, true)
  oldCallbacks[0](240)
  assert.equal(element.textContent, midText)
  assert.equal(frames.size, 1)
  const rest = trajectory(element, frames)
  assert.equal(rest[rest.length - 1].text, "336")
  assert.equal(element.textContent, "336")
  assert.equal(element.getAttribute("data-dir"), "up")
  assert.equal(frames.size, 0)
})

test("same-target writes do not interrupt and controller updates restart cleanly", () => {
  const doc = fakeDocument()
  const { win, frames, cancelled } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "100"
  const controller = attachNumeric(element, { window: win, document: doc })
  assert.ok(controller)
  element.textContent = "200"
  fireFrame(frames, 0)
  fireFrame(frames, 48)
  const midText = element.textContent
  const midDigits = cellDigits(element)
  const pendingId = [...frames.keys()][0]
  element.textContent = "200"
  assert.equal(frames.size, 1)
  assert.equal([...frames.keys()][0], pendingId)
  assert.equal(element.textContent, midText)
  assert.deepEqual(cellDigits(element), midDigits)
  assert.equal(controller.update("200"), false)
  assert.equal(frames.size, 1)
  assert.equal(controller.update("50"), true)
  assert.equal(cancelled.includes(pendingId), true)
  assert.equal(frames.size, 1)
  assert.equal(element.getAttribute("data-dir"), "down")
  const samples = trajectory(element, frames)
  assert.equal(samples[samples.length - 1].text, "50")
  assert.equal(element.textContent, "50")
  assert.equal(element.getAttribute("data-len"), "2")
  assert.equal(controller.update("50"), false)
  assert.equal(frames.size, 0)
})

test("rapid retargeting keeps one pending frame and settles on the newest target", () => {
  const doc = fakeDocument()
  const { win, frames, cancelled } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "100"
  attachNumeric(element, { window: win, document: doc })
  const targets = ["200", "180", "140", "220", "150", "260"]
  for (const target of targets) {
    element.textContent = target
    assert.equal(frames.size, 1, `${target}: only one pending frame`)
    fireFrame(frames, 0)
    fireFrame(frames, 16)
    assert.equal(frames.size, 1, `${target}: still one frame pending after a frame`)
  }
  assert.ok(cancelled.length >= targets.length - 1)
  const rest = trajectory(element, frames)
  assert.ok(rest.length > 0)
  assert.equal(element.textContent, "260")
  assert.equal(element.getAttribute("data-dir"), "up")
  assert.equal(frames.size, 0)
})

test("duration grows with numeric difference and caps large jumps instead of rolling for seconds", () => {
  const measure = (from: string, to: string) => {
    const doc = fakeDocument()
    const { win, frames } = fakeWindow()
    const element = doc.createElement("span")
    element.textContent = from
    attachNumeric(element, { window: win, document: doc })
    element.textContent = to
    const duration = measuredDuration(frames, 5)
    return { duration, finalText: element.textContent }
  }
  const one = measure("200", "201")
  const middle = measure("323", "350")
  const wide = measure("1", "100")
  const huge = measure("1", "99999")
  assert.ok(one.duration >= 220 && one.duration <= 260, `adjacent jump ${one.duration}ms stays in the motion band`)
  assert.ok(middle.duration > one.duration, `27-unit jump ${middle.duration}ms lasts longer than a 1-unit jump ${one.duration}ms`)
  assert.ok(wide.duration > middle.duration, `99-unit jump ${wide.duration}ms lasts longer than a 27-unit jump ${middle.duration}ms`)
  assert.ok(huge.duration <= 300, `huge jump is capped, got ${huge.duration}ms`)
  assert.ok(huge.duration >= wide.duration - 1, "cap never makes a huge jump faster than a slightly smaller one")
  assert.equal(wide.finalText, "100")
  assert.equal(huge.finalText, "99999")
})

test("a single wheel strip is a repeated 30-digit cycle so large values never grow the DOM", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "1"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "99999"
  const wheels = element.querySelectorAll(".num-wheel")
  assert.ok(wheels.length >= 1)
  for (const wheel of wheels) {
    const digits = wheel.querySelectorAll(".num-digit").map((digit: any) => digit.textContent)
    assert.equal(digits.length, 30)
    assert.equal(digits.join(""), "012345678901234567890123456789")
  }
  const samples = trajectory(element, frames)
  const transforms = samples.map((sample) => sample.states.map((state) => state.transform)).flat()
  for (const transform of transforms) {
    if (!transform) continue
    const match = /^translateY\((-?\d+(?:\.\d+)?)px\)$/.exec(transform)
    assert.ok(match, `bounded wheel transform, got ${transform}`)
    const shift = Number(match[1])
    assert.ok(shift <= -180 && shift >= -360, `transform ${shift}px stays within the repeated strip window`)
  }
  assert.equal(element.textContent, "99999")
  assert.equal(frames.size, 0)
})

test("reduced motion jumps straight to the target without wheels or frames", () => {
  const doc = fakeDocument()
  const { win, frames, timers } = fakeWindow({ reduced: true })
  const element = doc.createElement("span")
  element.textContent = "323"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "350"
  assert.equal(element.textContent, "350")
  assert.equal(element.getAttribute("data-dir"), "up")
  assert.equal(element.getAttribute("data-len"), "3")
  assert.equal(element.querySelectorAll(".is-rolling").length, 0)
  assert.equal(element.querySelectorAll(".num-wheel").length, 0)
  assert.deepEqual(cellDigits(element), ["3", "5", "0"])
  assert.equal(frames.size, 0)
  assert.equal(timers.size, 0)
  element.textContent = "323"
  assert.equal(element.textContent, "323")
  assert.equal(element.getAttribute("data-dir"), "down")
  assert.equal(element.querySelectorAll(".is-rolling").length, 0)
  assert.equal(frames.size, 0)
})

test("the timer fallback drives the count frame by frame when requestAnimationFrame is unavailable", () => {
  const doc = fakeDocument()
  const { win, frames, timers } = fakeWindow({ raf: false })
  const element = doc.createElement("span")
  element.textContent = "323"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "350"
  assert.equal(timers.size, 1)
  assert.equal(frames.size, 0)
  let ticks = 0
  while (timers.size > 0 && ticks < 40) {
    fireTimers(timers)
    ticks += 1
  }
  assert.ok(ticks >= 10, `runs frame-by-frame over several ticks, got ${ticks}`)
  assert.equal(timers.size, 0)
  assert.equal(element.textContent, "350")
  assert.equal(element.getAttribute("data-dir"), "up")
  assert.equal(element.querySelectorAll(".is-rolling").length, 0)
  assert.equal(frames.size, 0)
})

test("disconnect cancels pending counts and disconnects the observer", () => {
  const doc = fakeDocument()
  const { win, frames, FakeObserver } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "323"
  const controller = attachNumeric(element, { window: win, document: doc })
  assert.ok(controller)
  element.textContent = "350"
  assert.equal(frames.size, 1)
  controller.disconnect()
  assert.equal(frames.size, 0)
  assert.equal(FakeObserver.instances[0].disconnected, true)
  assert.equal(element.textContent, "323")
})

test("status digits sample the newest value once per second across every wired item", () => {
  const doc = fakeDocument()
  const { win, timers, frames } = fakeWindow()
  let clock = 0
  const a = doc.createElement("span")
  const b = doc.createElement("span")
  a.textContent = "100"
  b.textContent = "300"
  const controllers = wireStatusDigits([a, b], { window: win, document: doc, now: () => clock })
  assert.equal(STATUS_SAMPLE_MS, 1000)
  assert.equal(controllers.length, 2)
  a.textContent = "110"
  b.textContent = "300"
  assert.equal(timers.size, 1)
  assert.equal([...timers.values()][0].ms, 0)
  assert.equal(a.textContent, "100")
  fireTimers(timers)
  assert.equal(a.textContent, "100")
  assert.equal(a.getAttribute("data-dir"), "up")
  assert.equal(b.textContent, "300")
  assert.equal(frames.size, 1)
  assert.equal(timers.size, 0)
  clock = 200
  a.textContent = "120"
  clock = 400
  a.textContent = "130"
  clock = 700
  a.textContent = "150"
  assert.equal(timers.size, 1)
  assert.equal([...timers.values()][0].ms, 800)
  assert.equal(a.textContent, "100")
  clock = 1000
  fireTimers(timers)
  assert.equal(a.textContent, "100")
  assert.equal(a.getAttribute("data-dir"), "up")
  assert.equal(frames.size, 1)
  const sampled = trajectory(a, frames).at(-1)
  assert.equal(sampled?.text, "150")
  assert.equal(frames.size, 0)
  clock = 2000
  a.textContent = "160"
  assert.equal([...timers.values()][0].ms, 0)
  a.textContent = "150"
  fireTimers(timers)
  assert.equal(timers.size, 0)
  assert.equal(frames.size, 0)
  assert.equal(a.textContent, "150")
  a.textContent = "150"
  assert.equal(timers.size, 0)
  assert.equal(frames.size, 0)
  clock = 3000
  a.textContent = "151"
  b.textContent = "301"
  assert.equal(timers.size, 1)
  assert.equal([...timers.values()][0].ms, 0)
  fireTimers(timers)
  assert.equal(timers.size, 0)
  assert.equal(frames.size, 2)
  assert.equal(a.getAttribute("data-dir"), "up")
  assert.equal(b.getAttribute("data-dir"), "up")
  for (const controller of controllers) controller.disconnect()
  assert.equal(frames.size, 0)
})

test("a 2Hz fallback still interrupts one frame at a time without stacking", () => {
  const doc = fakeDocument()
  const { win, frames, cancelled } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "100"
  wireStatusDigits(element, { window: win, document: doc, intervalMs: 0 })
  for (const target of ["200", "180", "260"]) {
    element.textContent = target
    assert.equal(frames.size, 1)
    fireFrame(frames, 0)
    fireFrame(frames, 240)
    assert.equal(frames.size, 1, `${target}: one frame stays pending`)
  }
  assert.ok(cancelled.length >= 2)
  assert.equal(trajectory(element, frames).at(-1)?.text, "260")
  assert.equal(element.textContent, "260")
  assert.equal(frames.size, 0)
})

test("non-numeric transitions settle immediately with direction metadata", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "—"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "42"
  assert.equal(element.textContent, "42")
  assert.equal(element.getAttribute("data-dir"), "up")
  assert.equal(element.querySelectorAll(".is-rolling").length, 0)
  assert.equal(frames.size, 0)
  element.textContent = "—"
  assert.equal(element.textContent, "—")
  assert.equal(element.getAttribute("data-dir"), null)
  assert.equal(frames.size, 0)
})
