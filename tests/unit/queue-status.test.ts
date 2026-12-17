import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { appSources } from "./app-source.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const appJs = appSources()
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
const countsSource = sliceFrom("function applyCounts(view) {", "function syncTitle")
const headSource = sliceFrom("function updateHead", "function updateEmpty")

const countTextLine = (/const countText = [^\n]+/.exec(appJs) ?? [""])[0]
assert.ok(countTextLine.startsWith("const countText"), "app.js needs the shared counter guard that updateHead calls")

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
  focusStatus: Node
  last: Node
  resume: Toggle
  devModeToggle: Switch
  devModeValue: TextNode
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
  focusRunning: number | null
  focusQueued: number | null
  workerRunning: number | null
  workerTotal: number | null
  resumePoint: unknown
  memoryCount: number | null
  windowChars: number | null
  windowStart: number | null
  selfEdit: { busy?: boolean; jobId?: string | null; branch?: string | null; proposalId?: string | null } | null
  proposalOpen: number | null
  scheduler: unknown
  devMode: boolean
  loaded: boolean
}

function headHarness(options: { devMode?: boolean } = {}) {
  const els: HeadEls = {
    name: { textContent: "" },
    events: { textContent: "" },
    workers: { textContent: "", title: "" },
    focusStatus: { textContent: "", title: "" },
    last: { textContent: "", title: "" },
    resume: { hidden: true, title: "" },
    devModeToggle: switchNode(),
    devModeValue: { textContent: "" },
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
    focusRunning: null,
    focusQueued: null,
    workerRunning: null,
    workerTotal: null,
    resumePoint: null,
    memoryCount: null,
    windowChars: null,
    windowStart: null,
    selfEdit: null,
    proposalOpen: null,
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
    `${numberOfSource}\n${queueSource}\n${countsSource}\n${countTextLine}\n${headSource}\nreturn { applyQueueMeta, applyCounts, updateHead }`,
  ) as (
    els: HeadEls,
    state: HeadState,
    document: { title: string },
    resumeKind: () => string,
    timeAgo: (when: string) => string,
    absoluteTime: (when: string) => string,
  ) => { applyQueueMeta: (data: unknown) => void; applyCounts: (view: unknown) => void; updateHead: () => void }

  const api = factory(els, state, fakeDocument, () => "", (when) => when, (when) => when)
  return { els, state, applyQueueMeta: api.applyQueueMeta, applyCounts: api.applyCounts, updateHead: api.updateHead }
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
  }
}

function countsView(patch: Record<string, unknown> = {}) {
  return {
    focus: null,
    workers: null,
    memories: null,
    unread: null,
    focusRunning: null,
    focusQueued: null,
    workerRunning: null,
    workerTotal: null,
    ...patch,
  }
}

test("the header ships both queue items hidden and both counters start unknown", () => {
  assert.match(statusItem("status-selfedit-item"), /hidden/, "the self_edit item must start hidden")
  assert.match(statusItem("status-proposals-item"), /hidden/, "the proposal item must start hidden")
  assert.match(statusItem("status-focus"), /id="status-focus"/, "the focus counter is in the header")
  assert.equal(statusItem("status-workers").includes('title="'), false, "the workers icon has no native hover tooltip")
  assert.equal(statusItem("status-focus").includes('title="'), false, "the focus icon has no native hover tooltip")
  assert.match(html, /id="dev-mode-toggle"/, "the header must ship the dev switch")
  assert.match(html, /id="dev-mode-value">关</, "the dev switch starts off")
  assert.doesNotMatch(html, /max-workers|maxWorkers/, "the removed worker ceiling leaves no header trace")

  const head = headHarness()
  head.updateHead()
  assert.equal(head.els.selfEditItem.hidden, true, "no /api/agent payload yet means no lock to show")
  assert.equal(head.els.proposalsItem.hidden, true, "no /api/agent payload yet means no proposal count to show")
  assert.equal(head.els.workers.textContent, "0", "without counts the legacy running count keeps its shape")
  assert.equal(head.els.focusStatus.textContent, "—", "an unknown focus count is a dash, never a zero")
})

test("an idle queue hides both items and shows zero running workers and focuses", () => {
  const head = headHarness({ devMode: true })
  head.applyQueueMeta(busyPayload(BUSY_BRANCH))
  head.updateHead()
  assert.equal(head.els.selfEditItem.hidden, false)

  head.applyQueueMeta({ selfEdit: { busy: false, jobId: null, branch: null, proposalId: null }, proposals: { open: 0 } })
  head.applyCounts(countsView({ workers: 0, focusRunning: 0, focusQueued: 2, workerRunning: 0, workerTotal: 3 }))
  assert.equal(head.els.selfEditItem.hidden, true, "a released lock must hide the item again")
  assert.equal(head.els.proposalsItem.hidden, true, "zero open proposals stay off the bar")
  assert.equal(head.els.workers.textContent, "0", "workers show only the running count, never the queued total")
  assert.equal(head.els.workers.title, "")
  assert.equal(head.els.focusStatus.textContent, "0")
  assert.equal(head.els.focusStatus.title, "")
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

test("workers and focus render only their running counts and carry no hover titles", () => {
  const head = headHarness()
  head.applyCounts(countsView({ workers: 5, focusRunning: 3, focusQueued: 1, workerRunning: 3, workerTotal: 5 }))
  assert.equal(head.els.workers.textContent, "3", "worker running count ignores the queued total")
  assert.equal(head.els.workers.title, "")
  assert.equal(head.els.focusStatus.textContent, "3")
  assert.equal(head.els.focusStatus.title, "")

  head.applyCounts(countsView({ workers: 5, focusRunning: 1, focusQueued: 0, workerRunning: 1, workerTotal: 5 }))
  assert.equal(head.els.workers.textContent, "1", "the running worker count follows the counts refresh")
  assert.equal(head.els.focusStatus.textContent, "1")
  assert.equal(head.els.focusStatus.title, "")

  head.applyCounts(countsView({ workers: 5, focusRunning: 1, focusQueued: 0, workerRunning: null, workerTotal: null }))
  assert.equal(head.els.workers.textContent, "5", "the legacy count is only the fallback when workerRunning is unknown")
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
  head.applyCounts(countsView())
  head.updateHead()
  assert.equal(head.els.selfEditItem.hidden, false, "junk must not erase the last known lock")
  assert.equal(head.els.focusStatus.textContent, "—", "unknown counts stay dashes")
})

test("the dev switch starts off and hides the self_edit item and the proposal count", () => {
  const head = headHarness()
  head.applyQueueMeta(busyPayload(BUSY_BRANCH))
  head.applyQueueMeta({ proposals: { open: 2 } })
  head.updateHead()
  assert.equal(head.els.devModeValue.textContent, "关")
  assert.equal(head.els.devModeToggle.className.includes("is-on"), false)
  assert.equal(head.els.selfEditItem.hidden, true, "dev mode off must hide the lock chip")
  assert.equal(head.els.proposalsItem.hidden, true, "dev mode off must hide the proposal count")
})

test("the dev switch renders on and reveals the proposal count", () => {
  const head = headHarness({ devMode: true })
  head.applyQueueMeta(busyPayload(BUSY_BRANCH))
  head.applyQueueMeta({ proposals: { open: 2 } })
  head.updateHead()
  assert.equal(head.els.devModeValue.textContent, "开")
  assert.equal(head.els.devModeToggle.className.includes("is-on"), true)
  assert.equal(head.els.selfEditItem.hidden, false)
  assert.equal(head.els.proposalsItem.hidden, false)
})

test("the console cuts a long status value with an ellipsis instead of wrapping it", () => {
  assert.match(css, /\.status-value\.is-cut\s*\{[^}]*text-overflow:\s*ellipsis/, "the cut value needs an ellipsis")
})
