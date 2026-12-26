import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import { openFocusCount, upsertFocus } from "../../src/memory/focus.ts"
import { readCounts } from "../../src/server/counts-routes.ts"
import { HttpError } from "../../src/server/http.ts"
import { handleMemoryRoutes } from "../../src/server/memory-routes.ts"
import type { AppContext } from "../../src/server/routes.ts"
import { createChip } from "../../src/web/public/chip.js"
import { createDisclosure } from "../../src/web/public/disclosure.js"
import { paintMarkdownInline } from "../../src/web/public/markdown.js"
import { appSources } from "./app-source.ts"
import { rmTreeSync } from "../support/scratch.ts"
import { installSnippetT } from "./i18n-snippet.ts"
installSnippetT()

const appJs = appSources()

const OPEN_LIMIT = 128
const FINISHED_LIMIT = 60
const PANEL_ROWS = 50

const OPEN_STATES = ["open", "doing", "blocked", "review"] as const

const PANEL_URL = "/api/focus?view=panel&finished=0"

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
  const home = mkdtempSync(path.join(tmpdir(), "focus-limit-"))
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

async function call(h: Harness, method: string, query = "", body?: unknown): Promise<Reply> {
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
  await handleMemoryRoutes(fakeRequest(body), response, ctx, url, method, ["", "focus"])
  return { status, json: payload === "" ? {} : (JSON.parse(payload) as Record<string, any>) }
}

async function page(h: Harness, query = ""): Promise<Record<string, any>[]> {
  const reply = await call(h, "GET", query)
  assert.equal(reply.status, 200, JSON.stringify(reply.json))
  return reply.json.items as Record<string, any>[]
}

function liveId(index: number): string {
  return `foc-live-${String(index).padStart(2, "0")}`
}

function settledId(index: number): string {
  return `foc-settled-${String(index).padStart(2, "0")}`
}

function seed(h: Harness): void {
  for (let index = 0; index < OPEN_LIMIT; index += 1) {
    const state = OPEN_STATES[index % OPEN_STATES.length]
    upsertFocus(h.db, {
      id: liveId(index),
      text: `未完成 ${index}`,
      state,
      now: new Date(Date.UTC(2026, 11, 4, 0, 0, index)),
      ...(state === "doing" ? { evidence: ["测试用的在跑证据"] } : {}),
      ...(state === "blocked" ? { why: "测试用的阻塞原因" } : {}),
    })
  }
  for (let index = 0; index < FINISHED_LIMIT; index += 1) {
    upsertFocus(h.db, {
      id: settledId(index),
      text: `已完成 ${index}`,
      state: index % 2 === 0 ? "done" : "dropped",
      now: new Date(Date.UTC(2026, 11, 3, 0, 0, index)),
    })
  }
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
  readFocus: (data: unknown) => Array<Record<string, any>> | null
  refreshFocus: () => Promise<boolean>
  renderFocus: () => void
}

function panel(reply: unknown): Panel {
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
  const replies = new Map<string, unknown>([[PANEL_URL, reply]])
  const request = async (fullPath: string) => {
    calls.push(fullPath)
    const reply = replies.get(fullPath)
    assert.ok(reply !== undefined, `the panel asked for an unexpected path: ${fullPath}`)
    return reply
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

function unfinished(items: Array<Record<string, any>>): Array<Record<string, any>> {
  return items.filter((item) => item.state !== "done" && item.state !== "dropped")
}

test("the live list is no longer capped at 50, while finished rows stay paged", async () => {
  const h = harness()
  try {
    seed(h)
    const oldPage = await page(h, "?all=1&limit=50")
    assert.equal(oldPage.length, 50, "the old one page window is what dropped the rows past fifty")
    assert.ok(oldPage.length < OPEN_LIMIT, "the fixture has more live rows than the old window held")

    const live = await page(h, "?state=open,doing,blocked,review&limit=all")
    assert.equal(live.length, OPEN_LIMIT, "limit=all returns every live row, not the first fifty")
    assert.equal(unfinished(live).length, OPEN_LIMIT, "the live request carries only unfinished rows")
    assert.deepEqual(
      [...new Set(live.map((item) => item.state))].sort(),
      ["blocked", "doing", "open", "review"],
      "every unfinished state is asked for, review included",
    )

    const finished = await page(h, "?state=done,dropped&limit=50")
    assert.equal(finished.length, 50, "finished rows keep the fifty row page")
    assert.ok(
      finished.every((item) => item.state === "done" || item.state === "dropped"),
      "the finished page carries no live row",
    )

    const blocked = await page(h, "?state=blocked&limit=all")
    assert.ok(blocked.length > 0)
    assert.ok(blocked.every((item) => item.state === "blocked"), "a state filter says exactly which states come back")
  } finally {
    h.close()
  }
})

test("an unknown state is refused instead of silently returning the whole table", async () => {
  const h = harness()
  try {
    await assert.rejects(
      () => call(h, "GET", "?state=open,nonsense"),
      (error: unknown) => {
        assert.ok(error instanceof HttpError, "a bad state is a client error")
        assert.equal(error.status, 400)
        assert.match(error.message, /state must be one of/u)
        return true
      },
    )
  } finally {
    h.close()
  }
})

test("the panel holds every live row and reconciles its rows with the rail count", async () => {
  const h = harness()
  try {
    seed(h)
    const panelReply = await call(h, "GET", "?view=panel&finished=0")
    assert.equal(panelReply.status, 200)
    assert.equal(panelReply.json.workQueueLimit, 50, "the panel read carries the default work queue limit")
    const rawItems = panelReply.json.items as Array<Record<string, any>>
    const finished = await page(h, "?state=done,dropped&limit=all")
    const finishedTotal = typeof panelReply.json.finishedTotal === "number" ? panelReply.json.finishedTotal : finished.length
    assert.equal(finishedTotal, FINISHED_LIMIT, "the panel read counts every read finished row")
    const liveItems = unfinished(rawItems)
    assert.equal(liveItems.length, OPEN_LIMIT, "the panel read carries every live row")
    const built = panel({ items: liveItems, unreadCount: panelReply.json.unreadCount ?? 0, finishedTotal, workQueueLimit: panelReply.json.workQueueLimit })

    assert.equal(await built.refreshFocus(), true)
    assert.deepEqual(built.calls, [PANEL_URL], "one panel read carries the live rows and the finished total")

    const live = unfinished(built.state.focus)
    assert.equal(live.length, OPEN_LIMIT, "every live row survives the merge")
    const ids = new Set(built.state.focus.map((item: Record<string, any>) => item.id))
    for (let index = 0; index < OPEN_LIMIT; index += 1) {
      assert.ok(ids.has(liveId(index)), `${liveId(index)} fell outside the old fifty row window`)
    }
    assert.equal(built.state.focus.length, OPEN_LIMIT, "the live snapshot no longer mixes in the read finished page")
    assert.equal(built.state.focusDoneTotal, FINISHED_LIMIT, "the finished count rides the panel read")

    assert.equal(built.els.focusList.children.length, PANEL_ROWS, "the panel still caps how many rows it draws")
    const runRows = built.els.focusRun.children.length
    assert.ok(runRows > 0, "the doing rows sit in their own area above the capped list")
    assert.equal(String(built.els.focusRunHead.textContent), `在跑 ${unfinished(built.state.focus).filter((item) => item.state === "doing").length}`, "the pinned area names the doing rows it holds")
    assert.equal(built.els.focusMore.hidden, false)
    const rest = Number(/还有 (\d+) 条/u.exec(built.els.focusMore.textContent)?.[1])
    const reviewRows = built.els.focusReview.children.length
    assert.ok(reviewRows > 0, "the review rows sit in their own area above the capped list")
    assert.equal(
      PANEL_ROWS + rest + runRows + reviewRows,
      OPEN_LIMIT,
      "the note counts the live rows that do not fit; the 在跑 and 待复核 rows are drawn above it",
    )

    const ctx = { agentHome: h.home, memory: { handle: () => h.db } } as unknown as AppContext
    const counts = readCounts(ctx)
    assert.equal(counts.focus.known, true)
    assert.equal(counts.focus.count, openFocusCount(h.db))
    assert.equal(
      PANEL_ROWS + rest + runRows + reviewRows,
      counts.focus.count,
      "the rows on screen, the pinned rows and the rows the note counts are exactly the number #focus-count paints",
    )
  } finally {
    h.close()
  }
})
