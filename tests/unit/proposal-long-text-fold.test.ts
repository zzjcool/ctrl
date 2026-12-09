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

function numbered(prefix: string, total: number): string[] {
  return Array.from({ length: total }, (_, index) => `${prefix} ${index + 1}`)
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
  app.closeProposalDrawer()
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

async function paint(diff: string, tests: Record<string, unknown>, id: string): Promise<FakeElement> {
  resetProposal()
  respondWith(() => reply({ proposal: { id, task: "把长 diff 收进可展开的尾巴", branch: "deck", base: "main", status: "open", tests }, diff }))
  app.openProposalDrawer(id)
  await settle()
  return node("proposal-body")
}

test("a diff past the cap keeps every dropped line behind a folded head", async () => {
  const total = CAP + 14
  const lines = numbered("+line", total)
  const host = await paint(lines.join("\n"), {}, "p-long-diff")
  const wrap = (host.querySelectorAll(".proposal-diff-wrap") as FakeElement[])[0]
  assert.ok(wrap !== undefined, "the diff block is there")
  const boxes = wrap.querySelectorAll(".proposal-diff") as FakeElement[]
  assert.equal(boxes.length, 1, "the first screen is still one diff box")
  const shown = boxes[0].textContent.split("\n")
  assert.equal(shown.length, CAP, `the first screen is exactly the ${CAP}-line cap`)
  assert.equal(shown[0], "+line 1", "the first screen starts at the top")
  assert.equal(shown[CAP - 1], `+line ${CAP}`, "the first screen ends on the cap")
  assert.equal(boxes[0].textContent.includes(`+line ${total}`), false, "the tail is not in the first screen")

  const folds = wrap.querySelectorAll(".proposal-out") as FakeElement[]
  assert.equal(folds.length, 1, "the dropped lines have a fold of their own")
  const fold = folds[0]
  assert.match(flatText(fold), new RegExp(`还有 14 行`), "the head counts the lines it holds")
  assert.equal(fold.open, false, "the tail starts folded, so the drawer opens on the diff head")
  assert.equal(fold.getAttribute("data-disclosure-open"), null, "a collapsed native fold carries no open marker")

  const tail = fold.querySelectorAll(".proposal-pre") as FakeElement[]
  assert.equal(tail.length, 1, "the tail is a scrollable pre of its own")
  const rest = flatText(tail[0]).split("\n")
  assert.equal(rest.length, 14, "not one dropped line is lost")
  assert.equal(rest[0], `+line ${CAP + 1}`, "the tail resumes right after the first screen")
  assert.equal(rest[rest.length - 1], `+line ${total}`, "the last line of the diff is in the DOM")
  assert.ok(wrap.children.includes(fold), "the fold sits under the diff box it completes")
})

test("a diff under the cap stays a single box with no fold to open", async () => {
  const host = await paint(numbered("+line", 120).join("\n"), {}, "p-short-diff")
  const wrap = (host.querySelectorAll(".proposal-diff-wrap") as FakeElement[])[0]
  assert.equal((wrap.querySelectorAll(".proposal-out") as FakeElement[]).length, 0, "a short diff needs no fold")
  assert.equal((wrap.querySelectorAll(".proposal-diff") as FakeElement[]).length, 1)
  assert.match(flatText(wrap), /\+line 120/, "the whole short diff is in its box")
})

test("an empty diff still says so in the box", async () => {
  const host = await paint("   \n", {}, "p-empty-diff")
  const wrap = (host.querySelectorAll(".proposal-diff-wrap") as FakeElement[])[0]
  assert.equal((wrap.querySelectorAll(".proposal-out") as FakeElement[]).length, 0)
  assert.match(flatText(wrap), /（没有 diff）/)
})

test("a test log past the cap folds its own tail under the output", async () => {
  const total = CAP + 6
  const lines = numbered("log", total)
  const host = await paint(
    "diff --git a/demo b/demo\n+1\n",
    { unit: { ok: false, output: lines.join("\n") } },
    "p-long-log",
  )
  const tests = (host.querySelectorAll(".proposal-tests") as FakeElement[])[0]
  assert.ok(tests !== undefined, "the tests block is there")
  const outer = (tests.querySelectorAll(".proposal-out") as FakeElement[])[0]
  assert.ok(outer !== undefined, "the output keeps its own fold")
  assert.notStrictEqual(outer.open, true, "the output still starts folded")
  const head = (outer.querySelectorAll(".proposal-pre") as FakeElement[])[0]
  assert.equal(head.textContent.split("\n").length, CAP, "the visible log is the capped first screen")

  const inner = (outer.querySelectorAll(".proposal-out") as FakeElement[])[0]
  assert.ok(inner !== undefined && inner !== outer, "the rest of the log has a fold inside the output")
  assert.match(flatText(inner), /还有 6 行/)
  assert.equal(inner.open, false, "the log tail starts folded too")
  assert.match(flatText(inner), new RegExp(`log ${total}`), "the last line of the log is reachable")
})
