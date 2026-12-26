import assert from "node:assert/strict"
import { test } from "node:test"
import { createChip } from "../../src/web/public/chip.js"
import { FOCUS_MAX } from "../../src/web/public/constants.js"
import { createDisclosure } from "../../src/web/public/disclosure.js"
import { paintMarkdownInline } from "../../src/web/public/markdown.js"
import { appSources } from "./app-source.ts"
import { installSnippetT } from "./i18n-snippet.ts"
installSnippetT()

const appJs = appSources()
const PANEL_URL = "/api/focus?view=panel&finished=0"

function functionSource(name: string): string {
  const marker = `function ${name}(`
  const at = appJs.indexOf(marker)
  assert.ok(at >= 0, `app.js is missing function ${name}`)
  const start = at >= 6 && appJs.slice(at - 6, at) === "async " ? at - 6 : at
  const open = appJs.indexOf("{", at)
  let depth = 0
  for (let index = open; index < appJs.length; index += 1) {
    const char = appJs[index]
    if (char === "{") depth += 1
    if (char === "}") depth -= 1
    if (depth === 0) return appJs.slice(start, index + 1)
  }
  return assert.fail(`function ${name} never closes`)
}

function constSource(head: string): string {
  const match = new RegExp(`^${head} = .*$`, "m").exec(appJs)
  assert.ok(match !== null, `app.js is missing ${head}`)
  return match[0]
}

const sandboxSource = [
  constSource("const FOCUS_RANK"),
  constSource("const FOCUS_NEXT"),
  constSource("const FOCUS_MAX"),
  constSource("const FOCUS_CHAIN_DEPTH"),
  constSource("const FOCUS_FINISHED"),
  constSource("const FOCUS_STATE_LABEL"),
  constSource("const expandedFocusJobs"),
  constSource("let focusWorkerNotes"),
  constSource("const pad2"),
  constSource("const focusDrafts"),
  constSource("let focusBusy"),
  constSource("const countText"),
  functionSource("el"),
  functionSource("oneLine"),
  functionSource("numberOf"),
  functionSource("toDate"),
  functionSource("isFocusFinished"),
  functionSource("normalizeFocusState"),
  functionSource("readFocusJobs"),
  functionSource("readFocusParent"),
  functionSource("readFocusIds"),
  functionSource("readFocusLedger"),
  functionSource("readFocusRevisions"),
  functionSource("readFocusBlocked"),
  functionSource("readFocusQuestions"),
  functionSource("readFocusWaitingOn"), functionSource("readFocus"),
  functionSource("readFocusTexts"),
  functionSource("shortJobId"),
  functionSource("shortTask"),
  functionSource("focusJobsEl"),
  functionSource("focusStageEl"),
  functionSource("readStageNames"),
  functionSource("focusStageBarsEl"),
  functionSource("focusStageSegState"),
  functionSource("focusCardStageInfo"),
  functionSource("focusStageInfo"),
  functionSource("focusCardDecorate"),
  functionSource("focusCardJumpEl"),
  functionSource("focusCardAckEl"),
  functionSource("focusCardActionsEl"),
  functionSource("readPreviousFocusCards"),
  functionSource("readStages"),
  functionSource("focusItemEl"),
  functionSource("focusGoalEl"),
  functionSource("focusBlockedEl"),
  functionSource("focusNotesEl"),
  functionSource("focusCardNotes"),
  functionSource("focusCardText"),
  functionSource("focusCardChipEl"),
  functionSource("focusCardBandEl"),
  functionSource("focusCardEl"),
  functionSource("timeLabel"),
  functionSource("dayKey"),
  functionSource("absoluteTime"),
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
  functionSource("refreshAnswered"),
  functionSource("focusLoadErrorText"),
  functionSource("refreshFocus"),
  "return { refreshFocus, renderFocus }",
].join("\n\n")

class FakeEl {
  readonly tagName: string
  className = ""
  textContent = ""
  type = ""
  title = ""
  hidden = false
  tabIndex = -1
  readonly children: FakeEl[] = []
  readonly dataset: Record<string, string> = {}
  readonly attributes: Record<string, string> = {}

  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
  }

  append(...nodes: FakeEl[]): void {
    this.children.push(...nodes)
  }

  appendChild(node: FakeEl): FakeEl {
    this.children.push(node)
    return node
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value
  }

  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null
  }

  addEventListener(): void {}
}

const fakeDocument = {
  createElement(tag: string) {
    return new FakeEl(tag)
  },
}

interface PanelEls {
  focusList: FakeEl
  focusRun: FakeEl
  focusRunHead: FakeEl
  focusReview: FakeEl
  focusReviewHead: FakeEl
  focusMore: FakeEl
  focusEmpty: FakeEl
  focusError: FakeEl
  focusCount: FakeEl
}

interface Panel {
  state: Record<string, any>
  els: PanelEls
  calls: string[]
  refreshFocus: () => Promise<boolean>
  renderFocus: () => void
}

function panel(reply: () => unknown): Panel {
  const els: PanelEls = {
    focusList: new FakeEl("ul"),
    focusRun: new FakeEl("ul"),
    focusRunHead: new FakeEl("p"),
    focusReview: new FakeEl("ul"),
    focusReviewHead: new FakeEl("p"),
    focusMore: new FakeEl("p"),
    focusEmpty: new FakeEl("p"),
    focusError: new FakeEl("p"),
    focusCount: new FakeEl("span"),
  }
  const state: Record<string, any> = { focus: [], focusLoaded: false, focusError: false }
  const calls: string[] = []
  const request = async (fullPath: string) => {
    calls.push(fullPath)
    assert.equal(fullPath, PANEL_URL)
    return reply()
  }
  const build = new Function("document", "state", "els", "request", "FOCUS_API", "createChip", "createDisclosure", "paintMarkdownInline", sandboxSource) as (
    document: unknown,
    state: unknown,
    els: unknown,
    request: unknown,
    focusApi: string,
    createChip: unknown,
    createDisclosure: unknown,
    paintMarkdownInline: unknown,
  ) => Omit<Panel, "state" | "els" | "calls">
  const api = build(fakeDocument, state, els, request, "/api/focus", createChip, createDisclosure, paintMarkdownInline)
  return { ...api, state, els, calls }
}

function openItems(count: number): Array<Record<string, unknown>> {
  const items: Array<Record<string, unknown>> = []
  for (let index = 0; index < count; index += 1) {
    items.push({
      id: `foc-open-${String(index).padStart(2, "0")}`,
      text: `待做 ${index}`,
      state: "open",
      updatedAt: `2026-12-01T00:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`,
    })
  }
  return items
}

test("the default panel limit falls back to 50", async () => {
  assert.equal(FOCUS_MAX, 50, "the client fallback matches the new default work queue limit")
  const items = openItems(55)
  const built = panel(() => ({ items, unreadCount: 0, finishedTotal: 0 }))
  assert.equal(await built.refreshFocus(), true)
  assert.equal(built.state.workQueueLimit, undefined)
  assert.equal(built.els.focusList.children.length, 50, "the panel falls back to fifty rows when the reply omits the limit")
  assert.equal(built.els.focusMore.hidden, false)
  assert.equal(built.els.focusMore.textContent, "还有 5 条被挤在下面（面板最多 50 条）")
})

test("the panel caps rendered rows at the workQueueLimit from the reply", async () => {
  const items = openItems(3)
  let payload: Record<string, unknown> = { items, unreadCount: 0, finishedTotal: 0, workQueueLimit: 2 }
  const built = panel(() => payload)
  assert.equal(await built.refreshFocus(), true)
  assert.equal(built.state.workQueueLimit, 2)
  assert.equal(built.els.focusList.children.length, 2, "only the configured number of rows is drawn")
  assert.equal(built.els.focusMore.hidden, false)
  assert.equal(built.els.focusMore.textContent, "还有 1 条被挤在下面（面板最多 2 条）")
  assert.deepEqual(built.calls, [PANEL_URL])

  payload = { items, unreadCount: 0, finishedTotal: 0, workQueueLimit: 50 }
  assert.equal(await built.refreshFocus(), true)
  assert.equal(built.state.workQueueLimit, 50)
  assert.equal(built.els.focusList.children.length, 3, "raising the limit brings the hidden rows back")
  assert.equal(built.els.focusMore.hidden, true)
  assert.equal(built.els.focusMore.textContent, "")

  payload = { items, unreadCount: 0, finishedTotal: 0 }
  assert.equal(await built.refreshFocus(), true)
  assert.equal(built.state.workQueueLimit, undefined, "a reply without the limit resets to the fallback")
  assert.equal(built.els.focusList.children.length, 3)
  assert.equal(built.els.focusMore.hidden, true)
})
