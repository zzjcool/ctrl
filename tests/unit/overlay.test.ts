import assert from "node:assert/strict"
import { test } from "node:test"
import { createOverlay, escapeTaken, overlayDepth, topOverlay } from "../../src/web/public/overlay.js"

class FakeNode {
  hidden = false
  focused = 0
  inside: FakeNode | null = null
  readonly listeners = new Map<string, Array<() => void>>()

  addEventListener(type: string, handler: () => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(handler)
    this.listeners.set(type, list)
  }

  removeEventListener(type: string, handler: () => void): void {
    const list = this.listeners.get(type) ?? []
    this.listeners.set(
      type,
      list.filter((entry) => entry !== handler),
    )
  }

  fire(type: string): void {
    for (const handler of [...(this.listeners.get(type) ?? [])]) handler()
  }

  focus(): void {
    this.focused += 1
  }

  contains(node: FakeNode): boolean {
    return this.inside === node
  }
}

interface FakeEvent {
  key: string
  cancelable?: boolean
  defaultPrevented?: boolean
  preventDefault?: () => void
}

type KeyHandler = (event: FakeEvent) => void

class FakeDocument {
  activeElement: FakeNode | null = null
  readonly keys: Array<{ handler: KeyHandler; capture: boolean }> = []
  readonly bySelector = new Map<string, FakeNode>()

  querySelector(selector: string): FakeNode | null {
    return this.bySelector.get(selector) ?? null
  }

  addEventListener(type: string, handler: unknown, capture?: boolean): void {
    if (type !== "keydown") return
    this.keys.push({ handler: handler as KeyHandler, capture: capture === true })
  }

  removeEventListener(type: string, handler: unknown): void {
    if (type !== "keydown") return
    const at = this.keys.findIndex((entry) => entry.handler === handler)
    if (at >= 0) this.keys.splice(at, 1)
  }
}

function press(doc: FakeDocument, event: FakeEvent): FakeEvent {
  for (const entry of [...doc.keys]) entry.handler(event)
  return event
}

function escape(doc: FakeDocument): FakeEvent {
  const event: FakeEvent = { key: "Escape", cancelable: true }
  event.preventDefault = () => {
    event.defaultPrevented = true
  }
  return press(doc, event)
}

function manualClock(): {
  win: { setTimeout: (fn: () => void, ms: number) => number; clearTimeout: (id: number) => void }
  run: () => void
  pending: () => number
} {
  let nextId = 1
  const armed = new Map<number, () => void>()
  return {
    win: {
      setTimeout: (fn: () => void) => {
        const id = nextId
        nextId += 1
        armed.set(id, fn)
        return id
      },
      clearTimeout: (id: number) => {
        armed.delete(id)
      },
    },
    run: () => {
      const due = [...armed.values()]
      armed.clear()
      for (const fn of due) fn()
    },
    pending: () => armed.size,
  }
}

test("open shows the surface and close hides it again", () => {
  const doc = new FakeDocument()
  const surface = new FakeNode()
  const overlay = createOverlay({ surface, doc })

  assert.equal(overlay.isOpen(), false)
  overlay.open()
  assert.equal(surface.hidden, false, "opening unhides the surface")
  assert.equal(surface.focused, 1, "and takes focus")
  assert.equal(overlay.isOpen(), true)
  assert.equal(overlayDepth(), 1)

  assert.equal(overlay.close(), true)
  assert.equal(surface.hidden, true, "closing hides the surface")
  assert.equal(overlay.isOpen(), false)
  assert.equal(overlayDepth(), 0)
  assert.equal(overlay.close(), false, "closing twice is a no-op")
})

test("initialFocus moves the opening focus inside the surface instead of the shell", () => {
  const doc = new FakeDocument()
  const surface = new FakeNode()
  const query = new FakeNode()
  const overlay = createOverlay({ surface, doc, initialFocus: query })
  overlay.open()
  assert.equal(query.focused, 1, "the declared first stop takes the focus")
  assert.equal(surface.focused, 0, "the shell does not steal it back")
  overlay.destroy()
})

test("initialFocus accepts a selector the document resolves", () => {
  const doc = new FakeDocument()
  const surface = new FakeNode()
  const query = new FakeNode()
  doc.bySelector.set("#drawer-query", query)
  const overlay = createOverlay({ surface, doc, initialFocus: "#drawer-query" })
  overlay.open()
  assert.equal(query.focused, 1)
  assert.equal(surface.focused, 0)
  overlay.destroy()
})

test("an open overlay leaves focus alone when it is already inside the surface", () => {
  const doc = new FakeDocument()
  const surface = new FakeNode()
  const resident = new FakeNode()
  surface.inside = resident
  doc.activeElement = resident
  const overlay = createOverlay({ surface, doc })
  overlay.open()
  assert.equal(surface.focused, 0, "focus that already landed inside is not yanked to the shell")
  assert.equal(resident.focused, 0)
  overlay.destroy()
})

test("escape closes only the topmost overlay", () => {
  const doc = new FakeDocument()
  const first = new FakeNode()
  const second = new FakeNode()
  const closes: string[] = []
  const lower = createOverlay({ surface: first, doc, onClose: () => closes.push("lower") })
  const upper = createOverlay({ surface: second, doc, onClose: () => closes.push("upper") })

  lower.open()
  upper.open()
  assert.equal(overlayDepth(), 2)
  assert.equal(topOverlay(), upper, "the last overlay opened is the top of the stack")
  assert.equal(doc.keys.length, 2, "each open overlay hears the key")
  assert.equal(doc.keys.every((entry) => entry.capture), true, "in the capture phase, ahead of the bubble handlers")

  const event = escape(doc)
  assert.deepEqual(closes, ["upper"], "one escape closes one layer")
  assert.equal(second.hidden, true)
  assert.equal(first.hidden, false, "the layer underneath stays up")
  assert.equal(event.defaultPrevented, true)
  assert.equal(escapeTaken(event), true, "the key is marked so the ordered ladder leaves it alone")

  escape(doc)
  assert.deepEqual(closes, ["upper", "lower"])
  assert.equal(first.hidden, true)
  assert.equal(doc.keys.length, 0, "the last close takes the listener away")
})

test("the stack listens ahead of every bubble handler", () => {
  const doc = new FakeDocument()
  const overlay = createOverlay({ surface: new FakeNode(), doc })
  overlay.open()
  assert.equal(doc.keys.length, 1)
  assert.equal(doc.keys[0].capture, true, "the stack hears the key in the capture phase")
  overlay.destroy()
})

test("a key that is not escape is never taken", () => {
  const doc = new FakeDocument()
  const surface = new FakeNode()
  const overlay = createOverlay({ surface, doc })
  overlay.open()
  const event = press(doc, { key: "End", cancelable: true })
  assert.equal(escapeTaken(event), false)
  assert.equal(surface.hidden, false)
  overlay.destroy()
})

test("a gated overlay swallows escape without closing", () => {
  const doc = new FakeDocument()
  const surface = new FakeNode()
  const overlay = createOverlay({ surface, doc, escape: false })
  overlay.open()
  const event = escape(doc)
  assert.equal(surface.hidden, false, "an auth gate is not dismissed by the keyboard")
  assert.equal(overlay.isOpen(), true)
  assert.equal(escapeTaken(event), true, "and nothing underneath closes either")
  overlay.destroy()
})

test("close hands focus back to the opener", () => {
  const doc = new FakeDocument()
  const opener = new FakeNode()
  doc.activeElement = opener
  const surface = new FakeNode()
  const overlay = createOverlay({ surface, doc })
  overlay.open()
  overlay.close()
  assert.equal(opener.focused, 1, "the element that opened it takes focus back")
})

test("an explicit return target wins over the remembered one", () => {
  const doc = new FakeDocument()
  const opener = new FakeNode()
  const target = new FakeNode()
  doc.activeElement = opener
  const overlay = createOverlay({ surface: new FakeNode(), doc, returnFocusTo: () => target })
  overlay.open()
  overlay.close()
  assert.equal(target.focused, 1)
  assert.equal(opener.focused, 0)
})

test("closeDelay keeps the surface up until the animation is done", () => {
  const doc = new FakeDocument()
  const clock = manualClock()
  const surface = new FakeNode()
  const overlay = createOverlay({ surface, doc, win: clock.win, closeDelay: 180 })

  overlay.open()
  overlay.close()
  assert.equal(overlay.isOpen(), false, "the state flips right away")
  assert.equal(surface.hidden, false, "the surface stays painted for the transition")
  assert.equal(clock.pending(), 1)

  clock.run()
  assert.equal(surface.hidden, true, "and hides once the delay has passed")

  overlay.open()
  overlay.close()
  overlay.open()
  assert.equal(clock.pending(), 0, "reopening cancels the pending hide")
  assert.equal(surface.hidden, false)
  overlay.destroy()
})

test("the scrim is shown with the surface and closes it on click", () => {
  const doc = new FakeDocument()
  const surface = new FakeNode()
  const scrim = new FakeNode()
  const overlay = createOverlay({ surface, scrim, doc })

  overlay.open()
  assert.equal(scrim.hidden, false)
  scrim.fire("click")
  assert.equal(overlay.isOpen(), false, "a press on the scrim dismisses the overlay")
  assert.equal(surface.hidden, true)
  assert.equal(scrim.hidden, true)
})

test("destroy drops the listeners and the stack entry", () => {
  const doc = new FakeDocument()
  const surface = new FakeNode()
  const scrim = new FakeNode()
  const overlay = createOverlay({ surface, scrim, doc })
  overlay.open()

  assert.equal(overlay.destroy(), true)
  assert.equal(overlay.isOpen(), false)
  assert.equal(overlayDepth(), 0)
  assert.equal(doc.keys.length, 0, "the document keeps no listener after a teardown")
  assert.equal(surface.hidden, true)
  assert.equal(scrim.listeners.get("click")?.length ?? 0, 0, "the scrim keeps no click handler")
})

test("a surface that arrives late is resolved when the overlay opens", () => {
  const doc = new FakeDocument()
  const surface = new FakeNode()
  let ready = false
  const overlay = createOverlay({
    surface: () => (ready ? surface : null),
    doc,
  })

  overlay.open()
  assert.equal(overlay.isOpen(), false, "no surface yet means nothing opened")
  ready = true
  overlay.open()
  assert.equal(overlay.isOpen(), true)
  assert.equal(surface.hidden, false)
  overlay.destroy()
})
