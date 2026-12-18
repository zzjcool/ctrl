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

function cellStates(element: any): Array<{ digit: string; offset: string | null; rolling: boolean; wheel: boolean; dir: string | null; transform: string }> {
  return partCells(element).map((cell: any) => {
    const wheel = cell.querySelector(".num-wheel")
    return {
      digit: cellDigit(cell),
      offset: cell.getAttribute("data-offset"),
      rolling: cell.classList.contains("is-rolling"),
      wheel: wheel !== null,
      dir: cell.getAttribute("data-dir"),
      transform: wheel ? wheel.style.transform : "",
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
  const samples = [{ ts: -1, text: String(element.textContent), digits: cellDigits(element), states: cellStates(element) }]
  for (let timestamp = 0; frames.size > 0 && timestamp <= DIGIT_ROLL_MS; timestamp += step) {
    fireFrame(frames, timestamp)
    samples.push({ ts: timestamp, text: String(element.textContent), digits: cellDigits(element), states: cellStates(element) })
  }
  return samples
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

test("323 to 350 keeps the hundred digit fixed while tens and ones roll through every intermediate digit", () => {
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
  assert.equal(start[2].rolling, true)
  assert.equal(start[2].wheel, true)
  assert.equal(start[1].dir, "up")
  assert.equal(start[2].dir, "up")
  assert.equal(frames.size, 1)
  const samples = trajectory(element, frames)
  assert.ok(samples.length >= 10)
  assert.ok(samples.every((sample) => sample.states[0].digit === "3"), "hundred digit stays 3")
  assert.ok(samples.every((sample) => !sample.states[0].rolling && !sample.states[0].wheel), "hundred digit never rolls")
  assert.ok(samples.every((sample) => sample.states[0].offset === "0" && sample.states[0].transform === ""), "hundred digit has zero displacement")
  const tensSeq = uniqueInOrder(samples.map((sample) => sample.states[1].digit))
  const onesSeq = uniqueInOrder(samples.map((sample) => sample.states[2].digit))
  assert.deepEqual(tensSeq, ["2", "3", "4", "5"])
  assert.deepEqual(onesSeq, ["3", "4", "5", "6", "7", "8", "9", "0"])
  const rolling = samples.filter((sample) => sample.states[1].rolling && sample.states[2].rolling)
  assert.ok(rolling.length >= 8)
  const tensOffsets = rolling.map((sample) => Number(sample.states[1].offset))
  const onesOffsets = rolling.map((sample) => Number(sample.states[2].offset))
  assert.ok(tensOffsets.every((offset, index) => index === 0 || offset >= tensOffsets[index - 1]))
  assert.ok(onesOffsets.every((offset, index) => index === 0 || offset >= onesOffsets[index - 1]))
  assert.ok(Math.max(...onesOffsets) > Math.max(...tensOffsets))
  assert.ok(rolling.every((sample) => sample.states[1].transform.startsWith("translateY(") && sample.states[2].transform.startsWith("translateY(")))
  assert.ok(rolling.some((sample) => sample.states[1].transform.startsWith("translateY(-") && sample.states[2].transform.startsWith("translateY(-")))
  assert.equal(element.textContent, "350")
  assert.equal(element.getAttribute("data-dir"), "up")
  assert.equal(element.getAttribute("data-len"), "3")
  assert.equal(cellStates(element).every((state) => !state.rolling && !state.wheel), true)
  assert.deepEqual(cellDigits(element), ["3", "5", "0"])
  assert.equal(frames.size, 0)
  assert.equal(FakeObserver.instances[0].disconnected, false)
})

test("200 to 201 moves only the last digit", () => {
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
  assert.ok(samples.every((sample) => sample.states[0].digit === "2" && sample.states[1].digit === "0"))
  assert.ok(samples.every((sample) => !sample.states[0].rolling && !sample.states[1].rolling))
  assert.ok(samples.every((sample) => sample.states[0].offset === "0" && sample.states[1].offset === "0"))
  const onesSeq = uniqueInOrder(samples.map((sample) => sample.states[2].digit))
  assert.deepEqual(onesSeq, ["0", "1"])
  assert.ok(samples.filter((sample) => sample.states[2].rolling).every((sample) => sample.states[2].dir === "up"))
  assert.equal(element.textContent, "201")
  assert.deepEqual(cellDigits(element), ["2", "0", "1"])
  assert.equal(frames.size, 0)
})

test("350 to 323 rolls tens and ones downward while the hundred digit stays still", () => {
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
  assert.equal(start[1].transform, "translateY(-54.00px)")
  assert.equal(start[2].transform, "translateY(-126.00px)")
  const samples = trajectory(element, frames)
  assert.ok(samples.every((sample) => sample.states[0].digit === "3" && !sample.states[0].rolling))
  assert.ok(samples.every((sample) => sample.states[0].offset === "0" && sample.states[0].transform === ""))
  const tensSeq = uniqueInOrder(samples.map((sample) => sample.states[1].digit))
  const onesSeq = uniqueInOrder(samples.map((sample) => sample.states[2].digit))
  assert.deepEqual(tensSeq, ["5", "4", "3", "2"])
  assert.deepEqual(onesSeq, ["0", "9", "8", "7", "6", "5", "4", "3"])
  assert.ok(samples.filter((sample) => sample.states[1].rolling).every((sample) => sample.states[1].dir === "down"))
  assert.ok(samples.filter((sample) => sample.states[2].rolling).every((sample) => sample.states[2].dir === "down"))
  assert.equal(element.textContent, "323")
  assert.deepEqual(cellDigits(element), ["3", "2", "3"])
  assert.equal(frames.size, 0)
})

test("a small jump visits every intervening wheel digit up and down", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "1"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "3"
  const up = trajectory(element, frames)
  assert.deepEqual(uniqueInOrder(up.map((sample) => sample.digits[0])), ["1", "2", "3"])
  assert.equal(element.getAttribute("data-dir"), "up")
  assert.equal(element.textContent, "3")
  element.textContent = "1"
  assert.equal(element.getAttribute("data-dir"), "down")
  const down = trajectory(element, frames)
  assert.deepEqual(uniqueInOrder(down.map((sample) => sample.digits[0])), ["3", "2", "1"])
  assert.equal(element.textContent, "1")
  assert.equal(frames.size, 0)
})

test("digit-count changes align character slots and keep data-len synced with the displayed length", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "10"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "300"
  assert.equal(element.getAttribute("data-len"), "3")
  assert.equal(element.getAttribute("data-dir"), "up")
  const start = cellStates(element)
  assert.equal(start.length, 3)
  assert.equal(start[0].rolling, true)
  assert.equal(start[0].digit, "1")
  assert.equal(start[1].rolling, false)
  assert.equal(start[1].digit, "0")
  assert.equal(start[2].rolling, false)
  assert.equal(start[2].digit, "0")
  assert.equal(element.textContent, "100")
  const samples = trajectory(element, frames)
  assert.equal(uniqueInOrder(samples.map((sample) => sample.states[0].digit)).join(""), "123")
  assert.ok(samples.every((sample) => sample.states[1].digit === "0" && sample.states[2].digit === "0"))
  assert.ok(samples.every((sample) => !sample.states[1].rolling && !sample.states[2].rolling))
  assert.ok(samples.every((sample) => sample.states[0].rolling === false ? sample.text === "300" : true))
  assert.ok(samples.every((sample) => element.getAttribute("data-len") === lenKeyOf(sample.text.split(" ")[0])))
  assert.equal(uniqueInOrder(samples.map((sample) => sample.text)).includes("200"), true)
  assert.equal(element.textContent, "300")
  assert.equal(element.getAttribute("data-len"), "3")
  assert.equal(frames.size, 0)

  const count = doc.createElement("span")
  count.textContent = "99"
  attachNumeric(count, { window: win, document: doc })
  count.textContent = "100"
  assert.equal(count.getAttribute("data-len"), "3")
  assert.equal(count.textContent, "990")
  const up = trajectory(count, frames)
  assert.deepEqual(uniqueInOrder(up.map((sample) => sample.states[0].digit)), ["9", "0", "1"])
  assert.deepEqual(uniqueInOrder(up.map((sample) => sample.states[1].digit)), ["9", "0"])
  assert.ok(up.every((sample) => sample.states[2].digit === "0" && !sample.states[2].rolling))
  assert.ok(up.every((sample) => count.getAttribute("data-len") === "3" && sample.text.split(" ")[0].length === 3))
  assert.equal(count.textContent, "100")
  count.textContent = "99"
  assert.equal(count.getAttribute("data-dir"), "down")
  assert.equal(count.getAttribute("data-len"), "2")
  assert.equal(partCells(count).length, 2)
  assert.equal(count.textContent, "10")
  const down = trajectory(count, frames)
  assert.deepEqual(uniqueInOrder(down.map((sample) => sample.states[0].digit)), ["1", "0", "9"])
  assert.deepEqual(uniqueInOrder(down.map((sample) => sample.states[1].digit)), ["0", "9"])
  assert.ok(down.every((sample) => count.getAttribute("data-len") === "2" && sample.text.split(" ")[0].length === 2))
  assert.equal(count.textContent, "99")
  assert.equal(frames.size, 0)
})

test("compact tps values roll only digit slots while punctuation, k and the unit stay static", () => {
  const doc = fakeDocument()
  const { win, frames } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "999 tok/s"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "1.2k tok/s"
  assert.equal(element.getAttribute("data-len"), "4")
  assert.equal(element.getAttribute("data-dir"), "up")
  assert.equal(element.textContent, "9.9k tok/s")
  assert.equal(unitText(element), "tok/s")
  const start = partCells(element)
  assert.equal(start.length, 4)
  assert.equal(start[0].classList.contains("is-rolling"), true)
  assert.equal(start[1].classList.contains("is-rolling"), false)
  assert.equal(start[1].getAttribute("data-digit"), null)
  assert.equal(start[1].textContent, ".")
  assert.equal(start[2].classList.contains("is-rolling"), true)
  assert.equal(start[3].classList.contains("is-rolling"), false)
  assert.equal(start[3].getAttribute("data-digit"), null)
  assert.equal(start[3].textContent, "k")
  assert.equal(element.querySelector(".num-unit")?.querySelectorAll(".is-rolling").length, 0)
  const up = trajectory(element, frames)
  assert.deepEqual(uniqueInOrder(up.map((sample) => sample.states[0].digit)), ["9", "0", "1"])
  assert.deepEqual(uniqueInOrder(up.map((sample) => sample.states[2].digit)), ["9", "0", "1", "2"])
  assert.ok(up.every((sample) => sample.states[1].digit === "." && !sample.states[1].rolling))
  assert.ok(up.every((sample) => sample.states[3].digit === "k" && !sample.states[3].rolling))
  assert.ok(up.every((sample) => unitText(element) === "tok/s"))
  assert.ok(up.every((sample) => element.getAttribute("data-len") === "4" && sample.text.split(" ")[0].length === 4))
  assert.equal(element.textContent, "1.2k tok/s")
  assert.equal(frames.size, 0)

  element.textContent = "999 tok/s"
  assert.equal(element.getAttribute("data-dir"), "down")
  assert.equal(element.getAttribute("data-len"), "3")
  assert.equal(element.textContent, "192 tok/s")
  const down = trajectory(element, frames)
  assert.deepEqual(uniqueInOrder(down.map((sample) => sample.states[0].digit)), ["1", "0", "9"])
  assert.deepEqual(uniqueInOrder(down.map((sample) => sample.states[1].digit)), ["9"])
  assert.deepEqual(uniqueInOrder(down.map((sample) => sample.states[2].digit)), ["2", "1", "0", "9"])
  assert.ok(down.every((sample) => !sample.states[1].rolling))
  assert.ok(down.filter((sample) => sample.states[2].rolling).every((sample) => sample.states[2].dir === "down"))
  assert.ok(down.every((sample) => unitText(element) === "tok/s"))
  assert.ok(down.every((sample) => element.getAttribute("data-len") === "3" && sample.text.split(" ")[0].length === 3))
  assert.equal(element.textContent, "999 tok/s")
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

test("a new target interrupts the running wheels and restarts from the currently displayed digits", () => {
  const doc = fakeDocument()
  const { win, frames, cancelled } = fakeWindow()
  const element = doc.createElement("span")
  element.textContent = "323"
  const controller = attachNumeric(element, { window: win, document: doc })
  assert.ok(controller)
  element.textContent = "350"
  fireFrame(frames, 0)
  fireFrame(frames, 80)
  assert.equal(element.textContent, "335")
  const oldCallbacks = [...frames.values()]
  assert.equal(oldCallbacks.length, 1)
  const oldId = [...frames.keys()][0]
  element.textContent = "336"
  assert.equal(cancelled.includes(oldId), true)
  assert.equal(frames.size, 1)
  assert.equal(element.textContent, "335")
  const cells = cellStates(element)
  assert.equal(cells[0].rolling, false)
  assert.equal(cells[1].rolling, false)
  assert.equal(cells[1].digit, "3")
  assert.equal(cells[2].rolling, true)
  assert.equal(cells[2].digit, "5")
  const wheelDigits = element.querySelector(".num-part")?.querySelector(".num-wheel")?.querySelectorAll(".num-digit").map((digit: any) => digit.textContent)
  assert.deepEqual(wheelDigits, ["5", "6"])
  oldCallbacks[0](240)
  assert.equal(element.textContent, "335")
  assert.equal(frames.size, 1)
  const rest = trajectory(element, frames)
  assert.deepEqual(uniqueInOrder(rest.map((sample) => sample.states[2].digit)), ["5", "6"])
  assert.equal(element.textContent, "336")
  assert.equal(element.getAttribute("data-dir"), "up")
  assert.equal(frames.size, 0)

  element.textContent = "340"
  assert.equal(element.getAttribute("data-dir"), "up")
  assert.equal(frames.size, 1)
  fireFrame(frames, 0)
  fireFrame(frames, 80)
  assert.equal(element.textContent, "337")
  for (let timestamp = 96; frames.size > 0 && timestamp <= DIGIT_ROLL_MS; timestamp += 16) fireFrame(frames, timestamp)
  assert.equal(element.textContent, "340")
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
    assert.equal(frames.size, 1, `${target}: only one frame pending`)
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

test("the timer fallback drives the per-digit wheels when requestAnimationFrame is unavailable", () => {
  const doc = fakeDocument()
  const { win, frames, timers } = fakeWindow({ raf: false })
  const element = doc.createElement("span")
  element.textContent = "323"
  attachNumeric(element, { window: win, document: doc })
  element.textContent = "350"
  assert.equal(timers.size, 1)
  assert.equal(frames.size, 0)
  let ticks = 0
  while (timers.size > 0 && ticks < 30) {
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

test("disconnect cancels pending wheels and disconnects the observer", () => {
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
