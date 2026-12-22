import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { attachNumeric, wireStatusDigits } from "../../src/web/public/status-digits.js"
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
    partLen: element.querySelector(".num-part")?.getAttribute("data-len") ?? null,
    compact: element.querySelector(".num-part")?.getAttribute("data-compact") === "true",
    partClass: element.querySelector(".num-part")?.className ?? "",
    layers: element.querySelectorAll(".num-roll-layer").map((layer: any) => ({
      className: layer.className,
      compact: layer.getAttribute("data-compact") === "true",
      transform: layer.style.transform,
      glyphs: layer.querySelectorAll(".num-glyph").map((glyph: any) => glyph.style.transform),
      cells: layer.querySelectorAll(".num-cell").map((cell: any) => ({
        digit: cellDigit(cell),
        rolling: cell.classList.contains("is-rolling"),
      })),
    })),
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
function rollFramesOf(samples: any[]): any[] {
  return samples.filter((frame) => frame.ts >= 0 && frame.layers.length === 2)
}
function layerByClass(frame: any, name: string): any {
  return frame.layers.find((layer: any) => String(layer.className).includes(name))
}
function layerDigits(layer: any): string {
  return layer.cells.map((cell: any) => cell.digit).join("")
}

test("plan A rolls 999 into 1.0k then counts to 1.2k with compact typography", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "999 tok/s"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "1.2k tok/s"
  assert.equal(element.getAttribute("data-dir"), "up")
  assert.equal(element.textContent, "999 tok/s")
  const samples = trajectory(element, frames)
  const rolls = rollFramesOf(samples)
  assert.ok(rolls.length >= 8, `roll frames ${rolls.length}`)
  const roll = rolls[0]
  assert.match(roll.partClass, /is-format-rolling/)
  const oldLayer = layerByClass(roll, "is-roll-old")
  const newLayer = layerByClass(roll, "is-roll-new")
  assert.ok(oldLayer && newLayer)
  assert.equal(layerDigits(oldLayer), "999")
  assert.equal(oldLayer.compact, false)
  assert.equal(layerDigits(newLayer), "1.0k")
  assert.equal(newLayer.compact, true)
  assert.ok(oldLayer.glyphs.every((value: string) => value.startsWith("translateY(")))
  assert.ok(newLayer.glyphs.every((value: string) => value.startsWith("translateY(") && value !== "translateY(0.0000px)"))
  for (const frame of rolls) {
    for (const layer of frame.layers) {
      assert.equal(layer.transform, "")
      assert.ok(layer.cells.every((cell: any) => cell.rolling), "format roll marks every cell rolling for mask")
    }
  }
  const plan = planFramesOf(samples, 4)
  assert.ok(plan.length >= 12)
  assert.ok(plan.every((frame) => frame.len === "5" && frame.partLen === "5" && frame.compact === true))
  assert.ok(plan.every((frame) => frame.states[0].digit === "1" && frame.states[0].wheel === false))
  assert.ok(plan.every((frame) => frame.states[1].digit === "." && frame.states[1].wheel === false && frame.states[3].digit === "k" && frame.states[3].wheel === false))
  assertRollingCell(plan, 2)
  const tenthsOffsets = offsetsOf(plan, 2)
  assertStrictMonotonic(tenthsOffsets, 1, "tenths")
  assert.ok(tenthsOffsets[0]! >= 0 && tenthsOffsets[0]! < 1)
  assert.ok(tenthsOffsets.at(-1)! >= 1.9 && tenthsOffsets.at(-1)! <= 2)
  assert.deepEqual(uniqueInOrder(plan.map((frame) => frame.states[2].digit)), ["0", "1", "2"])
  assertIntegerSeries(plan, 10, 12, 1)
  assert.ok(plan.some((frame) => frame.text === "1.0k tok/s"))
  assert.ok(plan.some((frame) => frame.text === "1.1k tok/s"))
  assert.ok(plan.some((frame) => frame.text === "1.2k tok/s"))
  assert.equal(samples.some((frame) => frame.text === "0.9k tok/s"), false, "plan A enters compact k at 1.0k instead of showing 0.9k")
  assert.ok(samples.every((sample) => unitText(element) === "tok/s"))
  assert.equal(element.textContent, "1.2k tok/s")
  assert.equal(element.getAttribute("data-len"), "5")
  assert.equal(element.querySelector(".num-part")?.getAttribute("data-compact"), "true")
  assert.deepEqual(cellDigits(element), ["1", ".", "2", "k"])
  assert.equal(element.querySelectorAll(".num-wheel").length, 0)
  assert.equal(element.querySelectorAll(".is-rolling").length, 0)
  assert.equal(frames.size, 0)
})

test("plan A counts 1.2k down to 1.0k then rolls out to 999 and restores the plain slot", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "1.2k tok/s"
  attachNumeric(element, { window: win, document: doc })
  assert.equal(element.getAttribute("data-len"), "5")
  assert.equal(element.querySelector(".num-part")?.getAttribute("data-compact"), "true")
  element.textContent = "999 tok/s"
  assert.equal(element.getAttribute("data-dir"), "down")
  assert.equal(element.textContent, "1.2k tok/s")
  const samples = trajectory(element, frames)
  const plan = planFramesOf(samples, 4)
  assert.ok(plan.length >= 12)
  assert.ok(plan.every((frame) => frame.len === "5" && frame.partLen === "5" && frame.compact === true))
  assert.ok(plan.every((frame) => frame.states[0].digit === "1" && frame.states[0].wheel === false))
  assert.ok(plan.every((frame) => frame.states[1].digit === "." && frame.states[3].digit === "k"))
  assertRollingCell(plan, 2)
  const downOffsets = offsetsOf(plan, 2)
  assertStrictMonotonic(downOffsets, -1, "tenths down")
  assert.equal(downOffsets[0], 0)
  assert.ok(downOffsets.at(-1)! <= -1.9 && downOffsets.at(-1)! >= -2)
  assert.deepEqual(uniqueInOrder(plan.map((frame) => frame.states[2].digit)), ["2", "1", "0"])
  assertIntegerSeries(plan, 12, 10, -1)
  assert.ok(plan.some((frame) => frame.text === "1.1k tok/s"))
  assert.ok(plan.some((frame) => frame.text === "1.0k tok/s"))
  const rolls = rollFramesOf(samples)
  assert.ok(rolls.length >= 8, `roll frames ${rolls.length}`)
  const roll = rolls[0]
  const oldLayer = layerByClass(roll, "is-roll-old")
  const newLayer = layerByClass(roll, "is-roll-new")
  assert.ok(oldLayer && newLayer)
  assert.equal(layerDigits(oldLayer), "1.0k")
  assert.equal(oldLayer.compact, true)
  assert.equal(layerDigits(newLayer), "999")
  assert.equal(newLayer.compact, false)
  for (const frame of rolls) {
    for (const layer of frame.layers) assert.ok(layer.cells.every((cell: any) => cell.rolling))
  }
  assert.equal(element.textContent, "999 tok/s")
  assert.equal(element.getAttribute("data-len"), "3")
  assert.equal(element.querySelector(".num-part")?.getAttribute("data-compact"), null)
  assert.deepEqual(cellDigits(element), ["9", "9", "9"])
  assert.equal(element.querySelectorAll(".num-wheel").length, 0)
  assert.equal(element.querySelectorAll(".is-rolling").length, 0)
  assert.equal(frames.size, 0)
})

test("plan A rolls 990 into 1.0k and rolls 1.0k out to 999 without a compact wheel jump", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "990 tok/s"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "1.0k tok/s"
  const samples = trajectory(element, frames)
  const rolls = rollFramesOf(samples)
  assert.ok(rolls.length >= 12)
  const roll = rolls[0]
  assert.match(roll.partClass, /is-format-rolling/)
  const oldLayer = layerByClass(roll, "is-roll-old")
  const newLayer = layerByClass(roll, "is-roll-new")
  assert.ok(oldLayer && newLayer)
  assert.equal(layerDigits(oldLayer), "990")
  assert.equal(oldLayer.compact, false)
  assert.equal(layerDigits(newLayer), "1.0k")
  assert.equal(newLayer.compact, true)
  for (const frame of rolls) {
    for (const layer of frame.layers) assert.ok(layer.cells.every((cell: any) => cell.rolling))
  }
  assert.ok(samples.every((frame) => frame.states.every((state: any) => !state.wheel)))
  assert.equal(element.textContent, "1.0k tok/s")
  assert.equal(element.getAttribute("data-len"), "5")
  assert.equal(element.querySelector(".num-part")?.getAttribute("data-compact"), "true")
  assert.equal(frames.size, 0)
  element.textContent = "999 tok/s"
  const downSamples = trajectory(element, frames)
  const downRolls = rollFramesOf(downSamples)
  assert.ok(downRolls.length >= 12)
  const downRoll = downRolls[0]
  const downOld = layerByClass(downRoll, "is-roll-old")
  const downNew = layerByClass(downRoll, "is-roll-new")
  assert.ok(downOld && downNew)
  assert.equal(layerDigits(downOld), "1.0k")
  assert.equal(layerDigits(downNew), "999")
  assert.equal(downNew.compact, false)
  for (const frame of downRolls) {
    for (const layer of frame.layers) assert.ok(layer.cells.every((cell: any) => cell.rolling))
  }
  assert.equal(element.textContent, "999 tok/s")
  assert.equal(element.getAttribute("data-len"), "3")
  assert.equal(element.querySelector(".num-part")?.getAttribute("data-compact"), null)
  assert.deepEqual(cellDigits(element), ["9", "9", "9"])
  assert.equal(element.querySelectorAll(".num-wheel").length, 0)
  assert.equal(element.querySelectorAll(".is-rolling").length, 0)
  assert.equal(frames.size, 0)
})

test("compact 9.9k to 10.0k keeps data-len 5 and compact type fixed across the carry", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "9.9k tok/s"
  attachNumeric(element, { window: win, document: doc })
  assert.equal(element.getAttribute("data-len"), "5")
  assert.equal(element.querySelector(".num-part")?.getAttribute("data-compact"), "true")
  element.textContent = "10.0k tok/s"
  assert.equal(element.getAttribute("data-dir"), "up")
  const samples = trajectory(element, frames)
  const plan = planFramesOf(samples, 5)
  assert.ok(plan.length >= 12)
  assert.ok(plan.every((frame) => frame.len === "5" && frame.partLen === "5" && frame.compact === true))
  for (const index of [0, 1, 3]) {
    assertRollingCell(plan, index)
    assertStrictMonotonic(offsetsOf(plan, index), 1, `compact place ${index}`)
    assert.equal(offsetsOf(plan, index).at(-1), 1)
  }
  assert.ok(plan.every((frame) => frame.states[2].digit === "." && frame.states[2].wheel === false && frame.states[4].digit === "k" && frame.states[4].wheel === false))
  assertIntegerSeries(plan, 99, 100, 1)
  assertNoPause(plan, [0, 1, 3])
  assert.ok(plan.some((frame) => frame.text === "9.9k tok/s"))
  assert.ok(plan.some((frame) => frame.text === "10.0k tok/s"))
  assert.equal(element.textContent, "10.0k tok/s")
  assert.equal(element.getAttribute("data-len"), "5")
  assert.equal(element.querySelector(".num-part")?.getAttribute("data-compact"), "true")
  assert.equal(element.querySelectorAll(".num-wheel").length, 0)
  assert.equal(frames.size, 0)
})

test("plan A rolls 9.9k to 10k and 10k to 9.9k while 10k to 20k counts compact", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "9.9k tok/s"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "10k tok/s"
  const samples = trajectory(element, frames)
  const rolls = rollFramesOf(samples)
  assert.ok(rolls.length >= 12)
  const roll = rolls[0]
  const oldLayer = layerByClass(roll, "is-roll-old")
  const newLayer = layerByClass(roll, "is-roll-new")
  assert.ok(oldLayer && newLayer)
  assert.equal(layerDigits(oldLayer), "9.9k")
  assert.equal(oldLayer.compact, true)
  assert.equal(layerDigits(newLayer), "10k")
  assert.equal(newLayer.compact, true)
  for (const frame of rolls) {
    for (const layer of frame.layers) assert.ok(layer.cells.every((cell: any) => cell.rolling))
  }
  assert.ok(samples.every((frame) => frame.states.every((state: any) => !state.wheel)))
  assert.equal(element.textContent, "10k tok/s")
  assert.equal(element.getAttribute("data-len"), "5")
  assert.equal(element.querySelector(".num-part")?.getAttribute("data-compact"), "true")
  assert.equal(element.querySelectorAll(".is-rolling").length, 0)
  assert.equal(frames.size, 0)
  element.textContent = "9.9k tok/s"
  const downSamples = trajectory(element, frames)
  const downRolls = rollFramesOf(downSamples)
  assert.ok(downRolls.length >= 12)
  const downOld = layerByClass(downRolls[0], "is-roll-old")
  const downNew = layerByClass(downRolls[0], "is-roll-new")
  assert.ok(downOld && downNew)
  assert.equal(layerDigits(downOld), "10k")
  assert.equal(layerDigits(downNew), "9.9k")
  assert.equal(element.textContent, "9.9k tok/s")
  assert.equal(element.getAttribute("data-len"), "5")
  assert.equal(element.querySelector(".num-part")?.getAttribute("data-compact"), "true")
  assert.equal(frames.size, 0)
  element.textContent = "10k tok/s"
  trajectory(element, frames)
  element.textContent = "20k tok/s"
  const upSamples = trajectory(element, frames)
  const upPlan = planFramesOf(upSamples, 3)
  assert.ok(upPlan.length >= 12)
  assert.ok(upPlan.every((frame) => frame.len === "5" && frame.partLen === "5" && frame.compact === true && frame.states[2].digit === "k"))
  assertRollingCell(upPlan, 0)
  assert.deepEqual(uniqueInOrder(upPlan.map((frame) => frame.states[0].digit)), ["1", "2"])
  assert.equal(element.textContent, "20k tok/s")
  assert.equal(element.getAttribute("data-len"), "5")
  assert.equal(element.querySelectorAll(".is-rolling").length, 0)
  assert.equal(frames.size, 0)
})

test("continuous 1Hz updates finish before the next tick and leave at least 200ms of settled final frames", () => {
  const doc = fakeDocument()
  const { win, timers, frames } = fakeWindow()
  let clock = 0
  const element = doc.createElement("span")
  element.textContent = "0"
  wireStatusDigits(element, { window: win, document: doc, now: () => clock })
  const runs = [
    { tick: 0, to: "100000", offset: 0 },
    { tick: 1000, to: "0", offset: 16 },
    { tick: 2000, to: "999", offset: 0 },
    { tick: 3000, to: "1.2k tok/s", offset: 16 },
    { tick: 4000, to: "10k tok/s", offset: 16 },
    { tick: 5000, to: "999 tok/s", offset: 16 },
  ]
  for (const run of runs) {
    clock = run.tick
    element.textContent = run.to
    assert.equal(timers.size, 1, `${run.tick}: one sampler timer`)
    assert.equal([...timers.values()][0].ms, 0, `${run.tick}: flushes on the 1Hz boundary`)
    fireTimers(timers)
    assert.equal(frames.size, 1, `${run.tick}: one animation frame pending`)
    assert.equal(timers.size, 0)
    let ts = run.tick + run.offset
    const samples: Array<{ ts: number; text: string; wheels: number; rolling: number; len: string | null }> = []
    while (frames.size > 0 && samples.length < 100) {
      fireFrame(frames, ts)
      samples.push({
        ts,
        text: element.textContent,
        wheels: element.querySelectorAll(".num-wheel").length,
        rolling: element.querySelectorAll(".is-rolling").length,
        len: element.getAttribute("data-len"),
      })
      ts += 16
    }
    assert.equal(frames.size, 0, `${run.tick}: animation settles`)
    assert.ok(samples.length >= 12, `${run.tick}: at least 12 frames, got ${samples.length}`)
    const lastSample = samples[samples.length - 1]
    assert.ok(lastSample)
    assert.equal(lastSample.text, run.to, `${run.tick}: reaches ${run.to}`)
    assert.equal(lastSample.wheels, 0)
    assert.equal(lastSample.rolling, 0)
    const plan = samples.filter((sample) => sample.wheels > 0 || sample.rolling > 0)
    assert.ok(plan.length >= 12, `${run.tick}: ${plan.length} animated frames`)
    const terminal = plan[plan.length - 1]
    assert.ok(terminal)
    const firstStatic = samples.find((sample) => sample.ts >= terminal.ts && sample.wheels === 0 && sample.rolling === 0)
    assert.ok(firstStatic, `${run.tick}: reaches a static settle frame`)
    const settled = firstStatic
    assert.equal(settled.ts - terminal.ts, 16, `${run.tick}: final animated frame is followed by the settle frame`)
    assert.equal(settled.text, run.to)
    const staticMargin = run.tick + 1000 - settled.ts
    assert.ok(staticMargin >= 200, `${run.tick}: ${staticMargin}ms static margin before next tick`)
    assert.ok(samples.every((sample) => sample.ts < run.tick + 1000), `${run.tick}: settles before next tick`)
  }
  assert.equal(timers.size, 0)
  assert.equal(frames.size, 0)
})


test("ease-out front-loads the roll and decelerates smoothly through the tail", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "0"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "100"
  const plan = planFramesOf(trajectory(element, frames), 3)
  assert.ok(plan.length >= 15, `at least 15 animated frames, got ${plan.length}`)
  const offsets = offsetsOf(plan, 2)
  assert.equal(offsets[0], 0)
  assert.equal(offsets[offsets.length - 1], 100)
  const deltas: number[] = []
  for (let i = 1; i < offsets.length; i += 1) {
    const delta = offsets[i] - offsets[i - 1]
    assert.ok(delta > 0, `frame ${i} keeps moving smoothly (${delta})`)
    assert.ok(offsets[i] <= 100, `frame ${i} never overshoots (${offsets[i]})`)
    deltas.push(delta)
  }
  for (let i = 1; i < deltas.length; i += 1) assert.ok(deltas[i] <= deltas[i - 1] + 1e-6, `speed at frame ${i} decelerates (${deltas[i - 1]} -> ${deltas[i]})`)
  assert.ok(deltas[0] > deltas[deltas.length - 1] * 20, `start speed ${deltas[0]} dominates tail ${deltas[deltas.length - 1]}`)
  assert.ok(deltas[deltas.length - 1] < 1, `tail speed ${deltas[deltas.length - 1]} settles close to zero`)
  const halfTime = plan[Math.floor((plan.length - 1) / 2)].ts - plan[0].ts
  const halfFrame = plan.find((frame) => frame.ts - plan[0].ts >= halfTime) ?? plan[Math.floor(plan.length / 2)]
  assert.ok(Number(halfFrame.states[2].offset) > 80, `ease-out passes 80% of the distance by halfway (${halfFrame.states[2].offset})`)
  const values = plan.map(frameInteger)
  assert.equal(values[0], 0)
  assert.equal(values[values.length - 1], 100)
  for (let i = 1; i < values.length; i += 1) assert.ok(values[i] >= values[i - 1], `displayed integer never reverses: ${values[i - 1]} -> ${values[i]}`)
  assert.ok(new Set(values).size >= 25, `counts through intermediate integers (${new Set(values).size} distinct values)`)
  assert.equal(element.textContent, "100")
  assert.equal(frames.size, 0)
})

test("ease-out decelerates on decreases and tiny deltas without a final jump", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "350"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "323"
  const downPlan = planFramesOf(trajectory(element, frames), 3)
  assert.ok(downPlan.length >= 15, `down animation has ${downPlan.length} frames`)
  const downOffsets = offsetsOf(downPlan, 2)
  assert.equal(downOffsets[0], 0)
  assert.equal(downOffsets[downOffsets.length - 1], -27)
  const downDeltas: number[] = []
  for (let i = 1; i < downOffsets.length; i += 1) {
    const delta = downOffsets[i - 1] - downOffsets[i]
    assert.ok(delta > 0, `down frame ${i} moves smoothly (${delta})`)
    assert.ok(downOffsets[i] >= -27, `down frame ${i} never overshoots (${downOffsets[i]})`)
    downDeltas.push(delta)
  }
  for (let i = 1; i < downDeltas.length; i += 1) assert.ok(downDeltas[i] <= downDeltas[i - 1] + 1e-6, `down speed at frame ${i} decelerates`)
  assert.ok(downDeltas[0] > downDeltas[downDeltas.length - 1] * 20, "down start speed dominates tail")
  assert.equal(element.textContent, "323")
  assert.equal(frames.size, 0)
  element.textContent = "199"
  trajectory(element, frames)
  element.textContent = "200"
  const preSamples = trajectory(element, frames)
  const prePlan = planFramesOf(preSamples, 3)
  const preOffsets = offsetsOf(prePlan, 2)
  assert.equal(preOffsets[0], 0)
  assert.equal(preOffsets[preOffsets.length - 1], 1)
  const preDeltas: number[] = []
  for (let i = 1; i < preOffsets.length; i += 1) {
    const delta = preOffsets[i] - preOffsets[i - 1]
    assert.ok(delta > 0, `tiny roll frame ${i} moves smoothly (${delta})`)
    preDeltas.push(delta)
  }
  for (let i = 1; i < preDeltas.length; i += 1) assert.ok(preDeltas[i] <= preDeltas[i - 1] + 1e-6, `tiny roll speed at frame ${i} decelerates`)
  assert.ok(preDeltas[0] > preDeltas[preDeltas.length - 1] * 20, "tiny roll slows near the target")
  const values = prePlan.map(frameInteger)
  assert.equal(values[0], 199)
  assert.equal(values[values.length - 1], 200)
  assert.equal(element.textContent, "200")
  assert.equal(frames.size, 0)
})

test("ease-out decelerates every rolling carry place on endpoint-aligned increases and decreases", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "323"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "350"
  const upPlan = planFramesOf(trajectory(element, frames), 3)
  for (const [index, target] of [[1, 3], [2, 27]] as const) {
    const offsets = offsetsOf(upPlan, index)
    assert.equal(offsets[offsets.length - 1], target)
    const deltas: number[] = []
    for (let i = 1; i < offsets.length; i += 1) {
      const delta = offsets[i] - offsets[i - 1]
      assert.ok(delta > 0, `up place ${index} frame ${i} moves`)
      deltas.push(delta)
    }
    for (let i = 1; i < deltas.length; i += 1) assert.ok(deltas[i] <= deltas[i - 1] + 1e-6, `up place ${index} speed at frame ${i} decelerates`)
    assert.ok(deltas[0] > deltas[deltas.length - 1] * 20)
  }
  element.textContent = "323"
  trajectory(element, frames)
  element.textContent = "350"
  trajectory(element, frames)
  element.textContent = "323"
  const downPlan = planFramesOf(trajectory(element, frames), 3)
  for (const [index, target] of [[1, -3], [2, -27]] as const) {
    const offsets = offsetsOf(downPlan, index)
    assert.equal(offsets[offsets.length - 1], target)
    const deltas: number[] = []
    for (let i = 1; i < offsets.length; i += 1) {
      const delta = offsets[i - 1] - offsets[i]
      assert.ok(delta > 0, `down place ${index} frame ${i} moves`)
      deltas.push(delta)
    }
    for (let i = 1; i < deltas.length; i += 1) assert.ok(deltas[i] <= deltas[i - 1] + 1e-6, `down place ${index} speed at frame ${i} decelerates`)
    assert.ok(deltas[0] > deltas[deltas.length - 1] * 20)
  }
})

function displayValueOf(text: string): number {
  const token = text.split(" ")[0] ?? ""
  const base = Number.parseFloat(token)
  if (!Number.isFinite(base)) return Number.NaN
  return token.endsWith("k") ? base * 1000 : base
}

test("plan A enters compact k from 400 through 0.4k to 1.3k and returns symmetrically", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "400 tok/s"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "1.3k tok/s"
  const samples = trajectory(element, frames)
  const rolls = rollFramesOf(samples)
  assert.ok(rolls.length >= 8)
  const oldLayer = layerByClass(rolls[0], "is-roll-old")
  const newLayer = layerByClass(rolls[0], "is-roll-new")
  assert.ok(oldLayer && newLayer)
  assert.equal(layerDigits(oldLayer), "400")
  assert.equal(oldLayer.compact, false)
  assert.equal(layerDigits(newLayer), "0.4k")
  assert.equal(newLayer.compact, true)
  const plan = planFramesOf(samples, 4)
  assert.ok(plan.length >= 12)
  assert.ok(plan.every((frame) => frame.len === "5" && frame.compact === true && frame.states[1].digit === "." && frame.states[3].digit === "k"))
  assertRollingCell(plan, 0)
  assertRollingCell(plan, 2)
  const tenths = offsetsOf(plan, 2)
  assert.ok(tenths.every((offset, index) => index === 0 || offset >= tenths[index - 1]))
  assertIntegerSeries(plan, 4, 13, 1)
  assert.ok(plan.some((frame) => frame.text === "0.4k tok/s"))
  assert.ok(plan.some((frame) => frame.text === "1.0k tok/s"))
  assert.ok(plan.some((frame) => frame.text === "1.3k tok/s"))
  assert.equal(element.textContent, "1.3k tok/s")
  assert.equal(element.querySelectorAll(".is-rolling").length, 0)
  assert.equal(frames.size, 0)
  element.textContent = "400 tok/s"
  const back = trajectory(element, frames)
  const backRolls = rollFramesOf(back)
  assert.ok(backRolls.length >= 8)
  const lastRoll = backRolls[backRolls.length - 1]
  assert.equal(layerDigits(layerByClass(lastRoll, "is-roll-old")), "0.4k")
  assert.equal(layerDigits(layerByClass(lastRoll, "is-roll-new")), "400")
  const backPlan = planFramesOf(back, 4)
  assert.ok(backPlan.length >= 12)
  assert.ok(backPlan.every((frame) => frame.compact === true))
  assertIntegerSeries(backPlan, 13, 4, -1)
  assert.ok(back.some((frame) => frame.text === "0.4k tok/s"))
  assert.equal(element.textContent, "400 tok/s")
  assert.equal(element.getAttribute("data-len"), "3")
  assert.equal(element.querySelector(".num-part")?.getAttribute("data-compact"), null)
  assert.deepEqual(cellDigits(element), ["4", "0", "0"])
  assert.equal(element.querySelectorAll(".is-rolling").length, 0)
  assert.equal(frames.size, 0)
})

test("plan A crosses 13k to 987 and back with whole-format rolls and exact endpoints", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "13k tok/s"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "987 tok/s"
  const samples = trajectory(element, frames)
  const rolls = rollFramesOf(samples)
  const pairs = rolls.map((frame) => `${layerDigits(layerByClass(frame, "is-roll-old"))}>${layerDigits(layerByClass(frame, "is-roll-new"))}`)
  assert.ok(pairs.includes("10k>9.9k"))
  assert.ok(pairs.includes("1.0k>987"))
  assert.equal(element.textContent, "987 tok/s")
  assert.equal(element.getAttribute("data-len"), "3")
  assert.equal(element.querySelectorAll(".is-rolling").length, 0)
  assert.equal(frames.size, 0)
  element.textContent = "13k tok/s"
  const upSamples = trajectory(element, frames)
  const upRolls = rollFramesOf(upSamples)
  const upPairs = upRolls.map((frame) => `${layerDigits(layerByClass(frame, "is-roll-old"))}>${layerDigits(layerByClass(frame, "is-roll-new"))}`)
  assert.ok(upPairs.includes("987>1.0k"))
  assert.ok(upPairs.includes("9.9k>10k"))
  assert.equal(element.textContent, "13k tok/s")
  assert.equal(element.getAttribute("data-len"), "5")
  assert.equal(element.querySelectorAll(".is-rolling").length, 0)
  assert.equal(frames.size, 0)
})

test("plan A counts compact 0.9k to 1.1k with k retained and exact target", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "0.9k tok/s"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "1.1k tok/s"
  const samples = trajectory(element, frames)
  assert.equal(rollFramesOf(samples).length, 0, "same compact format needs no whole-format roll")
  const plan = planFramesOf(samples, 4)
  assert.ok(plan.length >= 12)
  assert.ok(plan.every((frame) => frame.len === "5" && frame.compact === true && frame.states[1].digit === "." && frame.states[3].digit === "k"))
  assertRollingCell(plan, 0)
  assertRollingCell(plan, 2)
  assertIntegerSeries(plan, 9, 11, 1)
  assert.ok(plan.some((frame) => frame.text === "0.9k tok/s"))
  assert.ok(plan.some((frame) => frame.text === "1.0k tok/s"))
  assert.ok(plan.some((frame) => frame.text === "1.1k tok/s"))
  assert.equal(element.textContent, "1.1k tok/s")
  assert.equal(element.querySelectorAll(".is-rolling").length, 0)
  assert.equal(frames.size, 0)
})

test("plan A retargets mid-flight from the live value and frequent updates never jump back", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "400 tok/s"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "1.3k tok/s"
  fireFrame(frames, 0)
  fireFrame(frames, 80)
  fireFrame(frames, 208)
  const before = element.textContent
  const beforeValue = displayValueOf(before)
  assert.ok(beforeValue >= 400 && beforeValue < 1300)
  element.textContent = "2.0k tok/s"
  assert.equal(element.textContent, before)
  const rest: string[] = [before]
  let ts = 0
  while (frames.size > 0 && rest.length < 300) {
    fireFrame(frames, ts)
    rest.push(element.textContent)
    ts += 16
  }
  const values = rest.map((text) => displayValueOf(text))
  for (let i = 1; i < values.length; i += 1) assert.ok(values[i] >= values[i - 1] - 1e-6, `retarget frame ${i} went back: ${values[i - 1]} -> ${values[i]}`)
  assert.equal(element.textContent, "2.0k tok/s")
  assert.equal(element.querySelectorAll(".is-rolling").length, 0)
  assert.equal(frames.size, 0)
  const fast = doc.createElement("span")
  fast.textContent = "400 tok/s"
  attachNumeric(fast, { window: win, document: doc })
  const targets = ["450 tok/s", "520 tok/s", "610 tok/s", "800 tok/s", "990 tok/s", "1.2k tok/s", "1.6k tok/s", "2.0k tok/s", "2.5k tok/s", "3.1k tok/s"]
  let clock = 0
  const seen: string[] = [fast.textContent]
  for (const target of targets) {
    fast.textContent = target
    assert.equal(frames.size, 1, `${target}: one pending frame`)
    fireFrame(frames, clock)
    clock += 32
    seen.push(fast.textContent)
  }
  while (frames.size > 0 && clock < 4000) {
    fireFrame(frames, clock)
    clock += 16
    seen.push(fast.textContent)
  }
  const seenValues = seen.map((text) => displayValueOf(text))
  for (let i = 1; i < seenValues.length; i += 1) assert.ok(seenValues[i] >= seenValues[i - 1] - 1e-6, `rapid frame ${i} went back: ${seenValues[i - 1]} -> ${seenValues[i]}`)
  assert.equal(fast.textContent, "3.1k tok/s")
  assert.equal(fast.querySelectorAll(".is-rolling").length, 0)
  assert.equal(frames.size, 0)
})

test("plan A reduced motion switches speed formats directly without roll layers or rolling cells", () => {
  const doc = fakeDocument()
  const { win, frames, timers } = fakeWindow({ reduced: true })
  const element = doc.createElement("span")
  element.textContent = "400 tok/s"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "1.3k tok/s"
  assert.equal(element.textContent, "1.3k tok/s")
  assert.equal(element.getAttribute("data-len"), "5")
  assert.equal(element.querySelector(".num-part")?.getAttribute("data-compact"), "true")
  assert.deepEqual(cellDigits(element), ["1", ".", "3", "k"])
  assert.equal(element.querySelectorAll(".num-wheel").length, 0)
  assert.equal(element.querySelectorAll(".is-rolling").length, 0)
  assert.equal(element.querySelectorAll(".num-roll-layer").length, 0)
  assert.equal(frames.size, 0)
  assert.equal(timers.size, 0)
  element.textContent = "400 tok/s"
  assert.equal(element.textContent, "400 tok/s")
  assert.equal(element.querySelectorAll(".is-rolling").length, 0)
  assert.equal(frames.size, 0)
})

test("plan A keeps integer counters exact and never formats them with k", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "13111"
  attachNumeric(element, { window: win, document: doc })
  assert.equal(element.textContent, "13111")
  assert.equal(element.querySelectorAll(".num-roll-layer").length, 0)
  element.textContent = "13112"
  const samples = trajectory(element, frames)
  assert.ok(samples.every((frame) => !String(frame.text).includes("k")))
  assert.ok(samples.every((frame) => frame.layers.length === 0))
  assert.equal(element.textContent, "13112")
  assert.deepEqual(cellDigits(element), ["1", "3", "1", "1", "2"])
  assert.equal(frames.size, 0)
  element.textContent = "13200"
  const wide = trajectory(element, frames)
  assert.ok(wide.every((frame) => !String(frame.text).includes("k")))
  assert.ok(wide.every((frame) => frame.layers.length === 0))
  assert.ok(wide.some((frame) => {
    const value = Number(frame.text)
    return Number.isInteger(value) && value > 13112 && value < 13200
  }))
  assert.equal(element.textContent, "13200")
  assert.equal(frames.size, 0)
})
