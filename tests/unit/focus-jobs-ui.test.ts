import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { createChip } from "../../src/web/public/chip.js"
import { createDisclosure } from "../../src/web/public/disclosure.js"
import { paintMarkdownInline } from "../../src/web/public/markdown.js"
import { appSources } from "./app-source.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const appJs = appSources()
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")

function constSource(head: string): string {
  const match = new RegExp(`^${head} = .*$`, "m").exec(appJs)
  assert.ok(match !== null, `app.js is missing ${head}`)
  return match[0]
}

function functionSource(name: string): string {
  const start = appJs.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `app.js is missing function ${name}`)
  const open = appJs.indexOf("{", start)
  let depth = 0
  for (let index = open; index < appJs.length; index += 1) {
    const char = appJs[index]
    if (char === "{") depth += 1
    if (char === "}") depth -= 1
    if (depth === 0) return appJs.slice(start, index + 1)
  }
  assert.fail(`function ${name} never closes`)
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
  scrolled = false
  focused = false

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

  append(...nodes: FakeEl[]): void {
    this.children.push(...nodes)
  }

  appendChild(node: FakeEl): FakeEl {
    this.children.push(node)
    return node
  }

  replaceChildren(...nodes: FakeEl[]): void {
    this.children.length = 0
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
    for (const handler of this.listeners.get("click") ?? []) {
      handler({ stopPropagation() {}, preventDefault() {} })
    }
  }

  find(predicate: (node: FakeEl) => boolean): FakeEl | undefined {
    if (predicate(this)) return this
    for (const child of this.children) {
      const hit = child.find(predicate)
      if (hit !== undefined) return hit
    }
    return undefined
  }

  querySelector(selector: string): FakeEl | null {
    const match = /\[data-id="(.+)"\]$/.exec(selector)
    const wanted = match?.[1]
    const found = this.find((node) => (wanted === undefined ? false : node.dataset.id === wanted))
    return found ?? null
  }

  scrollIntoView(): void {
    this.scrolled = true
  }

  focus(): void {
    this.focused = true
  }
}

const fakeDocument = {
  createElement(tag: string) {
    return new FakeEl(tag)
  },
}

function focusCardSandbox(): { focusItemEl: (item: unknown) => FakeEl } {
  const source = [
    "const expandedFocusJobs = new Set()",
    "let focusWorkerNotes = () => null",
    constSource("const FOCUS_STATE_LABEL"),
    functionSource("el"),
    functionSource("oneLine"),
    functionSource("shortJobId"),
    functionSource("shortTask"),
    functionSource("focusJobsEl"),
    functionSource("toDate"),
    functionSource("dayKey"),
    functionSource("timeLabel"),
    functionSource("absoluteTime"),
    constSource("const pad2"),
    functionSource("focusStageEl"),
    functionSource("readStageNames"),
    functionSource("focusStageBarsEl"), functionSource("focusStageSegState"),
    functionSource("focusCardStageInfo"), functionSource("focusStageInfo"),
    functionSource("focusCardDecorate"),
    functionSource("focusCardBandEl"),
    functionSource("focusCardJumpEl"),
    functionSource("focusCardAckEl"),
    functionSource("focusCardActionsEl"),
    functionSource("focusCardText"),
    functionSource("focusCardChipEl"),
    functionSource("readPreviousFocusCards"),
    functionSource("readStages"),
    functionSource("isFocusFinished"),
    functionSource("focusItemEl"),
    functionSource("focusGoalEl"),
    functionSource("focusBlockedEl"),
    functionSource("focusNotesEl"),
    functionSource("focusCardNotes"),
    functionSource("focusCardEl"),
    "return { focusItemEl }",
  ].join("\n\n")
  const build = new Function("document", "FOCUS_NEXT", "FOCUS_FINISHED", "WORKER_TASK_CHARS", "createChip", "createDisclosure", "paintMarkdownInline", source) as (
    document: unknown,
    next: Record<string, string>,
    finished: Record<string, string>,
    chars: number,
    createChip: unknown,
    createDisclosure: unknown,
    paintMarkdownInline: unknown,
  ) => { focusItemEl: (item: unknown) => FakeEl }
  return build(fakeDocument, { open: "doing" }, { done: "已完成", dropped: "已放弃" }, 60, createChip, createDisclosure, paintMarkdownInline)
}

const JOB_ID = "20261124T100000Z-aaaaaa"

test("a focus card with a job says 1 个 job and expands into a clickable job row", () => {
  const card = focusCardSandbox().focusItemEl({
    id: "foc-linked",
    text: "把 job 挂上来",
    state: "open",
    jobs: [{ id: JOB_ID, state: "exited", task: "did the work" }],
  })
  const count = card.find((node) => node.className === "focus-jobs-count")
  assert.ok(count !== undefined, "the card needs the job count")
  assert.equal(count.textContent, "1 个 job")
  const list = card.find((node) => node.className === "focus-job-list")
  assert.ok(list !== undefined)
  assert.equal(list.hidden, true, "the job list starts folded")
  count.click()
  assert.equal(list.hidden, false, "clicking the count expands the job list")
  const row = card.find((node) => node.className === "focus-job-row")
  assert.ok(row !== undefined, "the list needs one row per job")
  assert.equal(row.dataset.jobId, JOB_ID)
  assert.deepEqual(
    row.children.map((child) => child.className),
    ["focus-job-id is-mono", "focus-job-state", "focus-job-task"],
  )
  assert.equal(row.children[0]?.className, "focus-job-id is-mono")
  assert.equal(row.children[0]?.tagName, "BUTTON", "the job id segment is a real button, reachable by keyboard")
  assert.equal(row.children[0]?.type, "button")
  assert.equal(row.children[1]?.textContent, "exited")
  assert.equal(row.children[2]?.textContent, "did the work")
})

test("a focus row is tabbable, and a title that repeats the first line draws only once", () => {
  const sandbox = focusCardSandbox()
  const dup = sandbox.focusItemEl({ id: "foc-dup-title", text: "同一句话\n第二行正文", title: "同一句话", state: "open", jobs: [] })
  assert.equal((dup as unknown as { tabIndex?: number }).tabIndex, 0, "the row joins the tab order the keyboard activation listens on")
  assert.equal(dup.find((node) => node.className === "focus-title")?.textContent, "同一句话", "the heading is painted once")
  const body = dup.find((node) => node.className === "focus-text")
  assert.ok(body !== undefined)
  assert.equal(body.textContent, "第二行正文", "the repeated line is not painted twice in the summary")
  const distinct = sandbox.focusItemEl({ id: "foc-distinct-title", text: "正文第一行\n第二行", title: "别的标题", state: "open", jobs: [] })
  const title = distinct.find((node) => node.className === "focus-title")
  assert.ok(title !== undefined, "a title that says something new still draws")
  assert.equal(title.textContent, "别的标题")
  assert.equal(distinct.find((node) => node.className === "focus-text")?.textContent, "正文第一行\n第二行")
})

test("a focus card without jobs renders no counter and no clickable rows", () => {
  const card = focusCardSandbox().focusItemEl({ id: "foc-alone", text: "还没有 job", state: "open", jobs: [] })
  assert.equal(card.find((node) => node.className.startsWith("focus-jobs-count")), undefined)
  assert.equal(card.find((node) => node.className === "focus-job-row"), undefined)
  assert.equal(card.find((node) => node.className === "focus-jobs"), undefined)
})

test("a focus card says why it did not move today, and says nothing when it can move", () => {
  const sandbox = focusCardSandbox()
  const idle = sandbox.focusItemEl({
    id: "foc-idle",
    text: "今天不动的那条",
    state: "open",
    jobs: [],
    whyNotDispatchable: "backed-off",
    backedOff: true,
    attempts: 3,
    dispatchedToday: 0,
  })
  const why = idle.find((node) => node.className === "focus-why")
  assert.ok(why !== undefined, "a focus that cannot move says why on the card")
  assert.equal(why.textContent, "连续失败退避中")
  assert.equal(idle.find((node) => node.className === "focus-blocked"), undefined, "the blocked line is not reused")

  const labels = {
    "agent-in-progress": "agent 自己在做",
    "in-flight": "worker 在跑",
    "attempts-exhausted": "今日额度用完",
    "no-slot": "worker 槽位满",
    "no-worker": "没有空闲 worker 能力",
  }
  for (const [reason, label] of Object.entries(labels)) {
    const card = sandbox.focusItemEl({ id: `foc-${reason}`, text: "条目", state: "open", jobs: [], whyNotDispatchable: reason })
    assert.equal(card.find((node) => node.className === "focus-why")?.textContent, label)
  }

  const free = sandbox.focusItemEl({ id: "foc-free", text: "能动的", state: "open", jobs: [], whyNotDispatchable: null })
  assert.equal(free.find((node) => node.className === "focus-why"), undefined, "a dispatchable focus stays quiet")
  const waiting = sandbox.focusItemEl({
    id: "foc-waiting",
    text: "等依赖的",
    state: "open",
    jobs: [],
    whyNotDispatchable: "not-ready",
  })
  assert.equal(waiting.find((node) => node.className === "focus-why"), undefined, "the blocked line already explains it")
})

interface DetailHost {
  byId: Map<string, FakeEl>
  opened: Array<{ page: string; title: string }>
  jumped: string[]
  page: () => string
  openDetail: (name: string, title: string, onExit: unknown) => boolean
  closeDetail: () => boolean
  detailPage: () => string
  openFocusRow: (id: string) => void
}

function detailHost(): DetailHost {
  const byId = new Map<string, FakeEl>()
  for (const id of [
    "job-detail-badge",
    "job-detail-task",
    "job-detail-focus",
    "job-detail-meta",
    "job-detail-lines",
    "job-detail-hint",
    "job-detail-log",
    "job-detail-tools",
    "job-detail-continue",
    "job-detail-continue-input",
    "job-detail-continue-note",
    "job-detail-continue-send",
    "work-name",
  ]) {
    byId.set(id, new FakeEl("div"))
  }
  const opened: Array<{ page: string; title: string }> = []
  const jumped: string[] = []
  let page = ""
  let exit: unknown = null
  const openDetail = (name: string, title: string, onExit: unknown): boolean => {
    page = name
    exit = onExit
    opened.push({ page: name, title })
    return true
  }
  const closeDetail = (): boolean => {
    if (page === "") return false
    page = ""
    if (typeof exit === "function") (exit as () => void)()
    exit = null
    return true
  }
  return {
    byId,
    opened,
    jumped,
    page: () => page,
    openDetail,
    closeDetail,
    detailPage: () => page,
    openFocusRow: (id: string) => {
      jumped.push(id)
    },
  }
}

function drawerSandbox(): {
  openJobDetail: (id: string, returnTo?: { kind: string; id: string }) => void
  backToFocus: () => void
  els: Record<string, any>
  calls: { opened: Array<{ page: string; title: string }>; page: () => string; jumped: string[] }
} {
  const host = detailHost()
  const document = {
    getElementById(id: string) {
      return host.byId.get(id) ?? null
    },
    createElement(tag: string) {
      return new FakeEl(tag)
    },
  }
  const source = [
    'let detailJobId = ""',
    "let detailTimer = 0",
    "let detailReturn = null",
    "let detailTail = \"\"",
    "let detailText = \"\"",
    "let detailLoadedChars = 0",
    "let detailOlder = false",
    "let detailEarlierButton = null",
    "let detailTaskOpen = false",
    "let detailTaskOverflow = false",
    "const TASK_MORE_OPEN = \"收起\"",
    "const TASK_MORE_CLOSED = \"展开全文\"",
    functionSource("el"),
    functionSource("skeletonLine"),
    functionSource("logSkeleton"), functionSource("skeletonBox"),
    functionSource("detailEls"),
    functionSource("clearDetailState"),
    functionSource("isJobDetailOpen"),
    functionSource("closeJobDetail"),
    functionSource("showDetailFocus"),
    functionSource("taskOverflows"),
    functionSource("paintTaskMore"),
    functionSource("paintJobTask"),
    functionSource("openJobDetail"),
    functionSource("backToFocus"),
    "return { openJobDetail, backToFocus }",
  ].join("\n\n")
  const names = ["document", "window", "refreshJobDetail", "openDetail", "closeDetail", "detailPage", "openFocusRow"]
  const build = new Function(...names, source) as (
    document: unknown,
    window: unknown,
    refreshJobDetail: () => void,
    openDetail: (name: string, title: string, onExit: unknown) => boolean,
    closeDetail: () => boolean,
    detailPage: () => string,
    openFocusRow: (id: string) => void,
  ) => { openJobDetail: (id: string, returnTo?: { kind: string; id: string }) => void; backToFocus: () => void }
  const args = [document, { clearTimeout() {}, setTimeout() {} }, () => {}, host.openDetail, host.closeDetail, host.detailPage, host.openFocusRow]
  const built = build(...(args as [never, never, never, never, never, never, never]))
  return {
    ...built,
    els: { byId: host.byId },
    calls: { opened: host.opened, page: host.page, jumped: host.jumped },
  }
}

test("opening a job from a focus card shows which focus it belongs to", () => {
  const sandbox = drawerSandbox()
  const badge = sandbox.els.byId.get("job-detail-focus") as FakeEl
  sandbox.openJobDetail(JOB_ID, { kind: "focus", id: "foc-linked" })
  assert.equal(sandbox.calls.page(), "job", "the job opens as the job page's detail")
  assert.deepEqual(sandbox.calls.opened, [{ page: "job", title: JOB_ID }], "the head names the job")
  assert.equal(badge.hidden, false)
  assert.equal(badge.textContent, "属于 focus foc-linked")
})

test("the focus pill leaves the job detail and jumps back to the focus row", () => {
  const sandbox = drawerSandbox()
  sandbox.openJobDetail(JOB_ID, { kind: "focus", id: "foc-linked" })
  sandbox.backToFocus()
  assert.deepEqual(sandbox.calls.jumped, ["foc-linked"], "the pill hands the id to the focus page")
  assert.equal(sandbox.calls.page(), "", "the job detail closes on the way back")
})

test("a job opened without a focus return shows no focus pill", () => {
  const sandbox = drawerSandbox()
  const badge = sandbox.els.byId.get("job-detail-focus") as FakeEl
  sandbox.openJobDetail(JOB_ID)
  assert.equal(badge.hidden, true)
  assert.equal(badge.textContent, "")
})

test("the global job click delegation remembers the focus card that opened it", () => {
  assert.match(appJs, /const holder = target\.closest\("\[data-job-id\]"\)/)
  assert.match(appJs, /const focusRow = holder\.closest\("li\.focus-item"\)/)
  assert.match(appJs, /openJobDetail\(id, focusId \? \{ kind: "focus", id: focusId \} : undefined\)/)
})

test("the detail markup carries the focus pill the code fills in", () => {
  assert.match(html, /id="job-detail-focus"/)
  assert.match(html, /class="job-detail-focus"/)
})

interface FocusPanel {
  renderFocus: () => void
  state: { focus: Array<Record<string, unknown>>; focusLoaded: boolean; focusError: boolean; focusOpen: number | null }
  list: FakeEl
  expanded: Set<string>
}

function focusPanelSandbox(): FocusPanel {
  const list = new FakeEl("ul")
  const els = {
    focusList: list,
    focusRun: new FakeEl("ul"),
    focusRunHead: new FakeEl("p"),
    focusMore: new FakeEl("p"),
    focusEmpty: new FakeEl("p"),
    focusError: new FakeEl("p"),
    focusCount: new FakeEl("span"),
  }
  const state = { focus: [] as Array<Record<string, unknown>>, focusLoaded: true, focusError: false, focusOpen: null as number | null }
  const source = [
    "const expandedFocusJobs = new Set()",
    "let focusWorkerNotes = () => null",
    "const focusDrafts = new Map()",
    constSource("const FOCUS_STATE_LABEL"),
    functionSource("el"),
    functionSource("oneLine"),
    functionSource("shortJobId"),
    functionSource("shortTask"),
    constSource("const countText"),
    functionSource("isFocusFinished"),
    functionSource("focusJobsEl"),
    functionSource("focusStageEl"), functionSource("focusStageBarsEl"), functionSource("focusStageSegState"), functionSource("focusCardStageInfo"), functionSource("focusStageInfo"),
    functionSource("focusCardDecorate"), functionSource("focusCardBandEl"), functionSource("focusCardJumpEl"),
    functionSource("focusCardAckEl"), functionSource("focusCardActionsEl"), functionSource("focusCardText"),
    functionSource("focusCardChipEl"), functionSource("readPreviousFocusCards"), functionSource("readStageNames"),
    functionSource("readStages"),
    constSource("const pad2"),
    functionSource("toDate"), functionSource("dayKey"), functionSource("timeLabel"), functionSource("absoluteTime"),
    functionSource("focusItemEl"),
    functionSource("focusGoalEl"),
    functionSource("focusBlockedEl"),
    functionSource("focusNotesEl"),
    functionSource("focusCardNotes"),
    functionSource("focusCardEl"),
    functionSource("focusChainMoreEl"),
    functionSource("focusChainRows"),
    functionSource("focusChainNode"),
    functionSource("focusNodeSignature"),
  functionSource("syncFocusList"),
  functionSource("drawFocusGroup"),
    functionSource("focusBucketRows"),
    functionSource("focusedDraftId"),
    functionSource("focusDraftInput"),
    functionSource("renderFocus"),
  functionSource("renderFocusDoneControls"),
    "return { renderFocus, expandedFocusJobs }",
  ].join("\n\n")
  const build = new Function(
    "document",
    "state",
    "els",
    "FOCUS_NEXT",
    "FOCUS_FINISHED",
    "FOCUS_CHAIN_DEPTH",
    "FOCUS_MAX",
    "WORKER_TASK_CHARS",
    "createChip",
    "createDisclosure",
    "paintMarkdownInline",
    source,
  ) as (
    document: unknown,
    state: unknown,
    els: unknown,
    next: Record<string, string>,
    finished: Record<string, string>,
    chainDepth: number,
    max: number,
    chars: number,
    createChip: unknown,
    createDisclosure: unknown,
    paintMarkdownInline: unknown,
  ) => { renderFocus: () => void; expandedFocusJobs: Set<string> }
  const built = build(fakeDocument, state, els, { open: "doing" }, { done: "已完成", dropped: "已放弃" }, 3, 10, 60, createChip, createDisclosure, paintMarkdownInline)
  return { renderFocus: built.renderFocus, state, list, expanded: built.expandedFocusJobs }
}

const SECOND_JOB_ID = "20261124T100100Z-bbbbbb"

function focusRow(list: FakeEl, id: string): FakeEl {
  const row = list.find((node) => node.tagName === "LI" && node.dataset.id === id)
  assert.ok(row !== undefined, `the focus panel renders ${id}`)
  return row
}

function jobToggle(list: FakeEl, id: string): FakeEl {
  const toggle = focusRow(list, id).find((node) => node.className === "focus-jobs-count")
  assert.ok(toggle !== undefined, `the focus card ${id} needs the job count`)
  return toggle
}

function jobList(list: FakeEl, id: string): FakeEl {
  const found = focusRow(list, id).find((node) => node.className === "focus-job-list")
  assert.ok(found !== undefined, `the focus card ${id} needs the job list`)
  return found
}

function linkedFocus(id = "foc-linked"): Record<string, unknown> {
  return {
    id,
    text: "把 job 挂上来",
    state: "open",
    jobs: [
      { id: JOB_ID, state: "exited", task: "did the work" },
      { id: SECOND_JOB_ID, state: "running", task: "still going" },
    ],
  }
}

test("an expanded job list survives a poll re-render", () => {
  const panel = focusPanelSandbox()
  panel.state.focus = [linkedFocus()]
  panel.renderFocus()
  jobToggle(panel.list, "foc-linked").click()
  const before = jobList(panel.list, "foc-linked")
  assert.equal(before.hidden, false, "clicking the count expands the job list")
  assert.deepEqual(
    before.children.map((child) => child.dataset.jobId),
    [JOB_ID, SECOND_JOB_ID],
    "the expanded list shows one row per job",
  )
  panel.renderFocus()
  const after = jobList(panel.list, "foc-linked")
  assert.equal(after, before, "the poll keeps the unchanged card and job list nodes")
  assert.equal(after.hidden, false, "an expanded job list stays expanded across a poll")
  assert.deepEqual(
    after.children.map((child) => child.dataset.jobId),
    [JOB_ID, SECOND_JOB_ID],
    "the kept list still shows the same jobs",
  )
  assert.equal(jobToggle(panel.list, "foc-linked").getAttribute("aria-expanded"), "true")
})

test("a collapsed job list stays collapsed after a poll re-render", () => {
  const panel = focusPanelSandbox()
  panel.state.focus = [linkedFocus()]
  panel.renderFocus()
  assert.equal(jobList(panel.list, "foc-linked").hidden, true, "the job list starts folded")
  panel.renderFocus()
  assert.equal(jobList(panel.list, "foc-linked").hidden, true, "polling never expands a folded list by itself")
  assert.deepEqual([...panel.expanded], [], "a folded card is not remembered as expanded")
})

test("collapsing an expanded job list forgets it again", () => {
  const panel = focusPanelSandbox()
  panel.state.focus = [linkedFocus()]
  panel.renderFocus()
  jobToggle(panel.list, "foc-linked").click()
  assert.deepEqual([...panel.expanded], ["foc-linked"])
  jobToggle(panel.list, "foc-linked").click()
  panel.renderFocus()
  assert.deepEqual([...panel.expanded], [], "the second click folds the list and drops the id")
  assert.equal(jobList(panel.list, "foc-linked").hidden, true, "the folded list stays folded across a poll")
})

test("a focus that disappears from the data is forgotten", () => {
  const panel = focusPanelSandbox()
  panel.state.focus = [linkedFocus(), linkedFocus("foc-gone")]
  panel.renderFocus()
  jobToggle(panel.list, "foc-linked").click()
  jobToggle(panel.list, "foc-gone").click()
  assert.deepEqual([...panel.expanded].sort(), ["foc-gone", "foc-linked"], "both ids are remembered while both focus rows exist")
  panel.state.focus = [linkedFocus()]
  panel.renderFocus()
  assert.deepEqual([...panel.expanded], ["foc-linked"], "the id of a focus that left the data is dropped")
  assert.equal(jobList(panel.list, "foc-linked").hidden, false, "the surviving focus is still expanded")
})
