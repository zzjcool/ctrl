import assert from "node:assert/strict"
import { test } from "node:test"
import { createChip } from "../../src/web/public/chip.js"
import { createDisclosure } from "../../src/web/public/disclosure.js"
import { paintMarkdownInline } from "../../src/web/public/markdown.js"
import { appSources } from "./app-source.ts"
import { installSnippetT } from "./i18n-snippet.ts"
installSnippetT()

const icons = (await import(new URL("../../src/web/public/icons.js", import.meta.url).href)) as { iconMarkup: (name: string, className?: string) => string }
const iconMarkup = icons.iconMarkup
const appJs = appSources()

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

  get classList(): { add: (name: string) => void } {
    return {
      add: (name: string) => {
        const names = this.className.split(" ").filter((entry) => entry !== "")
        if (names.includes(name)) return
        this.className = [...names, name].join(" ")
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

  fire(type: string): void {
    for (const handler of this.handlers.get(type) ?? []) handler({ preventDefault: () => undefined })
  }
}

const fakeDocument = {
  createElement(tag: string): FakeEl {
    return new FakeEl(tag)
  },
}

interface Panel {
  state: Record<string, unknown>
  els: Record<string, FakeEl>
  sent: string[]
  refreshFocus: () => Promise<boolean>
  refreshAnswered: () => Promise<void>
  readAnswered: (data: unknown) => Array<Record<string, unknown>>
  readFocusQuestions: (value: unknown) => Array<Record<string, unknown>>
  readFocus: (data: unknown) => Array<Record<string, unknown>> | null
  serve(answered: Array<Record<string, unknown>>, open?: Array<Record<string, unknown>>): void
  breakAnswered(): void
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
    "readFocusIds",
    "readFocusLedger",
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
    "focusStageBarsEl", "focusStageSegState", "focusCardStageInfo", "focusStageInfo", "focusCardDecorate", "focusCardBandEl", "focusCardJumpEl", "focusCardAckEl",
    "focusCardActionsEl", "focusCardText", "focusCardChipEl", "focusOrphanAnswered", "focusAnsweredRowEl", "focusAnsweredBlockEl", "readPreviousFocusCards",
    "readStages",
    "focusItemEl",
    "focusGoalEl",
    "focusBlockedEl",
    "focusNotesEl",
    "focusCardNotes",
    "focusCardEl",
    "keepFocusDraft",
    "restoreFocusDraft",
    "focusedDraftId",
    "focusDraftInput",
    "answerQuestion",
    "withdrawQuestion",
    "readAnswered",
    "answeredRowEl",
    "toggleAnswered",
    "answeredDisclosure",
    "renderAnswered",
    "refreshAnswered",
    "focusAnswerEl",
    "focusWaitEl",
    "focusChainMoreEl",
    "focusChainRows",
    "focusChainNode",
    "focusNodeSignature",
    "syncFocusList",
    "drawFocusGroup",
    "focusBucketRows",
    "renderFocus",
    "renderFocusDoneControls",
    "focusLoadErrorText", "refreshFocus",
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
    "let answeredFold",
    "const questionBusy",
    "const focusDrafts",
    "let focusBusy",
  ]
  return [
    ...consts.map(constSource),
    ...functions.map(functionSource),
    "return { readAnswered, readFocusQuestions, readFocus, refreshAnswered, refreshFocus }",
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
    focusAnswered: new FakeEl("section"),
    focusAnsweredToggle: new FakeEl("button"),
    focusAnsweredList: new FakeEl("ul"),
  }
  els.focusAnswered.hidden = true
  els.focusAnsweredList.hidden = true
  const state: Record<string, unknown> = { focus: [], focusLoaded: true, focusError: false, focusCollapsed: new Set<string>() }
  const sent: string[] = []
  const served = { answered: [] as Array<Record<string, unknown>>, open: [] as Array<Record<string, unknown>>, broken: false }
  const request = async (path: string) => {
    sent.push(path)
    if (path === "/api/questions") {
      if (served.broken) throw new Error("问句接口睡了")
      return { open: [], answered: served.answered, count: 0 }
    }
    return { items: served.open }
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
    "paintMarkdownInline", "iconMarkup",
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
    paintMarkdownInline: unknown, iconMarkup: unknown,
  ) => Omit<Panel, "state" | "els" | "sent" | "serve" | "breakAnswered">
  const api = build(
    fakeDocument,
    state,
    els,
    request,
    () => undefined,
    (error: unknown) => String(error),
    "/api/focus",
    "/api/questions",
    createChip,
    createDisclosure,
    paintMarkdownInline, iconMarkup,
  )
  return {
    ...api,
    state,
    els,
    sent,
    serve(answered: Array<Record<string, unknown>>, open: Array<Record<string, unknown>> = []) {
      served.answered = answered
      served.open = open
    },
    breakAnswered() {
      served.broken = true
    },
  }
}

function answeredQuestion(id: string, text: string, answer: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    text,
    answer,
    options: [],
    askedAt: "2026-12-06T07:00:00.000Z",
    status: "answered",
    closedAt: "2026-12-06T07:30:00.000Z",
    focusId: "",
    ...extra,
  }
}

function focusItem(id: string, text: string): Record<string, unknown> {
  return { id, text, state: "open", updatedAt: "2026-12-06T07:00:00.000Z", children: [], jobs: [] }
}

test("every refresh asks for the answered questions", async () => {
  const built = panel()
  await built.refreshFocus()
  assert.deepEqual(
    built.sent,
    ["/api/questions", "/api/focus?view=panel&finished=0"],
    "the panel reads the questions endpoint next to its one focus page",
  )
})

test("nothing answered keeps the archive out of the panel", async () => {
  const built = panel()
  await built.refreshFocus()
  assert.equal(built.els.focusAnswered.hidden, true, "an empty archive never paints a header")
  assert.equal(built.els.focusAnsweredToggle.textContent, "未归属问句 0 条")
})

test("one answered question unfolds the block and names the count", async () => {
  const built = panel()
  built.serve([answeredQuestion("qst-1", "部署到哪台机器？", "staging-2")])
  await built.refreshFocus()
  const box = built.els.focusAnswered
  const toggle = built.els.focusAnsweredToggle
  assert.equal(box.hidden, false, "one answered question is enough to show the block")
  assert.match(toggle.textContent, /1/u, `the toggle carries the count, got: ${toggle.textContent}`)
  assert.equal(toggle.textContent, "未归属问句 1 条", "the fallback names unowned questions")
  assert.equal(toggle.getAttribute("aria-expanded"), "false", "the list starts folded")
  assert.equal(built.els.focusAnsweredList.hidden, true, "the list starts folded")
  assert.equal(built.els.focusAnsweredList.children.length, 1, "one answered question is one row")
  const row = built.els.focusAnsweredList.children[0] as FakeEl
  assert.equal(row.className, "focus-orphan-row", "an orphan row is not dressed as a focus card")
  assert.equal(row.className.includes("focus-item"), false, "the orphan never impersonates a focus row")
  assert.equal(row.dataset.id, "qst-1")
  assert.equal(row.dataset.questionId, "qst-1")
  assert.equal(row.dataset.state, "answered")
  assert.equal(row.tabIndex, 0, "the row is keyboard reachable like every focus row")
  const find = (node: FakeEl, className: string): FakeEl | undefined => {
    if (node.className.split(" ").includes(className)) return node
    for (const child of node.children) {
      const hit = find(child, className)
      if (hit !== undefined) return hit
    }
    return undefined
  }
  assert.equal(find(row, "focus-orphan-question")?.textContent, "部署到哪台机器？", "the title is the question")
  assert.equal(find(row, "focus-orphan-answer")?.textContent, "staging-2", "the summary is the answer")
  assert.match(String(find(row, "focus-orphan-time")?.textContent), /\d\d:\d\d/u, "and the clock it closed")
  assert.equal(find(row, "focus-state"), undefined, "no state chip borrows the focus card's look")
})

test("the toggle unfolds the archive and keeps aria in step", async () => {
  const built = panel()
  built.serve([answeredQuestion("qst-1", "部署到哪台机器？", "staging-2")])
  await built.refreshFocus()
  const toggle = built.els.focusAnsweredToggle
  const list = built.els.focusAnsweredList
  toggle.fire("click")
  assert.equal(list.hidden, false, "one click unfolds the archive")
  assert.equal(toggle.getAttribute("aria-expanded"), "true")
  toggle.fire("click")
  assert.equal(list.hidden, true, "a second click folds it again")
  assert.equal(toggle.getAttribute("aria-expanded"), "false")
})

test("two reads rebuild the rows instead of stacking them", async () => {
  const built = panel()
  built.serve([answeredQuestion("qst-1", "部署到哪台机器？", "staging-2")])
  await built.refreshFocus()
  await built.refreshFocus()
  assert.equal(built.els.focusAnsweredList.children.length, 1, "the second read replaces the first row, never adds a twin")
  await built.refreshAnswered()
  await built.refreshAnswered()
  assert.equal(built.els.focusAnsweredList.children.length, 1, "the archive rebuilds from scratch on every read")
  const clicks = built.els.focusAnsweredToggle.handlers.get("click") ?? []
  assert.equal(clicks.length, 1, "the toggle is wired once, so one click is one flip")
})

test("an answered read that fails hides the block and leaves the error line alone", async () => {
  const built = panel()
  built.serve([answeredQuestion("qst-1", "部署到哪台机器？", "staging-2")])
  await built.refreshFocus()
  assert.equal(built.els.focusAnswered.hidden, false)
  built.breakAnswered()
  await built.refreshFocus()
  assert.equal(built.els.focusAnswered.hidden, true, "a failed read shows nothing rather than a stale count")
  assert.equal(built.els.focusError.hidden, true, "the focus error line belongs to the focus read, not to this one")
})

test("the archive never takes the focus list down with it", async () => {
  const built = panel()
  built.breakAnswered()
  built.serve([], [focusItem("foc-1", "把闸门跑一遍")])
  await built.refreshFocus()
  assert.equal(built.els.focusAnswered.hidden, true, "the archive stays out of the way")
  assert.equal(built.els.focusList.children.length, 1, "the focus snapshot still paints")
  const row = built.els.focusList.children[0] as FakeEl
  assert.equal(row.dataset.id, "foc-1")
  assert.equal(built.els.focusError.hidden, true, "and the panel reports no failure")
})

test("an answered read keeps the question's own line breaks for its detail", async () => {
  const built = panel()
  built.serve([answeredQuestion("qst-1", "第一段\n\n- 项一", "回答第一行\n回答第二行")])
  await built.refreshFocus()
  const items = built.state.answered as Array<Record<string, unknown>>
  assert.equal(items[0].text, "第一段\n\n- 项一", "the archive keeps the raw question text")
  assert.equal(items[0].answer, "回答第一行\n回答第二行", "and the raw answer")
  const row = built.els.focusAnsweredList.children[0] as FakeEl
  const find = (node: FakeEl, className: string): FakeEl | undefined => {
    if (node.className.split(" ").includes(className)) return node
    for (const child of node.children) {
      const hit = find(child, className)
      if (hit !== undefined) return hit
    }
    return undefined
  }
  assert.ok(!String(find(row, "focus-orphan-question")?.textContent).includes("\n"), "the folded row stays one line")
})

test("readFocusQuestions normalizes every field and readFocus attaches the non-empty list", () => {
  const built = panel()
  const parsedAnswered = built.readAnswered({ answered: [{ id: "q-o", text: "孤儿问句", answer: "答", status: "answered", orphan: true }] })
  assert.equal(parsedAnswered[0]?.orphan, true, "the answered reader carries the server orphan flag")
  const parsed = built.readFocusQuestions([
    {
      id: " q-1 ",
      text: " 部署到哪台机器？\n第二行 ",
      options: [" staging-2 ", "", 3],
      focusId: " foc-1 ",
      key: "where",
      askedAt: "2026-12-06T07:00:00.000Z",
      status: "answered",
      answer: " staging-2\n先别推 ",
      closedAt: "2026-12-06T07:30:00.000Z",
      closedReason: "answered",
    },
    { id: "", text: "没有 id" },
    { id: "q-2", text: "   " },
    null,
  ])
  assert.deepEqual(parsed, [
    {
      id: "q-1",
      text: "部署到哪台机器？\n第二行",
      options: ["staging-2"],
      askedAt: "2026-12-06T07:00:00.000Z",
      status: "answered",
      answer: "staging-2\n先别推",
      closedAt: "2026-12-06T07:30:00.000Z",
      closedReason: "answered",
      focusId: "foc-1",
    },
  ])
  assert.deepEqual(built.readFocusQuestions(null), [])
  const items = built.readFocus({
    items: [
      { ...focusItem("foc-1", "带问句"), questions: [{ id: "q-1", text: "问一句", status: "answered", answer: "答了" }] },
      { ...focusItem("foc-2", "空问句"), questions: [] },
    ],
  })
  assert.ok(items !== null)
  const carried = items[0] as { questions?: Array<Record<string, unknown>> }
  assert.equal(carried.questions?.length, 1, "a focus carries its answered questions")
  assert.equal(carried.questions?.[0]?.answer, "答了")
  assert.equal("questions" in (items[1] ?? {}), false, "an empty question list adds no key")
})

test("owned answered questions stay on their focus and keep the orphan fallback hidden", async () => {
  const built = panel()
  const question = answeredQuestion("qst-owned", "部署到哪台机器？", "staging-2", { focusId: "foc-1" })
  built.serve(
    [question],
    [{ ...focusItem("foc-1", "发版"), state: "done", questions: [question] }],
  )
  await built.refreshFocus()
  assert.equal(built.els.focusAnswered.hidden, true, "the orphan fallback stays out of the way")
  assert.equal(built.els.focusAnsweredList.children.length, 0, "no answered row is painted as its own group")
  assert.equal(built.els.focusAnsweredToggle.textContent, "未归属问句 0 条")
  assert.equal((built.state.focus as Array<Record<string, unknown>>)[0]?.questions instanceof Array, true)
  assert.equal((built.state.answered as Array<Record<string, unknown>>).length, 1, "the full answered list stays in state for deep links")
})

test("an answered question attached to a focus is excluded even when its focusId is empty", async () => {
  const built = panel()
  const question = answeredQuestion("qst-attached", "部署到哪台机器？", "staging-2")
  built.serve([question], [{ ...focusItem("foc-1", "发版"), questions: [question] }])
  await built.refreshFocus()
  assert.equal(built.els.focusAnswered.hidden, true, "item.questions wins over a missing focusId")
  assert.equal(built.els.focusAnsweredList.children.length, 0)
})

test("an answered question whose focus disappeared falls into the orphan fallback", async () => {
  const built = panel()
  built.serve(
    [answeredQuestion("qst-gone", "旧问句", "旧回答", { focusId: "foc-gone", orphan: true })],
    [focusItem("foc-1", "还在的 focus")],
  )
  await built.refreshFocus()
  assert.equal(built.els.focusAnswered.hidden, false)
  assert.equal(built.els.focusAnsweredToggle.textContent, "未归属问句 1 条")
  assert.equal(built.els.focusAnsweredList.children.length, 1)
  assert.equal((built.els.focusAnsweredList.children[0] as FakeEl).dataset.id, "qst-gone")
  assert.equal(built.els.focusList.children.length, 1, "the focus list still paints only its own row")
  assert.equal((built.els.focusList.children[0] as FakeEl).dataset.id, "foc-1")
})

test("an owned answered question older than the panel page stays out of the orphan fallback", async () => {
  const built = panel()
  built.serve(
    [answeredQuestion("qst-old-owned", "旧 focus 的问句", "旧回答", { focusId: "foc-older-than-page", orphan: false })],
    [focusItem("foc-1", "还在的 focus")],
  )
  await built.refreshFocus()
  assert.equal(built.els.focusAnswered.hidden, true, "an owned answer never masquerades as an orphan")
  assert.equal(built.els.focusAnsweredList.children.length, 0)
})
