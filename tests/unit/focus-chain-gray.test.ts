import assert from "node:assert/strict"
import { mkdtempSync, readFileSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { openMemoryDb } from "../../src/memory/db.ts"
import { handleMemoryRoutes } from "../../src/server/memory-routes.ts"
import type { AppContext } from "../../src/server/routes.ts"
import { createChip } from "../../src/web/public/chip.js"
import { createDisclosure } from "../../src/web/public/disclosure.js"
import { paintMarkdownInline } from "../../src/web/public/markdown.js"
import { appSources } from "./app-source.ts"
import { rmTreeSync } from "../support/scratch.ts"
import { installSnippetT } from "./i18n-snippet.ts"
installSnippetT()

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const appJs = appSources()
const appCss = readFileSync(path.join(repoRoot, "src/web/public/styles.css"), "utf8")

interface Harness {
  db: DatabaseSync
  home: string
  close(): void
}

interface Reply {
  status: number
  json: Record<string, any>
}

function harness(): Harness {
  const home = mkdtempSync(path.join(tmpdir(), "focus-chain-gray-"))
  return {
    db: openMemoryDb(":memory:"),
    home,
    close() {
      this.db.close()
      rmTreeSync(home)
    },
  }
}

function fakeRequest(body: unknown): IncomingMessage {
  const text = body === undefined ? "" : JSON.stringify(body)
  const chunks = text === "" ? [] : [Buffer.from(text, "utf8")]
  return {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  } as unknown as IncomingMessage
}

async function call(h: Harness, method: string, segments: string[], query = "", body?: unknown): Promise<Reply> {
  let status = 0
  let payload = ""
  const raw = {
    writableEnded: false,
    writeHead(code: number) {
      status = code
      return raw
    },
    end(chunk?: string) {
      payload = typeof chunk === "string" ? chunk : ""
      raw.writableEnded = true
      return raw
    },
  }
  const response = raw as unknown as ServerResponse
  const ctx = { agentHome: h.home, memory: { handle: () => h.db } } as unknown as AppContext
  const url = new URL(`http://127.0.0.1/api/focus${query}`)
  await handleMemoryRoutes(fakeRequest(body), response, ctx, url, method, segments)
  return { status, json: payload === "" ? {} : (JSON.parse(payload) as Record<string, any>) }
}

function withFocusTitle(body: Record<string, unknown>): Record<string, unknown> {
  if (body.id !== undefined || body.title !== undefined || typeof body.text !== "string") return body
  return { ...body, title: body.text.split("\n")[0].slice(0, 40) }
}

function postFocus(h: Harness, body: Record<string, unknown>): Promise<Reply> {
  return call(h, "POST", ["", "focus"], "", withFocusTitle(body))
}

async function create(h: Harness, text: string, extra: Record<string, unknown> = {}): Promise<string> {
  const reply = await postFocus(h, { text, accept: `${text} 做完`, ...extra })
  assert.equal(reply.status, 200, JSON.stringify(reply.json))
  return reply.json.item.id as string
}

async function panelItems(h: Harness, query = ""): Promise<Record<string, any>[]> {
  const reply = await call(h, "GET", ["", "focus"], query)
  assert.equal(reply.status, 200, JSON.stringify(reply.json))
  return reply.json.items as Record<string, any>[]
}

async function focusRow(h: Harness, id: string): Promise<Record<string, any>> {
  const row = (await panelItems(h)).find((item) => item.id === id)
  assert.ok(row !== undefined, `focus ${id} must be on the panel`)
  return row as Record<string, any>
}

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
  functionSource("focusStageBarsEl"), functionSource("focusStageSegState"),
  functionSource("focusCardStageInfo"), functionSource("focusStageInfo"),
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
  "return { readFocus, focusChainRows, refreshFocus, renderFocus }",
].join("\n\n")

class FakeEl {
  readonly tagName: string
  className = ""
  textContent = ""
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

interface Panel {
  state: Record<string, any>
  els: Record<string, FakeEl>
  calls: string[]
  readFocus: (data: unknown) => Array<Record<string, any>> | null
  focusChainRows: (items: Array<Record<string, any>>) => Array<Record<string, any>>
  refreshFocus: () => Promise<boolean>
  renderFocus: () => void
}

function panel(reply: unknown = null): Panel {
  const els = {
    focusList: new FakeEl("ul"),
    focusRun: new FakeEl("ul"),
    focusRunHead: new FakeEl("p"),
    focusMore: new FakeEl("p"),
    focusEmpty: new FakeEl("p"),
    focusError: new FakeEl("p"),
    focusCount: new FakeEl("span"),
  }
  const state: Record<string, any> = { focus: [], focusLoaded: false, focusError: false, focusOpen: null }
  const calls: string[] = []
  const request = async (fullPath: string) => {
    calls.push(fullPath)
    const value = typeof reply === "function" ? (reply as (path: string) => unknown)(fullPath) : reply
    return value
  }
  const build = new Function(
    "document",
    "state",
    "els",
    "request",
    "FOCUS_API",
    "createChip",
    "createDisclosure",
    "paintMarkdownInline",
    sandboxSource,
  ) as (
    document: unknown,
    state: unknown,
    els: unknown,
    request: unknown,
    focusApi: string,
    createChip: unknown,
    createDisclosure: unknown,
    paintMarkdownInline: unknown,
  ) => Omit<
    Panel,
    "state" | "els" | "calls"
  >
  const api = build(fakeDocument, state, els, request, "/api/focus", createChip, createDisclosure, paintMarkdownInline)
  return { ...api, state, els, calls }
}

function loadedPanel(items: Array<Record<string, any>>): Panel {
  const built = panel()
  const parsed = built.readFocus({ items })
  assert.ok(parsed !== null)
  built.state.focus = parsed
  built.state.focusLoaded = true
  built.renderFocus()
  return built
}

function rows(list: FakeEl): FakeEl[] {
  return list.children
}

function rowById(list: FakeEl, id: string): FakeEl | undefined {
  return rows(list).find((row) => row.dataset.id === id)
}

test("the finished mark dims the row without moving it", () => {
  const rule = /\.focus-item\.is-finished\s*\{([^}]*)\}/.exec(appCss)
  const text = /\.focus-item\.is-finished\s+\.focus-text\s*\{([^}]*)\}/.exec(appCss)
  assert.ok(text !== null, "the finished row has to mark its text")
  const textBody = String(text[1])
  assert.match(textBody, /line-through/)
  const rung = /color:\s*var\((--[a-z0-9-]+)\)/.exec(textBody)
  assert.ok(rung !== null, "the finished row has to dim, and it dims by stepping its ink down a rung")
  assert.ok(
    ["--fg-muted", "--fg-faint"].includes(String(rung[1])),
    `the finished row reads ${rung[1]}, which is not a rung below the --fg-body a live row reads`,
  )
  if (rule !== null) {
    assert.equal(/opacity/.test(String(rule[1])), false, "a row may not dim itself with opacity: opacity is unmeasurable, so no guard can hold it above the text floor")
    assert.equal(/margin|padding|width|height|position/.test(String(rule[1])), false, "the mark must not move the row")
  }
  assert.equal(
    /margin|padding|width|height|position/.test(textBody),
    false,
    "striking the text must not resize the row",
  )
})

test("a dropped follow-up stays in the parent's children while the default panel hides the row", async () => {
  const h = harness()
  try {
    const root = await create(h, "根因：链上后续没人收尾")
    const follow = await create(h, "后续：补一条灰显", { parent: root })
    const droppedReply = await postFocus(h, { id: follow, state: "dropped", reason: "方向作废" })
    assert.equal(droppedReply.status, 200, JSON.stringify(droppedReply.json))
    assert.equal(droppedReply.json.item.state, "dropped")

    const row = await focusRow(h, root)
    assert.deepEqual(row.children, [follow], "归属是永久的，终态也不剔除")

    const hidden = (await panelItems(h)).map((item) => item.id)
    assert.equal(hidden.includes(follow), false, "the default panel keeps finished rows out of the list")

    const full = await panelItems(h, "?all=1&limit=50")
    const dropped = full.find((item) => item.id === follow)
    assert.ok(dropped !== undefined, "the full list still carries the dropped row so the chain can draw it")
    assert.equal(dropped.state, "dropped")
    assert.deepEqual(dropped.children, [])
  } finally {
    h.close()
  }
})

test("a dropped follow-up still draws on the chain, marked as finished", () => {
  const built = loadedPanel([
    { id: "foc-root", text: "根因", state: "open", parent: "", children: ["foc-dropped"] },
    { id: "foc-dropped", text: "后续：不做了", state: "dropped", parent: "foc-root", children: [] },
  ])
  assert.deepEqual(
    rows(built.els.focusList as FakeEl).map((row) => row.dataset.id),
    ["foc-root", "foc-dropped"],
    "the dropped follow-up is not hidden and not removed from the chain",
  )
  const dropped = rowById(built.els.focusList as FakeEl, "foc-dropped")
  assert.ok(dropped !== undefined)
  assert.equal(dropped.className, "focus-item is-chain-child is-finished")
  assert.equal(dropped.dataset.chainDepth, "2")
  assert.equal(dropped.dataset.state, "dropped", "the state survives the frontend normalizer")
  assert.match(String(dropped.getAttribute("aria-label")), /已放弃/)
  assert.equal(dropped.title, "", "finished focus cards carry no native title")
  assert.equal(rowById(built.els.focusList as FakeEl, "foc-root")?.className, "focus-item")
})

test("a done follow-up draws on the chain, marked as finished", () => {
  const built = loadedPanel([
    { id: "foc-root", text: "根因", state: "doing", parent: "", children: ["foc-done"] },
    { id: "foc-done", text: "后续：做完了", state: "done", parent: "foc-root", children: [] },
  ])
  const run = built.els.focusRun as FakeEl
  const done = rowById(run, "foc-done")
  assert.ok(done !== undefined, "the done follow-up still reaches the chain")
  assert.equal(done.className, "focus-item is-chain-child is-finished")
  assert.equal(done.dataset.chainDepth, "2")
  assert.match(String(done.getAttribute("aria-label")), /已完成/)
  assert.deepEqual(rows(built.els.focusList as FakeEl), [], "a chain rooted in 在跑 does not draw again in the list")
})

test("open and doing follow-ups carry no finished mark", () => {
  const built = loadedPanel([
    { id: "foc-root", text: "根因", state: "open", parent: "", children: ["foc-open", "foc-doing"] },
    { id: "foc-open", text: "后续：还在排队", state: "open", parent: "foc-root", children: [] },
    { id: "foc-doing", text: "后续：正在做", state: "doing", parent: "foc-root", children: [] },
  ])
  const open = rowById(built.els.focusList as FakeEl, "foc-open")
  const doing = rowById(built.els.focusList as FakeEl, "foc-doing")
  assert.equal(open?.className, "focus-item is-chain-child")
  assert.equal(doing?.className, "focus-item is-chain-child")
  assert.equal(open?.className.includes("is-finished"), false)
  assert.equal(doing?.className.includes("is-finished"), false)
  assert.equal(open?.getAttribute("aria-label"), null)
  assert.equal(doing?.getAttribute("aria-label"), null)
})

test("the finished mark leaves the nesting and the folding alone", () => {
  const built = loadedPanel([
    { id: "foc-root", text: "根因", state: "open", parent: "", children: ["foc-second"] },
    { id: "foc-second", text: "后续：已放弃", state: "dropped", parent: "foc-root", children: ["foc-third"] },
    { id: "foc-third", text: "再后续：还在做", state: "doing", parent: "foc-second", children: ["foc-fourth"] },
    { id: "foc-fourth", text: "第四步：被折叠", state: "open", parent: "foc-third", children: [] },
  ])
  assert.deepEqual(
    rows(built.els.focusList as FakeEl).map((row) => row.dataset.id ?? row.textContent),
    ["foc-root", "foc-second", "foc-third", "…"],
    "a finished middle still nests the rest of the chain under it",
  )
  assert.deepEqual(
    rows(built.els.focusList as FakeEl).map((row) => row.dataset.chainDepth),
    ["1", "2", "3", "3"],
  )
  assert.equal(rowById(built.els.focusList as FakeEl, "foc-second")?.className, "focus-item is-chain-child is-finished")
  assert.equal(rowById(built.els.focusList as FakeEl, "foc-third")?.className, "focus-item is-chain-child")
})

test("a dropped chain head starts no chain, so finished work never tops the panel", () => {
  const built = loadedPanel([
    { id: "foc-dropped-head", text: "放弃的根", state: "dropped", parent: "", children: [] },
    { id: "foc-root", text: "活着的根", state: "open", parent: "", children: [] },
  ])
  assert.deepEqual(
    rows(built.els.focusList as FakeEl).map((row) => row.dataset.id),
    ["foc-root"],
    "a finished chain head has no chain to belong to, so it stays off the panel",
  )
})

test("the panel asks for the finished follow-ups, then dims them from the same snapshot", async () => {
  const h = harness()
  try {
    const root = await create(h, "根因：面板要拉全量")
    const follow = await create(h, "后续：放弃掉", { parent: root })
    const droppedReply = await postFocus(h, { id: follow, state: "dropped", reason: "不值得做" })
    assert.equal(droppedReply.status, 200, JSON.stringify(droppedReply.json))
    const reply = await call(h, "GET", ["", "focus"], "?all=1&limit=50")
    const built = panel(() => ({ items: reply.json.items as Array<Record<string, any>> }))
    assert.equal(await built.refreshFocus(), true)
    assert.deepEqual(built.calls, ["/api/focus?view=panel&finished=0"], "one panel read carries the live rows and the finished total")
    assert.deepEqual(
      rows(built.els.focusList as FakeEl).map((row) => row.dataset.id),
      [root, follow],
      "the dropped follow-up comes straight out of the panel snapshot",
    )
    const dropped = rowById(built.els.focusList as FakeEl, follow)
    assert.equal(dropped?.className, "focus-item is-chain-child is-finished")
    assert.equal(dropped?.dataset.state, "dropped")
    assert.equal(
      built.els.focusCount.textContent,
      "",
      "the panel no longer paints the counter: the counts reply owns that number, and it leaves the dropped row out",
    )
  } finally {
    h.close()
  }
})
