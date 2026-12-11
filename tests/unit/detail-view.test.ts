import assert from "node:assert/strict"
import { test } from "node:test"
import { element, loadApp, reply, respondWith, type FakeElement } from "./app-module.ts"

const app = await loadApp()
const storeUrl = new URL("../../src/web/public/store.js", import.meta.url).href
const store = (await import(storeUrl)) as Record<string, any>
const workUrl = new URL("../../src/web/public/work.js", import.meta.url).href
const work = (await import(workUrl)) as Record<string, any>
const jobUrl = new URL("../../src/web/public/job-detail.js", import.meta.url).href
const job = (await import(jobUrl)) as Record<string, any>
const overlayUrl = new URL("../../src/web/public/overlay.js", import.meta.url).href
const overlay = (await import(overlayUrl)) as Record<string, any>

function node(id: string): FakeElement {
  const found = element(id)
  assert.ok(found !== undefined, `index.html lost #${id}`)
  return found as FakeElement
}

function escape(): void {
  app.closeInnermostLayer({ key: "Escape", cancelable: true, preventDefault: () => undefined })
}

test("a proposal detail takes the changes page's column and rides no overlay", () => {
  respondWith(() => reply({ proposal: null, diff: "" }))
  app.openProposalDetail("p-1")
  assert.equal(node("proposal-detail").hidden, false, "the detail stands in the page")
  assert.equal(node("proposal-panel").hidden, true, "the list leaves the flow while it is up")
  assert.equal(store.state.proposalDetailOpen, true, "the escape ladder reads the same switched-on state")
  assert.equal(overlay.overlayDepth(), 0, "a detail is a page, not a layer on the shared stack")
  app.closeProposalDetail()
  assert.equal(node("proposal-detail").hidden, true, "closing puts the detail away")
  assert.equal(node("proposal-panel").hidden, false, "and the list comes back")
  assert.equal(store.state.proposalDetailOpen, false)
  assert.equal(store.state.proposalDetailId, "", "the close drops the detail it showed")
})

test("escape leaves the detail before it leaves the page", () => {
  respondWith(() => reply({ proposal: null, diff: "" }))
  app.openWork("changes")
  app.openProposalDetail("p-1")
  escape()
  assert.equal(work.detailOpen(), false, "the first Escape leaves the detail")
  assert.equal(work.workOpen(), true, "the page is still open")
  assert.equal(node("proposal-panel").hidden, false, "the list is back in the column")
  escape()
  assert.equal(work.workOpen(), false, "the second Escape leaves the page")
})

test("one detail at a time: opening the worker's detail closes the changes page's", () => {
  respondWith(() => reply({ proposal: null, diff: "" }))
  app.openProposalDetail("p-1")
  assert.equal(work.detailPage(), "changes")
  job.openJobDetail("20261209T030231Z-8f2cc9")
  assert.equal(work.detailPage(), "worker", "the job takes the only detail slot")
  assert.equal(node("proposal-detail").hidden, true, "the proposal detail left the flow with it")
  assert.equal(node("proposal-panel").hidden, false, "the changes list came back")
  job.closeJobDetail()
  assert.equal(work.detailOpen(), false)
})
