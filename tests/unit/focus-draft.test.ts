import assert from "node:assert/strict"
import { test } from "node:test"
import { createChip } from "../../src/web/public/chip.js"
import { createDisclosure } from "../../src/web/public/disclosure.js"
import { paintMarkdownInline } from "../../src/web/public/markdown.js"
import { setBusy } from "../../src/web/public/web-utils.js"
import { appSources } from "./app-source.ts"
import { installSnippetT } from "./i18n-snippet.ts"
installSnippetT()

const scope = globalThis as unknown as Record<string, unknown>
if (scope.document === undefined) scope.document = { getElementById: () => null, documentElement: null }
if (scope.window === undefined) scope.window = { matchMedia: () => null }
const prose = (await import(new URL("../../src/web/public/prose.js", import.meta.url).href)) as Record<string, any>
const renderProse = prose.renderProse as (container: unknown, text: unknown) => void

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
  innerHTML = ""
  title = ""
  hidden = false
  tabIndex = -1
  value = ""
  type = ""
  disabled = false
  selectionStart = 0
  selectionEnd = 0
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

  append(...nodes: FakeEl[]): void {
    for (const node of nodes) this.children.push(node)
  }

  appendChild(node: FakeEl): FakeEl {
    this.children.push(node)
    return node
  }

  get classList(): { toggle: (name: string, on: boolean) => void } {
    return {
      toggle: (name: string, on: boolean) => {
        const names = this.className.split(" ").filter((entry) => entry !== "" && entry !== name)
        this.className = (on ? [...names, name] : names).join(" ")
      },
    }
  }

  querySelectorAll(_selector: string): FakeEl[] {
    return []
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

  setSelectionRange(start: number, end: number): void {
    this.selectionStart = start
    this.selectionEnd = end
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
  drafts: Map<string, { value: string; start: number; end: number }>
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
    "focusStageBarsEl", "focusStageSegState",
    "focusCardStageInfo", "focusStageInfo",
    "focusCardDecorate",
    "focusCardBandEl",
    "focusCardJumpEl",
    "focusCardAckEl",
    "focusCardActionsEl",
    "focusCardText",
    "focusCardChipEl",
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
    "const expandedFocusJobs",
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
    "return { readFocus, renderFocus, drafts: focusDrafts }",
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
  const request = (path: string, options?: { method?: string; body?: unknown }) => {
    sent.push({ path, method: options?.method ?? "GET", body: options?.body })
    return Promise.resolve({})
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
    "renderProse",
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
    renderProse: (container: unknown, text: unknown) => void,
  ) => Panel
  const messageOf = (error: unknown) => (error && typeof (error as { message?: string }).message === "string" ? String((error as { message: string }).message) : String(error))
  const api = build(fakeDocument, state, els, request, () => undefined, messageOf, "/api/focus", "/api/questions", createChip, createDisclosure, setBusy, paintMarkdownInline, renderProse)
  return { ...api, state, els, sent }
}

function question(text: string, options: string[] = []): Record<string, unknown> {
  return { text, options, askedAt: "2026-11-24T10:00:00.000Z", status: "open" }
}

function waitingItem(id: string, ref: string, text: string): Record<string, unknown> {
  return {
    id,
    text,
    state: "blocked",
    updatedAt: "2026-11-24T10:00:00.000Z",
    children: [],
    jobs: [],
    blockedBy: [{ kind: "user", id: ref, met: false, question: question(text) }],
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

function answerBlock(built: Panel, questionId: string): FakeEl {
  for (const row of built.els.focusWait.children) {
    const hit = row.select("focus-answer").find((node) => node.dataset.questionId === questionId)
    if (hit !== undefined) return hit
  }
  return assert.fail(`no answer block carries question ${questionId}`)
}

function replyInput(built: Panel, questionId: string): FakeEl {
  const input = answerBlock(built, questionId).select("focus-reply-input")[0]
  if (input !== undefined) return input
  return assert.fail(`no answer field carries question ${questionId}`)
}

function replyForm(built: Panel, questionId: string): FakeEl {
  const form = answerBlock(built, questionId).select("focus-reply")[0]
  if (form !== undefined) return form
  return assert.fail(`no answer form carries question ${questionId}`)
}

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

test("a half-typed answer survives the panel rebuilding itself", () => {
  const built = loaded([waitingItem("foc-q", "q-1", "要不要推？")])
  const input = replyInput(built, "q-1")
  input.value = "我要回答一半的内容"
  input.fire("input")
  built.renderFocus()
  const after = replyInput(built, "q-1")
  assert.equal(after, input, "the unchanged row keeps its input node across a refresh")
  assert.equal(after.value, "我要回答一半的内容", "the typed draft stays in the field")
})

test("the caret stays where the typist left it", () => {
  const built = loaded([waitingItem("foc-q", "q-1", "要不要推？")])
  const input = replyInput(built, "q-1")
  input.value = "先别推，等我看看"
  input.setSelectionRange(4, 6)
  input.fire("input")
  built.renderFocus()
  const after = replyInput(built, "q-1")
  assert.equal(after.value, "先别推，等我看看")
  assert.equal(after.selectionStart, 4, "the caret does not jump to the end")
  assert.equal(after.selectionEnd, 6, "a selection stays a selection")
})

test("answering for real drops the draft", async () => {
  const built = loaded([waitingItem("foc-q", "q-1", "要不要推？")])
  const input = replyInput(built, "q-1")
  input.value = "先别推"
  input.fire("input")
  assert.equal(built.drafts.size, 1, "typing left a draft")
  replyForm(built, "q-1").fire("submit")
  await tick()
  assert.deepEqual(built.sent.map((entry) => entry.path), ["/api/questions/q-1/answer"])
  assert.equal(built.drafts.has("q-1"), false, "a sent answer is not a draft any more")
  built.renderFocus()
  assert.equal(replyInput(built, "q-1").value, "", "a stale read cannot resurrect what was sent")
})

test("closing the question drops the draft too", async () => {
  const built = loaded([waitingItem("foc-q", "q-1", "要不要推？")])
  const input = replyInput(built, "q-1")
  input.value = "算了不写了"
  input.fire("input")
  const close = answerBlock(built, "q-1").select("focus-close")[0]
  assert.ok(close !== undefined)
  close.fire("click")
  await tick()
  assert.deepEqual(built.sent.map((entry) => entry.path), ["/api/questions/q-1/withdraw"])
  assert.equal(built.drafts.has("q-1"), false, "a withdrawn question keeps no draft")
})

test("two questions keep their own drafts", () => {
  const built = loaded([waitingItem("foc-a", "q-1", "先做哪个？"), waitingItem("foc-b", "q-2", "发不发版？")])
  const first = replyInput(built, "q-1")
  const second = replyInput(built, "q-2")
  first.value = "先做甲"
  first.fire("input")
  second.value = "发"
  second.fire("input")
  built.renderFocus()
  assert.equal(replyInput(built, "q-1").value, "先做甲")
  assert.equal(replyInput(built, "q-2").value, "发")
})

test("an emptied field leaves no draft behind", () => {
  const built = loaded([waitingItem("foc-q", "q-1", "要不要推？")])
  const input = replyInput(built, "q-1")
  input.value = "写了一半"
  input.fire("input")
  input.value = ""
  input.fire("input")
  built.renderFocus()
  assert.equal(built.drafts.size, 0, "an empty field is not something to keep")
  assert.equal(replyInput(built, "q-1").value, "")
})
