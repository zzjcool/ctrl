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

type FocusItem = { id: string; title?: string; text: string; state: string }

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
    functionSource(workersJs, "lastOutputLine"),
    functionSource(workersJs, "clipLine"),
    functionSource(workersJs, "focusItemOf"),
    functionSource(workersJs, "focusChipText"),
    functionSource(workersJs, "focusFullText"),
    functionSource(workersJs, "focusChipLabel"),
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
    source,
  ) as (
    document: unknown,
    state: unknown,
    jobElapsed: (job: unknown) => string,
    taskChars: number,
    focusChars: number,
  ) => { workerItemEl: (job: unknown) => FakeEl; wireWorkers: (deps: { openFocus: (id: string) => void }) => void }
  const state = { focus }
  const built = build(fakeDocument, state, () => "12s", 40, 60)
  const opened: string[] = []
  built.wireWorkers({ openFocus: (id: string) => opened.push(id) })
  return { ...built, state, opened }
}

function chipOf(row: FakeEl): FakeEl | undefined {
  return row.find((node) => node.className.split(" ").includes("worker-focus"))
}

test("a worker row prints its focus title on the chip, not the bare id", () => {
  const sandbox = workersSandbox([
    { id: "foc-alpha", title: "重做登录页", text: "重做登录页，输入框和按钮都换掉", state: "doing" },
  ])
  const row = sandbox.workerItemEl({ id: JOB_ID, focusId: "foc-alpha", task: "修登录", state: "running" })
  const chip = chipOf(row)
  assert.ok(chip !== undefined, "a job with a focus carries a focus chip")
  assert.equal(chip.textContent, "重做登录页", "the chip shows the focus title a reader scans, not foc-alpha")
  assert.equal(chip.tagName, "BUTTON", "the chip is clickable, so it is a button")
  assert.equal(chip.dataset.focusId, "foc-alpha", "the chip keeps the focus id the click needs")
  assert.equal(chip.title, "重做登录页，输入框和按钮都换掉", "the tooltip repeats the focus text in full")
  assert.deepEqual(
    row.children.map((child) => child.className),
    ["worker-id", "worker-focus", "worker-task", "worker-dur", "worker-stop"],
    "the chip sits inline between the id and the task preview",
  )
})

test("a chip whose focus is not in state falls back to the short id and stays clickable", () => {
  const sandbox = workersSandbox([])
  const row = sandbox.workerItemEl({ id: JOB_ID, focusId: "foc-gone-4b2", task: "修登录", state: "running" })
  const chip = chipOf(row)
  assert.ok(chip !== undefined, "a dangling focus id still renders a chip instead of dropping the link")
  assert.equal(chip.textContent, "4b2", "the short id is what a reader can still match against the focus page")
  assert.equal(chip.dataset.focusId, "foc-gone-4b2")
  chip.click()
  assert.deepEqual(sandbox.opened, ["foc-gone-4b2"], "the fallback chip still opens the focus page")
})

test("a worker row with no focus renders no chip at all", () => {
  const sandbox = workersSandbox([{ id: "foc-alpha", title: "重做登录页", text: "重做登录页", state: "doing" }])
  for (const job of [
    { id: JOB_ID, task: "修登录", state: "running" },
    { id: JOB_ID, focusId: null, task: "修登录", state: "running" },
    { id: JOB_ID, focusId: "   ", task: "修登录", state: "running" },
  ]) {
    const row = sandbox.workerItemEl(job)
    assert.equal(chipOf(row), undefined, "an unlinked job spends no column on an empty chip")
    assert.deepEqual(
      row.children.map((child) => child.className),
      ["worker-id", "worker-task", "worker-dur", "worker-stop"],
      "the row keeps its four cells and the stop button",
    )
  }
})

test("clicking the chip opens the focus page instead of stopping the worker", () => {
  const sandbox = workersSandbox([
    { id: "foc-alpha", title: "重做登录页", text: "重做登录页，输入框和按钮都换掉", state: "doing" },
  ])
  const row = sandbox.workerItemEl({ id: JOB_ID, focusId: "foc-alpha", task: "修登录", state: "running" })
  const chip = chipOf(row)
  assert.ok(chip !== undefined)
  chip.click()
  assert.deepEqual(sandbox.opened, ["foc-alpha"], "the injected openFocus is what a chip click calls")
  const stop = row.find((node) => node.className.split(" ").includes("worker-stop"))
  assert.ok(stop !== undefined, "the stop button stays on the row")
  stop.click()
  assert.deepEqual(sandbox.opened, ["foc-alpha"], "the stop button never reaches the focus opener")
  assert.doesNotMatch(workersJs, /from "\.\/work\.js"/, "workers.js injects openFocus, so it never imports work.js back")
  assert.match(moduleText("work.js"), /wireWorkers\(\{ openFocus: openFocusRow \}\)/, "work.js owns the focus opener, so it wires the chip to it")
  const listener = appJs.slice(appJs.indexOf('els.workerList.addEventListener("click"'))
  const chipAt = listener.indexOf('closest("button.worker-focus")')
  const stopAt = listener.indexOf('closest("button.worker-stop")')
  assert.ok(chipAt > 0, "the worker click delegation yields the focus chip before it looks for a stop button")
  assert.ok(stopAt > chipAt, "the chip is recognized before the stop branch returns early")
})

interface ReadJobsSandbox {
  readJobs: (data: unknown) => Array<{ id: string; focusId: string | null }> | null
}

function readJobsSandbox(): ReadJobsSandbox {
  const source = [functionSource(jobsJs, "readJobs"), "return { readJobs }"].join("\n\n")
  const build = new Function("normalizeJobState", "numberOf", "toDate", source) as (
    normalize: (value: unknown, code: unknown) => string,
    number: (value: unknown) => number | null,
    date: (value: unknown) => Date | null,
  ) => { readJobs: (data: unknown) => Array<Record<string, unknown>> | null }
  const built = build(
    (value: unknown) => String(value ?? ""),
    (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null),
    () => null,
  )
  return { readJobs: built.readJobs as ReadJobsSandbox["readJobs"] }
}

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
