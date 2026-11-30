import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const appJs = readFileSync(path.join(repoRoot, "src/web/public/app.js"), "utf8")
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")
const css = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")

function sliceFrom(marker: string, until: string): string {
  const start = appJs.indexOf(marker)
  assert.ok(start >= 0, `app.js is missing ${marker}`)
  const end = appJs.indexOf(until, start)
  assert.ok(end > start, `app.js is missing ${until} after ${marker}`)
  return appJs.slice(start, end)
}

const numberOfSource = sliceFrom("function numberOf(value) {", "const pad2")
const queueSource = sliceFrom("function applyQueueMeta(data) {", "function applyContextMeta")
const headSource = sliceFrom("function updateHead", "function updateEmpty")

const countTextLine = (/const countText = [^\n]+/.exec(appJs) ?? [""])[0]
assert.ok(countTextLine.startsWith("const countText"), "app.js needs the shared counter guard that updateHead calls")

const statusesSource = /const PROPOSAL_STATUSES = \[[^\]]*\]/.exec(appJs)
assert.ok(statusesSource, "app.js is missing the PROPOSAL_STATUSES constant")

const statuses = new Function(`${statusesSource[0]}\nreturn PROPOSAL_STATUSES`)() as string[]

type TextNode = { textContent: string }

type Node = TextNode & { title: string }

type Toggle = { hidden: boolean; title: string }

type Switch = { className: string; title: string; classList: { toggle: (name: string, force: boolean) => void } }

function switchNode(): Switch {
  const names = new Set(["side-row", "side-dev"])
  return {
    title: "",
    classList: {
      toggle(name: string, force: boolean) {
        if (force) names.add(name)
        else names.delete(name)
      },
    },
    get className() {
      return [...names].join(" ")
    },
    set className(value: string) {
      names.clear()
      for (const name of value.split(/\s+/)) if (name !== "") names.add(name)
    },
  }
}

type HeadEls = {
  name: TextNode
  events: TextNode
  workers: Node
  last: Node
  resume: Toggle
  devModeToggle: Switch
  devModeValue: TextNode
  proposalBlock: { hidden: boolean }
  memoryItem: { hidden: boolean }
  memoryValue: TextNode
  memoryBtnCount: TextNode
  memoryBtn: { title: string }
  windowItem: Toggle
  windowValue: TextNode
  selfEditItem: Toggle
  selfEditValue: TextNode
  proposalsItem: Toggle
  proposalsValue: TextNode
  schedulerItem: Toggle
  schedulerValue: TextNode
}

type HeadState = {
  name: string
  eventCount: number
  lastActivity: string
  workerCount: number
  workersLoaded: boolean
  resumePoint: unknown
  memoryCount: number | null
  windowChars: number | null
  windowStart: number | null
  selfEdit: { busy?: boolean; jobId?: string | null; branch?: string | null; proposalId?: string | null } | null
  proposalOpen: number | null
  workersMax: number | null
  scheduler: unknown
  devMode: boolean
  loaded: boolean
}

function headHarness(options: { devMode?: boolean } = {}) {
  const els: HeadEls = {
    name: { textContent: "" },
    events: { textContent: "" },
    workers: { textContent: "", title: "" },
    last: { textContent: "", title: "" },
    resume: { hidden: true, title: "" },
    devModeToggle: switchNode(),
    devModeValue: { textContent: "" },
    proposalBlock: { hidden: true },
    memoryItem: { hidden: true },
    memoryValue: { textContent: "" },
    memoryBtnCount: { textContent: "" },
    memoryBtn: { title: "" },
    windowItem: { hidden: true, title: "" },
    windowValue: { textContent: "" },
    selfEditItem: { hidden: true, title: "" },
    selfEditValue: { textContent: "" },
    proposalsItem: { hidden: true, title: "" },
    proposalsValue: { textContent: "" },
    schedulerItem: { hidden: true, title: "" },
    schedulerValue: { textContent: "" },
  }
  const state: HeadState = {
    name: "",
    eventCount: 7,
    lastActivity: "",
    workerCount: 0,
    workersLoaded: true,
    resumePoint: null,
    memoryCount: null,
    windowChars: null,
    windowStart: null,
    selfEdit: null,
    proposalOpen: null,
    workersMax: null,
    scheduler: null,
    devMode: options.devMode === true,
    loaded: true,
  }
  const fakeDocument = { title: "" }

  const factory = new Function(
    "els",
    "state",
    "document",
    "resumeKind",
    "timeAgo",
    "absoluteTime",
    `${numberOfSource}\n${queueSource}\n${countTextLine}\n${headSource}\nreturn { applyQueueMeta, updateHead }`,
  ) as (
    els: HeadEls,
    state: HeadState,
    document: { title: string },
    resumeKind: () => string,
    timeAgo: (when: string) => string,
    absoluteTime: (when: string) => string,
  ) => { applyQueueMeta: (data: unknown) => void; updateHead: () => void }

  const api = factory(els, state, fakeDocument, () => "", (when) => when, (when) => when)
  return { els, state, applyQueueMeta: api.applyQueueMeta, updateHead: api.updateHead }
}

function statusItem(id: string): string {
  const anchor = html.indexOf(`id="${id}"`)
  assert.ok(anchor > 0, `index.html is missing #${id}`)
  const open = html.lastIndexOf("<span", anchor)
  assert.ok(open >= 0, `index.html has no opening span for #${id}`)
  let depth = 0
  let cursor = open
  while (cursor < html.length) {
    const nextOpen = html.indexOf("<span", cursor)
    const nextClose = html.indexOf("</span>", cursor)
    assert.ok(nextClose > 0, `index.html has no closing tag for #${id}`)
    if (nextOpen >= 0 && nextOpen < nextClose) {
      depth += 1
      cursor = nextOpen + 5
      continue
    }
    depth -= 1
    cursor = nextClose + 7
    if (depth === 0) return html.slice(open, cursor)
  }
  assert.fail(`index.html has no closing tag for #${id}`)
}

function keyOf(id: string): string {
  const found = /class="status-key">([^<]*)</.exec(statusItem(id))
  assert.ok(found, `index.html has no .status-key inside #${id}`)
  return found[1]
}

const BUSY_BRANCH = "self/20261124-023756"

function busyPayload(branch: string) {
  return {
    selfEdit: { busy: true, jobId: "20261124T023756Z-abc123", branch, proposalId: "queue-status" },
    proposals: { open: 0 },
    jobs: { running: 0, max: 3 },
  }
}

test("the header ships both queue items hidden, and workers stays a bare count without a ceiling", () => {
  assert.match(statusItem("status-selfedit-item"), /hidden/, "the self_edit item must start hidden")
  assert.match(statusItem("status-proposals-item"), /hidden/, "the proposal item must start hidden")
  assert.match(html, /id="dev-mode-toggle"/, "the header must ship the dev switch")
  assert.match(html, /id="dev-mode-value">关</, "the dev switch starts off")
  assert.match(html, /id="proposal-block"[^>]*hidden/, "the proposal block starts hidden")

  const head = headHarness()
  head.updateHead()
  assert.equal(head.els.selfEditItem.hidden, true, "no /api/agent payload yet means no lock to show")
  assert.equal(head.els.proposalsItem.hidden, true, "no /api/agent payload yet means no proposal count to show")
  assert.equal(head.els.workers.textContent, "0", "without jobs.max the counter keeps its old shape")
})

test("an idle queue hides both items even after an earlier busy payload", () => {
  const head = headHarness({ devMode: true })
  head.applyQueueMeta(busyPayload(BUSY_BRANCH))
  head.updateHead()
  assert.equal(head.els.selfEditItem.hidden, false)

  head.applyQueueMeta({ selfEdit: { busy: false, jobId: null, branch: null, proposalId: null }, proposals: { open: 0 }, jobs: { running: 0, max: 3 } })
  head.updateHead()
  assert.equal(head.els.selfEditItem.hidden, true, "a released lock must hide the item again")
  assert.equal(head.els.proposalsItem.hidden, true, "zero open proposals stay off the bar")
  assert.equal(head.els.workers.textContent, "0/3", "the ceiling still renders on an idle queue")
})

test("a busy self_edit shows the locked branch", () => {
  const head = headHarness({ devMode: true })
  head.applyQueueMeta(busyPayload(BUSY_BRANCH))
  head.updateHead()
  assert.equal(head.els.selfEditItem.hidden, false)
  assert.equal(head.els.selfEditValue.textContent, `🔒 ${BUSY_BRANCH}`)
  assert.equal(head.els.selfEditItem.title.includes("20261124T023756Z-abc123"), true, "the tooltip names the job")
  assert.equal(head.els.selfEditItem.title.includes("queue-status"), true, "the tooltip names the proposal")
})

test("a branch longer than twenty characters is cut down to its tail", () => {
  const branch = "self/20261124-023756-rebased-onto-main"
  assert.ok(branch.length > 20)
  const head = headHarness({ devMode: true })
  head.applyQueueMeta(busyPayload(branch))
  head.updateHead()
  assert.equal(head.els.selfEditValue.textContent, `🔒 …${branch.slice(-16)}`)
  assert.equal(head.els.selfEditValue.textContent.endsWith(branch.slice(-16)), true)
  assert.ok(head.els.selfEditValue.textContent.length < 22, "the status bar must not grow with the branch name")
})

test("a busy self_edit with no branch still shows the lock", () => {
  const head = headHarness({ devMode: true })
  head.applyQueueMeta({ selfEdit: { busy: true, jobId: "20261124T023756Z-abc123", branch: null, proposalId: null } })
  head.updateHead()
  assert.equal(head.els.selfEditItem.hidden, false)
  assert.equal(head.els.selfEditValue.textContent, "🔒 self_edit")
})

test("workers render as a running over ceiling ratio", () => {
  const head = headHarness()
  head.applyQueueMeta({ jobs: { running: 3, max: 3 } })
  head.state.workerCount = 3
  head.updateHead()
  assert.equal(head.els.workers.textContent, "3/3")
  assert.match(head.els.workers.title, /3 \/ 3/)

  head.state.workerCount = 1
  head.updateHead()
  assert.equal(head.els.workers.textContent, "1/3", "the live count still comes from /api/jobs")
})

test("open proposals render as a count with its unit", () => {
  const head = headHarness({ devMode: true })
  head.applyQueueMeta({ proposals: { open: 2 } })
  head.updateHead()
  assert.equal(head.els.proposalsItem.hidden, false)
  assert.equal(head.els.proposalsValue.textContent, "2")
  assert.equal(`${keyOf("status-proposals-item")} ${head.els.proposalsValue.textContent}`, "待处理 2")
})

test("a malformed payload never throws and never clears a healthy lock", () => {
  const head = headHarness({ devMode: true })
  head.applyQueueMeta(busyPayload(BUSY_BRANCH))
  for (const payload of [undefined, null, 0, "", {}, { selfEdit: "yes" }, { proposals: [] }, { jobs: { max: "3" } }]) {
    assert.doesNotThrow(() => head.applyQueueMeta(payload), `payload ${JSON.stringify(payload)} must not throw`)
  }
  head.updateHead()
  assert.equal(head.els.selfEditItem.hidden, false, "junk must not erase the last known lock")
  assert.equal(head.state.workersMax, 3)
})

test("the dev switch starts off and hides the self_edit item, the proposal count and the proposal block", () => {
  const head = headHarness()
  head.applyQueueMeta(busyPayload(BUSY_BRANCH))
  head.applyQueueMeta({ proposals: { open: 2 } })
  head.updateHead()
  assert.equal(head.els.devModeValue.textContent, "关")
  assert.equal(head.els.devModeToggle.className.includes("is-on"), false)
  assert.equal(head.els.selfEditItem.hidden, true, "dev mode off must hide the lock chip")
  assert.equal(head.els.proposalsItem.hidden, true, "dev mode off must hide the proposal count")
  assert.equal(head.els.proposalBlock.hidden, true, "dev mode off must hide the drawer entry")
})

test("the dev switch renders on and reveals the proposal surface", () => {
  const head = headHarness({ devMode: true })
  head.applyQueueMeta(busyPayload(BUSY_BRANCH))
  head.applyQueueMeta({ proposals: { open: 2 } })
  head.updateHead()
  assert.equal(head.els.devModeValue.textContent, "开")
  assert.equal(head.els.devModeToggle.className.includes("is-on"), true)
  assert.equal(head.els.selfEditItem.hidden, false)
  assert.equal(head.els.proposalsItem.hidden, false)
  assert.equal(head.els.proposalBlock.hidden, false)
})

test("the console keeps a failed proposal status and its badge color", () => {
  assert.deepEqual(statuses, ["open", "failed", "applied", "discarded"])
  assert.match(css, /\.proposal-badge\[data-status="failed"\]/, "styles.css has no failed proposal badge")
  assert.match(css, /\.status-value\.is-cut\s*\{[^}]*text-overflow:\s*ellipsis/, "the cut value needs an ellipsis")
})
