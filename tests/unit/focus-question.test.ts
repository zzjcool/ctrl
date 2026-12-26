import assert from "node:assert/strict"
import { test } from "node:test"
import { createChip } from "../../src/web/public/chip.js"
import { createDisclosure } from "../../src/web/public/disclosure.js"
import { paintMarkdownInline, renderMarkdown } from "../../src/web/public/markdown.js"
import { setBusy } from "../../src/web/public/web-utils.js"
import { appSources, moduleText } from "./app-source.ts"
import { installSnippetT } from "./i18n-snippet.ts"
installSnippetT()

const scope = globalThis as unknown as Record<string, unknown>
if (scope.document === undefined) scope.document = { getElementById: () => null, documentElement: null }
if (scope.window === undefined) scope.window = { matchMedia: () => null }
const prose = (await import(new URL("../../src/web/public/prose.js", import.meta.url).href)) as Record<string, any>
const renderProse = prose.renderProse as (container: unknown, text: unknown) => void
const icons = (await import(new URL("../../src/web/public/icons.js", import.meta.url).href)) as Record<string, any>
const iconMarkup = icons.iconMarkup as (name: string, className?: string) => string

const appJs = appSources()
const appModule = moduleText("app.js")

function blockAfter(source: string, start: number): string {
  const open = source.indexOf("{", start)
  assert.ok(open > start, "the block never opens a body")
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1
    if (source[index] === "}") {
      depth -= 1
      if (depth === 0) return source.slice(start, index + 1)
    }
  }
  return assert.fail("the block never closes")
}

function functionSource(name: string): string {
  const marker = `function ${name}(`
  const at = appJs.indexOf(marker)
  assert.ok(at >= 0, `no module declares ${name}()`)
  const start = at >= 6 && appJs.slice(at - 6, at) === "async " ? at - 6 : at
  return blockAfter(appJs, start)
}

function constSource(head: string): string {
  const match = new RegExp(`^${head} = .*$`, "m").exec(appJs)
  assert.ok(match !== null, `no module declares ${head}`)
  return match[0]
}

type Handler = (event?: unknown) => void

class FakeEl {
  readonly tagName: string
  className = ""
  innerHTML = ""
  title = ""
  hidden = false
  tabIndex = -1
  value = ""
  type = ""
  disabled = false
  readonly dataset: Record<string, string> = {}
  readonly attributes: Record<string, string> = {}
  readonly children: FakeEl[] = []
  readonly handlers = new Map<string, Handler[]>()
  private text = ""

  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
  }

  get textContent(): string {
    return this.text
  }

  set textContent(value: string) {
    this.text = String(value)
    if (this.text === "") this.children.length = 0
  }

  get classList(): { add: (name: string) => void; toggle: (name: string, on: boolean) => void } {
    return {
      add: (name: string) => {
        const names = this.className.split(" ").filter((entry) => entry !== "")
        if (names.includes(name)) return
        this.className = [...names, name].join(" ")
      },
      toggle: (name: string, on: boolean) => {
        const names = this.className.split(" ").filter((entry) => entry !== "" && entry !== name)
        this.className = (on ? [...names, name] : names).join(" ")
      },
    }
  }

  append(...nodes: FakeEl[]): void {
    for (const node of nodes) this.children.push(node)
  }

  appendChild(node: FakeEl): FakeEl {
    this.children.push(node)
    return node
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = String(value)
  }

  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null
  }

  addEventListener(type: string, handler: Handler): void {
    const list = this.handlers.get(type) ?? []
    list.push(handler)
    this.handlers.set(type, list)
  }

  fire(type: string, event: unknown = { preventDefault: () => undefined }): void {
    for (const handler of this.handlers.get(type) ?? []) handler(event)
  }

  querySelectorAll(_selector: string): FakeEl[] {
    return []
  }

  find(predicate: (node: FakeEl) => boolean): FakeEl | undefined {
    if (predicate(this)) return this
    for (const child of this.children) {
      const hit = child.find(predicate)
      if (hit !== undefined) return hit
    }
    return undefined
  }

  select(className: string): FakeEl[] {
    const found: FakeEl[] = []
    const walk = (node: FakeEl): void => {
      if (node !== this && node.className.split(" ").includes(className)) found.push(node)
      for (const child of node.children) walk(child)
    }
    walk(this)
    return found
  }
}

const fakeDocument = {
  createElement(tag: string): FakeEl {
    return new FakeEl(tag)
  },
}

interface Sent {
  path: string
  method: string
  body: unknown
}

interface Panel {
  state: Record<string, unknown>
  els: Record<string, FakeEl>
  sent: Sent[]
  toasts: string[]
  hold(): void
  fail(): void
  settle(): void
  refreshed(): number
  readFocusBlocked: (value: unknown) => Array<Record<string, unknown>>
  readFocus: (data: unknown) => Array<Record<string, unknown>> | null
  renderFocus: () => void
}

function sandboxSource(): string {
  const functions = [
    "el",
    "oneLine",
    "numberOf",
    "toDate",
    "dayKey",
    "timeLabel",
    "absoluteTime",
    "isFocusFinished",
    "normalizeFocusState",
    "readFocusJobs",
    "readFocusParent",
    "readFocusIds", "readFocusLedger",
    "readFocusRevisions",
    "readFocusBlocked",
    "readFocusQuestions",
    "readFocusWaitingOn", "readFocus",
    "readFocusTexts",
    "shortJobId",
    "shortTask",
    "focusJobsEl",
    "focusStageEl",
    "readStageNames",
    "focusStageBarsEl", "focusStageSegState",
    "focusCardStageInfo", "focusStageInfo",
    "focusCardDecorate",
    "focusCardBandEl",
    "focusCardJumpEl",
    "focusCardAckEl",
    "focusCardActionsEl",
    "focusCardText",
    "focusCardChipEl",
    "focusAnsweredRowEl", "focusAnsweredBlockEl",
    "readPreviousFocusCards",
    "readStages",
    "focusItemEl",
    "focusGoalEl",
    "focusBlockedEl",
    "focusNotesEl",
    "focusCardNotes", "focusCardEl",
    "keepFocusDraft",
    "restoreFocusDraft",
    "focusedDraftId",
    "focusDraftInput",
    "answerQuestion",
    "withdrawQuestion",
    "focusAnswerEl",
    "focusWaitEl",
    "focusChainMoreEl",
    "focusChainRows",
    "focusChainNode",
    "focusNodeSignature", "syncFocusList", "drawFocusGroup",
    "focusBucketRows",
    "renderFocus", "renderFocusDoneControls",
  ]
  const consts = [
    "const pad2",
    "const FOCUS_RANK",
    "const FOCUS_NEXT",
    "const FOCUS_MAX",
    "const FOCUS_CHAIN_DEPTH",
    "const FOCUS_FINISHED",
    "const FOCUS_STATE_LABEL",
    "const expandedFocusJobs", "const expandedAnswered",
    "let focusWorkerNotes",
    "const questionBusy",
    "const focusDrafts",
  ]
  return [
    ...consts.map(constSource),
    ...functions.map(functionSource),
    "let refreshed = 0",
    "function refreshFocus() {",
    "  refreshed += 1",
    "  return Promise.resolve(true)",
    "}",
    "return { readFocusBlocked, readFocus, renderFocus, refreshed: () => refreshed }",
  ].join("\n\n")
}

function panel(): Panel {
  const els: Record<string, FakeEl> = {
    focusWait: new FakeEl("ul"),
    focusWaitHead: new FakeEl("p"),
    focusList: new FakeEl("ul"),
    focusRun: new FakeEl("ul"),
    focusRunHead: new FakeEl("p"),
    focusMore: new FakeEl("p"),
    focusEmpty: new FakeEl("p"),
    focusError: new FakeEl("p"),
  }
  const state: Record<string, unknown> = { focus: [], focusLoaded: true, focusError: false, focusCollapsed: new Set<string>() }
  const sent: Sent[] = []
  const toasts: string[] = []
  const holder: { mode: "idle" | "pending" | "fail"; release: (() => void) | null } = { mode: "idle", release: null }
  const request = (path: string, options?: { method?: string; body?: unknown }) => {
    sent.push({ path, method: options?.method ?? "GET", body: options?.body })
    if (holder.mode === "fail") return Promise.reject(new Error("后端睡了"))
    if (holder.mode !== "pending") return Promise.resolve({})
    return new Promise((resolve) => {
      holder.release = () => resolve({})
    })
  }
  const build = new Function(
    "document",
    "state",
    "els",
    "request",
    "toast",
    "messageOf",
    "FOCUS_API",
    "QUESTIONS_API",
    "createChip",
    "createDisclosure",
    "setBusy",
    "paintMarkdownInline",
    "renderProse", "iconMarkup",
    sandboxSource(),
  ) as (
    document: unknown,
    state: unknown,
    els: unknown,
    request: unknown,
    toast: (text: string) => void,
    messageOf: (error: unknown) => string,
    focusApi: string,
    questionsApi: string,
    createChip: unknown,
    createDisclosure: unknown,
    setBusy: (button: unknown, busy: unknown) => void,
    paintMarkdownInline: unknown,
    renderProse: (container: unknown, text: unknown) => void, iconMarkup: unknown,
  ) => { readFocusBlocked: Panel["readFocusBlocked"]; readFocus: Panel["readFocus"]; renderFocus: Panel["renderFocus"]; refreshed: () => number }
  const messageOf = (error: unknown) => (error && typeof (error as { message?: string }).message === "string" ? String((error as { message: string }).message) : String(error))
  const api = build(fakeDocument, state, els, request, (text: string) => toasts.push(text), messageOf, "/api/focus", "/api/questions", createChip, createDisclosure, setBusy, paintMarkdownInline, renderProse, iconMarkup)
  return {
    ...api,
    state,
    els,
    sent,
    toasts,
    refreshed: () => api.refreshed(),
    hold() {
      holder.mode = "pending"
    },
    fail() {
      holder.mode = "fail"
    },
    settle() {
      holder.release?.()
      holder.release = null
      holder.mode = "idle"
    },
  }
}

function question(text: string, options: string[] = []): Record<string, unknown> {
  return { text, options, askedAt: "2026-11-24T10:00:00.000Z", status: "open" }
}

function waitingItem(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "foc-q",
    text: "要不要 force push 到 main？",
    state: "blocked",
    updatedAt: "2026-11-24T10:00:00.000Z",
    children: [],
    jobs: [],
    blockedBy: [{ kind: "user", id: "q-1", met: false, question: question("要不要 force push 到 main？", ["推", "算了"]) }],
    ...extra,
  }
}

function loaded(items: Array<Record<string, unknown>>): Panel {
  const built = panel()
  const parsed = built.readFocus({ items })
  assert.ok(parsed !== null)
  built.state.focus = parsed
  built.state.focusLoaded = true
  built.renderFocus()
  return built
}

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

test("a user ref carries the question, and every other kind keeps the shape it had", () => {
  const built = panel()
  const refs = built.readFocusBlocked([
    { kind: "user", id: "q-1", met: false, question: question("答哪个？", ["A", "B"]) },
    { kind: "user", id: "q-2", met: true },
    { kind: "job", id: "20261124T101010Z-abc123", met: true, detail: "running" },
    { kind: "signal", id: "wait", met: false, detail: "in 60000ms" },
    { kind: "user", note: "我确认一下" },
    null,
  ])
  assert.deepEqual(refs, [
    { kind: "user", id: "q-1", met: false, question: { text: "答哪个？", options: ["A", "B"], askedAt: "2026-11-24T10:00:00.000Z", status: "open" } },
    { kind: "user", id: "q-2", met: true },
    { kind: "job", id: "20261124T101010Z-abc123", met: true },
    { kind: "signal", id: "wait", met: false, detail: "in 60000ms" },
  ])
  assert.deepEqual(built.readFocusBlocked(null), [], "a reply with no refs is not a ref")
  assert.deepEqual(built.readFocusBlocked("blocked"), [])
  assert.equal(built.readFocus({}), null, "a payload without a list is not an empty panel")
})

test("a blocked focus that waits on a person opens the panel at 等你处理, once", () => {
  const long = "要不要 force push 到 main？这会改写三个提交，让远端历史分叉，还要通知所有协作者重新拉取；\n再确认一次再确认一次再确认一次"
  const built = loaded([waitingItem({ blockedBy: [{ kind: "user", id: "q-1", met: false, question: question(long, ["推", "算了"]) }] }), { id: "foc-open", text: "别的事", state: "open", updatedAt: "2026-11-24T09:00:00.000Z", children: [], jobs: [], blockedBy: [] }])
  assert.equal(built.els.focusWaitHead.hidden, false)
  assert.equal(built.els.focusWaitHead.textContent, "等你处理 1")
  assert.equal(built.els.focusWait.hidden, false)
  assert.equal(built.els.focusWait.children.length, 1, "the waiting row is rendered once")
  assert.deepEqual(
    built.els.focusList.children.map((row) => row.dataset.id),
    ["foc-open"],
    "and it does not appear again in the list below",
  )
  const row = built.els.focusWait.children[0] as FakeEl
  assert.equal(row.dataset.id, "foc-q")
  const text = row.find((node) => node.className.split(" ").includes("focus-question"))
  assert.ok(text !== undefined, "the question has its own line")
  assert.ok(text.className.split(" ").includes("focus-md"), "the question uses the markdown container")
  assert.equal(text.innerHTML, renderMarkdown(long), "the whole question renders through the prose renderer")
  assert.deepEqual(
    row.select("focus-option").map((node) => node.textContent),
    ["推", "算了"],
    "one button per option",
  )
  for (const className of ["focus-reply-input", "focus-reply-send", "focus-close"]) {
    assert.equal(row.select(className).length, 1, `the answer block has one ${className}`)
  }
  assert.equal(row.select("focus-answer").length, 1)
})

test("a waiting question renders bold, inline code and lists with the prose renderer", () => {
  const markdownText = "先看 **粗体** 和 `code`\n\n- 读现状\n- 改代码"
  const built = loaded([waitingItem({ blockedBy: [{ kind: "user", id: "q-md", met: false, question: question(markdownText, ["推"]) }] })])
  const row = built.els.focusWait.children[0] as FakeEl
  const text = row.find((node) => node.className.split(" ").includes("focus-question"))
  assert.ok(text !== undefined, "the question has its own line")
  assert.ok(text.className.split(" ").includes("focus-md"), "the question uses the markdown container")
  assert.equal(text.innerHTML, renderMarkdown(markdownText))
  assert.ok(text.innerHTML.includes("<strong>粗体</strong>"), "bold text renders as strong")
  assert.ok(text.innerHTML.includes("<code>code</code>"), "inline code renders as code")
  assert.ok(text.innerHTML.includes("<ul>"), "a list renders as a list")
})

test("a waiting parent drags its child rows into 等你处理 instead of leaving them indented below", () => {
  const parent = waitingItem({ id: "foc-goal", text: "发版", children: ["foc-kid"] })
  const kid = { id: "foc-kid", text: "改图标", state: "open", parent: "foc-goal", updatedAt: "2026-11-24T09:00:00.000Z", children: [], jobs: [], blockedBy: [] }
  const other = { id: "foc-open", text: "别的事", state: "open", updatedAt: "2026-11-24T09:00:00.000Z", children: [], jobs: [], blockedBy: [] }
  const built = loaded([parent, kid, other])
  assert.deepEqual(built.els.focusWait.children.map((row) => row.dataset.id), ["foc-goal", "foc-kid"], "the child waits with the row it belongs to")
  assert.deepEqual(built.els.focusList.children.map((row) => row.dataset.id), ["foc-open"], "and it never shows up indented under nothing below")
  assert.equal(built.els.focusWaitHead.textContent, "等你处理 1", "one question, not one per row")
  const child = built.els.focusWait.children[1] as FakeEl
  assert.equal(child.select("focus-answer").length, 0, "only the row that asked carries the answer block")
})

test("a panel with nothing waiting draws no 等你处理 area", () => {
  const built = loaded([{ id: "foc-open", text: "别的事", state: "open", updatedAt: "2026-11-24T09:00:00.000Z", children: [], jobs: [], blockedBy: [] }])
  assert.equal(built.els.focusWaitHead.hidden, true)
  assert.equal(built.els.focusWait.hidden, true)
  assert.equal(built.els.focusWait.children.length, 0)
  assert.equal(built.els.focusEmpty.hidden, true)
})

test("a legacy user ref keeps the 你回答 line and offers no control", () => {
  const built = loaded([waitingItem({ blockedBy: [{ kind: "user", id: "q-legacy", met: false }] })])
  assert.equal(built.els.focusWait.children.length, 0, "a ref with no question is not something the panel can ask")
  const row = built.els.focusList.children[0] as FakeEl
  const line = row.find((node) => node.className === "focus-blocked")
  assert.ok(line !== undefined)
  assert.equal(line.textContent, "等 你回答：q-legacy")
})

test("clicking an option answers the question with that text and re-reads the panel", async () => {
  const built = loaded([waitingItem()])
  const row = built.els.focusWait.children[0] as FakeEl
  const [first] = row.select("focus-option")
  assert.ok(first !== undefined)
  first.fire("click")
  await tick()
  assert.equal(built.sent.length, 1, "one click is one request")
  assert.equal(built.sent[0]?.path, "/api/questions/q-1/answer")
  assert.equal(built.sent[0]?.method, "POST")
  assert.deepEqual(built.sent[0]?.body, { text: "推" })
  assert.ok(built.refreshed() >= 1, "the panel waits for the next focus read instead of dropping the row itself")
  assert.equal(row.select("focus-option")[0]?.disabled, false, "the button comes back once the call settles")
})

test("the 回答 button sends what the field holds", async () => {
  const built = loaded([waitingItem({ blockedBy: [{ kind: "user", id: "q-1", met: false, question: question("怎么办？") }] })])
  const row = built.els.focusWait.children[0] as FakeEl
  const input = row.select("focus-reply-input")[0]
  assert.ok(input !== undefined)
  input.value = "  先别推  "
  const form = row.select("focus-reply")[0]
  assert.ok(form !== undefined)
  form.fire("submit")
  await tick()
  assert.deepEqual(built.sent[0]?.body, { text: "先别推" })
  assert.equal(built.sent[0]?.path, "/api/questions/q-1/answer")
})

test("an empty field answers nothing", async () => {
  const built = loaded([waitingItem()])
  const form = (built.els.focusWait.children[0] as FakeEl).select("focus-reply")[0]
  assert.ok(form !== undefined)
  form.fire("submit")
  await tick()
  assert.equal(built.sent.length, 0, "a blank answer is not an answer")
})

test("closing a question withdraws it with the panel's reason and re-reads the panel", async () => {
  const built = loaded([waitingItem()])
  const row = built.els.focusWait.children[0] as FakeEl
  const close = row.select("focus-close")[0]
  assert.ok(close !== undefined)
  close.fire("click")
  await tick()
  assert.equal(built.sent.length, 1)
  assert.equal(built.sent[0]?.path, "/api/questions/q-1/withdraw")
  assert.equal(built.sent[0]?.method, "POST")
  assert.deepEqual(built.sent[0]?.body, { reason: "在面板上关掉" })
})

test("a second click while the first call is in flight answers nothing", async () => {
  const built = loaded([waitingItem()])
  built.hold()
  const row = built.els.focusWait.children[0] as FakeEl
  const option = row.select("focus-option")[0]
  assert.ok(option !== undefined)
  option.fire("click")
  await tick()
  assert.equal(option.disabled, true, "the control is disabled while the call is in flight")
  option.fire("click")
  await tick()
  assert.equal(built.sent.length, 1, "the second click sends nothing")
  built.settle()
  await tick()
  assert.equal(option.disabled, false)
})

test("a failed answer says so and hands the button back", async () => {
  const built = loaded([waitingItem()])
  built.fail()
  const option = (built.els.focusWait.children[0] as FakeEl).select("focus-option")[0]
  assert.ok(option !== undefined)
  option.fire("click")
  await tick()
  assert.deepEqual(built.toasts, ["回答提交失败：后端睡了"])
  assert.equal(option.disabled, false, "the button is usable again after a failure")
  assert.equal(built.refreshed(), 0, "a failed answer does not pretend the panel moved on")
})

function activateSource(): string {
  const marker = "const activateFocus = "
  const at = appModule.indexOf(marker)
  assert.ok(at >= 0, "app.js no longer declares activateFocus")
  return blockAfter(appModule, at + marker.length)
}

function activateHarness(): { activate: (target: unknown) => void; opened: string[] } {
  const opened: string[] = []
  const build = new Function("openFocusDetail", "openWork", "window", `return (${activateSource()})`) as (
    open: (id: string) => void,
    work: (name: string) => boolean,
    win: { getSelection: () => null },
  ) => (target: unknown) => void
  const activate = build(
    (id: string) => opened.push(id),
    () => true,
    { getSelection: () => null },
  )
  return { activate, opened }
}

function clickable(map: Record<string, unknown>): { closest: (selector: string) => unknown } {
  return {
    closest: (selector: string) => {
      for (const part of selector.split(",")) {
        const hit = map[part.trim()]
        if (hit !== undefined) return hit
      }
      return null
    },
  }
}

test("the answer block never opens the detail of the focus it belongs to", () => {
  assert.match(appModule, /if \(target\.closest\("\.focus-answer"\)\) return/, "activateFocus carries the guard")
  assert.match(appModule, /if \(target\.closest\("\.focus-card-answered"\)\) return/, "activateFocus ignores clicks inside the answered block")
  assert.match(appModule, /if \(event\.target\.closest\("\.focus-answer"\)\) return/, "the keydown path bails before it swallows Enter")
  assert.match(appModule, /if \(event\.target\.closest\("\.focus-card-answered"\)\) return/, "the keydown path leaves the answered toggle to the button")
  assert.match(appModule, /for \(const list of \[els\.focusList, els\.focusWait, els\.focusRun, els\.focusQueued, els\.focusReview, els\.focusUnreadList, els\.focusDoneList, els\.focusAnsweredList\]\)/, "every list delegates the same click and key handling")
  const { activate, opened } = activateHarness()
  activate(clickable({ ".focus-answer": {}, "li.focus-item": { dataset: { id: "foc-q" } } }))
  assert.deepEqual(opened, [], "a click on an option, the field or 关闭 is not a click on the row")
  activate(clickable({ ".focus-card-answered": {}, "li.focus-item": { dataset: { id: "foc-q" } } }))
  assert.deepEqual(opened, [], "a click on the answered summary never opens the detail")
  activate(clickable({ "[data-job-id]": {}, "li.focus-item": { dataset: { id: "foc-q" } } }))
  assert.deepEqual(opened, [], "the job row guard still holds")
  activate(clickable({ "li.focus-item": { dataset: { id: "foc-q" } } }))
  assert.deepEqual(opened, ["foc-q"], "a click on the row itself opens its detail view")
  activate(clickable({ "li.focus-orphan-row": { dataset: { id: "ask-orphan" } } }))
  assert.deepEqual(opened, ["foc-q", "ask-orphan"], "an orphan answered row opens its own detail too")
  activate(clickable({ ".focus-blocked-name": { dataset: { blockerId: "foc-block" } }, "li.focus-item": { dataset: { id: "foc-q" } } }))
  assert.deepEqual(opened, ["foc-q", "ask-orphan", "foc-block"], "a blocker name opens the blocking focus instead of the queued card")
})

test("a waiting focus still carries the answered questions from before", () => {
  const built = loaded([
    waitingItem({
      questions: [
        {
          id: "q-old",
          text: "旧问句",
          options: [],
          askedAt: "2026-11-24T09:00:00.000Z",
          status: "answered",
          answer: "旧回答",
          closedAt: "2026-11-24T09:30:00.000Z",
          closedReason: "answered",
          focusId: "foc-q",
        },
      ],
    }),
  ])
  const row = built.els.focusWait.children[0] as FakeEl
  const pending = row.find((node) => node.className === "focus-answer")
  assert.ok(pending !== undefined, "the open waiting question stays expanded on the card")
  assert.equal(pending.hidden, false, "the waiting question is not folded")
  assert.ok(row.find((node) => node.className.split(" ").includes("focus-question")) !== undefined)
  assert.ok(row.find((node) => node.className === "focus-reply-input") !== undefined)
  const block = row.find((node) => node.className === "focus-card-answered")
  assert.ok(block !== undefined, "the waiting card keeps its answered history")
  assert.equal(block.find((node) => node.className === "focus-card-answered-label")?.textContent, "已回答")
  assert.equal(block.find((node) => node.className === "focus-card-answered-question")?.textContent, "旧问句")
  assert.equal(block.find((node) => node.className === "focus-card-answered-answer")?.textContent, "旧回答")
  const toggle = block.find((node) => node.className === "focus-card-answered-toggle")
  assert.ok(toggle !== undefined, "the answered history starts folded behind its summary button")
  assert.equal(toggle.getAttribute("aria-expanded"), "false")
  const detail = block.find((node) => node.className === "focus-card-answered-detail")
  assert.ok(detail !== undefined)
  assert.equal(detail.hidden, true)
  toggle.fire("click")
  assert.equal(toggle.getAttribute("aria-expanded"), "true")
  assert.equal(detail.hidden, false)
  toggle.fire("click")
  assert.equal(toggle.getAttribute("aria-expanded"), "false")
  assert.equal(detail.hidden, true)
})
