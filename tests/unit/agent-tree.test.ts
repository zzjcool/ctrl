import assert from "node:assert/strict"
import { test } from "node:test"
import { element, loadApp, resetTimers, type FakeElement } from "./app-module.ts"
import { moduleText } from "./app-source.ts"

const app = await loadApp()
const storeUrl = new URL("../../src/web/public/store.js", import.meta.url).href
const store = (await import(storeUrl)) as Record<string, any>
const jobsUrl = new URL("../../src/web/public/jobs.js", import.meta.url).href
const jobs = (await import(jobsUrl)) as Record<string, any>
const workersUrl = new URL("../../src/web/public/workers.js", import.meta.url).href
const workers = (await import(workersUrl)) as Record<string, any>
const state = store.state as Record<string, any>

const JOB_ID = "20261214T031816Z-b0448d"
const QUEUED_ID = "20261214T033001Z-7c1a04"
const EXITED_ID = "20261214T030222Z-51be7c"
const FAILED_ID = "20261214T030222Z-5f0a11"
const FOCUS_ID = "foc-alpha"
const STARTED_AT = "2026-12-14T03:18:16.000Z"

function node(id: string): FakeElement {
  const found = element(id)
  assert.ok(found !== undefined, `index.html has no #${id}`)
  return found as FakeElement
}

function descendants(root: FakeElement, className: string): FakeElement[] {
  return root.querySelectorAll(`.${className}`) as FakeElement[]
}

function one(root: FakeElement, className: string): FakeElement | undefined {
  return (root.querySelector(`.${className}`) as FakeElement | null) ?? undefined
}

function textOf(root: FakeElement, className: string): string {
  return String(one(root, className)?.textContent ?? "")
}

function reset(): void {
  resetTimers()
  workers.resetBranchFolds()
  state.focus = []
  state.focusActors = []
  state.workersLoaded = false
  state.jobsError = false
  state.workerJobs = []
  node("worker-list").replaceChildren()
}

function focusEntry(id: string, stateValue: string, title = "收尾"): Record<string, unknown> {
  return { id, title, text: title, state: stateValue }
}

function paint(options: {
  jobs?: Array<Record<string, unknown>>
  actors?: Array<Record<string, unknown>>
  focus?: Array<Record<string, unknown>>
}): void {
  reset()
  state.focus = [...(options.focus ?? [])]
  jobs.applyJobs({ jobs: options.jobs ?? [], focusActors: options.actors ?? [] })
}

function running(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: JOB_ID,
    focusId: FOCUS_ID,
    state: "running",
    task: "修登录",
    startedAt: STARTED_AT,
    elapsedMs: 12_000,
    model: "workbuddy/deepseek-v4.1-flash",
    role: "builder",
    branch: "delegate/2026",
    tokens: 12_400,
    ...extra,
  }
}

function click(target: FakeElement): void {
  for (const handler of (target.handlers.get("click") ?? []) as Array<(event: unknown) => void>) {
    handler({ stopPropagation: () => undefined })
  }
}

function lastBranch(): FakeElement {
  const list = node("worker-list")
  const branches = list.children.filter((child): child is FakeElement => typeof child === "object" && child !== null)
  assert.ok(branches.length > 0, "the worker list has no branch")
  return branches[branches.length - 1] as FakeElement
}

function repaint(): void {
  node("worker-list").replaceChildren()
  workers.renderWorkers(state.workerJobs)
}

test("a focus agent is a root block with its worker agent cards hanging under it", () => {
  const opened: string[] = []
  workers.wireWorkers({ openFocus: (id: string) => opened.push(id) })
  paint({
    focus: [{ id: FOCUS_ID, title: "重做登录页", text: "重做登录页正文", state: "doing", stage: "s2" }],
    jobs: [
      running(),
      running({ id: QUEUED_ID, state: "queued", elapsedMs: 4_200 }),
      running({ id: EXITED_ID, state: "exited", code: 0 }),
      running({ id: FAILED_ID, state: "failed", code: 1 }),
    ],
  })
  const list = node("worker-list")
  assert.equal(list.children.length, 1, "one focus agent is one branch")
  const branch = list.children[0] as FakeElement
  assert.equal(branch.className, "worker-branch")
  assert.equal(branch.dataset.orphan, "0")
  assert.equal(branch.dataset.open, "1", "a live focus group starts open")
  assert.equal(branch.dataset.ended, "0", "a live focus group is not muted")
  const root = one(branch, "worker-root") as FakeElement
  assert.equal(root.tagName, "DIV", "the focus card is a clickable wrapper")
  assert.equal(root.dataset.focusId, FOCUS_ID)
  assert.equal(root.dataset.state, "doing")
  assert.equal(textOf(root, "worker-root-label"), "focus agent")
  assert.equal(textOf(root, "worker-root-state"), "doing · s2")
  assert.equal(textOf(root, "worker-root-count"), "4 个 worker agent")
  assert.equal(textOf(root, "worker-root-title"), "重做登录页")
  const main = one(root, "worker-root-main") as FakeElement
  assert.equal(main.tagName, "BUTTON", "the card body is the focus link")
  assert.equal(main.getAttribute("aria-label"), "打开 focus：重做登录页")
  const toggle = one(root, "worker-root-toggle") as FakeElement
  assert.equal(toggle.tagName, "BUTTON")
  assert.equal(toggle.getAttribute("aria-expanded"), "true")
  assert.equal(toggle.getAttribute("aria-label"), "展开或折叠 focus：重做登录页")
  assert.equal(one(root, "worker-root-open"), undefined, "no separate jump icon stands beside the card")
  click(main)
  click(root)
  assert.deepEqual(opened, [FOCUS_ID, FOCUS_ID], "the card body and the card both open the focus page")
  const twigs = one(branch, "worker-twigs") as FakeElement
  const cards = twigs.children as FakeElement[]
  assert.deepEqual(cards.map((card) => card.dataset.id), [JOB_ID, QUEUED_ID, EXITED_ID, FAILED_ID])
  for (const card of cards) {
    assert.equal(card.className, "worker-item")
    assert.equal(card.dataset.jobId, card.dataset.id, "the card keeps the id the detail delegation reads")
    assert.equal(card.dataset.focusId, FOCUS_ID)
    assert.equal(textOf(card, "worker-layer"), "worker agent")
  }
  assert.match(textOf(cards[0], "worker-dur"), /\S/, "a running card shows its clock")
  assert.match(textOf(cards[1], "worker-dur"), /^排队 /, "a queued card names its wait")
  assert.equal(textOf(cards[2], "worker-state-value"), "exited 0")
  assert.equal(textOf(cards[3], "worker-state-value"), "failed 1")
  assert.ok(one(cards[0], "worker-stop") !== undefined, "running card has a stop button")
  assert.ok(one(cards[1], "worker-stop") !== undefined, "queued card has a stop button")
  assert.equal(one(cards[2], "worker-stop"), undefined, "exited card has no stop button")
  assert.equal(one(cards[3], "worker-stop"), undefined, "failed card has no stop button")
  assert.equal(node("worker-empty").hidden, true)
})

test("the worker agent card keeps its id, task, last line, meta and stop aria", () => {
  paint({ focus: [{ id: FOCUS_ID, text: "重做登录页", state: "doing" }], jobs: [running({ lastLine: "→ bash: npm test" })] })
  const card = one(node("worker-list"), "worker-item") as FakeElement
  assert.equal(card.dataset.live, "1")
  assert.equal(card.dataset.state, "running")
  const id = one(card, "worker-id") as FakeElement
  assert.equal(id.textContent, "b0448d")
  assert.equal(id.title, JOB_ID)
  assert.equal(textOf(card, "worker-task"), "修登录")
  assert.equal(card.title, "")
  assert.equal(textOf(card, "worker-out"), "→ bash: npm test")
  const meta = one(card, "worker-meta") as FakeElement
  assert.deepEqual(
    meta.children.map((child) => (child as FakeElement).textContent),
    ["workbuddy/deepseek-v4.1-flash", "builder", "delegate/2026", "12k Token"],
  )
  const stop = one(card, "worker-stop") as FakeElement
  assert.equal(stop.textContent, "停止")
  assert.equal(stop.getAttribute("aria-label"), "停掉 agent b0448d")
  assert.equal(stop.title, "停掉 agent b0448d")
})

test("the task line skips the dispatch preamble and unreported meta values read a dash", () => {
  const taskOf = (task: string): string => {
    const card = workers.workerItemEl({ id: JOB_ID, state: "exited", task }) as FakeElement
    return textOf(card, "worker-task")
  }
  const dispatched = [
    "[工作目录] 你已在 /root/.ctrl/agents/main/worktrees/delegate/x",
    "自动派单：focus foc-mxmsdiio-rxqi",
    "要做什么：把 worker 页改成卡片式并上线",
    "计划：1. 定契约 → 2. 实现",
  ].join("\n\n")
  assert.equal(taskOf(dispatched), "把 worker 页改成卡片式并上线")
  assert.equal(taskOf("修登录"), "修登录")
  assert.equal(taskOf("[工作目录] 前言\n\n只读看看"), "只读看看")
  assert.equal(taskOf(""), "（没写任务）")
  const bare = workers.workerItemEl({ id: JOB_ID, state: "exited", task: "修登录", model: null, role: " ", branch: "", tokens: undefined }) as FakeElement
  assert.deepEqual(
    (one(bare, "worker-meta") as FakeElement).children.map((child) => (child as FakeElement).textContent),
    ["—", "—", "—", "—"],
  )
})

test("an active focus with no worker agent shows only its card and no placeholder line", () => {
  paint({ focus: [{ id: FOCUS_ID, title: "重做登录页", text: "正文", state: "doing" }], jobs: [] })
  const branch = node("worker-list").children[0] as FakeElement
  assert.equal(textOf(branch, "worker-root-count"), "0 个 worker agent")
  assert.equal(one(branch, "worker-twigs-empty"), undefined, "an empty group paints no placeholder line")
  assert.equal(one(branch, "worker-twigs"), undefined)
  assert.equal(one(branch, "worker-item"), undefined)
  assert.equal(node("worker-empty").hidden, true, "a waiting focus agent is not the empty panel")
})

test("a focus agent with actor state shows its summary and usage", () => {
  paint({
    focus: [{ id: FOCUS_ID, title: "修好登录页", text: "正文", state: "doing" }],
    actors: [
      {
        focusId: FOCUS_ID,
        title: "修好登录页",
        status: "running",
        stageSummary: "正在改输入框",
        repo: "ctrl",
        usage: { steps: 3, promptTokens: 8_000_000, completionTokens: 1_600_000 },
      },
    ],
    jobs: [],
  })
  const branch = node("worker-list").children[0] as FakeElement
  assert.equal(textOf(branch, "worker-root-title"), "修好登录页")
  assert.equal(textOf(branch, "worker-root-summary"), "正在改输入框")
  const usage = one(branch, "worker-root-usage") as FakeElement
  assert.deepEqual(usage.children.map((child) => (child as FakeElement).textContent), ["3 步", "9.6M Token", "ctrl"])
  assert.equal(textOf(branch, "worker-root-count"), "0 个 worker agent")
})

test("an actor without a focus item still gets a root, and finished focus without workers is hidden", () => {
  paint({
    focus: [{ id: "foc-done", title: "收尾", text: "收尾", state: "done" }],
    actors: [{ focusId: FOCUS_ID, title: "修好登录页", status: "running", stageSummary: "", repo: "ctrl", usage: {} }],
    jobs: [],
  })
  const branches = node("worker-list").children as FakeElement[]
  assert.deepEqual(branches.map((branch) => branch.dataset.focusId), [FOCUS_ID])
  assert.equal(textOf(branches[0], "worker-root-state"), "doing")
  assert.equal(textOf(branches[0], "worker-root-count"), "0 个 worker agent")
  const summary = one(branches[0], "worker-root-summary")
  assert.equal(summary, undefined, "an empty stage summary spends no line")
})

test("a finished focus with a worker stays, and orphan jobs gather in one 未归属 branch at the bottom", () => {
  paint({
    focus: [
      { id: FOCUS_ID, title: "收尾", text: "收尾", state: "done" },
      { id: "foc-idle", title: "闲置", text: "闲置", state: "done" },
    ],
    jobs: [
      running({ id: EXITED_ID, focusId: FOCUS_ID, state: "exited", code: 0 }),
      running({ id: JOB_ID, focusId: null, state: "exited", code: 0 }),
      running({ id: FAILED_ID, focusId: "foc-gone-4b2", state: "failed", code: 1 }),
      running({ id: QUEUED_ID, focusId: "   ", state: "queued" }),
    ],
  })
  const branches = node("worker-list").children as FakeElement[]
  assert.deepEqual(
    branches.map((branch) => branch.dataset.focusId ?? ""),
    [FOCUS_ID, ""],
    "the done focus with a card leads and the orphan branch stands last",
  )
  assert.equal(branches[0].dataset.open, "0", "a done focus with only exited workers starts folded")
  assert.equal(branches[0].dataset.ended, "1", "a done focus with no live worker is muted")
  const orphan = branches[1]
  assert.equal(orphan.dataset.orphan, "1")
  assert.equal(orphan.dataset.ended, "0", "a queued orphan job keeps its group live")
  const root = one(orphan, "worker-root") as FakeElement
  assert.equal(root.tagName, "DIV", "the orphan group is a clickable card too")
  assert.equal(root.className, "worker-root")
  assert.equal(root.dataset.state, "none")
  assert.equal((one(root, "worker-root-toggle") as FakeElement).getAttribute("aria-expanded"), "true", "a queued orphan keeps the group open")
  assert.equal(textOf(root, "worker-root-label"), "无 focus agent")
  assert.equal(textOf(root, "worker-root-title"), "未归属 focus 的 worker agent")
  assert.equal(textOf(root, "worker-root-count"), "3 个 worker agent")
  assert.equal((one(root, "worker-root-main") as FakeElement).tagName, "DIV", "the orphan group has no focus page to open")
  const cards = (one(orphan, "worker-twigs") as FakeElement).children as FakeElement[]
  assert.equal(textOf(cards[0], "worker-orphan"), "focusId 为空")
  assert.equal(textOf(cards[1], "worker-orphan"), "focus 已删除 · foc-gone-4b2")
  assert.equal(one(cards[1], "worker-orphan")?.title, "foc-gone-4b2")
  assert.equal(textOf(cards[2], "worker-orphan"), "focusId 为空")
  assert.ok(one(cards[2], "worker-stop") !== undefined, "queued orphan still has a stop")
})

test("a finished focus group starts folded and its toggle opens the worker cards", () => {
  const opened: string[] = []
  workers.wireWorkers({ openFocus: (id: string) => opened.push(id) })
  paint({
    focus: [focusEntry("foc-fold", "done", "收尾")],
    jobs: [
      running({ id: EXITED_ID, focusId: "foc-fold", state: "exited", code: 0 }),
      running({ id: FAILED_ID, focusId: "foc-fold", state: "failed", code: 1 }),
    ],
  })
  const list = node("worker-list")
  const branch = list.children[0] as FakeElement
  assert.equal(branch.dataset.open, "0", "a finished focus starts folded")
  assert.equal(branch.dataset.ended, "1", "a finished focus with only exited workers is muted")
  const root = one(branch, "worker-root") as FakeElement
  assert.equal((one(root, "worker-root-toggle") as FakeElement).getAttribute("aria-expanded"), "false")
  assert.equal(textOf(root, "worker-root-state"), "done")
  assert.equal(textOf(root, "worker-root-title"), "收尾")
  assert.equal(textOf(root, "worker-root-count"), "2 个 worker agent")
  assert.equal(one(branch, "worker-twigs"), undefined, "a folded group paints no worker card")
  assert.equal(one(branch, "worker-item"), undefined)
  click((one(lastBranch(), "worker-root-toggle") as FakeElement))
  const openBranch = lastBranch()
  assert.equal(openBranch.dataset.open, "1", "clicking the toggle opens the group")
  assert.equal((one(openBranch, "worker-root-toggle") as FakeElement).getAttribute("aria-expanded"), "true")
  const twigs = one(openBranch, "worker-twigs") as FakeElement
  assert.deepEqual(twigs.children.map((card) => (card as FakeElement).dataset.id), [EXITED_ID, FAILED_ID])
  click(one(lastBranch(), "worker-root-toggle") as FakeElement)
  assert.equal(lastBranch().dataset.open, "0", "clicking the toggle again folds the group")
  assert.equal(one(lastBranch(), "worker-twigs"), undefined)
  click(one(lastBranch(), "worker-root") as FakeElement)
  assert.deepEqual(opened, ["foc-fold"], "clicking the folded focus card opens the focus page")
})

test("each focus group paints one status dot inside its state chip and marks ended groups", () => {
  paint({
    focus: [focusEntry("foc-live", "doing", "在跑"), focusEntry("foc-done", "done", "收尾")],
    jobs: [
      running({ id: JOB_ID, focusId: "foc-live", state: "running" }),
      running({ id: EXITED_ID, focusId: "foc-done", state: "exited", code: 0 }),
    ],
  })
  const branches = node("worker-list").children as FakeElement[]
  assert.equal(branches.length, 2)
  for (const branch of branches) {
    const root = one(branch, "worker-root") as FakeElement
    const dots = root.querySelectorAll(".worker-dot") as FakeElement[]
    assert.equal(dots.length, 1, "the group card carries one status dot, not two")
    const chip = one(root, "worker-focus-state") as FakeElement
    assert.ok(one(chip, "worker-dot") !== undefined, "the one dot sits in front of the state text")
  }
  assert.equal((one(one(branches[0], "worker-root") as FakeElement, "worker-dot") as FakeElement).dataset.state, "doing")
  assert.equal((one(one(branches[1], "worker-root") as FakeElement, "worker-dot") as FakeElement).dataset.state, "done")
  assert.equal(branches[0].dataset.ended, "0", "a running group keeps the accent")
  assert.equal(branches[1].dataset.ended, "1", "a finished group goes muted")
})

test("a group with a running or queued worker stays open even when its focus is done", () => {
  paint({
    focus: [focusEntry("foc-run", "done", "在跑")],
    jobs: [
      running({ id: JOB_ID, focusId: "foc-run", state: "running" }),
      running({ id: QUEUED_ID, focusId: "foc-run", state: "queued" }),
    ],
  })
  const branch = node("worker-list").children[0] as FakeElement
  assert.equal(branch.dataset.open, "1")
  assert.equal(branch.dataset.ended, "0", "a running worker keeps its group out of the muted tone")
  assert.equal((one(one(branch, "worker-root") as FakeElement, "worker-root-toggle") as FakeElement).getAttribute("aria-expanded"), "true")
  assert.equal((one(branch, "worker-twigs") as FakeElement).children.length, 2)
})

test("a focus still doing keeps its group open even when every worker has exited", () => {
  paint({
    focus: [focusEntry("foc-live", "doing", "还在做")],
    jobs: [running({ id: EXITED_ID, focusId: "foc-live", state: "exited", code: 0 })],
  })
  const branch = node("worker-list").children[0] as FakeElement
  assert.equal(branch.dataset.open, "1")
  assert.equal((one(branch, "worker-twigs") as FakeElement).children.length, 1)
})

test("an orphan group whose workers all ended paints no branch", () => {
  paint({
    jobs: [
      running({ id: EXITED_ID, focusId: null, state: "exited", code: 0 }),
      running({ id: FAILED_ID, focusId: "foc-gone-4b2", state: "failed", code: 1 }),
    ],
  })
  assert.equal(node("worker-list").children.length, 0, "ended orphans paint no group")
  assert.equal(node("worker-empty").hidden, false, "with nothing else the panel keeps its empty line")
  paint({
    focus: [focusEntry("foc-fold", "done", "收尾")],
    jobs: [
      running({ id: EXITED_ID, focusId: "foc-fold", state: "exited", code: 0 }),
      running({ id: FAILED_ID, focusId: "foc-gone-4b2", state: "failed", code: 1 }),
    ],
  })
  const branches = node("worker-list").children as FakeElement[]
  assert.deepEqual(branches.map((branch) => branch.dataset.orphan), ["0"], "finished focus groups stay while ended orphans vanish")
  assert.equal(branches[0].dataset.open, "0", "a finished focus still starts folded")
  assert.equal(branches[0].dataset.ended, "1", "a finished focus stays muted")
})

test("a live orphan group starts open and toggles between open and folded", () => {
  paint({
    jobs: [
      running({ id: EXITED_ID, focusId: null, state: "exited", code: 0 }),
      running({ id: JOB_ID, focusId: null, state: "running" }),
    ],
  })
  const list = node("worker-list")
  let branch = list.children[0] as FakeElement
  assert.equal(branch.dataset.orphan, "1")
  assert.equal(branch.dataset.open, "1", "a running orphan keeps its group open")
  assert.equal(branch.dataset.ended, "0", "a live orphan group keeps the accent")
  const root = one(branch, "worker-root") as FakeElement
  assert.equal((one(root, "worker-root-toggle") as FakeElement).getAttribute("aria-expanded"), "true")
  assert.equal(textOf(root, "worker-root-label"), "无 focus agent")
  assert.equal(textOf(root, "worker-root-count"), "2 个 worker agent")
  assert.equal((one(branch, "worker-twigs") as FakeElement).children.length, 2)
  click(root)
  const folded = lastBranch()
  assert.equal(folded.dataset.open, "0")
  assert.equal(one(folded, "worker-twigs"), undefined)
  click(one(folded, "worker-root-toggle") as FakeElement)
  const openBranch = lastBranch()
  assert.equal(openBranch.dataset.open, "1")
  const toggle = one(openBranch, "worker-root-toggle") as FakeElement
  assert.equal(toggle.getAttribute("aria-expanded"), "true")
  assert.equal((one(openBranch, "worker-twigs") as FakeElement).children.length, 2)
})

test("a fold the reader chose survives a polling repaint", () => {
  paint({
    focus: [focusEntry("foc-poll", "done", "收尾")],
    jobs: [running({ id: EXITED_ID, focusId: "foc-poll", state: "exited", code: 0 })],
  })
  assert.equal(lastBranch().dataset.open, "0")
  click(one(lastBranch(), "worker-root-toggle") as FakeElement)
  assert.equal(lastBranch().dataset.open, "1")
  repaint()
  assert.equal(lastBranch().dataset.open, "1", "the expanded choice is not reset by the next paint")
  state.focus = [focusEntry("foc-poll", "doing", "收尾")]
  repaint()
  assert.equal(lastBranch().dataset.open, "1")
  click(one(lastBranch(), "worker-root-toggle") as FakeElement)
  assert.equal(lastBranch().dataset.open, "0", "a live group can still be folded by hand")
  repaint()
  assert.equal(lastBranch().dataset.open, "0", "that folded choice survives the next paint")
})

test("a group that turns live again opens itself after the reader folded it", () => {
  paint({
    focus: [focusEntry("foc-wake", "doing", "收尾")],
    jobs: [running({ id: EXITED_ID, focusId: "foc-wake", state: "exited", code: 0 })],
  })
  click(one(lastBranch(), "worker-root-toggle") as FakeElement)
  assert.equal(lastBranch().dataset.open, "0")
  state.focus = [focusEntry("foc-wake", "done", "收尾")]
  repaint()
  assert.equal(lastBranch().dataset.open, "0")
  state.focus = [focusEntry("foc-wake", "doing", "收尾")]
  repaint()
  assert.equal(lastBranch().dataset.open, "1", "turning live again clears the folded choice")
})

test("the empty state appears only when a loaded list has no jobs and no focus branch", () => {
  paint({})
  assert.equal(node("worker-list").children.length, 0)
  assert.equal(node("worker-empty").hidden, false)
  paint({ jobs: [running({ focusId: "" })] })
  assert.equal(node("worker-empty").hidden, true)
  assert.equal(node("worker-list").children.length, 1)
})

test("the first jobs read paints skeleton rows labelled for the agent list", () => {
  reset()
  workers.renderWorkers([])
  assert.ok((node("worker-list").querySelectorAll(".skeleton-line") as FakeElement[]).length > 0)
  assert.deepEqual(
    (node("worker-list").querySelectorAll(".skeleton-label") as FakeElement[]).map((label) => label.textContent),
    ["正在读 agent"],
  )
  assert.equal(node("worker-empty").hidden, true)
  assert.equal(node("worker-error").hidden, true)
})

test("the agent page vocabulary and navigation speak agent while the internal worker keys stay", () => {
  const html = moduleText("index.html")
  assert.match(html, /<section class="side-block" aria-label="agent">\s*<button class="side-title side-entry" type="button" data-work-open="worker"/)
  assert.match(html, /<span class="side-name">agent<\/span>/)
  assert.match(html, /<section class="work-page" data-work-page="worker" aria-label="agent" hidden>/)
  assert.match(html, /id="worker-list"/)
  assert.match(html, /没有 agent，在对话里输入，让它派一个/)
  assert.match(html, /agent 列表读不出来：下面是上次读到的。/)
  const work = moduleText("work.js")
  assert.match(work, /worker: "agent"/)
  assert.equal(html.includes('<span class="side-name">worker</span>'), false)
  assert.equal(html.includes("没有 worker，"), false)
  assert.equal(html.includes("worker 列表读不出来"), false)
  const appJs = moduleText("app.js")
  assert.equal(appJs.includes("worker-focus"), false, "the old focus chip delegation is gone")
  assert.match(appJs, /closest\("button\.worker-stop"\)/)
  assert.match(moduleText("composer.js"), /已停掉 agent /)
  assert.equal(typeof app.refreshFocus, "function")
})
