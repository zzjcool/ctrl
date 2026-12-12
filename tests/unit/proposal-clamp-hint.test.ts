import assert from "node:assert/strict"
import { test } from "node:test"
import { element, flatText, loadApp, reply, resetRequests, respondWith } from "./app-module.ts"
import type { FakeElement } from "./app-module.ts"

const app = await loadApp()

const storeUrl = new URL("../../src/web/public/store.js", import.meta.url).href
const store = (await import(storeUrl)) as Record<string, unknown>

const constantsUrl = new URL("../../src/web/public/constants.js", import.meta.url).href
const constants = (await import(constantsUrl)) as { PROPOSAL_DIFF_MAX_LINES: number }

const CAP = constants.PROPOSAL_DIFF_MAX_LINES

const HINT_TEXT = "内容较长，可上下滚动"

interface FakeDocument {
  createElement: (tag: string) => FakeElement
}

function fakeDocument(): FakeDocument {
  return (globalThis as unknown as { document: FakeDocument }).document
}

function preMetrics(scrollHeight: number, clientHeight: number): () => void {
  const doc = fakeDocument()
  const original = doc.createElement
  doc.createElement = (tag: string) => {
    const node = original(tag)
    if (tag === "pre" || tag === "div") {
      node.scrollHeight = scrollHeight
      node.clientHeight = clientHeight
    }
    return node
  }
  return () => {
    doc.createElement = original
  }
}

function node(id: string): FakeElement {
  const found = element(id)
  assert.ok(found !== undefined, `index.html has no #${id}`)
  return found
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function resetProposal(): void {
  app.closeProposalDetail()
  const state = store.state as Record<string, unknown>
  state.proposalDetail = null
  state.proposalDetailError = ""
  state.proposalDetailId = ""
  state.proposalView = "detail"
  state.proposalApplyState = ""
  state.proposalNote = ""
  resetRequests()
  respondWith(null)
}

async function paint(diff: string, id: string): Promise<FakeElement> {
  resetProposal()
  respondWith(() => reply({ proposal: { id, task: "长 diff 要说出下面还有", branch: "deck", base: "main", status: "open", tests: {} }, diff }))
  app.openProposalDetail(id)
  await settle()
  return node("proposal-body")
}

function numbered(prefix: string, total: number): string[] {
  return Array.from({ length: total }, (_, index) => `${prefix} ${index + 1}`)
}

function diffWrap(host: FakeElement): FakeElement {
  const wrap = (host.querySelectorAll(".proposal-diff-wrap") as FakeElement[])[0]
  assert.ok(wrap !== undefined, "the diff block is there")
  return wrap
}

function hintsIn(root: FakeElement): FakeElement[] {
  return root.querySelectorAll(".clamp-hint") as FakeElement[]
}

test("a diff taller than its clamp says the rest can be scrolled to", async () => {
  const restore = preMetrics(1200, 520)
  try {
    const host = await paint("diff --git a/demo b/demo\n+1\n+2\n", "p-clamped-diff")
    const wrap = diffWrap(host)
    const box = (wrap.querySelectorAll(".proposal-diff") as FakeElement[])[0]
    assert.ok(box !== undefined, "the diff box is there")
    const hints = hintsIn(wrap)
    assert.equal(hints.length, 1, "the box that scrolls gets exactly one hint")
    assert.equal(flatText(hints[0]), HINT_TEXT, "the hint tells the reader the rest is below")
    assert.match(hints[0].className, /proposal-cut/, "the hint reuses the existing cut line style")
    assert.ok(wrap.children.includes(hints[0]), "the hint sits under the box, not inside it")
    assert.equal(box.children.includes(hints[0]), false, "the hint is not poured into the diff itself")
    assert.match(flatText(box), /\+2/, "the whole diff is still in its scrollable box")
    assert.equal(app.markClampHints(host), 1, "measuring again still finds the same overflow")
    assert.equal(hintsIn(wrap).length, 1, "measuring again replaces the hint instead of stacking it")
  } finally {
    restore()
  }
})

test("the folded tail says it can be scrolled as well", async () => {
  const restore = preMetrics(900, 240)
  try {
    const host = await paint(numbered("+line", CAP + 9).join("\n"), "p-clamped-fold")
    const wrap = diffWrap(host)
    const fold = (wrap.querySelectorAll(".proposal-out") as FakeElement[])[0]
    assert.ok(fold !== undefined, "a long diff still folds its tail")
    const tail = (fold.querySelectorAll(".proposal-pre") as FakeElement[])[0]
    assert.ok(tail !== undefined, "the tail is a scroll box of its own")
    const hints = hintsIn(fold)
    assert.equal(hints.length, 1, "the tail says the rest can be scrolled to")
    assert.equal(flatText(hints[0]), HINT_TEXT)
    assert.equal(hints[0].parentElement, fold, "the hint hangs under the tail inside the fold")
    assert.equal(hintsIn(wrap).length, 2, "both scroll boxes under the diff block are marked")
    assert.equal((wrap.querySelectorAll(".proposal-diff") as FakeElement[]).length, 1, "the first screen keeps its own box")
  } finally {
    restore()
  }
})

test("a diff that fits its clamp gets no hint", async () => {
  const restore = preMetrics(300, 300)
  try {
    const host = await paint("+1\n+2\n", "p-fits-diff")
    const wrap = diffWrap(host)
    assert.equal(hintsIn(wrap).length, 0, "a box showing everything needs no hint")
    assert.match(flatText(wrap), /\+2/, "the short diff is still all there")
  } finally {
    restore()
  }
})

test("one pixel over the clamp is not a hint", async () => {
  const restore = preMetrics(301, 300)
  try {
    const host = await paint("+1\n", "p-just-fits-diff")
    const wrap = diffWrap(host)
    assert.equal(hintsIn(wrap).length, 0, "the one pixel tolerance holds")
  } finally {
    restore()
  }
})

test("an empty diff keeps saying so and carries no hint", async () => {
  const host = await paint("   \n", "p-empty-clamp")
  const wrap = diffWrap(host)
  const box = (wrap.querySelectorAll(".proposal-diff") as FakeElement[])[0]
  assert.ok(box !== undefined, "the empty diff still has its box")
  assert.equal(flatText(box), "（没有 diff）", "an empty diff still says it is empty")
  assert.equal(hintsIn(wrap).length, 0, "there is nothing to scroll to")
  assert.equal(flatText(wrap).includes(HINT_TEXT), false, "no stray clamp hint on an empty diff")
})
