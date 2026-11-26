import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import {
  CLOSE_DELAY_MS,
  ESCAPE_ORDER,
  NARROW_BREAKPOINT_PX,
  OPEN_DELAY_MS,
  createHoverController,
  hoverWiringEnabled,
  inSafeTriangle,
  nearEdgeEndpoints,
  nextEscapeTarget,
} from "../../src/web/public/hover-menu.js"
import type { HoverControllerOptions, MenuGeometry } from "../../src/web/public/hover-menu.js"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const appJs = readFileSync(path.join(repoRoot, "src/web/public/app.js"), "utf8")

const ANCHOR = { x: 150, y: 120 }
const NEAR_EDGE_A = { x: 60, y: 400 }
const NEAR_EDGE_B = { x: 240, y: 400 }
const INSIDE_TRIANGLE = { x: 150, y: 200 }
const OUTSIDE_TRIANGLE = { x: 600, y: 40 }

const WORKER: MenuGeometry = {
  anchor: ANCHOR,
  nearEdgeA: NEAR_EDGE_A,
  nearEdgeB: NEAR_EDGE_B,
  trigger: { left: 60, top: 80, right: 240, bottom: 120 },
  menu: { left: 60, top: 400, right: 240, bottom: 600 },
}

const PROPOSAL: MenuGeometry = {
  anchor: { x: 150, y: 220 },
  nearEdgeA: { x: 60, y: 500 },
  nearEdgeB: { x: 240, y: 500 },
  trigger: { left: 60, top: 180, right: 240, bottom: 220 },
  menu: { left: 60, top: 500, right: 240, bottom: 700 },
}

function geometryOf(id: string): MenuGeometry | null {
  if (id === "worker") return WORKER
  if (id === "proposal") return PROPOSAL
  return null
}

function harness(t: TestContext, overrides: HoverControllerOptions = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const opened: string[] = []
  const closed: string[] = []
  const controller = createHoverController({
    onOpen: (id) => opened.push(id),
    onClose: (id) => closed.push(id),
    geometryFor: geometryOf,
    ...overrides,
  })
  return { controller, opened, closed }
}

function blockAfter(text: string, start: number): string {
  const open = text.indexOf("{", start)
  assert.ok(open > start, "the handler never opens a body")
  let depth = 0
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === "{") depth += 1
    if (text[index] === "}") {
      depth -= 1
      if (depth === 0) return text.slice(start, index + 1)
    }
  }
  assert.fail("the handler never closes")
}

function functionSource(name: string): string {
  const start = appJs.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `app.js is missing function ${name}`)
  return blockAfter(appJs, start)
}

function documentKeydownHandlers(): string[] {
  const marker = 'document.addEventListener("keydown"'
  const blocks: string[] = []
  let index = appJs.indexOf(marker)
  while (index >= 0) {
    blocks.push(blockAfter(appJs, index))
    index = appJs.indexOf(marker, index + marker.length)
  }
  return blocks
}

test("the safe triangle keeps a parent open while the pointer cuts the corner", () => {
  assert.equal(inSafeTriangle(INSIDE_TRIANGLE, ANCHOR, NEAR_EDGE_A, NEAR_EDGE_B), true)
  assert.equal(inSafeTriangle({ x: 200, y: 300 }, ANCHOR, NEAR_EDGE_A, NEAR_EDGE_B), true)
  assert.equal(inSafeTriangle(ANCHOR, ANCHOR, NEAR_EDGE_A, NEAR_EDGE_B), true)
  assert.equal(inSafeTriangle(NEAR_EDGE_A, ANCHOR, NEAR_EDGE_A, NEAR_EDGE_B), true)
  assert.equal(inSafeTriangle({ x: 105, y: 260 }, ANCHOR, NEAR_EDGE_A, NEAR_EDGE_B), true, "the hypotenuse belongs to the triangle")
})

test("a pointer outside the triangle is not protected", () => {
  assert.equal(inSafeTriangle(OUTSIDE_TRIANGLE, ANCHOR, NEAR_EDGE_A, NEAR_EDGE_B), false)
  assert.equal(inSafeTriangle({ x: 20, y: 300 }, ANCHOR, NEAR_EDGE_A, NEAR_EDGE_B), false)
  assert.equal(inSafeTriangle({ x: 150, y: 420 }, ANCHOR, NEAR_EDGE_A, NEAR_EDGE_B), false)
  assert.equal(inSafeTriangle(null, ANCHOR, NEAR_EDGE_A, NEAR_EDGE_B), false)
  assert.equal(inSafeTriangle(INSIDE_TRIANGLE, undefined, NEAR_EDGE_A, NEAR_EDGE_B), false)
})

test("three collinear points make no triangle", () => {
  assert.equal(inSafeTriangle({ x: 100, y: 200 }, { x: 0, y: 0 }, { x: 100, y: 100 }, { x: 200, y: 200 }), false)
  assert.equal(inSafeTriangle({ x: 50, y: 50 }, { x: 0, y: 0 }, { x: 100, y: 0 }, { x: 200, y: 0 }), false)
  assert.equal(inSafeTriangle({ x: 10, y: 10 }, { x: 10, y: 10 }, { x: 10, y: 10 }, { x: 10, y: 10 }), false)
  assert.equal(inSafeTriangle({ x: 150, y: 300 }, { x: 150, y: 0 }, { x: 150, y: 100 }, { x: 150, y: 200 }), false)
})

test("a hover opens after the delay, not before", (t) => {
  const { controller, opened } = harness(t)
  assert.equal(OPEN_DELAY_MS, 120)
  assert.equal(controller.pointerAt({ x: 150, y: 100 }, "worker"), "scheduled")
  t.mock.timers.tick(OPEN_DELAY_MS - 1)
  assert.equal(controller.openId(), null, "119ms of hover is not enough")
  assert.deepEqual(opened, [])
  t.mock.timers.tick(1)
  assert.equal(controller.openId(), "worker")
  assert.deepEqual(opened, ["worker"])
})

test("leaving closes after the longer delay", (t) => {
  const { controller, closed } = harness(t)
  assert.equal(CLOSE_DELAY_MS, 400)
  controller.pointerAt({ x: 150, y: 100 }, "worker")
  t.mock.timers.tick(OPEN_DELAY_MS)
  assert.equal(controller.openId(), "worker")
  assert.equal(controller.pointerAt(OUTSIDE_TRIANGLE, null), "closing")
  t.mock.timers.tick(CLOSE_DELAY_MS - 1)
  assert.equal(controller.openId(), "worker", "399ms outside is not enough to close")
  assert.deepEqual(closed, [])
  t.mock.timers.tick(1)
  assert.equal(controller.openId(), null)
  assert.deepEqual(closed, ["worker"])
})

test("re-entering the triangle cancels the pending close", (t) => {
  const { controller, opened, closed } = harness(t)
  controller.open("worker")
  assert.equal(controller.pointerAt(OUTSIDE_TRIANGLE, null), "closing")
  assert.equal(controller.pointerAt(INSIDE_TRIANGLE, null), "protected")
  t.mock.timers.tick(CLOSE_DELAY_MS * 3)
  assert.equal(controller.openId(), "worker")
  assert.deepEqual(closed, [])
  assert.deepEqual(opened, ["worker"])
})

test("a hover inside the safe triangle never switches the parent", (t) => {
  const { controller, opened, closed } = harness(t)
  controller.pointerAt({ x: 150, y: 100 }, "worker")
  t.mock.timers.tick(OPEN_DELAY_MS)
  assert.equal(controller.openId(), "worker")
  assert.equal(controller.pointerAt(INSIDE_TRIANGLE, "proposal"), "protected")
  assert.equal(controller.pendingOpenId(), null, "the neighbour must not even be scheduled")
  t.mock.timers.tick(OPEN_DELAY_MS * 4)
  assert.equal(controller.openId(), "worker")
  assert.deepEqual(opened, ["worker"])
  assert.deepEqual(closed, [])
  const move = functionSource("sideMenuPointerMove")
  assert.match(move, /controller\.pointerAt\(point, triggerId\)/, "a hovered trigger hands its own id to the controller")
  assert.match(move, /controller\.pointerAt\(point, null\)/, "a pointer off every trigger hands null")
})

test("escape closes the innermost layer first", () => {
  const everyLayerOpen = {
    hoverMenu: true,
    jobDrawer: true,
    drawer: true,
    proposalDrawer: true,
    settingsDrawer: true,
    panel: true,
  }
  assert.deepEqual(ESCAPE_ORDER, ["hoverMenu", "jobDrawer", "drawer", "proposalDrawer", "settingsDrawer", "panel"])
  assert.equal(nextEscapeTarget(everyLayerOpen), "hoverMenu")
  assert.equal(nextEscapeTarget({ ...everyLayerOpen, hoverMenu: false }), "jobDrawer")
  assert.equal(nextEscapeTarget({ ...everyLayerOpen, hoverMenu: false, jobDrawer: false }), "drawer")
  assert.equal(
    nextEscapeTarget({
      hoverMenu: false,
      jobDrawer: false,
      drawer: false,
      proposalDrawer: false,
      settingsDrawer: true,
      panel: true,
    }),
    "settingsDrawer",
  )
  assert.equal(nextEscapeTarget({ ...everyLayerOpen, hoverMenu: false, jobDrawer: false, drawer: false, proposalDrawer: false, settingsDrawer: false }), "panel")
  assert.equal(nextEscapeTarget({}), null)
  assert.equal(nextEscapeTarget(undefined), null)

  const escapeHandlers = documentKeydownHandlers().filter((block) => block.includes("Escape"))
  assert.ok(escapeHandlers.length >= 2, "the escape order is wired from more than one keydown listener")
  for (const block of escapeHandlers) {
    assert.match(block, /closeInnermostLayer\(event\)/, "every Escape handler goes through the ordered list")
    assert.doesNotMatch(block, /closeDrawer\(\)|closeJobDrawer\(\)|closeProposalDrawer\(\)|closeSettingsDrawer\(\)|setPanelOpen\(false\)/)
  }
  assert.match(functionSource("closeInnermostLayer"), /nextEscapeTarget\(/)
})

test("hover wiring is skipped entirely when the device cannot hover", () => {
  assert.equal(NARROW_BREAKPOINT_PX, 900)
  assert.equal(hoverWiringEnabled({ canHover: false, width: 1440 }), false)
  assert.equal(hoverWiringEnabled({ canHover: true, width: 900 }), false)
  assert.equal(hoverWiringEnabled({ canHover: true, width: 920 }), true)
  assert.equal(hoverWiringEnabled({ canHover: false, width: 900 }), false)
  assert.equal(hoverWiringEnabled(null), false)

  assert.equal(appJs.match(/addEventListener\("pointermove"/g)?.length, 1, "pointermove is wired in exactly one place")
  const attach = functionSource("attachSideMenuHover")
  assert.match(attach, /addEventListener\("pointermove"/)
  const sync = functionSource("syncSideMenuHover")
  assert.match(sync, /hoverWiringEnabled\(/)
  assert.match(sync, /attachSideMenuHover\(/)
  assert.match(sync, /detachSideMenuHover\(/)
  assert.ok(sync.indexOf("hoverWiringEnabled(") < sync.indexOf("attachSideMenuHover("), "the gate is read before the listeners go on")
  assert.match(functionSource("sideMenuHoverSignals"), /hover: hover\) and \(pointer: fine/)
})

test("the near edge of the menu faces the trigger", () => {
  assert.deepEqual(nearEdgeEndpoints({ left: 0, top: 0, right: 120, bottom: 40 }, { left: 0, top: 200, right: 240, bottom: 400 }), [
    { x: 0, y: 200 },
    { x: 240, y: 200 },
  ])
  assert.deepEqual(nearEdgeEndpoints({ left: 0, top: 400, right: 120, bottom: 440 }, { left: 0, top: 0, right: 240, bottom: 200 }), [
    { x: 0, y: 200 },
    { x: 240, y: 200 },
  ])
  assert.deepEqual(nearEdgeEndpoints({ left: 0, top: 0, right: 120, bottom: 40 }, { left: 300, top: 0, right: 500, bottom: 200 }), [
    { x: 300, y: 0 },
    { x: 300, y: 200 },
  ])
  assert.equal(nearEdgeEndpoints(null, { left: 0, top: 0, right: 10, bottom: 10 }), null)
})

test("an open parent hands the panel over to the neighbour only outside the triangle", (t) => {
  const { controller, opened, closed } = harness(t)
  controller.open("worker")
  assert.equal(controller.pointerAt({ x: 40, y: 300 }, "proposal"), "scheduled")
  t.mock.timers.tick(OPEN_DELAY_MS)
  assert.equal(controller.openId(), "proposal")
  assert.deepEqual(opened, ["worker", "proposal"])
  assert.deepEqual(closed, ["worker"])
})

test("a click opens the panel at once and closes it again", (t) => {
  const { controller, opened, closed } = harness(t)
  assert.equal(controller.open("worker"), "worker")
  assert.deepEqual(opened, ["worker"])
  assert.equal(controller.closeNow(), null)
  assert.deepEqual(closed, ["worker"])
  assert.equal(controller.pointerAt({ x: 1, y: 1 }, null), "idle")
})

test("a pending open is dropped when the pointer lands inside the triangle", (t) => {
  const { controller, opened } = harness(t)
  controller.pointerAt({ x: 150, y: 100 }, "worker")
  t.mock.timers.tick(OPEN_DELAY_MS)
  assert.equal(controller.pointerAt({ x: 150, y: 210 }, "proposal"), "protected")
  assert.equal(controller.pendingOpenId(), null)
  assert.equal(controller.pointerAt({ x: 60, y: 215 }, "proposal"), "scheduled")
  assert.equal(controller.openId(), "worker")
  t.mock.timers.tick(OPEN_DELAY_MS * 4)
  assert.equal(controller.openId(), "proposal")
  assert.deepEqual(opened, ["worker", "proposal"])
})
