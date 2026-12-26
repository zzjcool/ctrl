import assert from "node:assert/strict"
import { test } from "node:test"
import { attachNumeric } from "../../src/web/public/status-digits.js"
import { attachRollingText } from "../../src/web/public/rolling-text.js"

class FakeClassList {
  owner: FakeElement
  constructor(owner: FakeElement) { this.owner = owner }
  values(): string[] { return this.owner.className.split(/\s+/).filter(Boolean) }
  add(...names: string[]): void { this.owner.className = [...new Set([...this.values(), ...names])].join(" ") }
  remove(...names: string[]): void { this.owner.className = this.values().filter((name) => !names.includes(name)).join(" ") }
  contains(name: string): boolean { return this.values().includes(name) }
}

class FakeElement {
  tagName: string
  ownerDocument: FakeDocument
  children: FakeElement[]
  parent: FakeElement | null
  connected: boolean
  className: string
  classList: FakeClassList
  attrs: Map<string, string>
  style: { transform: string }
  _text: string
  constructor(tag: string, doc: FakeDocument) {
    this.tagName = tag
    this.ownerDocument = doc
    this.children = []
    this.parent = null
    this.connected = false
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
  markConnected(value: boolean): void {
    this.connected = value
    for (const child of this.children) child.markConnected(value)
  }
  appendChild(child: any): any {
    if (child && child.isFragment) {
      for (const node of child.children) {
        node.parent = this
        node.markConnected(this.connected)
        this.children.push(node)
      }
      child.children = []
      return child
    }
    child.parent = this
    child.markConnected(this.connected)
    this.children.push(child)
    return child
  }
  replaceChildren(...nodes: any[]): void {
    for (const child of this.children) child.markConnected(false)
    this.children = []
    this._text = ""
    for (const node of nodes) this.appendChild(node)
  }
  setAttribute(name: string, value: string): void { this.attrs.set(name, String(value)) }
  getAttribute(name: string): string | null { return this.attrs.get(name) ?? null }
  removeAttribute(name: string): void { this.attrs.delete(name) }
  getBoundingClientRect(): { height: number; width: number; top: number; left: number; right: number; bottom: number } {
    const height = this.connected && this.classList.contains("num-cell") ? this.ownerDocument.cellHeight : 0
    return { height, width: 0, top: 0, left: 0, right: 0, bottom: height }
  }
  matches(selector: string): boolean {
    const names = selector.split(".").slice(1)
    return names.length > 0 && names.every((name) => this.classList.contains(name))
  }
  querySelectorAll(selector: string): FakeElement[] {
    const found: FakeElement[] = []
    const walk = (node: FakeElement): void => {
      for (const child of node.children) {
        if (child.matches(selector)) found.push(child)
        walk(child)
      }
    }
    walk(this)
    return found
  }
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

interface FakeDocument {
  cellHeight: number
  createElement(tag: string): FakeElement
  createDocumentFragment(): any
}

function fakeDocument(cellHeight: number): FakeDocument {
  const doc: FakeDocument = {
    cellHeight,
    createElement(tag: string) { return new FakeElement(tag, doc) },
    createDocumentFragment() {
      return { isFragment: true, children: [] as any[], appendChild(child: any) { this.children.push(child); return child } }
    },
  }
  return doc
}

function fakeWindow(options: { reduced?: boolean } = {}) {
  const frames = new Map<number, (timestamp: number) => void>()
  let nextFrame = 1
  class FakeObserver {
    observe(): void {}
    disconnect(): void {}
  }
  const win: any = {
    MutationObserver: FakeObserver,
    matchMedia: () => ({ matches: options.reduced === true }),
    setTimeout: () => 1,
    clearTimeout: () => {},
    requestAnimationFrame: (callback: (timestamp: number) => void) => {
      const id = nextFrame
      nextFrame += 1
      frames.set(id, callback)
      return id
    },
    cancelAnimationFrame: (id: number) => { frames.delete(id) },
  }
  return { win, frames }
}

function fireFrame(frames: Map<number, (timestamp: number) => void>, timestamp: number): void {
  const pending = [...frames.entries()]
  frames.clear()
  for (const [, callback] of pending) callback(timestamp)
}

function settle(frames: Map<number, (timestamp: number) => void>, limit = 1600): void {
  let timestamp = 0
  while (frames.size > 0 && timestamp <= limit) {
    fireFrame(frames, timestamp)
    timestamp += 16
  }
  assert.equal(frames.size, 0)
}

test("run panel digit wheels step by the mounted 20px cell height instead of the detached 18px fallback", () => {
  const doc = fakeDocument(20)
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.connected = true
  element.textContent = "2s"
  const controller = attachRollingText(element, { window: win, document: doc, mode: "time" })
  assert.ok(controller)
  element.textContent = "3s"
  assert.equal(element.textContent, "3s")
  fireFrame(frames, 0)
  const token = element.querySelector(".num-token")
  assert.ok(token)
  assert.equal(token.getAttribute("aria-label"), "3")
  const wheel = token.querySelector(".num-wheel")
  assert.ok(wheel)
  assert.equal(wheel.style.transform, "translateY(-240.0000px)", "2→3 starts on the 20px cell pitch, not the 18px fallback")
  fireFrame(frames, 150)
  const mid = /^translateY\((-?\d+(?:\.\d+)?)px\)$/.exec(wheel.style.transform)
  assert.ok(mid)
  const shift = Number(mid[1])
  assert.ok(shift < -240 && shift > -260, `mid-roll transform ${shift}px advances one 20px digit toward 3`)
  settle(frames)
  assert.equal(token.querySelectorAll(".num-wheel").length, 0)
  assert.equal(element.textContent, "3s")
})

test("numeric wheels read the live cell height after mounting for every status slot", () => {
  const doc = fakeDocument(20)
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.connected = true
  element.textContent = "2"
  attachNumeric(element, { window: win, document: doc, accessible: true })
  element.textContent = "3"
  fireFrame(frames, 0)
  const wheel = element.querySelector(".num-wheel")
  assert.ok(wheel)
  assert.equal(element.getAttribute("aria-label"), "3")
  assert.equal(wheel.style.transform, "translateY(-240.0000px)")
  settle(frames)
  assert.equal(element.textContent, "3")
})

test("the 59s to 1:00 format roll moves upward because the elapsed time increases", () => {
  const doc = fakeDocument(20)
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.connected = true
  element.textContent = "59s"
  const controller = attachRollingText(element, { window: win, document: doc, mode: "time" })
  assert.ok(controller)
  element.textContent = "1:00"
  fireFrame(frames, 0)
  const stage = element.querySelector(".num-roll-stage")
  assert.ok(stage)
  const oldLayer = stage.querySelector(".is-roll-old")
  const newLayer = stage.querySelector(".is-roll-new")
  assert.ok(oldLayer && newLayer)
  assert.equal(oldLayer.textContent, "59s")
  assert.equal(newLayer.textContent, "1:00")
  assert.equal(oldLayer.style.transform, "translateY(0.0000px)")
  assert.equal(newLayer.style.transform, "translateY(20.0000px)", "the next minute enters from below with the live 20px height")
  fireFrame(frames, 150)
  const oldY = Number(/translateY\((-?\d+(?:\.\d+)?)px\)/.exec(oldLayer.style.transform)?.[1])
  const newY = Number(/translateY\((-?\d+(?:\.\d+)?)px\)/.exec(newLayer.style.transform)?.[1])
  assert.ok(oldY < 0, `old 59s exits upward, got ${oldY}`)
  assert.ok(newY > 0 && newY < 20, `new 1:00 enters from below, got ${newY}`)
  settle(frames)
  assert.equal(element.textContent, "1:00")
  const labels = element.querySelectorAll(".num-token").map((token) => token.getAttribute("aria-label"))
  assert.deepEqual(labels, ["1", "00"])
  assert.equal(element.querySelectorAll(".num-roll-layer").length, 0)
})

test("9 to 10 steps both digit wheels by the live cell height", () => {
  const doc = fakeDocument(20)
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.connected = true
  element.textContent = "9"
  attachNumeric(element, { window: win, document: doc, accessible: true })
  element.textContent = "10"
  fireFrame(frames, 0)
  const wheels = element.querySelectorAll(".num-wheel")
  assert.equal(wheels.length, 2)
  assert.equal(wheels[0].style.transform, "translateY(-200.0000px)", "tens digit starts at 0")
  assert.equal(wheels[1].style.transform, "translateY(-380.0000px)", "ones digit starts at 9")
  fireFrame(frames, 150)
  const tens = Number(/translateY\((-?\d+(?:\.\d+)?)px\)/.exec(wheels[0].style.transform)?.[1])
  const ones = Number(/translateY\((-?\d+(?:\.\d+)?)px\)/.exec(wheels[1].style.transform)?.[1])
  assert.ok(tens < -200 && tens > -220, `tens moves toward 1, got ${tens}`)
  assert.ok(ones < -380 && ones > -400, `ones moves toward 0, got ${ones}`)
  settle(frames)
  assert.equal(element.textContent, "10")
  assert.equal(element.getAttribute("aria-label"), "10")
  assert.equal(element.querySelectorAll(".num-wheel").length, 0)
})

test("reduced motion shows the next run panel second immediately without wheels or layers", () => {
  const doc = fakeDocument(20)
  const { win, frames } = fakeWindow({ reduced: true })
  const element = doc.createElement("span")
  element.connected = true
  element.textContent = "2s"
  attachRollingText(element, { window: win, document: doc, mode: "time" })
  element.textContent = "3s"
  assert.equal(element.textContent, "3s")
  assert.equal(element.querySelectorAll(".num-wheel").length, 0)
  assert.equal(element.querySelectorAll(".num-roll-layer").length, 0)
  assert.equal(element.querySelector(".num-token")?.getAttribute("aria-label"), "3")
  assert.equal(frames.size, 0)
})

type FrameKey = { transform?: string; opacity?: number; offset?: number }
interface FakeAnimation {
  node: FakeElement
  keyframes: FrameKey[]
  options: { duration: number; easing: string; fill: string }
  finished: Promise<unknown>
  cancelled: boolean
  resolve(): void
  cancel(): void
}

class AnimatedElement extends FakeElement {
  animate(keyframes: FrameKey[], options: { duration: number; easing: string; fill: string }): FakeAnimation {
    return (this.ownerDocument as AnimatedDocument).startAnimation(this, keyframes, options)
  }
}

interface AnimatedDocument extends FakeDocument {
  animations: FakeAnimation[]
  startAnimation(node: FakeElement, keyframes: FrameKey[], options: { duration: number; easing: string; fill: string }): FakeAnimation
}

function animatedDocument(cellHeight: number): AnimatedDocument {
  const doc: AnimatedDocument = {
    cellHeight,
    animations: [],
    createElement(tag: string) { return new AnimatedElement(tag, doc) },
    createDocumentFragment() {
      return { isFragment: true, children: [] as any[], appendChild(child: any) { this.children.push(child); return child } }
    },
    startAnimation(node, keyframes, options) {
      let settleFn: (value: unknown) => void = () => {}
      const finished = new Promise((resolve) => { settleFn = resolve })
      const animation: FakeAnimation = {
        node,
        keyframes,
        options,
        finished,
        cancelled: false,
        resolve() { settleFn(null) },
        cancel() { animation.cancelled = true; settleFn(null) },
      }
      doc.animations.push(animation)
      return animation
    },
  }
  return doc
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

test("numeric rolls use compositor keyframes with the CSS cell step instead of per-frame rAF", async () => {
  const doc = animatedDocument(20)
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.connected = true
  element.textContent = "2"
  attachNumeric(element, { window: win, document: doc, accessible: true })
  element.textContent = "3"
  assert.equal(frames.size, 0, "compositor roll schedules no animation frame")
  assert.equal(doc.animations.length, 1)
  const animation = doc.animations[0]
  assert.ok(animation.node.classList.contains("num-wheel"))
  assert.match(String(animation.keyframes[0].transform), /calc\(var\(--text-micro\) \* -18\.0000\)/u)
  assert.match(String(animation.keyframes[1].transform), /calc\(var\(--text-micro\) \* -19\.5000\)/u)
  assert.equal(animation.options.duration, 300)
  assert.equal(animation.options.easing, "cubic-bezier(0.333333, 1, 0.666667, 1)")
  assert.equal(animation.options.fill, "both")
  assert.equal(element.getAttribute("aria-label"), "3")
  assert.equal(element.querySelectorAll(".num-wheel").length, 1)
  animation.resolve()
  await flushMicrotasks()
  assert.equal(element.textContent, "3")
  assert.equal(element.querySelectorAll(".num-wheel").length, 0)
  assert.equal(element.getAttribute("aria-label"), "3")
  assert.equal(frames.size, 0)
})

test("structural 59s to 1:00 roll animates both layers on the compositor timeline", async () => {
  const doc = animatedDocument(20)
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.connected = true
  element.textContent = "59s"
  attachRollingText(element, { window: win, document: doc, mode: "time" })
  element.textContent = "1:00"
  assert.equal(frames.size, 0, "structural roll schedules no animation frame")
  assert.equal(doc.animations.length, 2)
  const [oldMove, newMove] = doc.animations
  assert.ok(oldMove.node.classList.contains("is-roll-old"))
  assert.ok(newMove.node.classList.contains("is-roll-new"))
  assert.match(String(oldMove.keyframes[0].transform), /calc\(var\(--text-micro\) \* 0\.0000\)/u)
  assert.match(String(oldMove.keyframes[1].transform), /calc\(var\(--text-micro\) \* -1\.5000\)/u)
  assert.match(String(newMove.keyframes[0].transform), /calc\(var\(--text-micro\) \* 1\.5000\)/u)
  assert.match(String(newMove.keyframes[1].transform), /calc\(var\(--text-micro\) \* 0\.0000\)/u)
  assert.equal(oldMove.options.duration, 300)
  assert.equal(newMove.options.fill, "both")
  oldMove.resolve()
  newMove.resolve()
  await flushMicrotasks()
  assert.equal(element.textContent, "1:00")
  assert.equal(element.querySelectorAll(".num-roll-layer").length, 0)
  assert.deepEqual(element.querySelectorAll(".num-token").map((token) => token.getAttribute("aria-label")), ["1", "00"])
  assert.equal(frames.size, 0)
})

test("reduced motion skips compositor animations entirely", () => {
  const doc = animatedDocument(20)
  const { win, frames } = fakeWindow({ reduced: true })
  const element = doc.createElement("span")
  element.connected = true
  element.textContent = "2s"
  attachRollingText(element, { window: win, document: doc, mode: "time" })
  element.textContent = "3s"
  assert.equal(doc.animations.length, 0)
  assert.equal(element.textContent, "3s")
  assert.equal(frames.size, 0)
})

test("9 to 10 reveals the incoming leading digit with a compositor fade while both wheels roll", async () => {
  const doc = animatedDocument(20)
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.connected = true
  element.textContent = "9"
  attachNumeric(element, { window: win, document: doc, accessible: true })
  element.textContent = "10"
  assert.equal(frames.size, 0)
  assert.equal(doc.animations.length, 3, "two digit wheels plus one leading-cell reveal")
  const wheels = doc.animations.filter((animation) => animation.node.classList.contains("num-wheel"))
  assert.equal(wheels.length, 2)
  assert.match(String(wheels[0].keyframes[0].transform), /\* -15\.0000\)/u)
  assert.match(String(wheels[0].keyframes[1].transform), /\* -16\.5000\)/u)
  assert.match(String(wheels[1].keyframes[0].transform), /\* -28\.5000\)/u)
  assert.match(String(wheels[1].keyframes[1].transform), /\* -30\.0000\)/u)
  const reveal = doc.animations.find((animation) => Array.isArray(animation.keyframes) && animation.keyframes[0].opacity === 0)
  assert.ok(reveal, "leading cell uses an opacity reveal")
  assert.equal(reveal.node.classList.contains("is-empty"), false, "the leading digit cell is no longer collapsed during the roll")
  assert.equal(reveal.keyframes[1].offset, 0.45)
  assert.equal(reveal.keyframes[2].offset, 0.55)
  assert.equal(reveal.keyframes[2].opacity, 1)
  assert.equal(reveal.options.fill, "both")
  for (const animation of doc.animations) animation.resolve()
  await flushMicrotasks()
  assert.equal(element.textContent, "10")
  assert.equal(element.getAttribute("aria-label"), "10")
  assert.equal(element.querySelectorAll(".num-wheel").length, 0)
})
