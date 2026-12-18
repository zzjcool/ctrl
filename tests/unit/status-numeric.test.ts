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
  for (let timestamp = 0; frames.size > 0 && timestamp <= 1200; timestamp += step) {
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
  while (frames.size > 0 && timestamp <= 1500) {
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
function planFramesOf(samples: any[], cellCount: number) {
  return samples.filter((frame) => frame.ts >= 0 && frame.states.length === cellCount && frame.states.some((state: any) => state.wheel))
}
function numericDigitsOf(frame: any): string {
  return frame.states
    .map((state: any) => state.digit)
    .filter((digit: string) => /^\d$/.test(digit))
    .join("")
}
function frameInteger(frame: any): number {
  return Number(numericDigitsOf(frame))
}
function offsetsOf(frames: any[], index: number): number[] {
  return frames.map((frame) => Number(frame.states[index].offset))
}
function transformsOf(frames: any[], index: number): string[] {
  return frames.map((frame) => frame.states[index].transform)
}
function assertStrictMonotonic(values: number[], direction: 1 | -1, label: string) {
  for (let i = 1; i < values.length; i += 1) {
    assert.ok(direction > 0 ? values[i] > values[i - 1] : values[i] < values[i - 1], `${label}: value at frame ${i} moved in the expected direction (${values[i - 1]} -> ${values[i]})`)
  }
}
function assertNoPause(frames: any[], indexes: number[]) {
  assert.ok(frames.length >= 12, `at least 12 rendered frames, got ${frames.length}`)
  for (let i = 1; i < frames.length; i += 1) {
    assert.equal(frames[i].ts - frames[i - 1].ts, 16, `frame ${i} is contiguous`)
    const changed = indexes.some((index) => {
      const prior = frames[i - 1].states[index]
      const next = frames[i].states[index]
      return prior.offset !== next.offset || prior.transform !== next.transform || prior.digit !== next.digit
    })
    assert.equal(changed, true, `frame ${i} at ${frames[i].ts}ms moves visually`)
  }
}
function assertStaticCell(frames: any[], index: number, digit: string) {
  assert.ok(frames.every((frame) => !frame.states[index].wheel && !frame.states[index].rolling && frame.states[index].offset === "0" && frame.states[index].transform === "" && frame.states[index].digit === digit))
}
function assertRollingCell(frames: any[], index: number) {
  assert.ok(frames.every((frame) => frame.states[index].wheel && frame.states[index].rolling))
}
function assertIntegerSeries(frames: any[], from: number, to: number, direction: 1 | -1) {
  const values = frames.map(frameInteger)
  assert.equal(values[0], from)
  assert.equal(values.at(-1), to)
  for (let i = 1; i < values.length; i += 1) {
    assert.ok(direction > 0 ? values[i] >= values[i - 1] : values[i] <= values[i - 1], `integer at frame ${i}: ${values[i - 1]} -> ${values[i]}`)
  }
  return values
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
  assert.match(css, /#status-events[\s\S]*?text-align:\s*right/, "count slots right-align their digits")
  assert.match(css, /#status-speed\s*\{[^}]*text-align:\s*right/, "speed slot right-aligns its numeric part")
  assert.match(css, /\.status-num \.num-part\s*\{[^}]*text-align:\s*right/, "num-part right-aligns hidden-leading-zero runs")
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
  assert.ok(DIGIT_ROLL_MS >= 500 && DIGIT_ROLL_MS <= 800, `digit roll ${DIGIT_ROLL_MS}ms stays in the 1Hz motion band`)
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

test("323 to 350 continuously counts 323 through 350 while hundred stays still and changed places keep rolling", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "323"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "350"
  assert.equal(element.textContent, "323")
  assert.equal(element.getAttribute("data-dir"), "up")
  const samples = trajectory(element, frames)
  const total = samples[samples.length - 1].ts
  assert.ok(total >= 500 && total <= 800, `total ${total}ms stays in 500-800ms`)
  const plan = planFramesOf(samples, 3)
  assertStaticCell(plan, 0, "3")
  assertRollingCell(plan, 1)
  assertRollingCell(plan, 2)
  assertStrictMonotonic(offsetsOf(plan, 2), 1, "ones")
  assertStrictMonotonic(offsetsOf(plan, 1), 1, "tens")
  assert.deepEqual(offsetsOf(plan, 1).at(-1), 3)
  assert.deepEqual(offsetsOf(plan, 2).at(-1), 27)
  assert.ok(offsetsOf(plan, 1).every((offset, i) => i === 0 || offset > offsetsOf(plan, 1)[i - 1]))
  assert.ok(new Set(transformsOf(plan, 2)).size >= plan.length - 1)
  assert.ok(new Set(transformsOf(plan, 1)).size >= plan.length - 1)
  assert.equal(uniqueInOrder(plan.map((frame) => frame.states[1].digit)).join(""), "2345")
  const values = assertIntegerSeries(plan, 323, 350, 1)
  assert.ok(values.some((value) => value > 323 && value < 350))
  assertNoPause(plan, [1, 2])
  assert.equal(element.textContent, "350")
  assert.deepEqual(cellDigits(element), ["3", "5", "0"])
  assert.equal(element.querySelectorAll(".num-wheel").length, 0)
  assert.equal(frames.size, 0)
})

test("200 to 201 rolls ones continuously through every frame without pausing", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "200"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "201"
  const samples = trajectory(element, frames)
  const total = samples[samples.length - 1].ts
  assert.ok(total >= 500 && total <= 800, `total ${total}ms`)
  const plan = planFramesOf(samples, 3)
  assertStaticCell(plan, 0, "2")
  assertStaticCell(plan, 1, "0")
  assertRollingCell(plan, 2)
  const offsets = offsetsOf(plan, 2)
  assertStrictMonotonic(offsets, 1, "ones")
  assert.equal(offsets[0], 0)
  assert.equal(offsets.at(-1), 1)
  assert.deepEqual(uniqueInOrder(plan.map((frame) => frame.states[2].digit)), ["0", "1"])
  assertIntegerSeries(plan, 200, 201, 1)
  assertNoPause(plan, [2])
  assert.equal(element.textContent, "201")
  assert.deepEqual(cellDigits(element), ["2", "0", "1"])
  assert.equal(frames.size, 0)
})

test("350 to 323 continuously counts backward while hundred stays 3", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "350"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "323"
  assert.equal(element.getAttribute("data-dir"), "down")
  const samples = trajectory(element, frames)
  const total = samples[samples.length - 1].ts
  assert.ok(total >= 500 && total <= 800, `total ${total}ms`)
  const plan = planFramesOf(samples, 3)
  assertStaticCell(plan, 0, "3")
  assertRollingCell(plan, 1)
  assertRollingCell(plan, 2)
  assertStrictMonotonic(offsetsOf(plan, 2), -1, "ones")
  assertStrictMonotonic(offsetsOf(plan, 1), -1, "tens")
  assert.equal(offsetsOf(plan, 2).at(-1), -27)
  assert.equal(offsetsOf(plan, 1).at(-1), -3)
  assert.equal(uniqueInOrder(plan.map((frame) => frame.states[1].digit)).join(""), "5432")
  assertIntegerSeries(plan, 350, 323, -1)
  assertNoPause(plan, [1, 2])
  assert.equal(element.textContent, "323")
  assert.deepEqual(cellDigits(element), ["3", "2", "3"])
  assert.equal(frames.size, 0)
})

test("0 to 100, 100 to 200 and 100 to 0 move every changed place in lockstep at 10x per place", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "0"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "100"
  const upSamples = trajectory(element, frames)
  const upPlan = planFramesOf(upSamples, 3)
  for (let index = 0; index < 3; index += 1) assertRollingCell(upPlan, index)
  assert.equal(offsetsOf(upPlan, 2).at(-1), 100)
  assert.equal(offsetsOf(upPlan, 1).at(-1), 10)
  assert.equal(offsetsOf(upPlan, 0).at(-1), 1)
  for (const frame of upPlan) {
    const ones = Number(frame.states[2].offset)
    const tens = Number(frame.states[1].offset)
    const hundred = Number(frame.states[0].offset)
    assert.ok(Math.abs(ones - tens * 10) < 0.01, `ones ${ones} moves 10x tens ${tens}`)
    assert.ok(Math.abs(tens - hundred * 10) < 0.01, `tens ${tens} moves 10x hundred ${hundred}`)
  }
  const upValues = assertIntegerSeries(upPlan, 0, 100, 1)
  for (let i = 1; i < upValues.length; i += 1) assert.ok(upValues[i] > upValues[i - 1], `0 to 100 frame ${i} advances from ${upValues[i - 1]} to ${upValues[i]}`)
  assertNoPause(upPlan, [0, 1, 2])
  assert.equal(element.textContent, "100")
  assert.equal(frames.size, 0)
  element.textContent = "200"
  const wideSamples = trajectory(element, frames)
  const widePlan = planFramesOf(wideSamples, 3)
  for (let index = 0; index < 3; index += 1) assertRollingCell(widePlan, index)
  assert.equal(offsetsOf(widePlan, 2).at(-1), 100)
  assert.equal(offsetsOf(widePlan, 1).at(-1), 10)
  assert.equal(offsetsOf(widePlan, 0).at(-1), 1)
  const wideValues = assertIntegerSeries(widePlan, 100, 200, 1)
  for (let i = 1; i < wideValues.length; i += 1) assert.ok(wideValues[i] > wideValues[i - 1], `100 to 200 frame ${i} advances from ${wideValues[i - 1]} to ${wideValues[i]}`)
  assertNoPause(widePlan, [0, 1, 2])
  assert.equal(element.textContent, "200")
  assert.equal(frames.size, 0)
  element.textContent = "100"
  assert.equal(element.getAttribute("data-dir"), "down")
  const downSamples = trajectory(element, frames)
  const downPlan = planFramesOf(downSamples, 3)
  for (let index = 0; index < 3; index += 1) assertRollingCell(downPlan, index)
  assert.equal(offsetsOf(downPlan, 2).at(-1), -100)
  assert.equal(offsetsOf(downPlan, 1).at(-1), -10)
  assert.equal(offsetsOf(downPlan, 0).at(-1), -1)
  const downValues = assertIntegerSeries(downPlan, 200, 100, -1)
  for (let i = 1; i < downValues.length - 1; i += 1) assert.ok(downValues[i] < downValues[i - 1], `200 to 100 frame ${i} decreases from ${downValues[i - 1]} to ${downValues[i]}`)
  assert.ok(downValues[downValues.length - 1] <= downValues[downValues.length - 2])
  assertNoPause(downPlan, [0, 1, 2])
  assert.equal(element.textContent, "100")
  assert.equal(element.getAttribute("data-len"), "3")
  assert.equal(frames.size, 0)
})

test("120 to 228 counts every intermediate integer with all changed digit places rolling together", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "120"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "228"
  const samples = trajectory(element, frames)
  const total = samples[samples.length - 1].ts
  assert.ok(total >= 500 && total <= 800, `total ${total}ms`)
  const plan = planFramesOf(samples, 3)
  assertRollingCell(plan, 0)
  assertRollingCell(plan, 1)
  assertRollingCell(plan, 2)
  assertStrictMonotonic(offsetsOf(plan, 2), 1, "ones")
  const tensOffsets = offsetsOf(plan, 1)
  const hundredOffsets = offsetsOf(plan, 0)
  assert.ok(tensOffsets.every((offset, i) => i === 0 || offset >= tensOffsets[i - 1]))
  assert.ok(hundredOffsets.every((offset, i) => i === 0 || offset >= hundredOffsets[i - 1]))
  assert.equal(tensOffsets.at(-1), 10)
  assert.equal(hundredOffsets.at(-1), 1)
  assert.equal(offsetsOf(plan, 2).at(-1), 108)
  assert.ok(tensOffsets[1] > 0 && hundredOffsets[1] > 0, "all changed places start rolling on the first frame")
  assert.equal(uniqueInOrder(plan.map((frame) => frame.states[0].digit)).join(""), "12")
  assert.ok(uniqueInOrder(plan.map((frame) => frame.states[1].digit)).join("").includes("23456789012"))
  const values = assertIntegerSeries(plan, 120, 228, 1)
  assert.ok(values.some((value) => value > 120 && value < 228))
  assertNoPause(plan, [0, 1, 2])
  assert.equal(element.textContent, "228")
  assert.deepEqual(cellDigits(element), ["2", "2", "8"])
  assert.equal(frames.size, 0)
})

test("199 to 200 and 19 to 20 carry every changed place at the same instant without gaps", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "199"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "200"
  const samples = trajectory(element, frames)
  const total = samples[samples.length - 1].ts
  assert.ok(total >= 500 && total <= 800, `total ${total}ms`)
  const plan = planFramesOf(samples, 3)
  for (let index = 0; index < 3; index += 1) {
    assertRollingCell(plan, index)
    assertStrictMonotonic(offsetsOf(plan, index), 1, `place ${index}`)
    assert.equal(offsetsOf(plan, index).at(-1), 1)
  }
  assert.deepEqual(uniqueInOrder(plan.map((frame) => frame.states[0].digit)), ["1", "2"])
  assert.deepEqual(uniqueInOrder(plan.map((frame) => frame.states[1].digit)), ["9", "0"])
  assert.deepEqual(uniqueInOrder(plan.map((frame) => frame.states[2].digit)), ["9", "0"])
  const carryFrame = plan.findIndex((frame, i) => i > 0 && frameInteger(frame) !== frameInteger(plan[i - 1]))
  assert.equal(carryFrame, plan.length - 1, "all three digits wrap on the same final carry frame")
  assertIntegerSeries(plan, 199, 200, 1)
  assertNoPause(plan, [0, 1, 2])
  assert.equal(element.textContent, "200")
  assert.equal(frames.size, 0)
  element.textContent = "19"
  const settle = trajectory(element, frames)
  assert.equal(settle.at(-1)?.text, "19")
  element.textContent = "20"
  assert.equal(element.getAttribute("data-dir"), "up")
  const pair = trajectory(element, frames)
  const pairPlan = planFramesOf(pair, 2)
  assertRollingCell(pairPlan, 0)
  assertRollingCell(pairPlan, 1)
  assert.deepEqual(uniqueInOrder(pairPlan.map((frame) => frame.states[0].digit)), ["1", "2"])
  assert.deepEqual(uniqueInOrder(pairPlan.map((frame) => frame.states[1].digit)), ["9", "0"])
  for (const index of [0, 1]) {
    assertStrictMonotonic(offsetsOf(pairPlan, index), 1, `pair place ${index}`)
    assert.equal(offsetsOf(pairPlan, index).at(-1), 1)
  }
  assertIntegerSeries(pairPlan, 19, 20, 1)
  assertNoPause(pairPlan, [0, 1])
  assert.equal(element.textContent, "20")
  assert.equal(frames.size, 0)
})

test("1 to 3 and back visits each intermediate wheel digit continuously", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "1"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "3"
  const upSamples = trajectory(element, frames)
  const upPlan = planFramesOf(upSamples, 1)
  assertRollingCell(upPlan, 0)
  assertStrictMonotonic(offsetsOf(upPlan, 0), 1, "ones up")
  assert.deepEqual(uniqueInOrder(upPlan.map((frame) => frame.states[0].digit)), ["1", "2", "3"])
  assert.equal(offsetsOf(upPlan, 0).at(-1), 2)
  assertIntegerSeries(upPlan, 1, 3, 1)
  assertNoPause(upPlan, [0])
  assert.equal(element.textContent, "3")
  element.textContent = "1"
  assert.equal(element.getAttribute("data-dir"), "down")
  const downSamples = trajectory(element, frames)
  const downPlan = planFramesOf(downSamples, 1)
  assertRollingCell(downPlan, 0)
  assertStrictMonotonic(offsetsOf(downPlan, 0), -1, "ones down")
  assert.deepEqual(uniqueInOrder(downPlan.map((frame) => frame.states[0].digit)), ["3", "2", "1"])
  assert.equal(offsetsOf(downPlan, 0).at(-1), -2)
  assertIntegerSeries(downPlan, 3, 1, -1)
  assertNoPause(downPlan, [0])
  assert.equal(element.textContent, "1")
  assert.equal(frames.size, 0)
})

test("1 to 100 and 100 to 1 count continuously while all three places roll and leading slots hide from the left", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "1"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "100"
  const samples = trajectory(element, frames)
  const total = samples[samples.length - 1].ts
  assert.ok(total >= 500 && total <= 800, `total ${total}ms`)
  const plan = planFramesOf(samples, 3)
  for (let index = 0; index < 3; index += 1) {
    assertRollingCell(plan, index)
    assertStrictMonotonic(offsetsOf(plan, index), 1, `place ${index}`)
  }
  assert.equal(offsetsOf(plan, 0).at(-1), 1)
  assert.equal(offsetsOf(plan, 1).at(-1), 10)
  assert.equal(offsetsOf(plan, 2).at(-1), 99)
  assert.ok(plan[0].states.filter((state: any) => state.empty).length >= 1)
  assertIntegerSeries(plan, 1, 100, 1)
  assertNoPause(plan, [0, 1, 2])
  assert.ok(samples.every((sample) => sample.len === lenKeyOf(sample.text)))
  assert.equal(element.textContent, "100")
  assert.equal(element.getAttribute("data-len"), "3")
  assert.equal(frames.size, 0)
  element.textContent = "1"
  assert.equal(element.getAttribute("data-dir"), "down")
  const downSamples = trajectory(element, frames)
  const downTotal = downSamples[downSamples.length - 1].ts
  assert.ok(downTotal >= 500 && downTotal <= 800, `total ${downTotal}ms`)
  const downPlan = planFramesOf(downSamples, 3)
  for (let index = 0; index < 3; index += 1) {
    assertRollingCell(downPlan, index)
    assertStrictMonotonic(offsetsOf(downPlan, index), -1, `down place ${index}`)
  }
  assert.equal(offsetsOf(downPlan, 0).at(-1), -1)
  assert.equal(offsetsOf(downPlan, 1).at(-1), -10)
  assert.equal(offsetsOf(downPlan, 2).at(-1), -99)
  assertIntegerSeries(downPlan, 100, 1, -1)
  assertNoPause(downPlan, [0, 1, 2])
  assert.ok(downSamples.every((sample) => sample.len === lenKeyOf(sample.text)))
  assert.equal(element.textContent, "1")
  assert.equal(element.getAttribute("data-len"), "1")
  assert.equal(frames.size, 0)
})

test("crossing 9 to 10, 99 to 100 and 100 to 99 wraps all changed places on the same frame", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "9"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "10"
  const tenSamples = trajectory(element, frames)
  const tenPlan = planFramesOf(tenSamples, 2)
  assertRollingCell(tenPlan, 0)
  assertRollingCell(tenPlan, 1)
  assert.deepEqual(uniqueInOrder(tenPlan.map((frame) => frame.states[0].digit)), ["0", "1"])
  assert.deepEqual(uniqueInOrder(tenPlan.map((frame) => frame.states[1].digit)), ["9", "0"])
  for (const index of [0, 1]) {
    assertStrictMonotonic(offsetsOf(tenPlan, index), 1, `ten place ${index}`)
    assert.equal(offsetsOf(tenPlan, index).at(-1), 1)
  }
  assertIntegerSeries(tenPlan, 9, 10, 1)
  assertNoPause(tenPlan, [0, 1])
  assert.equal(element.textContent, "10")
  assert.equal(frames.size, 0)
  element.textContent = "99"
  trajectory(element, frames)
  element.textContent = "100"
  const upSamples = trajectory(element, frames)
  const upPlan = planFramesOf(upSamples, 3)
  assertRollingCell(upPlan, 0)
  assertRollingCell(upPlan, 1)
  assertRollingCell(upPlan, 2)
  assert.deepEqual(uniqueInOrder(upPlan.map((frame) => frame.states[0].digit)), ["0", "1"])
  assert.deepEqual(uniqueInOrder(upPlan.map((frame) => frame.states[1].digit)), ["9", "0"])
  assert.deepEqual(uniqueInOrder(upPlan.map((frame) => frame.states[2].digit)), ["9", "0"])
  for (const index of [0, 1, 2]) {
    assertStrictMonotonic(offsetsOf(upPlan, index), 1, `up place ${index}`)
    assert.equal(offsetsOf(upPlan, index).at(-1), 1)
  }
  assertIntegerSeries(upPlan, 99, 100, 1)
  assertNoPause(upPlan, [0, 1, 2])
  assert.ok(upSamples.every((sample) => sample.len === lenKeyOf(sample.text)))
  assert.equal(element.textContent, "100")
  assert.equal(element.getAttribute("data-len"), "3")
  assert.equal(frames.size, 0)
  element.textContent = "99"
  assert.equal(element.getAttribute("data-dir"), "down")
  const downSamples = trajectory(element, frames)
  const downPlan = planFramesOf(downSamples, 3)
  assertRollingCell(downPlan, 0)
  assertRollingCell(downPlan, 1)
  assertRollingCell(downPlan, 2)
  assert.deepEqual(uniqueInOrder(downPlan.map((frame) => frame.states[0].digit)), ["1", "0"])
  assert.deepEqual(uniqueInOrder(downPlan.map((frame) => frame.states[1].digit)), ["0", "9"])
  assert.deepEqual(uniqueInOrder(downPlan.map((frame) => frame.states[2].digit)), ["0", "9"])
  for (const index of [0, 1, 2]) {
    assertStrictMonotonic(offsetsOf(downPlan, index), -1, `down place ${index}`)
    assert.equal(offsetsOf(downPlan, index).at(-1), -1)
  }
  assertIntegerSeries(downPlan, 100, 99, -1)
  assertNoPause(downPlan, [0, 1, 2])
  assert.ok(downSamples.every((sample) => sample.len === lenKeyOf(sample.text)))
  assert.equal(element.textContent, "99")
  assert.equal(element.getAttribute("data-len"), "2")
  assert.equal(frames.size, 0)
})

test("compact tps 999 to 1.2k switches to compact in place and rolls tenths continuously through 0,1,2", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "999 tok/s"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "1.2k tok/s"
  assert.equal(element.getAttribute("data-dir"), "up")
  assert.equal(element.textContent, "999 tok/s")
  const samples = trajectory(element, frames)
  const plan = planFramesOf(samples, 4)
  assert.ok(plan.length >= 12)
  assert.ok(plan.every((frame) => frame.len === "4"))
  assert.ok(plan.every((frame) => frame.states[0].digit === "1" && frame.states[0].wheel === false && !frame.states[0].rolling))
  assert.ok(plan.every((frame) => frame.states[1].digit === "." && frame.states[1].wheel === false))
  assert.ok(plan.every((frame) => frame.states[3].digit === "k" && frame.states[3].wheel === false))
  assertRollingCell(plan, 2)
  assertStrictMonotonic(offsetsOf(plan, 2), 1, "tenths")
  assert.equal(offsetsOf(plan, 2)[0], 0)
  assert.equal(offsetsOf(plan, 2).at(-1), 2)
  assert.deepEqual(uniqueInOrder(plan.map((frame) => frame.states[2].digit)), ["0", "1", "2"])
  assertIntegerSeries(plan, 10, 12, 1)
  assertNoPause(plan, [2])
  assert.ok(plan.some((frame) => frame.text === "1.0k tok/s"))
  assert.ok(plan.some((frame) => frame.text === "1.1k tok/s"))
  assert.ok(plan.some((frame) => frame.text === "1.2k tok/s"))
  assert.ok(samples.every((sample) => unitText(element) === "tok/s"))
  assert.equal(element.textContent, "1.2k tok/s")
  assert.equal(element.getAttribute("data-len"), "4")
  assert.equal(element.querySelectorAll(".num-wheel").length, 0)
  assert.equal(frames.size, 0)
})

test("compact tps 1.2k back to 999 rolls tenths continuously down 2,1,0 then restores the plain integer slot", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "1.2k tok/s"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "999 tok/s"
  assert.equal(element.getAttribute("data-dir"), "down")
  assert.equal(element.textContent, "1.2k tok/s")
  const samples = trajectory(element, frames)
  const plan = planFramesOf(samples, 4)
  assert.ok(plan.length >= 12)
  assert.ok(plan.every((frame) => frame.len === "4"))
  assert.ok(plan.every((frame) => frame.states[0].digit === "1" && frame.states[0].wheel === false))
  assert.ok(plan.every((frame) => frame.states[1].digit === "." && frame.states[3].digit === "k"))
  assertRollingCell(plan, 2)
  assertStrictMonotonic(offsetsOf(plan, 2), -1, "tenths down")
  assert.equal(offsetsOf(plan, 2)[0], 0)
  assert.equal(offsetsOf(plan, 2).at(-1), -2)
  assert.deepEqual(uniqueInOrder(plan.map((frame) => frame.states[2].digit)), ["2", "1", "0"])
  assertIntegerSeries(plan, 12, 10, -1)
  assertNoPause(plan, [2])
  assert.ok(plan.some((frame) => frame.text === "1.1k tok/s"))
  assert.ok(plan.some((frame) => frame.text === "1.0k tok/s"))
  assert.equal(element.textContent, "999 tok/s")
  assert.equal(element.getAttribute("data-len"), "3")
  assert.deepEqual(cellDigits(element), ["9", "9", "9"])
  assert.equal(element.querySelectorAll(".num-wheel").length, 0)
  assert.equal(frames.size, 0)
})

test("compact 9.9k to 10.0k counts continuously across the carry and grows data-len without pausing", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "9.9k tok/s"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "10.0k tok/s"
  assert.equal(element.getAttribute("data-dir"), "up")
  assert.equal(element.getAttribute("data-len"), "4")
  const samples = trajectory(element, frames)
  const plan = planFramesOf(samples, 5)
  assert.ok(plan.length >= 12)
  for (const index of [0, 1, 3]) {
    assertRollingCell(plan, index)
    assertStrictMonotonic(offsetsOf(plan, index), 1, `compact place ${index}`)
    assert.equal(offsetsOf(plan, index).at(-1), 1)
  }
  assert.ok(plan.every((frame) => frame.states[2].digit === "." && frame.states[2].wheel === false && frame.states[4].digit === "k" && frame.states[4].wheel === false))
  assertIntegerSeries(plan, 99, 100, 1)
  assertNoPause(plan, [0, 1, 3])
  assert.equal(element.textContent, "10.0k tok/s")
  assert.equal(element.getAttribute("data-len"), "5")
  assert.equal(element.querySelectorAll(".num-wheel").length, 0)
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
  assert.ok(one.duration >= 500 && one.duration <= 800, `adjacent jump ${one.duration}ms stays in the 500-800ms motion band`)
  assert.ok(middle.duration > one.duration, `27-unit jump ${middle.duration}ms lasts longer than a 1-unit jump ${one.duration}ms`)
  assert.ok(wide.duration > middle.duration, `99-unit jump ${wide.duration}ms lasts longer than a 27-unit jump ${middle.duration}ms`)
  assert.ok(huge.duration <= 800, `huge jump is capped, got ${huge.duration}ms`)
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
  fireFrame(frames, 0)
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
  while (timers.size > 0 && ticks < 80) {
    fireTimers(timers)
    ticks += 1
  }
  assert.ok(ticks >= 20, `runs frame-by-frame over several ticks, got ${ticks}`)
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
