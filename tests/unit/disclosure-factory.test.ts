import assert from "node:assert/strict"
import { test } from "node:test"
import { flushTimers, loadApp, resetTimers } from "./app-module.ts"

await loadApp()

const { createDisclosure, DISCLOSURE_MODES, DISCLOSURE_OPEN_ATTR } = await import("../../src/web/public/disclosure.js")

type Any = any

function click(head: Any, event: Any = { stopPropagation: () => {} }): Any {
  const handlers = head.handlers.get("click") ?? []
  for (const handler of handlers) handler(event)
  return event
}

test("the factory publishes the four modes it knows how to build", () => {
  assert.deepEqual([...DISCLOSURE_MODES].sort(), ["hidden", "native", "none", "track"])
  assert.equal(DISCLOSURE_OPEN_ATTR, "data-disclosure-open")
})

test("a hidden disclosure wires one head to one region and keeps aria in step", () => {
  const seen: boolean[] = []
  const view = createDisclosure({
    mode: "hidden",
    headClassName: "probe-head",
    bodyClassName: "probe-body",
    label: "3 个 job",
    contents: [],
    onToggle: (open: boolean) => seen.push(open),
  })
  assert.equal(view.root.className, "disclosure")
  assert.equal(view.head.className, "probe-head")
  assert.equal(view.content.className, "probe-body")
  assert.equal(view.head.textContent, "3 个 job")
  assert.equal(view.head.getAttribute("aria-expanded"), "false")
  assert.equal(view.content.hidden, true, "a fresh hidden region is folded")
  assert.equal(view.root.getAttribute("data-disclosure-open"), null, "a fresh closed block carries no open state")
  assert.equal(view.head.getAttribute("aria-controls"), view.content.getAttribute("id"), "the head names the region it owns")
  assert.ok(String(view.content.getAttribute("id")).startsWith("disclosure-"))

  click(view.head)
  assert.equal(view.isOpen(), true)
  assert.equal(view.content.hidden, false)
  assert.equal(view.head.getAttribute("aria-expanded"), "true")
  assert.equal(view.root.getAttribute("data-disclosure-open"), "true")
  assert.deepEqual(seen, [true])

  click(view.head)
  assert.equal(view.isOpen(), false)
  assert.equal(view.content.hidden, true)
  assert.equal(view.head.getAttribute("aria-expanded"), "false")
  assert.equal(view.root.getAttribute("data-disclosure-open"), "false")
  assert.deepEqual(seen, [true, false])
})

test("a stopPropagation head keeps a click out of the row around it", () => {
  const stops: string[] = []
  const view = createDisclosure({ mode: "hidden", label: "x", stopPropagation: true })
  click(view.head, { stopPropagation: () => stops.push("stopped") })
  assert.deepEqual(stops, ["stopped"])
  assert.equal(view.isOpen(), true)

  const quiet = createDisclosure({ mode: "hidden", label: "y" })
  click(quiet.head, { stopPropagation: () => stops.push("leaked") })
  assert.deepEqual(stops, ["stopped"], "a head without the option lets the row hear the click")
})

test("a track disclosure grows in one animation frame, never in the click itself", () => {
  resetTimers()
  const view = createDisclosure({ mode: "track", className: "thinking disclosure", label: "思考" })
  assert.equal(view.track.className, "disclosure-track")
  assert.equal(view.clip.className, "disclosure-clip")
  assert.equal(view.body.className, "disclosure-body")
  assert.equal(view.head.getAttribute("aria-expanded"), "false")
  assert.equal(view.isOpen(), false)

  assert.equal(view.grow(), true, "the growth is scheduled")
  assert.equal(view.opening(), true)
  assert.equal(view.isOpen(), false, "nothing opens before the frame runs")
  assert.equal(view.grow(), false, "a second request while one is pending is dropped")

  flushTimers()
  assert.equal(view.isOpen(), true)
  assert.equal(view.opening(), false)
  assert.equal(view.root.getAttribute("data-disclosure-open"), "true")
})

test("a skipped frame leaves the block closed and costs nothing", () => {
  resetTimers()
  const view = createDisclosure({ mode: "track", label: "思考" })
  view.grow(() => true)
  flushTimers()
  assert.equal(view.isOpen(), false)
  assert.equal(view.opening(), false)
})

test("no animation and no transition are two separate switches", () => {
  resetTimers()
  const instant = createDisclosure({ mode: "track", label: "x", animate: false })
  assert.equal(instant.grow(), true)
  assert.equal(instant.isOpen(), true, "without animation the growth lands in the same tick")
  resetTimers()

  const still = createDisclosure({ mode: "track", label: "y", transition: false })
  assert.equal(still.track.style.transition, "none")
})

test("reader attributes belong to the reader, not to a programmatic open", () => {
  const view = createDisclosure({
    mode: "track",
    label: "思考",
    userAttrs: { "data-reader-open": "true", "data-disclosure-uncapped": "true" },
  })
  view.setOpen(true)
  assert.equal(view.root.getAttribute("data-reader-open"), null, "growing on its own does not spend the reader's budget")
  view.setOpen(false)

  click(view.head)
  assert.equal(view.root.getAttribute("data-reader-open"), "true")
  assert.equal(view.root.getAttribute("data-disclosure-uncapped"), "true")
  click(view.head)
  assert.equal(view.root.getAttribute("data-reader-open"), null, "folding hands the budget back")
  assert.equal(view.root.getAttribute("data-disclosure-uncapped"), null)
})

test("an adopted tree is used as given and never reparented", () => {
  const doc = (globalThis as Any).document
  const root = doc.createElement("div")
  root.className = "thinking disclosure"
  const head = doc.createElement("button")
  head.className = "thinking-title disclosure-head"
  head.innerHTML = '<span class="icon thinking-mark" aria-hidden="true"></span>'
  const content = doc.createElement("div")
  content.className = "disclosure-track"
  const body = doc.createElement("p")
  body.className = "thinking-text disclosure-body"
  body.textContent = "先想一步"
  content.appendChild(body)
  root.append(head, content)

  const view = createDisclosure({ mode: "track", nodes: { root, head, content, body } })
  assert.equal(view.root, root)
  assert.equal(view.head, head)
  assert.equal(view.body, body)
  assert.equal(root.children.length, 2, "the caller already built the row, so nothing is appended twice")
  assert.equal(head.getAttribute("aria-expanded"), "false")
  assert.equal(head.innerHTML.includes("thinking-mark"), true, "the caller's icon survives")
  assert.equal(body.textContent, "先想一步")
})

test("a native disclosure leans on the platform and writes no aria of its own", () => {
  const view = createDisclosure({ mode: "native", className: "ui-fold", headClassName: "ui-fold-label", label: "说明" })
  assert.equal(view.root.tagName, "DETAILS")
  assert.equal(view.head.tagName, "SUMMARY")
  assert.equal(view.head.className, "ui-fold-label")
  assert.equal(view.head.textContent, "说明")
  assert.equal(view.head.getAttribute("aria-expanded"), null, "a summary already announces its own expanded state")
  assert.equal(view.head.getAttribute("aria-controls"), null)
  assert.equal(view.root.open, false)
  view.setOpen(true)
  assert.equal(view.root.open, true)
  assert.equal(view.isOpen(), true)
})

test("a state only disclosure flips its own label and leaves the region to the caller", () => {
  const seen: boolean[] = []
  const view = createDisclosure({
    mode: "none",
    headClassName: "focus-chain-toggle",
    open: true,
    labelOf: (open: boolean) => (open ? "收起" : "展开"),
    onToggle: (open: boolean) => seen.push(open),
  })
  assert.equal(view.head.textContent, "收起")
  assert.equal(view.head.getAttribute("aria-expanded"), "true")
  assert.equal(view.content, null)
  click(view.head)
  assert.equal(view.head.textContent, "展开")
  assert.equal(view.head.getAttribute("aria-expanded"), "false")
  assert.deepEqual(seen, [false])
})

test("the caller can name the region, and a destroyed head stops listening", () => {
  const view = createDisclosure({ mode: "hidden", label: "x", controlsId: "probe-region" })
  assert.equal(view.content.getAttribute("id"), "probe-region")
  assert.equal(view.head.getAttribute("aria-controls"), "probe-region")
  view.destroy()
  click(view.head)
  assert.equal(view.isOpen(), false, "a destroyed disclosure no longer answers a click")
})
