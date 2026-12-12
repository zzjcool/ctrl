import assert from "node:assert/strict"
import { test } from "node:test"
import { element, flatText, loadApp, pendingTimers, reply, resetRequests, resetTimers, respondWith, tick } from "./app-module.ts"
import { moduleText } from "./app-source.ts"
import type { FakeElement } from "./app-module.ts"

const app = await loadApp()

const storeUrl = new URL("../../src/web/public/store.js", import.meta.url).href
const store = (await import(storeUrl)) as Record<string, unknown>

const drawerUrl = new URL("../../src/web/public/proposal-detail.js", import.meta.url).href
const drawer = (await import(drawerUrl)) as Record<string, any>

interface ProposalState {
  proposalDetail: unknown
  proposalDetailError: string
  proposalDetailId: string
  proposalView: string
  timeline: unknown
  timelineBusy: boolean
  timelineError: string
  rollbackNote: string
  rollbackArmed: string
  proposalApplyState: string
  proposalNote: string
}

function proposalState(): ProposalState {
  return store.state as unknown as ProposalState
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
  const state = proposalState()
  state.proposalDetail = null
  state.proposalDetailError = ""
  state.proposalDetailId = ""
  state.proposalView = "detail"
  state.timeline = null
  state.timelineBusy = false
  state.timelineError = ""
  state.rollbackNote = ""
  state.rollbackArmed = ""
  state.proposalApplyState = ""
  state.proposalNote = ""
  resetRequests()
  respondWith(null)
}

test("applying a proposal keeps the long-request budget because the server verifies before answering", () => {
  const drawer = moduleText("proposal-detail.js")
  assert.match(drawer, /timeoutMs: LONG_REQUEST_MS/, "when the base moved the server runs the whole verify suite before it answers; a short deadline abandons the merge mid-flight and reports a false failure")
})

test("the restart watch keeps checking slowly after the fast tries run out", async () => {
  resetProposal()
  const state = proposalState()
  state.proposalDetailId = "p-restart"
  state.proposalApplyState = "restarting"
  state.proposalNote = "服务正在重启"
  const timelineModule = (await import(new URL("../../src/web/public/proposal-timeline.js", import.meta.url).href)) as Record<string, any>
  const timeline = timelineModule.createProposalTimeline({
    restartWait: async () => ({ pending: false }),
    idleRestartWait: () => ({ pending: false, note: "" }),
    syncProposalFoot: () => {},
    refreshProposals: async () => true,
    loadProposalDetail: async () => {},
    proposalTestKeys: [],
    proposalTestState: () => "ok",
    proposalStateText: () => "ok",
  })
  resetTimers()
  let healthDown = true
  respondWith((call: { path: string }) => (call.path.includes("/api/v1/health") && healthDown ? Promise.reject(new Error("down")) : reply({ status: "ok" })))
  const realNow = Date.now
  let clock = realNow()
  Date.now = () => clock
  try {
    timeline.scheduleHealthWatch(1)
    for (let index = 0; index < 200; index += 1) {
      clock += 800
      tick(800)
      await settle()
    }
    assert.equal(state.proposalApplyState, "restarting", "the watch does not give up and strand the user on a refresh")
    assert.match(state.proposalNote, /已等/, "the foot note says how long the restart has been waited")
    assert.ok(pendingTimers().some((timer) => timer.ms === 5_000), "after the fast tries the watch slows down instead of polling health at full rate forever")
    healthDown = false
    clock += 5_000
    tick(5_000)
    await settle()
    await settle()
    assert.equal(state.proposalApplyState, "applied", "when the server returns the watch lands it without a reload")
  } finally {
    Date.now = realNow
    timeline.stopHealthWatch()
  }
})

test("the timeline paints checkpoint bars while its first read is in flight", () => {
  resetProposal()
  drawer.openTimelineDetail()
  const host = node("proposal-timeline")
  assert.equal(proposalState().timelineBusy, true, "the read is still in flight")
  const cards = host.querySelectorAll(".timeline-card") as FakeElement[]
  assert.equal(cards.length, 4, "the placeholder is a handful of checkpoints, not one bar")
  for (const card of cards) {
    assert.ok(
      (card.querySelectorAll(".skeleton-line") as FakeElement[]).length >= 2,
      "a placeholder card carries the subject bar and the diffstat bars a real card has",
    )
    assert.ok((card.querySelectorAll(".timeline-subject") as FakeElement[]).length === 1, "it reuses the real card's line box")
  }
  assert.equal((host.querySelectorAll(".timeline-head") as FakeElement[]).length, 1, "the summary box is there too")
  const lines = host.querySelectorAll(".skeleton-line") as FakeElement[]
  assert.ok(lines.length >= 16, "the placeholder is built from the skeleton lines")
  const labels = host.querySelectorAll(".skeleton-label") as FakeElement[]
  assert.deepEqual(
    labels.map((label) => label.textContent),
    ["正在读取时间线"],
    "the wait keeps its sentence for assistive tech",
  )
  assert.equal(flatText(host).includes("加载中"), false, "no bare 加载中… sentence stands in for the list")
})

test("the proposal detail paints its block shape while the read is in flight", () => {
  resetProposal()
  app.openProposalDetail("p-1")
  const host = node("proposal-body")
  assert.equal((host.querySelectorAll(".skeleton-line") as FakeElement[]).length > 0, true)
  assert.equal((host.querySelectorAll(".proposal-task-full") as FakeElement[]).length, 1, "the task line has its box")
  assert.equal((host.querySelectorAll(".proposal-meta") as FakeElement[]).length, 1, "the meta block has its box")
  assert.equal((host.querySelectorAll(".proposal-tests") as FakeElement[]).length, 1, "the tests block has its box")
  assert.equal((host.querySelectorAll(".proposal-diff") as FakeElement[]).length, 1, "the diff block has its box")
  assert.ok(
    (host.querySelectorAll(".proposal-test") as FakeElement[]).length >= 3,
    "one placeholder row per test key, so the block is not a stack of identical bars",
  )
  const labels = host.querySelectorAll(".skeleton-label") as FakeElement[]
  assert.deepEqual(labels.map((label) => label.textContent), ["正在读提案"])
  assert.equal(flatText(host).includes("加载中"), false, "the pending detail is a shape, not a sentence")
})

test("a failed detail read keeps its line and its alert role, with no skeleton beside it", async () => {
  resetProposal()
  resetRequests()
  respondWith(() => reply({ error: "后端没接上" }, 500))
  app.openProposalDetail("p-2")
  await settle()
  const host = node("proposal-body")
  assert.deepEqual(host.querySelectorAll(".skeleton-line"), [], "a fault is not a wait")
  const hints = host.querySelectorAll(".proposal-hint") as FakeElement[]
  assert.equal(hints.length, 1)
  assert.equal(hints[0].getAttribute("role"), "alert")
  assert.match(flatText(host), /拉不到提案：后端没接上/)
})

test("the detail skeleton leaves the moment the proposal lands", async () => {
  resetProposal()
  resetRequests()
  respondWith(() =>
    reply({
      proposal: { id: "p-3", task: "把抽屉的加载态换成骨架", branch: "deck", base: "main", status: "open", tests: {} },
      diff: "diff --git a/demo b/demo\n+1\n-2\n",
    }),
  )
  app.openProposalDetail("p-3")
  await settle()
  const host = node("proposal-body")
  assert.deepEqual(host.querySelectorAll(".skeleton-line"), [], "the skeleton leaves with the load")
  assert.match(flatText(host), /把抽屉的加载态换成骨架/)
  assert.equal((host.querySelectorAll(".proposal-diff") as FakeElement[]).length, 1, "the real diff box replaces the placeholder box")
})

test("the timeline skeleton leaves the moment the entries land", async () => {
  resetProposal()
  resetRequests()
  respondWith(() =>
    reply({
      head: "aaaaaaaaaaaa",
      knownGood: "bbbbbbbbbbbb",
      knownGoodPrev: "cccccccccccc",
      entries: [{ sha: "dddddddddddd", subject: "一条检查点", checkpoint: true, at: "2026-12-08T10:00:00Z" }],
    }),
  )
  drawer.openTimelineDetail()
  await settle()
  const host = node("proposal-timeline")
  assert.deepEqual(host.querySelectorAll(".skeleton-line"), [], "the bars leave with the load")
  assert.equal((host.querySelectorAll(".timeline-card") as FakeElement[]).length, 1)
  assert.match(flatText(host), /一条检查点/)
})
