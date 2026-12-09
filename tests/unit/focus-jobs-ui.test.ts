import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { createChip } from "../../src/web/public/chip.js"
import { createDisclosure } from "../../src/web/public/disclosure.js"
import { createOverlay } from "../../src/web/public/overlay.js"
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
    functionSource("el"),
    functionSource("oneLine"),
    functionSource("shortJobId"),
    functionSource("shortTask"),
    functionSource("focusJobsEl"),
    functionSource("focusStageEl"),
    functionSource("readStages"),
    functionSource("isFocusFinished"),
    functionSource("focusItemEl"),
    "return { focusItemEl }",
  ].join("\n\n")
  const build = new Function("document", "FOCUS_NEXT", "FOCUS_FINISHED", "WORKER_TASK_CHARS", "createChip", "createDisclosure", source) as (
    document: unknown,
    next: Record<string, string>,
    finished: Record<string, string>,
    chars: number,
    createChip: unknown,
    createDisclosure: unknown,
  ) => { focusItemEl: (item: unknown) => FakeEl }
  return build(fakeDocument, { open: "doing" }, { done: "已完成", dropped: "已放弃" }, 60, createChip, createDisclosure)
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
  assert.equal(dup.find((node) => node.className === "focus-title"), undefined, "the repeated line is not painted twice")
  const body = dup.find((node) => node.className === "focus-text")
  assert.ok(body !== undefined)
  const distinct = sandbox.focusItemEl({ id: "foc-distinct-title", text: "正文第一行\n第二行", title: "别的标题", state: "open", jobs: [] })
  const title = distinct.find((node) => node.className === "focus-title")
  assert.ok(title !== undefined, "a title that says something new still draws")
  assert.equal(title.textContent, "别的标题")
})

test("a focus card without jobs renders no counter and no clickable rows", () => {
  const card = focusCardSandbox().focusItemEl({ id: "foc-alone", text: "还没有 job", state: "open", jobs: [] })
  assert.equal(card.find((node) => node.className.startsWith("focus-jobs-count")), undefined)
  assert.equal(card.find((node) => node.className === "focus-job-row"), undefined)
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

function drawerSandbox(): {
  openJobDrawer: (id: string, returnTo?: { kind: string; id: string }) => void
  backToFocus: () => void
  els: Record<string, any>
  calls: { panels: boolean[]; refreshes: number }
} {
  const byId = new Map<string, FakeEl>()
  for (const id of [
    "job-drawer",
    "job-drawer-backdrop",
    "job-drawer-close",
    "job-drawer-title",
    "job-drawer-badge",
    "job-drawer-task",
    "job-drawer-focus",
    "job-drawer-meta",
    "job-drawer-lines",
    "job-drawer-hint",
    "job-drawer-log", "job-drawer-tools",
  ]) {
    byId.set(id, new FakeEl("div"))
  }
  const focusList = new FakeEl("ul")
  const focusRow = new FakeEl("li")
  focusRow.dataset.id = "foc-linked"
  focusList.appendChild(focusRow)
  const document = {
    getElementById(id: string) {
      return byId.get(id) ?? null
    },
    createElement(tag: string) {
      return new FakeEl(tag)
    },
  }
  const calls = { panels: [] as boolean[], refreshes: 0 }
  const els = { focusList }
  const source = [
    'let drawerJobId = ""',
    "let drawerTimer = 0",
    "let drawerReturn = null",
    "let drawerOverlay = null",
    functionSource("el"),
    functionSource("skeletonLine"),
    functionSource("logSkeleton"), functionSource("skeletonBox"),
    functionSource("drawerEls"),
    functionSource("jobDrawerOverlay"),
    functionSource("showDrawerFocus"),
    functionSource("closeJobDrawer"),
    functionSource("openJobDrawer"),
    functionSource("backToFocus"),
    "return { openJobDrawer, backToFocus }",
  ].join("\n\n")
  const names = ["document", "window", "els", "refreshJobDrawer", "refreshFocus", "setPanelOpen", "createOverlay"]
  const build = new Function(...names, source) as (
    document: unknown,
    window: unknown,
    els: unknown,
    refreshJobDrawer: () => void,
    refreshFocus: () => void,
    setPanelOpen: (open: boolean) => void,
    createOverlay: unknown,
  ) => { openJobDrawer: (id: string, returnTo?: { kind: string; id: string }) => void; backToFocus: () => void }
  const args = [
    document,
    { clearTimeout() {}, setTimeout() {} },
    els,
    () => {
      calls.refreshes += 1
    },
    () => {},
    (open: boolean) => {
      calls.panels.push(open)
    },
    createOverlay,
  ]
  const built = build(...(args as [never, never, never, never, never, never, never]))
  return { ...built, els: { ...els, byId, focusRow }, calls }
}

test("opening a job from a focus card shows which focus it belongs to", () => {
  const sandbox = drawerSandbox()
  const root = sandbox.els.byId.get("job-drawer") as FakeEl
  const badge = sandbox.els.byId.get("job-drawer-focus") as FakeEl
  root.hidden = true
  sandbox.openJobDrawer(JOB_ID, { kind: "focus", id: "foc-linked" })
  assert.equal(root.hidden, false)
  assert.equal(badge.hidden, false)
  assert.equal(badge.textContent, "属于 focus foc-linked")
  assert.equal(sandbox.calls.refreshes, 1, "the drawer fetches the job detail")
})

test("the drawer's focus pill jumps back to the focus panel", () => {
  const sandbox = drawerSandbox()
  const root = sandbox.els.byId.get("job-drawer") as FakeEl
  root.hidden = true
  sandbox.openJobDrawer(JOB_ID, { kind: "focus", id: "foc-linked" })
  sandbox.backToFocus()
  assert.deepEqual(sandbox.calls.panels, [true], "the panel is opened, not toggled")
  assert.equal(root.hidden, true, "the drawer closes on the way back")
  assert.equal((sandbox.els.focusRow as FakeEl).scrolled, true, "the focus row is brought into view")
  assert.equal((sandbox.els.focusRow as FakeEl).focused, true)
})

test("a job opened without a focus return shows no focus pill", () => {
  const sandbox = drawerSandbox()
  const badge = sandbox.els.byId.get("job-drawer-focus") as FakeEl
  sandbox.openJobDrawer(JOB_ID)
  assert.equal(badge.hidden, true)
  assert.equal(badge.textContent, "")
})

test("the global job click delegation remembers the focus card that opened it", () => {
  assert.match(appJs, /const holder = target\.closest\("\[data-job-id\]"\)/)
  assert.match(appJs, /const focusRow = holder\.closest\("li\.focus-item"\)/)
  assert.match(appJs, /openJobDrawer\(id, focusId \? \{ kind: "focus", id: focusId \} : undefined\)/)
})

test("the drawer markup carries the focus pill the code fills in", () => {
  assert.match(html, /id="job-drawer-focus"/)
  assert.match(html, /class="job-drawer-focus"/)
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
    focusMore: new FakeEl("p"),
    focusEmpty: new FakeEl("p"),
    focusError: new FakeEl("p"),
    focusCount: new FakeEl("span"),
  }
  const state = { focus: [] as Array<Record<string, unknown>>, focusLoaded: true, focusError: false, focusOpen: null as number | null }
  const source = [
    "const expandedFocusJobs = new Set()",
    "const focusDrafts = new Map()",
    functionSource("el"),
    functionSource("oneLine"),
    functionSource("shortJobId"),
    functionSource("shortTask"),
    constSource("const countText"),
    functionSource("isFocusFinished"),
    functionSource("focusJobsEl"),
    functionSource("focusStageEl"),
    functionSource("readStages"),
    functionSource("focusItemEl"),
    functionSource("focusChainMoreEl"),
    functionSource("focusChainRows"),
    functionSource("focusedDraftId"),
    functionSource("focusDraftInput"),
    functionSource("renderFocus"),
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
  ) => { renderFocus: () => void; expandedFocusJobs: Set<string> }
  const built = build(fakeDocument, state, els, { open: "doing" }, { done: "已完成", dropped: "已放弃" }, 3, 10, 60, createChip, createDisclosure)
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
  assert.notEqual(after, before, "the poll throws the old list away and builds a new one")
  assert.equal(after.hidden, false, "an expanded job list stays expanded across a poll")
  assert.deepEqual(
    after.children.map((child) => child.dataset.jobId),
    [JOB_ID, SECOND_JOB_ID],
    "the rebuilt list shows the same jobs",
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
