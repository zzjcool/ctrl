import assert from "node:assert/strict"
import { test } from "node:test"
import { documentHandlersOf, loadApp, reply, respondWith } from "./app-module.ts"

const app = await loadApp()
const storeUrl = new URL("../../src/web/public/store.js", import.meta.url).href
const store = (await import(storeUrl)) as Record<string, any>
const overlayUrl = new URL("../../src/web/public/overlay.js", import.meta.url).href
const overlay = (await import(overlayUrl)) as Record<string, any>

function drawer() {
  return store.els.drawer as Record<string, any>
}

function proposalDrawer() {
  return store.els.proposalDrawer as Record<string, any>
}

test("the memory drawer shows and hides its surface through the overlay primitive", () => {
  respondWith(() => reply({ memories: [], count: 0 }))
  app.openDrawer()
  assert.equal(drawer().hidden, false, "opening the overlay shows the .drawer surface")
  assert.equal(store.state.drawerOpen, true, "the escape ladder reads the same switched-on state")
  assert.equal(overlay.overlayDepth(), 1, "the drawer sits on the shared overlay stack")
  app.closeDrawer()
  assert.equal(drawer().hidden, true, "closing the overlay hides the surface again")
  assert.equal(store.state.drawerOpen, false)
  assert.equal(overlay.overlayDepth(), 0, "a closed drawer leaves nothing on the stack")
})

test("closing the memory drawer returns focus to the button that opened it", () => {
  respondWith(() => reply({ memories: [], count: 0 }))
  let focused = 0
  store.els.memoryBtn.focus = () => {
    focused += 1
  }
  app.openDrawer()
  assert.equal(focused, 0, "opening moves focus into the drawer, not back to its opener")
  app.closeDrawer()
  assert.equal(focused, 1, "the overlay hands focus back rather than dropping it on the page")
})

test("the memory drawer keeps dismissing on a click outside its box", () => {
  respondWith(() => reply({ memories: [], count: 0 }))
  app.openDrawer()
  const outside = { target: drawer() }
  for (const handler of drawer().handlers.get("click") ?? []) handler(outside)
  assert.equal(drawer().hidden, true, "a click on the scrim itself still closes")
  assert.equal(store.state.drawerOpen, false)
})

test("escape through the overlay stack itself clears the proposal drawer state", () => {
  respondWith(() => reply({ proposal: null, diff: "" }))
  app.openProposalDrawer("p-1")
  assert.equal(store.state.proposalDrawerOpen, true)
  assert.equal(store.state.proposalDetailId, "p-1")
  const handlers = documentHandlersOf("keydown")
  const overlayKeydown = handlers[handlers.length - 1]
  assert.ok(overlayKeydown, "the open overlay registered its Escape listener")
  overlayKeydown({ key: "Escape", cancelable: true, preventDefault: () => undefined })
  assert.equal(proposalDrawer().hidden, true, "the overlay hid its surface")
  assert.equal(store.state.proposalDrawerOpen, false, "the overlay close syncs the open flag the ladder reads")
  assert.equal(store.state.proposalDetailId, "", "and drops the detail the close path used to clear")
  assert.equal(overlay.overlayDepth(), 0)
})

test("the proposal drawer rides the same overlay, so its hidden flag is the overlay's", () => {
  respondWith(() => reply({ proposal: null, diff: "" }))
  app.openProposalDrawer("p-1")
  assert.equal(proposalDrawer().hidden, false)
  assert.equal(store.state.proposalDrawerOpen, true)
  assert.equal(overlay.overlayDepth(), 1, "only one of the two drawers is ever on the page")
  app.closeProposalDrawer()
  assert.equal(proposalDrawer().hidden, true)
  assert.equal(store.state.proposalDrawerOpen, false)
  assert.equal(overlay.overlayDepth(), 0)
})
