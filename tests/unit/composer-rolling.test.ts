import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { attachRollingText } from "../../src/web/public/rolling-text.js"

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
    const next = new Set([...this.values(), ...names])
    this.owner.className = [...next].join(" ")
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
  matches(selector: string): boolean {
    const names = selector.split(".").slice(1)
    return names.length > 0 && names.every((name) => this.classList.contains(name))
  }
  querySelectorAll(selector: string): FakeElement[] {
    const found: FakeElement[] = []
    const walk = (node: FakeElement): void => {
      for (const child of node.children ?? []) {
        if (child instanceof FakeElement) {
          if (child.matches(selector)) found.push(child)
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
  const frames = new Map<number, (timestamp: number) => void>()
  let nextFrame = 1
  class FakeObserver {
    callback: (records: unknown[], observer: FakeObserver) => void
    constructor(callback: (records: unknown[], observer: FakeObserver) => void) {
      this.callback = callback
    }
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
    cancelAnimationFrame: (id: number) => {
      frames.delete(id)
    },
  }
  return { win, frames }
}

function fireFrame(frames: Map<number, (timestamp: number) => void>, timestamp: number): void {
  const pending = [...frames.entries()]
  frames.clear()
  for (const [, callback] of pending) callback(timestamp)
}

function settle(frames: Map<number, (timestamp: number) => void>, limit = 1500): void {
  let timestamp = 0
  while (frames.size > 0 && timestamp <= limit) {
    fireFrame(frames, timestamp)
    timestamp += 16
  }
  assert.equal(frames.size, 0)
}

test("run panel stylesheet keeps one nowrap flex row with fixed numeric slots and mobile hit targets", () => {
  const styles = publicText("styles.css")
  const composer = publicText("composer.css")
  const speed = publicText("speed.css")
  const app = publicText("app.js")
  const pending = publicText("pending.js")
  const html = publicText("index.html")
  assert.match(styles, /--space-run-row-height:\s*28px;[\s\S]*?--space-run-row-line:\s*20px;[\s\S]*?--space-run-row-pad-y:\s*var\(--space-1\);[\s\S]*?--space-run-row-pad-x:\s*var\(--space-3\);[\s\S]*?--space-run-row-gap:\s*var\(--space-1\);[\s\S]*?--space-run-time-width:\s*calc\(1ch \* 7\);/)
  assert.match(styles, /@media \(max-width:\s*620px\) \{\s*:root \{[^}]*--space-run-row-height:\s*32px;[^}]*--space-run-row-pad-x:\s*var\(--space-2\);/)
  const panelRule = /\.run-panel \{([^}]*)\}/.exec(styles)
  assert.ok(panelRule)
  assert.match(panelRule[1], /display:\s*flex/)
  assert.match(panelRule[1], /flex-wrap:\s*nowrap/)
  assert.match(panelRule[1], /align-items:\s*center/)
  assert.match(panelRule[1], /gap:\s*var\(--space-run-row-gap\)/)
  assert.match(panelRule[1], /height:\s*var\(--space-run-row-height\)/)
  assert.match(panelRule[1], /min-height:\s*var\(--space-run-row-height\)/)
  assert.match(panelRule[1], /padding:\s*var\(--space-run-row-pad-y\) var\(--space-run-row-pad-x\)/)
  assert.match(panelRule[1], /line-height:\s*var\(--space-run-row-line\)/)
  assert.match(styles, /\.status-title \{[^}]*flex-shrink:\s*1;[^}]*text-overflow:\s*ellipsis;/)
  assert.match(composer, /\.status-detail \{[^}]*flex:\s*0 1 auto;[^}]*min-width:\s*0;[^}]*text-overflow:\s*ellipsis;/)
  assert.doesNotMatch(composer, /\.status-detail \{[^}]*line-height:/)
  assert.match(composer, /\.status-context \{[^}]*flex:\s*0 0 auto;[^}]*white-space:\s*nowrap;/)
  assert.match(composer, /@media \(max-width:\s*620px\) \{[\s\S]*?\.status-context \{[^}]*clip-path:\s*inset\(50%\);/)
  assert.doesNotMatch(composer, /grid-template-areas:\s*"spin title clock rate stop"/)
  assert.doesNotMatch(composer, /@media \(max-width:\s*620px\) \{[\s\S]*?\.run-panel \{/)
  assert.match(composer, /@media \(max-width:\s*620px\) \{[\s\S]*?\.status-rate \{[^}]*display:\s*none;/)
  assert.match(styles, /@media \(max-width:\s*620px\) \{[\s\S]*?\.stop-button \{[^}]*width:\s*44px;[^}]*height:\s*44px;[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/)
  assert.match(styles, /\.timer \{[^}]*justify-content:\s*flex-end;[^}]*width:\s*var\(--space-run-time-width\);/)
  assert.doesNotMatch(styles, /\.status-clock \{[^}]*margin-left:\s*auto;/)
  assert.match(styles, /\.stop-button \{[^}]*margin-left:\s*auto;[^}]*width:\s*32px;[^}]*height:\s*32px;[^}]*min-width:\s*32px;[^}]*min-height:\s*32px;/)
  assert.doesNotMatch(styles, /\.turn-timer\[data-labeled="true"\]/)
  assert.doesNotMatch(styles, /\.status-detail\[hidden\] \+ \.status-clock/)
  const runSpeed = speed.slice(speed.indexOf(".run-panel .status-roll"))
  assert.doesNotMatch(runSpeed, /calc\(var\(--text-micro\) \* 1\.5\)/)
  assert.match(runSpeed, /\.run-panel \.status-num \.num-cell \{[^}]*height:\s*var\(--space-run-row-line\);[^}]*line-height:\s*var\(--space-run-row-line\);/)
  assert.match(runSpeed, /\.run-panel \.num-roll-stage \{[^}]*height:\s*var\(--space-run-row-line\);/)
  assert.match(speed, /\.run-panel \.status-num\[data-slot="2"\] \{[^}]*width:\s*calc\(2ch\);/)
  assert.match(speed, /\.run-panel \.status-num\[data-slot="speed"\] \{[^}]*width:\s*calc\(8ch \+ 4px\);/)
  assert.match(speed, /\.run-panel \.status-num\[data-slot="speed"\] \.num-part \{[^}]*width:\s*calc\(3ch\);/)
  assert.match(speed, /\.run-panel \.num-roll-stage \{[^}]*position:\s*relative;[^}]*overflow:\s*hidden;/)
  assert.match(speed, /@media \(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.run-panel \.status-num \.num-wheel,[\s\S]*?transform:\s*none;[\s\S]*?animation:\s*none;/)
  const maskMatches = speed.match(/\.run-panel \.status-num \.num-part \.num-cell\.is-rolling \{([^}]*)\}/)
  assert.ok(maskMatches)
  assert.match(maskMatches[1], /mask-image:\s*linear-gradient\(to bottom, transparent 0%, currentColor 30%, currentColor 70%, transparent 100%\)/)
  assert.match(app, /wireStatusDigits\(\[els\.events, els\.workers, els\.focusStatus, els\.speed, els\.proposalsValue, els\.memoryValue, els\.windowValue\]\)/)
  assert.match(app, /attachRollingText\(els\.timer, \{ mode: "time" \}\)/)
  assert.doesNotMatch(app, /attachRollingText\(els\.turnTimer/)
  assert.doesNotMatch(html, /turn-clock|turn-timer/)
  assert.match(app, /attachRollingText\(els\.statusDetail\)/)
  assert.match(app, /attachRollingText\(els\.statusRate, \{ absorbSpeedUnit: true \}\)/)
  assert.match(pending, /els\.statusTitle\.title = label/)
  assert.match(pending, /const full = \[text, context\]/)
  assert.match(pending, /els\.statusDetail\.title = full/)
  assert.match(pending, /element\.title = text/)
  assert.match(app, /attachRollingText\(els\.statusContext\)/)
  assert.match(html, /id="run-panel"[\s\S]*?id="status-title" aria-live="polite"[\s\S]*?id="status-detail"[\s\S]*?id="status-context"[\s\S]*?id="stop-button"[^>]*aria-label="停止"[^>]*title="停止"[^>]*><span class="icon" data-icon="stop"/)
})

test("time rolling text animates digits, preserves padded seconds, and rolls format changes with the shared mask", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "9s"
  const controller = attachRollingText(element, { window: win, document: doc, mode: "time" })
  assert.ok(controller)
  assert.equal(element.classList.contains("status-roll"), true)
  assert.equal(element.getAttribute("data-labeled"), null, "the single turn clock carries no label")
  const token = element.querySelector(".num-token")
  assert.ok(token)
  assert.equal(token.getAttribute("data-slot"), "2")
  assert.equal(token.getAttribute("role"), "img")
  assert.equal(token.getAttribute("aria-label"), "9")
  assert.equal(token.querySelector(".num-part")?.getAttribute("aria-hidden"), "true")
  element.textContent = "10s"
  assert.equal(element.textContent, "10s")
  fireFrame(frames, 0)
  assert.ok(element.querySelectorAll(".num-wheel").length >= 1)
  assert.ok(element.querySelectorAll(".num-cell.is-rolling").length >= 1)
  settle(frames)
  assert.equal(token.getAttribute("aria-label"), "10")
  assert.equal(token.querySelectorAll(".num-wheel").length, 0)
  assert.equal(element.querySelectorAll(".num-cell.is-rolling").length, 0)
  element.textContent = "59s"
  settle(frames)
  element.textContent = "1:00"
  assert.equal(element.textContent, "1:00")
  const stage = element.querySelector(".num-roll-stage")
  assert.ok(stage)
  assert.equal(stage.getAttribute("aria-hidden"), "true")
  assert.equal(stage.querySelectorAll(".num-roll-layer").length, 2)
  assert.equal(stage.querySelector(".is-roll-old")?.textContent, "59s")
  assert.equal(stage.querySelector(".is-roll-new")?.textContent, "1:00")
  fireFrame(frames, 0)
  fireFrame(frames, 16)
  const oldLayer = stage.querySelector(".is-roll-old")
  assert.ok(oldLayer)
  assert.match(oldLayer.style.transform, /translateY\(-?\d/)
  settle(frames)
  assert.equal(element.querySelectorAll(".num-roll-layer").length, 0)
  const tokens = element.querySelectorAll(".num-token")
  assert.equal(tokens.length, 2)
  assert.equal(tokens[0].getAttribute("aria-label"), "1")
  assert.equal(tokens[1].getAttribute("aria-label"), "00")
  assert.equal(tokens[1].getAttribute("data-slot"), "2")
  tokens[1].textContent = "01"
  element.textContent = "1:01"
  fireFrame(frames, 0)
  fireFrame(frames, 16)
  const paddedCells = tokens[1].querySelectorAll(".num-cell")
  assert.equal(paddedCells.length, 2)
  assert.equal(paddedCells.some((cell: FakeElement) => cell.classList.contains("is-empty")), false)
  settle(frames)
  element.textContent = "15s"
  settle(frames)
  assert.equal(element.getAttribute("data-labeled"), null)
})

test("detail and rate tokens use fixed slots, sticky unit cells, and the speed format timeline", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const detail = doc.createElement("span")
  detail.textContent = "第9步"
  attachRollingText(detail, { window: win, document: doc })
  const step = detail.querySelector(".num-token")
  assert.ok(step)
  assert.equal(step.getAttribute("data-slot"), "2")
  detail.textContent = "第10步"
  settle(frames)
  assert.equal(step.getAttribute("aria-label"), "10")
  assert.equal(detail.textContent, "第10步")
  const rich = doc.createElement("span")
  rich.textContent = "第2步 · 准备上下文 · 上下文 205k"
  attachRollingText(rich, { window: win, document: doc })
  const richTokens = rich.querySelectorAll(".num-token")
  assert.deepEqual(
    richTokens.map((node: FakeElement) => node.getAttribute("data-slot")),
    ["2", "4"],
  )
  assert.equal(richTokens[0].getAttribute("aria-label"), "2")
  assert.equal(richTokens[1].getAttribute("aria-label"), "205k")
  const rate = doc.createElement("span")
  rate.textContent = "999 tok/s"
  attachRollingText(rate, { window: win, document: doc, absorbSpeedUnit: true })
  const speed = rate.querySelector(".num-token")
  assert.ok(speed)
  assert.equal(speed.getAttribute("data-slot"), "speed")
  assert.equal(speed.getAttribute("aria-label"), "999 tok/s")
  assert.equal(speed.querySelector(".num-unit")?.textContent, "tok/s")
  rate.textContent = "1.0k tok/s"
  fireFrame(frames, 0)
  assert.ok(speed.querySelectorAll(".num-roll-layer").length >= 2)
  settle(frames)
  assert.equal(rate.textContent, "1.0k tok/s")
  assert.equal(rate.querySelector(".num-token")?.getAttribute("aria-label"), "1.0k tok/s")
  assert.equal(rate.querySelector(".num-unit")?.textContent, "tok/s")
})

test("reduced motion switches run panel targets immediately without wheels, layers, or frames", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow({ reduced: true })
  const element = doc.createElement("span")
  element.textContent = "15s"
  const controller = attachRollingText(element, { window: win, document: doc, mode: "time" })
  assert.ok(controller)
  element.textContent = "1:00"
  assert.equal(element.textContent, "1:00")
  assert.equal(element.querySelectorAll(".num-wheel").length, 0)
  assert.equal(element.querySelectorAll(".num-roll-layer").length, 0)
  assert.equal(frames.size, 0)
  const tokens = element.querySelectorAll(".num-token")
  assert.deepEqual(
    tokens.map((node: FakeElement) => node.getAttribute("aria-label")),
    ["1", "00"],
  )
})

test("rolling text can be stopped and retargeted while a format roll is in flight", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "59s"
  const controller = attachRollingText(element, { window: win, document: doc, mode: "time" })
  assert.ok(controller)
  element.textContent = "1:00"
  fireFrame(frames, 0)
  element.textContent = "2:05"
  assert.equal(element.textContent, "2:05")
  settle(frames)
  assert.equal(element.querySelectorAll(".num-roll-layer").length, 0)
  const tokens = element.querySelectorAll(".num-token")
  assert.deepEqual(
    tokens.map((node: FakeElement) => node.getAttribute("aria-label")),
    ["2", "05"],
  )
  controller.stop()
  controller.disconnect()
  assert.equal(frames.size, 0)
})
