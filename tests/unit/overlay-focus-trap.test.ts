import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { createOverlay, overlayDepth, topOverlay } from "../../src/web/public/overlay.js"

interface FakeEvent {
  key: string
  cancelable?: boolean
  defaultPrevented?: boolean
  preventDefault?: () => void
}

type Handler = (event: FakeEvent) => void

class FakeNode {
  hidden = false
  focused = 0
  parentElement: FakeNode | null = null
  readonly kids: FakeNode[] = []
  readonly attributes = new Set<string>()
  readonly listeners = new Map<string, Handler[]>()

  get children(): ArrayLike<FakeNode> {
    const list: Record<string | number, unknown> = { length: this.kids.length }
    for (let at = 0; at < this.kids.length; at += 1) list[at] = this.kids[at]
    list.item = (at: number) => this.kids[at] ?? null
    return list as unknown as ArrayLike<FakeNode>
  }

  addEventListener(type: string, handler: Handler): void {
    const list = this.listeners.get(type) ?? []
    list.push(handler)
    this.listeners.set(type, list)
  }

  removeEventListener(type: string, handler: Handler): void {
    const list = this.listeners.get(type) ?? []
    this.listeners.set(
      type,
      list.filter((entry) => entry !== handler),
    )
  }

  fire(type: string, event: FakeEvent): void {
    for (const handler of [...(this.listeners.get(type) ?? [])]) handler(event)
  }

  focus(): void {
    this.focused += 1
  }

  setAttribute(name: string, value: string): void {
    this.attributes.add(`${name}=${value}`)
  }

  hasAttribute(name: string): boolean {
    return [...this.attributes].some((entry) => entry === name || entry.startsWith(`${name}=`))
  }

  removeAttribute(name: string): void {
    for (const entry of [...this.attributes]) {
      if (entry === name || entry.startsWith(`${name}=`)) this.attributes.delete(entry)
    }
  }

  append(child: FakeNode): FakeNode {
    this.kids.push(child)
    child.parentElement = this
    return child
  }

  trapped(): boolean {
    return this.hasAttribute("inert")
  }
}

class FakeDocument {
  readonly body = new FakeNode()
  activeElement: FakeNode | null = null
  readonly keys: Array<{ handler: Handler; capture: boolean }> = []

  addEventListener(type: string, handler: Handler, capture?: boolean): void {
    if (type !== "keydown") return
    this.keys.push({ handler, capture: capture === true })
  }

  removeEventListener(type: string, handler: Handler): void {
    if (type !== "keydown") return
    const at = this.keys.findIndex((entry) => entry.handler === handler)
    if (at >= 0) this.keys.splice(at, 1)
  }
}

function pressEscape(doc: FakeDocument): FakeEvent {
  const event: FakeEvent = { key: "Escape", cancelable: true }
  event.preventDefault = () => {
    event.defaultPrevented = true
  }
  for (const entry of [...doc.keys]) entry.handler(event)
  return event
}

function stage(): { doc: FakeDocument; page: FakeNode; main: FakeNode } {
  const doc = new FakeDocument()
  const page = doc.body.append(new FakeNode())
  const main = doc.body.append(new FakeNode())
  return { doc, page, main }
}

test("an open overlay inerts every sibling the surface does not own", () => {
  const { doc, page, main } = stage()
  const surface = page.append(new FakeNode())
  const overlay = createOverlay({ doc, surface })
  overlay.open()
  assert.equal(main.trapped(), true, "content behind the overlay cannot be tabbed into")
  assert.equal(page.trapped(), false, "the surface's own container stays reachable")
  assert.equal(surface.trapped(), false, "the surface itself is never inert")
  assert.equal(doc.body.trapped(), false, "the body keeps an untrapped path to the surface")
  overlay.close()
})

test("the trap walks the children a browser hands back, not an array of its own", () => {
  const { doc, page, main } = stage()
  const surface = page.append(new FakeNode())
  assert.equal(Array.isArray(page.children), false, "the fake page hands back an HTMLCollection shape")
  const overlay = createOverlay({ doc, surface })
  overlay.open()
  assert.equal(main.trapped(), true, "a collection is walked to its last sibling, not skipped as not-an-array")
  assert.equal(page.trapped(), false)
  overlay.close()
  assert.equal(main.trapped(), false)
})

test("an overlay with trap none leaves every sibling untrapped", () => {
  const { doc, page, main } = stage()
  const surface = page.append(new FakeNode())
  const overlay = createOverlay({ doc, surface, trap: "none" })
  overlay.open()
  assert.equal(overlay.isOpen(), true)
  assert.equal(surface.hidden, false)
  assert.equal(main.trapped(), false, "a trap none overlay does not inert the page behind it")
  assert.equal(page.trapped(), false)
  assert.equal(doc.body.trapped(), false)
  overlay.close()
  assert.equal(main.trapped(), false)
})

test("closing the overlay lifts every inert flag it set", () => {
  const { doc, page, main } = stage()
  const surface = page.append(new FakeNode())
  const overlay = createOverlay({ doc, surface })
  overlay.open()
  assert.equal(main.trapped(), true)
  overlay.close()
  assert.equal(main.trapped(), false, "a closed overlay leaves no inert attribute behind")
  assert.deepEqual(main.attributes, new Set(), "the restore is exact, not just a false flag")
})

test("an overlay leaves a sibling that was already inert to its owner", () => {
  const { doc, page, main } = stage()
  main.setAttribute("inert", "")
  const surface = page.append(new FakeNode())
  const overlay = createOverlay({ doc, surface })
  overlay.open()
  overlay.close()
  assert.equal(main.trapped(), true, "the inner overlay did not adopt someone else's trap")
})

test("an inner overlay traps the outer surface's content, and closing it restores the outer trap", () => {
  const { doc, page, main } = stage()
  const outerSurface = page.append(new FakeNode())
  const outerPanel = outerSurface.append(new FakeNode())
  const outerRest = outerSurface.append(new FakeNode())
  const innerSurface = outerPanel.append(new FakeNode())
  const outer = createOverlay({ doc, surface: outerSurface })
  outer.open()
  assert.equal(main.trapped(), true, "the first overlay hides the page behind it")
  assert.equal(outerRest.trapped(), false, "nothing is inert inside the open surface")
  const inner = createOverlay({ doc, surface: innerSurface })
  inner.open()
  assert.equal(main.trapped(), true, "the outer trap survives the second overlay")
  assert.equal(outerRest.trapped(), true, "the rest of the outer surface is unreachable while the inner is up")
  assert.equal(outerPanel.trapped(), false, "the inner surface's own container stays reachable")
  assert.equal(innerSurface.trapped(), false)
  assert.equal(overlayDepth(), 2)
  inner.close()
  assert.equal(outerRest.trapped(), false, "the inner overlay restores exactly what it changed")
  assert.equal(main.trapped(), true, "the outer overlay is still trapped after the inner one closes")
  assert.equal(overlayDepth(), 1)
  outer.close()
  assert.equal(main.trapped(), false)
  assert.equal(overlayDepth(), 0)
})

test("destroy() lifts the trap as well", () => {
  const { doc, page, main } = stage()
  const surface = page.append(new FakeNode())
  const overlay = createOverlay({ doc, surface })
  overlay.open()
  assert.equal(main.trapped(), true)
  assert.equal(overlay.destroy(), true)
  assert.equal(main.trapped(), false, "a destroyed overlay leaves the page tabbable")
  assert.deepEqual(main.attributes, new Set())
})

test("the scrim stays operable, so clicking outside still closes", () => {
  const { doc, page } = stage()
  const scrim = page.append(new FakeNode())
  const surface = page.append(new FakeNode())
  const overlay = createOverlay({ doc, scrim, surface })
  overlay.open()
  assert.equal(scrim.trapped(), false, "a scrim that goes inert could not receive the click that closes")
  scrim.fire("click", { key: "" })
  assert.equal(overlay.isOpen(), false)
  assert.equal(scrim.trapped(), false)
})

test("the trap leaves the Escape ladder and the focus hand-back alone", () => {
  const { doc, page } = stage()
  const opener = page.append(new FakeNode())
  const surface = page.append(new FakeNode())
  const overlay = createOverlay({ doc, surface, returnFocusTo: () => opener })
  doc.activeElement = opener
  overlay.open()
  assert.equal(topOverlay(), overlay)
  pressEscape(doc)
  assert.equal(overlay.isOpen(), false)
  assert.equal(opener.focused, 1, "focus returns to whatever opened the overlay")
  assert.equal(doc.keys.length, 0, "the keydown listener is dropped on close")
})

const styles = readFileSync(new URL("../../src/web/public/styles.css", import.meta.url), "utf8")

interface Rule {
  selectors: string[]
  body: string
}

function selectorsOf(prelude: string): string[] {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let at = 0; at < prelude.length; at += 1) {
    const char = prelude[at]
    if (char === "(") depth += 1
    else if (char === ")") depth -= 1
    else if (char === "," && depth === 0) {
      parts.push(prelude.slice(start, at))
      start = at + 1
    }
  }
  parts.push(prelude.slice(start))
  return parts.map((part) => part.trim().replace(/\s+/g, " ")).filter((part) => part !== "")
}

function rules(source: string): Rule[] {
  const found: Rule[] = []
  for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    found.push({ selectors: selectorsOf(match[1]), body: match[2] })
  }
  return found
}

const FOCUS_CONTROLS = [".focus-option", ".focus-reply-input", ".focus-reply-send", ".focus-close"]

function focusRules(control: string): Rule[] {
  return rules(styles).filter((rule) => rule.selectors.includes(`${control}:focus-visible`))
}

test("no focus panel control declares outline: none", () => {
  for (const control of FOCUS_CONTROLS) {
    const declared = focusRules(control)
    assert.equal(declared.length, 1, `${control}:focus-visible is declared exactly once`)
    assert.equal(/outline\s*:\s*none/u.test(declared[0].body), false, `${control} keeps a focus ring`)
  }
})

test("every focus panel control draws the accent ring itself", () => {
  for (const control of FOCUS_CONTROLS) {
    const declared = focusRules(control)
    assert.match(declared[0].body, /outline: 2px solid var\(--accent\)/u, `${control} shows the same ring as .focus-item`)
    assert.match(declared[0].body, /outline-offset: -2px/u, `${control} keeps the ring inside the panel like .focus-item`)
    assert.match(declared[0].body, /border-color: var\(--accent\)/u, `${control} keeps the accent border of the hover state`)
  }
})

test("the global focus gate and the list row ring stay as they were", () => {
  const gate = rules(styles).filter((rule) => rule.selectors.includes(":where(button, textarea, summary):focus-visible"))
  assert.equal(gate.length, 1, "the global :focus-visible gate is still declared once")
  assert.match(gate[0].body, /outline: 2px solid var\(--accent\)/u)
  const item = rules(styles).filter((rule) => rule.selectors.includes(".focus-item:focus-visible"))
  assert.equal(item.length, 1)
  assert.match(item[0].body, /outline: 2px solid var\(--accent\)/u)
})

test("the composer draws its ring on the box and keeps suppressing the input's own", () => {
  const input = rules(styles).filter((rule) => rule.selectors.includes(".composer-input:focus-visible"))
  assert.equal(input.length, 1)
  assert.match(input[0].body, /outline: none/u, "the composer input is the one deliberate outline: none")
  const box = rules(styles).filter((rule) => rule.selectors.includes(".composer-box:focus-within"))
  assert.ok(box.length >= 1, "the composer box still answers focus-within")
  assert.match(box[0].body, /outline:/u, "and the box is where that ring is drawn instead")
})
