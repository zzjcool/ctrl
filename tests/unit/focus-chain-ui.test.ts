import assert from "node:assert/strict"
import { test } from "node:test"
import { createChip } from "../../src/web/public/chip.js"
import { createDisclosure } from "../../src/web/public/disclosure.js"
import { paintMarkdownInline } from "../../src/web/public/markdown.js"
import { appSources } from "./app-source.ts"
import { installSnippetT } from "./i18n-snippet.ts"
installSnippetT()

const appJs = appSources()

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
  textContent = ""
  type = ""
  title = ""
  hidden = false
  tabIndex = -1
  readonly children: FakeEl[] = []
  readonly dataset: Record<string, string> = {}
  readonly attributes: Record<string, string> = {}
  readonly listeners = new Map<string, Array<(event: unknown) => void>>()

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

  addEventListener(name: string, handler: (event: unknown) => void): void {
    const list = this.listeners.get(name) ?? []
    list.push(handler)
    this.listeners.set(name, list)
  }

  find(predicate: (node: FakeEl) => boolean): FakeEl | undefined {
    if (predicate(this)) return this
    for (const child of this.children) {
      const hit = child.find(predicate)
      if (hit !== undefined) return hit
    }
    return undefined
  }
}

const fakeDocument = {
  createElement(tag: string) {
    return new FakeEl(tag)
  },
}

function sandboxSource(): string {
  return [
    constSource("const FOCUS_RANK"),
    constSource("const FOCUS_NEXT"),
    constSource("const FOCUS_FINISHED"),
    constSource("const FOCUS_STATE_LABEL"),
    constSource("const FOCUS_MAX"),
    "const FOCUS_CHAIN_DEPTH = 3",
    "const WORKER_TASK_CHARS = 40",
    "const expandedFocusJobs = new Set()",
    "let focusWorkerNotes = () => null",
    "const focusDrafts = new Map()",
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
    "return { readFocus, focusChainRows, focusItemEl, renderFocus }",
  ].join("\n\n")
}

interface PanelEls {
  focusList: FakeEl
  focusRun: FakeEl
  focusRunHead: FakeEl
  focusMore: FakeEl
  focusEmpty: FakeEl
  focusError: FakeEl
  focusCount: FakeEl
}

interface PanelSandbox {
  readFocus: (data: unknown) => Array<Record<string, any>> | null
  focusChainRows: (items: Array<Record<string, any>>) => Array<Record<string, any>>
  focusItemEl: (item: unknown, depth?: number) => FakeEl
  renderFocus: () => void
  state: Record<string, any>
  els: PanelEls
}

function panelSandbox(items: Array<Record<string, any>>, stateExtra: Record<string, any> = {}): PanelSandbox {
  const els: PanelEls = {
    focusList: new FakeEl("ul"),
    focusRun: new FakeEl("ul"),
    focusRunHead: new FakeEl("p"),
    focusMore: new FakeEl("p"),
    focusEmpty: new FakeEl("p"),
    focusError: new FakeEl("p"),
    focusCount: new FakeEl("span"),
  }
  const state = { focus: items, focusLoaded: true, focusError: false, focusOpen: null, ...stateExtra }
  const build = new Function("document", "state", "els", "createChip", "createDisclosure", "paintMarkdownInline", sandboxSource()) as (
    document: unknown,
    state: unknown,
    els: unknown,
    createChip: unknown,
    createDisclosure: unknown,
    paintMarkdownInline: unknown,
  ) => Omit<PanelSandbox, "state" | "els">
  return { ...build(fakeDocument, state, els, createChip, createDisclosure, paintMarkdownInline), state, els }
}

function card(id: string, _depth: number, children: string[] = [], extra: Record<string, unknown> = {}) {
  return { id, text: `事项 ${id}`, state: "open", updatedAt: "2026-11-24T10:00:00.000Z", parent: "", children, ...extra }
}

function renderedIds(list: FakeEl): string[] {
  return list.children.map((child) => child.dataset.id ?? child.textContent)
}

function depthOf(list: FakeEl, id: string): string | undefined {
  return list.children.find((child) => child.dataset.id === id)?.dataset.chainDepth
}

test("a three step chain renders oldest first, one row per step", () => {
  const panel = panelSandbox([
    card("foc-root", 0, ["foc-follow"]),
    card("foc-follow", 0, ["foc-last"], { parent: "foc-root" }),
    card("foc-last", 0, [], { parent: "foc-follow" }),
  ])
  panel.renderFocus()
  assert.deepEqual(renderedIds(panel.els.focusList), ["foc-root", "foc-follow", "foc-last"])
  assert.deepEqual(
    panel.els.focusList.children.map((child) => child.dataset.chainDepth),
    ["1", "2", "3"],
  )
  assert.equal(
    panel.els.focusList.children.some((child) => child.textContent === "…"),
    false,
    "nothing is folded at three levels",
  )
  const follow = panel.els.focusList.children[1] as FakeEl
  assert.equal(follow.className, "focus-item is-chain-child")
  assert.equal(panel.els.focusList.children[0]?.className, "focus-item")
})

test("a fourth step folds into a single ellipsis row", () => {
  const panel = panelSandbox([
    card("foc-root", 0, ["foc-follow"]),
    card("foc-follow", 0, ["foc-third"], { parent: "foc-root" }),
    card("foc-third", 0, ["foc-fourth"], { parent: "foc-follow" }),
    card("foc-fourth", 0, [], { parent: "foc-third" }),
  ])
  panel.renderFocus()
  assert.deepEqual(renderedIds(panel.els.focusList), ["foc-root", "foc-follow", "foc-third", "…"])
  const folded = panel.els.focusList.children[3] as FakeEl
  assert.equal(folded.className, "focus-chain-more")
  assert.equal(folded.textContent, "…")
  assert.equal(folded.dataset.chainDepth, "3")
  assert.equal(
    panel.els.focusList.children.some((child) => child.dataset.id === "foc-fourth"),
    false,
    "the fourth step never reaches the panel",
  )
  assert.equal(
    panel.els.focusList.children.some((child) => child.textContent.includes("事项 foc-fourth")),
    false,
  )
})

test("an orphan whose parent is gone starts its own chain instead of vanishing", () => {
  const panel = panelSandbox([
    card("foc-lonely", 0, [], { parent: "foc-gone" }),
    card("foc-follow", 0, [], { parent: "foc-lonely" }),
  ])
  panel.renderFocus()
  assert.deepEqual(renderedIds(panel.els.focusList), ["foc-lonely", "foc-follow"])
  assert.equal(depthOf(panel.els.focusList, "foc-lonely"), "1")
  assert.equal(depthOf(panel.els.focusList, "foc-follow"), "2")
})

test("blocked_by stays a side line on the card instead of joining the chain", () => {
  const panel = panelSandbox([
    card("foc-root", 0, ["foc-follow"]),
    card("foc-follow", 0, [], {
      parent: "foc-root",
      blockedBy: [{ kind: "job", id: "20261123T101010Z-abc123", met: false }],
    }),
  ])
  panel.renderFocus()
  assert.deepEqual(renderedIds(panel.els.focusList), ["foc-root", "foc-follow"], "the blockage adds no chain row")
  const follow = panel.els.focusList.children[1] as FakeEl
  assert.equal(follow.dataset.chainDepth, "2")
  const blocked = follow.find((node) => node.className === "focus-blocked")
  assert.ok(blocked !== undefined, "the card carries the blockage as text")
  assert.equal(blocked.textContent, "等 job abc123")
  assert.equal((panel.els.focusList.children[0] as FakeEl).find((node) => node.className === "focus-blocked"), undefined)
})

test("readFocus keeps parent, children and the resolved blocked refs", () => {
  const panel = panelSandbox([])
  const items = panel.readFocus({
    items: [
      {
        id: "foc-follow",
        text: "后续",
        state: "blocked",
        updatedAt: "2026-11-24T10:00:00.000Z",
        seq: 7,
        parent: "foc-root",
        children: ["foc-a", " foc-a ", 7, ""],
        blockedBy: [{ kind: "job", id: "20261123T101010Z-abc123", met: true, detail: "exit=0" }, { kind: 7 }],
        jobs: [],
        proposals: [],
      },
      { id: "foc-root", text: "根因", state: "open", parent: null, children: ["foc-follow"] },
    ],
  })
  assert.ok(items !== null)
  const follow = (items as Array<Record<string, any>>).find((entry) => entry.id === "foc-follow")
  assert.ok(follow !== undefined)
  assert.equal(follow.parent, "foc-root")
  assert.deepEqual(follow.children, ["foc-a"])
  assert.deepEqual(follow.blockedBy, [{ kind: "job", id: "20261123T101010Z-abc123", met: true }])
  const root = (items as Array<Record<string, any>>).find((entry) => entry.id === "foc-root")
  assert.equal(root?.parent, "", "a null parent reads as no parent")
  assert.deepEqual(root?.children, ["foc-follow"])
})

test("a satisfied blocked_by stops drawing the waiting line, a pending one still draws it", () => {
  const panel = panelSandbox([
    card("foc-met", 0, [], {
      blockedBy: [{ kind: "job", id: "20261123T101010Z-abc123", met: true }],
    }),
    card("foc-pending", 0, [], {
      blockedBy: [{ kind: "job", id: "20261123T101020Z-def456", met: false }],
    }),
    card("foc-mixed", 0, [], {
      blockedBy: [
        { kind: "job", id: "20261123T101010Z-abc123", met: true },
        { kind: "job", id: "20261123T101020Z-def456", met: false },
      ],
    }),
  ])
  panel.renderFocus()
  const rows = panel.els.focusList.children
  const rowOf = (id: string) => rows.find((row) => row.dataset.id === id)
  const met = rowOf("foc-met")
  assert.ok(met !== undefined)
  assert.equal(
    met.find((node) => node.className === "focus-blocked"),
    undefined,
    "a dependency that already met is no longer something to wait for",
  )
  const pending = rowOf("foc-pending")
  assert.ok(pending !== undefined)
  assert.equal(pending.find((node) => node.className === "focus-blocked")?.textContent, "等 job def456")
  const mixed = rowOf("foc-mixed")
  assert.ok(mixed !== undefined)
  assert.equal(
    mixed.find((node) => node.className === "focus-blocked")?.textContent,
    "等 job def456",
    "only the refs that are still pending reach the card",
  )
})

test("readFocus keeps review and the card labels it 待复核", () => {
  const panel = panelSandbox([])
  const items = panel.readFocus({ items: [{ id: "foc-review", text: "待复核示例", state: "review" }] })
  assert.ok(items !== null)
  const row = items.find((entry) => entry.id === "foc-review")
  assert.equal(row?.state, "review", "review is not folded into open")
  const card = panel.focusItemEl(row)
  assert.equal(card.dataset.state, "review")
  const chip = card.find((node) => node.className.split(" ").includes("focus-state"))
  assert.equal(chip?.textContent, "待复核", "the chip speaks Chinese instead of the raw state code")
})
