import assert from "node:assert/strict"
import { test } from "node:test"
import { moduleText } from "./app-source.ts"

const workersJs = moduleText("workers.js")
const webUtilsJs = moduleText("web-utils.js")
const html = moduleText("index.html")
const workCss = moduleText("work.css")
const stylesCss = moduleText("styles.css")

const RAIL_ID = "worker-rail-out"

class FakeEl {
  readonly tagName: string
  className = ""
  title = ""
  hidden = false
  owner: FakeEl | null = null
  private text = ""
  readonly children: FakeEl[] = []

  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
  }

  get textContent(): string {
    return this.text
  }

  set textContent(value: string) {
    this.text = String(value)
    this.children.length = 0
  }

  get parentElement(): FakeEl | null {
    return this.owner
  }

  append(...nodes: FakeEl[]): void {
    for (const node of nodes) node.owner = this
    this.children.push(...nodes)
  }

  appendChild(node: FakeEl): FakeEl {
    this.append(node)
    return node
  }
}

function functionBody(source: string, signature: string): string {
  const at = source.indexOf(signature)
  assert.ok(at >= 0, `the module is missing ${signature}`)
  const open = source.indexOf("{", at)
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1
    if (source[index] === "}") depth -= 1
    if (depth === 0) {
      const text = source.slice(at, index + 1)
      return text.startsWith("export ") ? text.slice("export ".length) : text
    }
  }
  assert.fail(`${signature} never closes`)
}

function lineSource(source: string, head: string): string {
  const match = new RegExp(`^${head} = .*$`, "m").exec(source)
  assert.ok(match !== null, `the module is missing ${head}`)
  return match[0]
}

interface RailView {
  renderWorkers: (jobs: unknown) => void
  els: Record<string, FakeEl>
  state: Record<string, unknown>
}

function railView(): RailView {
  const source = [
    lineSource(workersJs, "let retryJobs"),
    lineSource(workersJs, "let workerRetryControl"),
    functionBody(webUtilsJs, "function oneLine"),
    functionBody(workersJs, "function lastOutputLine"),
    functionBody(workersJs, "function clipLine"),
    functionBody(workersJs, "function renderWorkerRail"),
    functionBody(workersJs, "function renderWorkers"),
    "return { renderWorkers }",
  ].join("\n\n")
  const build = new Function(
    "state",
    "els",
    "workerItemEl",
    "syncWorkerTicker",
    "retryButton",
    "WORKER_RAIL_OUT_CHARS",
    source,
  ) as (
    state: Record<string, unknown>,
    els: Record<string, FakeEl>,
    workerItemEl: () => unknown,
    syncWorkerTicker: () => void,
    retryButton: () => unknown,
    railChars: number,
  ) => { renderWorkers: (jobs: unknown) => void }
  const els = {
    workerList: new FakeEl("ul"),
    workerEmpty: new FakeEl("p"),
    workerError: new FakeEl("p"),
    workerRailOut: new FakeEl("p"),
  }
  const state: Record<string, unknown> = { jobsError: false, workerJobs: [] }
  const built = build(state, els, () => new FakeEl("li"), () => {}, () => new FakeEl("button"), 28)
  return { renderWorkers: built.renderWorkers, els, state }
}

function job(id: string, startedAt: string, output: string): Record<string, unknown> {
  return { id, state: "running", task: id, startedAt, output, elapsedMs: 1000 }
}

const LONG_LINE = "x".repeat(40)

test("a running worker paints its newest output line into the rail, truncated with the full line in the title", () => {
  const view = railView()
  view.renderWorkers([job("a", "2026-12-09T00:00:00.000Z", "boot\n   \n" + LONG_LINE + "  \n")])
  const out = view.els.workerRailOut
  assert.equal(out.hidden, false, "a running worker with output leaves the rail summary visible")
  assert.equal(out.textContent, LONG_LINE.slice(0, 27) + "…", "the rail clips the line to its own budget")
  assert.equal(String(out.textContent).length, 28, "the rail budget is 28 characters, not the 60 the panel row uses")
  assert.equal(out.title, LONG_LINE, "the title keeps the whole line, so a hover still reads it")
})

test("the rail reads the newest running worker, not the first one the API listed", () => {
  const view = railView()
  const older = job("old", "2026-12-09T00:10:00.000Z", "older line")
  const newer = job("new", "2026-12-09T00:20:00.000Z", "newer line")
  view.renderWorkers([older, newer])
  assert.equal(view.els.workerRailOut.textContent, "newer line", "the reply order is not a time order, so the rail sorts by startedAt")
  view.renderWorkers([newer, older])
  assert.equal(view.els.workerRailOut.textContent, "newer line", "the same line wins whichever order the reply arrives in")
})

test("no running worker hides the rail summary and clears its text", () => {
  const view = railView()
  view.renderWorkers([job("a", "2026-12-09T00:00:00.000Z", "still running")])
  assert.equal(view.els.workerRailOut.hidden, false, "the line is painted before the workers stop")
  view.renderWorkers([])
  assert.equal(view.els.workerRailOut.hidden, true, "an idle rail carries no summary line")
  assert.equal(view.els.workerRailOut.textContent, "", "the old line is cleared, not left behind the hidden flag")
})

test("a running worker with no output yet leaves the rail summary hidden", () => {
  const view = railView()
  view.renderWorkers([job("a", "2026-12-09T00:00:00.000Z", "")])
  assert.equal(view.els.workerRailOut.hidden, true, "a worker that has logged nothing has nothing to summarize")
  assert.equal(view.els.workerRailOut.textContent, "")
  view.renderWorkers([job("a", "2026-12-09T00:00:00.000Z", "\n\n   \n")])
  assert.equal(view.els.workerRailOut.hidden, true, "blank lines are not an output line")
})

function rowOf(source: string, name: string): string {
  const marker = `data-work-open="${name}"`
  const at = source.indexOf(marker)
  assert.notEqual(at, -1, `the ${name} row is missing`)
  const start = source.lastIndexOf("<button", at)
  const end = source.indexOf("</button>", at)
  assert.ok(start >= 0 && end > at, `the ${name} row never closes`)
  return source.slice(start, end)
}

test("the rail summary is the button's sibling, so no rail row grows a second line", () => {
  const railAt = html.indexOf(`id="${RAIL_ID}"`)
  assert.ok(railAt > 0, "index.html lost the rail summary")
  const row = rowOf(html, "worker")
  assert.equal(row.includes(RAIL_ID), false, "a summary inside the row would change the row every rail test slices")
  const close = html.indexOf("</button>", html.indexOf('data-work-open="worker"'))
  const sectionStart = html.lastIndexOf("<section", html.indexOf('data-work-open="worker"'))
  const sectionEnd = html.indexOf("</section>", close)
  assert.ok(close < railAt && railAt < sectionEnd, "the summary follows the row it belongs to and stops at the section")
  assert.equal(html.slice(close + "</button>".length, html.lastIndexOf("<p", railAt)).trim(), "", "nothing sits between the row and its summary")
  assert.equal(html.slice(close, railAt).includes("<button"), false, "the summary is not wrapped in a second button")
  assert.equal(html.slice(railAt, sectionEnd).includes("<button"), false, "the summary carries no button of its own")
  assert.ok(sectionStart > 0 && sectionStart < close, "the summary keeps the worker section as its block")
  const tag = new RegExp(`<p class="([^"]*)" id="${RAIL_ID}"`).exec(html)
  assert.ok(tag !== null, "the summary is a paragraph of its own")
  const names = String(tag[1]).split(/\s+/)
  assert.equal(names.includes("side-hint"), true, "the summary carries its own class")
  assert.equal(names.some((name: string) => name.startsWith("side-title")), false, "the summary must not spend one of the side-title variant slots")
  assert.equal(new RegExp(`<p class="[^"]*" id="${RAIL_ID}" hidden>`).test(html), true, "the summary starts hidden, since no worker has reported yet")
})

test("the rail summary rule lives with the work sheet and reads only tokens", () => {
  const at = workCss.indexOf(".side-hint {")
  assert.ok(at >= 0, "work.css lost the rail summary rule")
  const end = workCss.indexOf("}", at)
  const block = workCss.slice(at, end)
  assert.equal(stylesCss.includes(".side-hint"), false, "the rail sheet is out of budget, so the rule stays in work.css")
  assert.equal(workCss.split(".side-hint {").length - 1, 1, "the rule is defined once")
  assert.match(block, /font-size: var\(--text-micro\)/, "the summary uses the micro type token")
  assert.match(block, /color: var\(--fg-faint\)/, "the summary is the faint line under the row")
  assert.match(block, /text-overflow: ellipsis/, "a line longer than the rail is clipped, not wrapped")
  assert.equal(block.includes("opacity"), false, "the faint tone is a color token, not a fade")
})

test("the other five rail blocks keep the row shape their tests slice", () => {
  const modules = [
    ["focus", "focus-count"],
    ["changes", "proposal-count"],
    ["memory", "memory-btn-count"],
    ["observe", null],
    ["settings", null],
  ] as const
  for (const [name, count] of modules) {
    const row = rowOf(html, name)
    assert.ok(row.includes('class="side-name"'), `${name} still opens with its name span`)
    assert.equal(row.includes("side-hint"), false, `${name} did not grow a summary line`)
    if (count !== null) assert.ok(row.includes(`id="${count}"`), `${name} kept its counter`)
  }
  assert.equal((html.match(/id="worker-rail-out"/g) ?? []).length, 1, "the rail carries exactly one summary line")
})
