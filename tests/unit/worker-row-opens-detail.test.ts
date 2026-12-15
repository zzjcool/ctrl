import assert from "node:assert/strict"
import { test } from "node:test"
import { documentHandlersOf, element, fakeElement, loadApp, reply, requests, resetRequests, resetTimers, respondWith, type FakeElement } from "./app-module.ts"
import { moduleText } from "./app-source.ts"

await loadApp()

const storeUrl = new URL("../../src/web/public/store.js", import.meta.url).href
const store = (await import(storeUrl)) as Record<string, any>
const drawerUrl = new URL("../../src/web/public/job-detail.js", import.meta.url).href
const drawer = (await import(drawerUrl)) as Record<string, any>

const workersJs = moduleText("workers.js")
const webUtilsJs = moduleText("web-utils.js")

const JOB_ID = "20261209T030231Z-8f2cc9"
const FOCUS_ID = "foc-login-3c9"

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

interface WorkersSandbox {
  workerItemEl: (job: unknown) => FakeElement
  workerRootEl: (group: unknown, open: boolean) => FakeElement
  opened: string[]
}

function workersSandbox(): WorkersSandbox {
  const source = [
    lineSource(workersJs, "let openFocus"),
    functionSource(webUtilsJs, "el"),
    functionSource(webUtilsJs, "oneLine"),
    functionSource(workersJs, "shortJobId"),
    functionSource(workersJs, "shortTask"),
    lineSource(workersJs, "const WORKER_OUTPUT_CHARS"),
    functionSource(workersJs, "clipLine"),
    functionSource(workersJs, "metaText"),
    functionSource(workersJs, "liveJob"),
    functionSource(workersJs, "focusIdOf"),
    functionSource(workersJs, "jobStateText"),
    functionSource(workersJs, "dotEl"),
    functionSource(workersJs, "workerHeadEl"),
    functionSource(workersJs, "workerMetaEl"),
    functionSource(workersJs, "workerItemEl"),
    functionSource(workersJs, "workerRootEl"),
    functionSource(workersJs, "focusStateLabel"),
    functionSource(workersJs, "usageEl"),
    functionSource(workersJs, "wireWorkers"),
    "return { workerItemEl, workerRootEl, wireWorkers }",
  ].join("\n\n")
  const build = new Function(
    "document",
    "state",
    "jobElapsed",
    "WORKER_TASK_CHARS",
    "DASH",
    "tokenText",
    "iconMarkup",
    source,
  ) as (
    document: unknown,
    state: unknown,
    jobElapsed: (job: unknown) => string,
    taskChars: number,
    dash: string,
    tokens: (value: unknown) => string,
    icon: (name: string) => string,
  ) => {
    workerItemEl: (job: unknown) => FakeElement
    workerRootEl: (group: unknown, open: boolean) => FakeElement
    wireWorkers: (deps: { openFocus: (id: string) => void }) => void
  }
  const fakeDocument = { createElement: (tag: string) => fakeElement(tag, tag) }
  const focus = [{ id: FOCUS_ID, title: "修好登录", text: "修好登录，输入框和按钮都换掉", state: "doing" }]
  const built = build(fakeDocument, { focus }, () => "12s", 40, "—", (value: unknown) => (typeof value === "number" ? String(value) : "—"), () => "<span class=\"icon\"></span>")
  const opened: string[] = []
  built.wireWorkers({ openFocus: (id: string) => opened.push(id) })
  return { workerItemEl: built.workerItemEl, workerRootEl: built.workerRootEl, opened }
}

function closestOf(node: FakeElement): (selector: string) => FakeElement | null {
  return node.closest as (selector: string) => FakeElement | null
}

function rowWithAttribute(row: FakeElement): FakeElement {
  const base = closestOf(row)
  const read = row.getAttribute.bind(row)
  row.closest = (selector: string) => (selector === "[data-job-id]" ? row : base(selector))
  row.getAttribute = (name: string) => (name === "data-job-id" ? row.dataset.jobId ?? null : read(name))
  return row
}

function insideRow(node: FakeElement, row: FakeElement): FakeElement {
  const base = closestOf(node)
  node.closest = (selector: string) => (selector === "[data-job-id]" ? row : base(selector))
  return node
}

function jobClickHandlers(): Array<(event: unknown) => void> {
  const found = documentHandlersOf("click").filter((handler) => String(handler).includes('"[data-job-id]"'))
  assert.equal(found.length, 1, "app.js owns exactly one document click delegation reading data-job-id")
  return found as Array<(event: unknown) => void>
}

function fire(target: FakeElement): number {
  let prevented = 0
  for (const handler of jobClickHandlers()) {
    handler({
      target,
      preventDefault: () => {
        prevented += 1
      },
    })
  }
  return prevented
}

function workersOf(row: FakeElement, className: string): FakeElement {
  const found = row.querySelector(`.${className}`) as FakeElement | null
  assert.ok(found !== null, `the worker card is missing .${className}`)
  return found
}

function prepare(): void {
  drawer.closeJobDetail()
  resetTimers()
  resetRequests()
  respondWith(() => reply({ job: { id: JOB_ID, state: "running" }, log: "", lines: 0 }))
}

async function settled(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve))
}

test("a worker row carries the job id the drawer delegation reads", () => {
  const sandbox = workersSandbox()
  for (const job of [
    { id: JOB_ID, focusId: FOCUS_ID, task: "修登录", state: "running" },
    { id: JOB_ID, task: "修登录", state: "running" },
  ]) {
    const row = sandbox.workerItemEl(job)
    assert.equal(row.dataset.id, JOB_ID, "the row keeps the id the stop delegation reads")
    assert.equal(row.dataset.jobId, JOB_ID, "the row also carries the attribute the drawer delegation reads")
  }
})

test("clicking a worker row opens the job drawer for that job", () => {
  prepare()
  const row = rowWithAttribute(workersSandbox().workerItemEl({ id: JOB_ID, task: "修登录", state: "running" }))
  const prevented = fire(row)
  assert.equal(prevented, 1, "the delegation claims the row click")
  assert.equal(drawer.isJobDetailOpen(), true, "the row opens the job drawer")
  assert.ok(
    requests.some((call) => String(call.path).includes(`/api/v1/jobs/${JOB_ID}`)),
    "the drawer reads the job the row stands for",
  )
})

test("the stop button stops the worker without opening the drawer", async () => {
  prepare()
  const row = rowWithAttribute(workersSandbox().workerItemEl({ id: JOB_ID, task: "修登录", state: "running" }))
  const stop = insideRow(workersOf(row, "worker-stop"), row)
  assert.equal(closestOf(stop)("[data-job-id]"), row, "the stop button sits inside the row the drawer delegation would claim")
  const prevented = fire(stop)
  assert.equal(prevented, 0, "a stop click is not claimed as a drawer link")
  assert.equal(drawer.isJobDetailOpen(), false, "stopping a worker leaves the drawer shut")
  assert.equal(requests.length, 0, "the drawer read never went out")
  const list = store.els.workerList as FakeElement
  const handlers = (list.handlers.get("click") ?? []) as Array<(event: unknown) => void>
  assert.ok(handlers.length > 0, "the worker list still delegates its clicks")
  for (const handler of handlers) handler({ target: stop })
  await settled()
  assert.ok(
    requests.some((call) => String(call.path).includes(`/jobs/${JOB_ID}/stop`) && call.init.method === "POST"),
    "the same click still posts the stop",
  )
})

test("the focus agent card opens the focus page instead of the job drawer", () => {
  prepare()
  const sandbox = workersSandbox()
  const group = {
    entry: { id: FOCUS_ID, title: "修好登录", state: "doing", stage: "", stageSummary: "", actor: null },
    jobs: [],
    orphan: false,
  }
  const root = sandbox.workerRootEl(group, true)
  assert.equal(root.tagName, "DIV")
  assert.equal(root.querySelector(".worker-root-toggle")?.getAttribute("aria-expanded"), "true")
  assert.equal(root.querySelector(".worker-root-main")?.tagName, "BUTTON")
  let stopped = 0
  for (const handler of (root.handlers.get("click") ?? []) as Array<(event: unknown) => void>) {
    handler({
      stopPropagation: () => {
        stopped += 1
      },
    })
  }
  assert.equal(stopped, 1, "the card stops its click before the document delegation sees it")
  assert.deepEqual(sandbox.opened, [FOCUS_ID], "the card jumps to the focus page instead")
  assert.equal(drawer.isJobDetailOpen(), false)
})

test("a job row inside a focus item still opens the drawer with its focus return", () => {
  prepare()
  const focusRow = fakeElement("focus-item", "li")
  focusRow.className = "focus-item"
  focusRow.dataset.id = FOCUS_ID
  const jobRow = rowWithAttribute(fakeElement("focus-job-row", "li"))
  jobRow.className = "focus-job-row"
  jobRow.dataset.jobId = JOB_ID
  focusRow.append(jobRow)
  assert.equal(closestOf(jobRow)("li.focus-item"), focusRow, "the job row walks up to its focus item")
  const prevented = fire(jobRow)
  assert.equal(prevented, 1)
  assert.equal(drawer.isJobDetailOpen(), true, "the focus job row still opens the drawer")
  const badge = element("job-detail-focus")
  assert.ok(badge !== undefined, "index.html keeps the focus pill")
  assert.equal(badge.hidden, false, "the drawer remembers the focus it came from")
  assert.equal(badge.dataset.id, FOCUS_ID)
  assert.ok(
    requests.some((call) => String(call.path).includes(`/api/v1/jobs/${JOB_ID}`)),
    "the focus row opens the job it names",
  )
})
