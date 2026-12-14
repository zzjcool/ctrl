import assert from "node:assert/strict"
import { test } from "node:test"
import { appSources, moduleText } from "./app-source.ts"

const appJs = appSources()
const workersJs = moduleText("workers.js")
const webUtilsJs = moduleText("web-utils.js")
const jobsJs = moduleText("jobs.js")

const JOB_ID = "20261208T063321Z-6753be"

function functionSource(source: string, name: string): string {
  const marker = `function ${name}(`
  const at = source.indexOf(marker)
  assert.ok(at >= 0, `the module is missing function ${name}`)
  const open = source.indexOf("{", at)
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    const char = source[index]
    if (char === "{") depth += 1
    if (char === "}") depth -= 1
    if (depth === 0) return source.slice(at, index + 1)
  }
  assert.fail(`function ${name} never closes`)
}

function lineSource(source: string, head: string): string {
  const match = new RegExp(`^${head} = .*$`, "m").exec(source)
  assert.ok(match !== null, `the module is missing ${head}`)
  return match[0]
}

class FakeEl {
  readonly tagName: string
  className = ""
  type = ""
  title = ""
  hidden = false
  private text = ""
  readonly children: FakeEl[] = []
  readonly dataset: Record<string, string> = {}
  readonly attributes: Record<string, string> = {}
  readonly listeners = new Map<string, Array<(event: unknown) => void>>()

  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
  }

  get textContent(): string {
    return this.text
  }

  set textContent(value: string) {
    this.text = String(value)
  }

  append(...nodes: FakeEl[]): void {
    this.children.push(...nodes)
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value
  }

  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null
  }

  addEventListener(name: string, handler: (event: unknown) => void): void {
    const list = this.listeners.get(name) ?? []
    list.push(handler)
    this.listeners.set(name, list)
  }

  click(): void {
    for (const handler of this.listeners.get("click") ?? []) handler({ stopPropagation() {}, preventDefault() {} })
  }

  find(predicate: (node: FakeEl) => boolean): FakeEl | undefined {
    if (predicate(this)) return this
    for (const child of this.children) {
      const hit = child.find(predicate)
      if (hit !== undefined) return hit
    }
    return undefined
  }
}

const fakeDocument = {
  createElement(tag: string) {
    return new FakeEl(tag)
  },
}

type FocusItem = { id: string; title?: string; text: string; state: string; stage?: string }

interface WorkersSandbox {
  workerItemEl: (job: unknown) => FakeEl
  wireWorkers: (deps: { openFocus: (id: string) => void }) => void
  state: { focus: FocusItem[] }
  opened: string[]
}

function workersSandbox(focus: FocusItem[]): WorkersSandbox {
  const source = [
    lineSource(workersJs, "let openFocus"),
    functionSource(webUtilsJs, "el"),
    functionSource(webUtilsJs, "oneLine"),
    functionSource(workersJs, "shortJobId"),
    functionSource(workersJs, "shortTask"),
    lineSource(workersJs, "const WORKER_OUTPUT_CHARS"),
    functionSource(workersJs, "clipLine"),
    functionSource(workersJs, "focusItemOf"),
    functionSource(workersJs, "focusChipText"),
    functionSource(workersJs, "focusFullText"),
    functionSource(workersJs, "focusChipLabel"),
    functionSource(workersJs, "focusStateText"),
    functionSource(workersJs, "metaText"),
    functionSource(workersJs, "workerHeadEl"),
    functionSource(workersJs, "workerMetaEl"),
    functionSource(workersJs, "workerItemEl"),
    functionSource(workersJs, "wireWorkers"),
    "return { workerItemEl, wireWorkers }",
  ].join("\n\n")
  const build = new Function(
    "document",
    "state",
    "jobElapsed",
    "WORKER_TASK_CHARS",
    "WORKER_FOCUS_CHARS",
    "DASH",
    "tokenText",
    source,
  ) as (
    document: unknown,
    state: unknown,
    jobElapsed: (job: unknown) => string,
    taskChars: number,
    focusChars: number,
    dash: string,
    tokens: (value: unknown) => string,
  ) => { workerItemEl: (job: unknown) => FakeEl; wireWorkers: (deps: { openFocus: (id: string) => void }) => void }
  const state = { focus }
  const built = build(fakeDocument, state, () => "12s", 40, 60, "—", (value: unknown) => {
    const amount = typeof value === "number" && Number.isFinite(value) ? value : null
    if (amount === null) return "—"
    return amount >= 1000 ? `${(amount / 1000).toFixed(1)}k` : String(amount)
  })
  const opened: string[] = []
  built.wireWorkers({ openFocus: (id: string) => opened.push(id) })
  return { ...built, state, opened }
}

function chipOf(row: FakeEl): FakeEl | undefined {
  return row.find((node) => node.className.split(" ").includes("worker-focus"))
}

function stateOf(row: FakeEl): FakeEl | undefined {
  return row.find((node) => node.className.split(" ").includes("worker-focus-state"))
}

test("a worker card's head prints the focus title, not the bare id", () => {
  const sandbox = workersSandbox([
    { id: "foc-alpha", title: "重做登录页", text: "重做登录页，输入框和按钮都换掉", state: "doing" },
  ])
  const card = sandbox.workerItemEl({ id: JOB_ID, focusId: "foc-alpha", task: "修登录", state: "running" })
  const chip = chipOf(card)
  assert.ok(chip !== undefined, "a job with a focus carries the focus in its head")
  assert.equal(chip.textContent, "重做登录页", "the head shows the focus title a reader scans, not foc-alpha")
  assert.equal(chip.tagName, "BUTTON", "the head title is clickable, so it is a button")
  assert.equal(chip.dataset.focusId, "foc-alpha", "the head keeps the focus id the click needs")
  assert.equal(chip.title, "重做登录页，输入框和按钮都换掉", "the tooltip repeats the focus text in full")
  assert.deepEqual(
    card.children.map((child) => child.className),
    ["worker-head", "worker-task", "worker-meta"],
    "the card is one head, the task and one meta line",
  )
})

test("the card's task is the work the job was asked to do, not its dispatch preamble", () => {
  const sandbox = workersSandbox([])
  const dispatched = sandbox.workerItemEl({
    id: JOB_ID,
    state: "running",
    task: [
      "[工作目录] 你已在 /root/.ctrl/agents/main/worktrees/delegate/x——这是为这个 job 单独开的 git worktree",
      "自动派单：focus foc-mxmsdiio-rxqi",
      "要做什么：把 worker 页改成卡片式并上线",
      "计划：1. 定契约 → 2. 实现",
    ].join("\n\n"),
  })
  const taskOf = (card: FakeEl): string =>
    card.find((node) => node.className.split(" ").includes("worker-task"))?.textContent ?? ""
  assert.equal(taskOf(dispatched), "把 worker 页改成卡片式并上线", "the card shows the one line the job was asked for")
  assert.equal(taskOf(sandbox.workerItemEl({ id: JOB_ID, state: "running", task: "修登录" })), "修登录")
  assert.equal(
    taskOf(sandbox.workerItemEl({ id: JOB_ID, state: "running", task: "[工作目录] 前言\n\n只读看看" })),
    "只读看看",
    "a task with no asked-for line still skips the workdir preamble",
  )
  assert.equal(taskOf(sandbox.workerItemEl({ id: JOB_ID, state: "running", task: "" })), "（没写任务）")
})

test("the card's head names the focus state and its stage id verbatim", () => {
  const staged = workersSandbox([
    { id: "foc-alpha", title: "重做登录页", text: "重做登录页", state: "doing", stage: "s2" },
  ])
  const withStage = staged.workerItemEl({ id: JOB_ID, focusId: "foc-alpha", task: "修登录", state: "running" })
  assert.equal(stateOf(withStage)?.textContent, "doing · s2", "the head carries the state word and the plan id it sits on")
  const plain = workersSandbox([{ id: "foc-alpha", title: "重做登录页", text: "重做登录页", state: "doing" }])
  const noStage = plain.workerItemEl({ id: JOB_ID, focusId: "foc-alpha", task: "修登录", state: "running" })
  assert.equal(stateOf(noStage)?.textContent, "doing", "a focus with no stage names only its state")
})

test("a focus that is not in state falls back to the short id and still opens", () => {
  const sandbox = workersSandbox([])
  const card = sandbox.workerItemEl({ id: JOB_ID, focusId: "foc-gone-4b2", task: "修登录", state: "running" })
  const chip = chipOf(card)
  assert.ok(chip !== undefined, "a dangling focus id still renders a head instead of dropping the link")
  assert.equal(chip.textContent, "4b2", "the short id is what a reader can still match against the focus page")
  assert.equal(stateOf(card)?.textContent, "—", "a state the page could not read is a dash, not a blank")
  assert.equal(chip.dataset.focusId, "foc-gone-4b2")
  chip.click()
  assert.deepEqual(sandbox.opened, ["foc-gone-4b2"], "the fallback head still opens the focus page")
})

test("a worker card with no focus draws no head at all", () => {
  const sandbox = workersSandbox([{ id: "foc-alpha", title: "重做登录页", text: "重做登录页", state: "doing" }])
  for (const job of [
    { id: JOB_ID, task: "修登录", state: "running" },
    { id: JOB_ID, focusId: null, task: "修登录", state: "running" },
    { id: JOB_ID, focusId: "   ", task: "修登录", state: "running" },
  ]) {
    const card = sandbox.workerItemEl(job)
    assert.equal(chipOf(card), undefined, "an unlinked job spends no line on an empty head")
    assert.deepEqual(
      card.children.map((child) => child.className),
      ["worker-task", "worker-meta"],
      "the card keeps the task and its meta line",
    )
    assert.ok(card.find((node) => node.className.split(" ").includes("worker-stop")) !== undefined, "the stop stays")
  }
})

test("the meta line carries id, duration, model, role, branch, Token and 停止", () => {
  const sandbox = workersSandbox([])
  const card = sandbox.workerItemEl({
    id: JOB_ID,
    task: "修登录",
    state: "running",
    model: "workbuddy/deepseek-v4.1-flash",
    role: "builder",
    branch: "delegate/20261214T044224Z-ffa7c5",
    tokens: 12_400,
  })
  const meta = card.find((node) => node.className.split(" ").includes("worker-meta"))
  assert.ok(meta !== undefined, "every card ends on one meta line")
  assert.deepEqual(
    meta.children.map((child) => child.className),
    ["worker-id", "worker-dur", "worker-model", "worker-role", "worker-branch", "worker-tokens", "worker-stop"],
    "the meta line keeps one cell per value and the stop at its end",
  )
  assert.equal(meta.children[2].textContent, "workbuddy/deepseek-v4.1-flash", "the model the server reported")
  assert.equal(meta.children[3].textContent, "builder", "the role the server reported")
  assert.equal(meta.children[4].textContent, "delegate/20261214T044224Z-ffa7c5", "the branch the server reported")
  assert.equal(meta.children[5].textContent, "12.4k Token", "the token count keeps its unit word")
})

test("a value the server did not report is a dash, never a blank or a guess", () => {
  const sandbox = workersSandbox([])
  for (const job of [
    { id: JOB_ID, task: "修登录", state: "running", model: null, role: null, branch: null, tokens: null },
    { id: JOB_ID, task: "修登录", state: "running", model: "", role: "   ", branch: "", tokens: undefined },
    { id: JOB_ID, task: "修登录", state: "running" },
  ]) {
    const meta = sandbox.workerItemEl(job).find((node) => node.className.split(" ").includes("worker-meta"))
    assert.ok(meta !== undefined)
    assert.deepEqual(
      meta.children.slice(2, 6).map((child) => child.textContent),
      ["—", "—", "—", "—"],
      "an unreported model, role, branch and token each read the one dash",
    )
  }
})

test("clicking the head opens the focus page instead of stopping the worker", () => {
  const sandbox = workersSandbox([
    { id: "foc-alpha", title: "重做登录页", text: "重做登录页，输入框和按钮都换掉", state: "doing" },
  ])
  const card = sandbox.workerItemEl({ id: JOB_ID, focusId: "foc-alpha", task: "修登录", state: "running" })
  const chip = chipOf(card)
  assert.ok(chip !== undefined)
  chip.click()
  assert.deepEqual(sandbox.opened, ["foc-alpha"], "the injected openFocus is what a head click calls")
  const stop = card.find((node) => node.className.split(" ").includes("worker-stop"))
  assert.ok(stop !== undefined, "the stop button stays on the card")
  stop.click()
  assert.deepEqual(sandbox.opened, ["foc-alpha"], "the stop button never reaches the focus opener")
  assert.doesNotMatch(workersJs, /from "\.\/work\.js"/, "workers.js injects openFocus, so it never imports work.js back")
  assert.match(moduleText("work.js"), /wireWorkers\(\{ openFocus: openFocusRow \}\)/, "work.js owns the focus opener, so it wires the head to it")
  const listener = appJs.slice(appJs.indexOf('els.workerList.addEventListener("click"'))
  const chipAt = listener.indexOf('closest("button.worker-focus")')
  const stopAt = listener.indexOf('closest("button.worker-stop")')
  assert.ok(chipAt > 0, "the worker click delegation yields the focus head before it looks for a stop button")
  assert.ok(stopAt > chipAt, "the head is recognized before the stop branch returns early")
})

interface ReadJobsSandbox {
  readJobs: (data: unknown) => Array<{ id: string; focusId: string | null }> | null
}

function readJobsSandbox(): ReadJobsSandbox {
  const source = [functionSource(jobsJs, "readJobs"), "return { readJobs }"].join("\n\n")
  const build = new Function("numberOf", "toDate", source) as (
    number: (value: unknown) => number | null,
    date: (value: unknown) => Date | null,
  ) => { readJobs: (data: unknown) => Array<Record<string, unknown>> | null }
  const built = build(
    (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null),
    () => null,
  )
  return { readJobs: built.readJobs as ReadJobsSandbox["readJobs"] }
}

test("the jobs reply carries the model, role, branch and token count to the card", () => {
  const sandbox = readJobsSandbox()
  const jobs = sandbox.readJobs({
    jobs: [
      {
        id: "j-one",
        task: "修登录",
        state: "running",
        model: "workbuddy/deepseek-v4.1-flash",
        role: "builder",
        branch: "delegate/20261214T044224Z-ffa7c5",
        tokens: 12_400,
      },
      { id: "j-two", task: "收尾", state: "running" },
    ],
  })
  assert.ok(jobs !== null)
  const [first, second] = jobs as Array<Record<string, unknown>>
  assert.equal(first.model, "workbuddy/deepseek-v4.1-flash")
  assert.equal(first.role, "builder")
  assert.equal(first.branch, "delegate/20261214T044224Z-ffa7c5")
  assert.equal(first.tokens, 12_400)
  assert.equal(second.model, "", "a reply without a model keeps the field empty, so the card can print its dash")
  assert.equal(second.role, "")
  assert.equal(second.branch, "")
  assert.equal(second.tokens, null)
})

test("the jobs reply keeps the focus id the server put on it", () => {
  const sandbox = readJobsSandbox()
  const jobs = sandbox.readJobs({
    jobs: [
      { id: "j-one", task: "修登录", state: "running", focusId: "foc-alpha" },
      { id: "j-two", task: "写文档", state: "running", focusId: "" },
      { id: "j-three", task: "跑测试", state: "running", focusId: 42 },
      { id: "j-four", task: "收尾", state: "running" },
    ],
  })
  assert.ok(jobs !== null)
  assert.deepEqual(
    jobs.map((job) => job.focusId),
    ["foc-alpha", null, null, null],
    "focusId is passed through as the server sent it, and everything else becomes null",
  )
})
