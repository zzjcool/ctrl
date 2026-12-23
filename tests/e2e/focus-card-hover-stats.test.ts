import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { createActorFocus, updateActorFocusStatus } from "../../src/memory/focus-actor-ledger.ts"
import { recordLlmRequest } from "../../src/memory/llm-requests.ts"
import {
  closeChrome,
  connect,
  consoleErrors,
  freePort,
  openPage,
  sleep,
  spawnChrome,
  waitForSocket,
  type Devtools,
  type PageContext,
  type Viewport,
} from "../support/cdp-page.ts"
import { rmTree } from "../support/scratch.ts"

const RUN_ONE = "foc-hover-run-one"
const RUN_TWO = "foc-hover-run-two"
const DONE_ONE = "foc-hover-done"
const QUEUED_ONE = "foc-hover-queued"
const TITLE_TIP_ID = "focus-card-title-tip"
const TEXT_TIP_ID = "focus-card-text-tip"
const STATS_TIP_ID = "focus-card-stats-tip"
const RUN_ONE_TITLE = "在跑 Focus：标题与内容分成两个独立提示，完整标题一直保留到最后一个字，不被截断"
const RUN_ONE_TAIL = "尾巴正文必须原样出现在内容提示里"
const RUN_ONE_GOAL = [
  "验证运行中卡片的实时速率、已消耗 token 与已执行时间。",
  "第一段：hover 标题只显示完整标题，hover 内容只显示完整内容，两者分开且不叠加。",
  "第二段：正文很长时要在内容提示里换行，不能出现省略号或者丢字。",
  "第三段：hover 任何区域都不显示统计数字，统计只放在状态区点击后的浮层里。",
  RUN_ONE_TAIL,
].join("\n")
const RUN_TWO_TITLE = "在跑 Focus：第二张卡片"
const RUN_TWO_GOAL = "验证移入另一张卡片时只切换当前提示且仍只有一个可见浮层。"
const DONE_TITLE = "已完成 Focus：状态区点击显示总消耗与总耗时"
const DONE_SUMMARY = "focus foc-hover-done done: 已实现并上线，完整交付说明不能截断，最后一句也要看得见。"
const QUEUED_TITLE = "排队 Focus：无用量仍有完整标题与内容提示"
const QUEUED_GOAL = "验证没有用量统计的卡片仍然展示完整标题与内容。"
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false }
const WIDE: Viewport = { width: 1440, height: 900, mobile: false }
const MOBILE: Viewport = { width: 390, height: 844, mobile: true }

interface Fixture {
  root: string
  workspace: string
  profile: string
  running: RunningServer
  db: any
}

interface TipBox {
  exists: boolean
  hidden: boolean
  visible: boolean
  text: string
  role: string
  width: number
  height: number
  left: number
  top: number
  right: number
  bottom: number
  pointerEvents: string
  zIndex: number
}

interface PageFacts {
  title: TipBox
  text: TipBox
  stats: TipBox
  visibleIds: string[]
  statsRows: Array<{ key: string; value: string }>
  titleTipCount: number
  textTipCount: number
  statsTipCount: number
  cardDescribedBy: string
  titleDescribedBy: string
  textDescribedBy: string
  chipDescribedBy: string
  docOverflow: number
  bodyOverflow: number
  viewportWidth: number
  viewportHeight: number
}

async function pointOf(page: PageContext, selector: string, xRatio = 0.5, yRatio = 0.5, scroll = true): Promise<{ x: number; y: number }> {
  const point = await page.evaluate<{ x: number; y: number } | null>(`(async () => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) return null
    if (${scroll ? "true" : "false"} && typeof node.scrollIntoView === "function") {
      node.scrollIntoView({ block: "center", behavior: "instant" })
      await new Promise((resolve) => setTimeout(resolve, 80))
    }
    const rect = node.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    return { x: Math.round(rect.left + rect.width * ${xRatio}), y: Math.round(rect.top + rect.height * ${yRatio}) }
  })()`)
  assert.ok(point, `missing visible element for ${selector}`)
  return point
}

async function titlePoint(page: PageContext, id: string, scroll = true): Promise<{ x: number; y: number }> {
  return await pointOf(page, `li.focus-item[data-focus-id="${id}"] .focus-title`, 0.45, 0.5, scroll)
}

async function summaryPoint(page: PageContext, id: string, scroll = false): Promise<{ x: number; y: number }> {
  return await pointOf(page, `li.focus-item[data-focus-id="${id}"] .focus-text`, 0.45, 0.5, scroll)
}

async function chipPoint(page: PageContext, id: string, scroll = true): Promise<{ x: number; y: number }> {
  return await pointOf(page, `li.focus-item[data-focus-id="${id}"] .focus-state`, 0.5, 0.5, scroll)
}

async function stagePoint(page: PageContext, id: string, stage: string, scroll = false): Promise<{ x: number; y: number }> {
  return await pointOf(page, `li.focus-item[data-focus-id="${id}"] .focus-stage-seg[data-stage="${stage}"]`, 0.5, 0.5, scroll)
}

async function bandPoint(page: PageContext, id: string): Promise<{ x: number; y: number }> {
  return await pointOf(page, `li.focus-item[data-focus-id="${id}"] .focus-band .focus-time`, 0.5, 0.5, false)
}

async function blankPoint(page: PageContext, id: string): Promise<{ x: number; y: number }> {
  const point = await page.evaluate<{ x: number; y: number } | null>(`(() => {
    const card = document.querySelector('li.focus-item[data-focus-id="${id}"]')
    if (!card) return null
    const rect = card.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    return { x: Math.round(rect.left + 5), y: Math.round(rect.top + 5) }
  })()`)
  assert.ok(point, `missing blank card padding for ${id}`)
  return point
}

async function assertNoNativeTitles(page: PageContext, label: string): Promise<void> {
  const titles = await page.evaluate<string[]>(`(() => {
    const roots = ["focus-run", "focus-review", "focus-list", "focus-wait", "focus-queued-list", "focus-unread", "focus-done-list", "focus-answered-list"]
    const found = []
    for (const id of roots) {
      const root = document.getElementById(id)
      if (!root) continue
      if (root.hasAttribute("title")) found.push(id + " root")
      for (const node of Array.from(root.querySelectorAll("[title]"))) found.push(node.tagName + "." + node.className + "=" + node.getAttribute("title"))
    }
    return found
  })()`)
  assert.deepEqual(titles, [], `${label} keeps focus cards free of native titles`)
}

async function mouseMove(devtools: Devtools, page: PageContext, point: { x: number; y: number }): Promise<void> {
  await devtools.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y }, page.sessionId)
}

async function leftClick(devtools: Devtools, page: PageContext, point: { x: number; y: number }): Promise<void> {
  await mouseMove(devtools, page, point)
  await sleep(30)
  await devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 }, page.sessionId)
  await devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 }, page.sessionId)
  await sleep(180)
}

async function rightClick(devtools: Devtools, page: PageContext, point: { x: number; y: number }): Promise<void> {
  await mouseMove(devtools, page, point)
  await sleep(30)
  await devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "right", clickCount: 1 }, page.sessionId)
  await devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "right", clickCount: 1 }, page.sessionId)
  await sleep(180)
}

async function pressKey(devtools: Devtools, page: PageContext, key: string, code: string, keyCode: number): Promise<void> {
  await devtools.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key, code, windowsVirtualKeyCode: keyCode }, page.sessionId)
  await devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode }, page.sessionId)
  await sleep(100)
}

async function pressEscape(devtools: Devtools, page: PageContext): Promise<void> {
  await pressKey(devtools, page, "Escape", "Escape", 27)
}

async function pressEnter(devtools: Devtools, page: PageContext): Promise<void> {
  await pressKey(devtools, page, "Enter", "Enter", 13)
}

async function touchStart(devtools: Devtools, page: PageContext, point: { x: number; y: number }): Promise<void> {
  await devtools.send(
    "Input.dispatchTouchEvent",
    { type: "touchStart", touchPoints: [{ x: point.x, y: point.y, id: 1, radiusX: 4, radiusY: 4, force: 1 }] },
    page.sessionId,
  )
}

async function touchEnd(devtools: Devtools, page: PageContext): Promise<void> {
  await devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, page.sessionId)
  await sleep(140)
}

async function tap(devtools: Devtools, page: PageContext, point: { x: number; y: number }): Promise<void> {
  await touchStart(devtools, page, point)
  await sleep(60)
  await touchEnd(devtools, page)
}

function allFacts(page: PageContext, focusId: string): Promise<PageFacts> {
  return page.evaluate<PageFacts>(`(() => {
    const card = document.querySelector('li.focus-item[data-focus-id="${focusId}"]')
    const box = (id) => {
      const node = document.getElementById(id)
      const rect = node ? node.getBoundingClientRect() : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }
      const style = node ? getComputedStyle(node) : null
      return {
        exists: Boolean(node),
        hidden: !node || node.hidden === true,
        visible: Boolean(node) && node.hidden !== true && rect.width > 0 && rect.height > 0,
        text: node ? String(node.textContent || "") : "",
        role: node ? String(node.getAttribute("role") || "") : "",
        width: rect.width,
        height: rect.height,
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        pointerEvents: style ? style.pointerEvents : "",
        zIndex: style ? Number(style.zIndex) : 0,
      }
    }
    const title = box(${JSON.stringify(TITLE_TIP_ID)})
    const text = box(${JSON.stringify(TEXT_TIP_ID)})
    const stats = box(${JSON.stringify(STATS_TIP_ID)})
    const visibleIds = []
    if (title.visible) visibleIds.push(${JSON.stringify(TITLE_TIP_ID)})
    if (text.visible) visibleIds.push(${JSON.stringify(TEXT_TIP_ID)})
    if (stats.visible) visibleIds.push(${JSON.stringify(STATS_TIP_ID)})
    const statsNode = document.getElementById(${JSON.stringify(STATS_TIP_ID)})
    const statsRows = statsNode ? Array.from(statsNode.querySelectorAll(".focus-stats-row")).map((row) => ({
      key: String(row.querySelector(".focus-stats-key")?.textContent || ""),
      value: String(row.querySelector(".focus-stats-value")?.textContent || ""),
    })) : []
    const attr = (selector) => {
      const node = card ? card.querySelector(selector) : null
      return node ? String(node.getAttribute("aria-describedby") || "") : ""
    }
    return {
      title,
      text,
      stats,
      visibleIds,
      statsRows,
      titleTipCount: document.querySelectorAll("#${TITLE_TIP_ID}").length,
      textTipCount: document.querySelectorAll("#${TEXT_TIP_ID}").length,
      statsTipCount: document.querySelectorAll("#${STATS_TIP_ID}").length,
      cardDescribedBy: card ? String(card.getAttribute("aria-describedby") || "") : "",
      titleDescribedBy: attr(".focus-title"),
      textDescribedBy: attr(".focus-text"),
      chipDescribedBy: attr(".focus-state"),
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    }
  })()`)
}

async function waitTipVisible(page: PageContext, focusId: string, kind: "title" | "text" | "stats", timeoutMs = 3000): Promise<PageFacts> {
  const deadline = Date.now() + timeoutMs
  let last: PageFacts | null = null
  while (Date.now() < deadline) {
    last = await allFacts(page, focusId)
    if (last[kind].visible) return last
    await sleep(80)
  }
  assert.fail(`${kind} tooltip never became visible for ${focusId}: ${JSON.stringify(last)}`)
}

async function waitTipHidden(page: PageContext, focusId: string, kind: "title" | "text" | "stats", timeoutMs = 1800): Promise<PageFacts> {
  const deadline = Date.now() + timeoutMs
  let last: PageFacts | null = null
  while (Date.now() < deadline) {
    last = await allFacts(page, focusId)
    if (!last[kind].visible && last[kind].hidden) return last
    await sleep(80)
  }
  assert.fail(`${kind} tooltip never hid for ${focusId}: ${JSON.stringify(last)}`)
}

async function waitNoOverlay(page: PageContext, focusId: string, timeoutMs = 1800): Promise<PageFacts> {
  const deadline = Date.now() + timeoutMs
  let last: PageFacts | null = null
  while (Date.now() < deadline) {
    last = await allFacts(page, focusId)
    if (last.visibleIds.length === 0) return last
    await sleep(80)
  }
  assert.fail(`tooltips never all hid for ${focusId}: ${JSON.stringify(last)}`)
}

function tipInsideViewport(facts: PageFacts, box: TipBox, label: string): void {
  assert.ok(box.visible, `${label} tooltip is visible`)
  assert.equal(box.role, "tooltip", `${label} tooltip carries the tooltip role`)
  assert.ok(box.width > 0 && box.height > 0, `${label} tooltip has a real box`)
  assert.ok(box.width <= 360.5, `${label} tooltip width respects the reading column`)
  assert.ok(box.left >= 7.5 && box.right <= facts.viewportWidth - 7.5, `${label} tooltip stays horizontally inside the viewport`)
  assert.ok(box.top >= 7.5 && box.bottom <= facts.viewportHeight - 7.5, `${label} tooltip stays vertically inside the viewport`)
  assert.equal(facts.docOverflow, 0, `${label} tooltip causes no document overflow`)
  assert.equal(facts.bodyOverflow, 0, `${label} tooltip causes no body overflow`)
  assert.equal(box.pointerEvents, "none", `${label} tooltip never blocks the pointer`)
  assert.ok(box.zIndex > 0 && box.zIndex < 60, `${label} tooltip sits below the quote menu`)
}

function assertSingleton(facts: PageFacts, label: string): void {
  assert.equal(facts.titleTipCount, 1, `${label} has one global title tooltip singleton`)
  assert.equal(facts.textTipCount, 1, `${label} has one global content tooltip singleton`)
  assert.equal(facts.statsTipCount, 1, `${label} has one global stats tooltip singleton`)
  assert.equal(facts.docOverflow, 0, `${label} causes no document overflow`)
  assert.equal(facts.bodyOverflow, 0, `${label} causes no body overflow`)
}

function assertOnly(facts: PageFacts, expected: string[], label: string): void {
  assert.deepEqual(facts.visibleIds, expected, `${label} shows exactly the expected overlay`)
}

async function assertNearAnchor(page: PageContext, focusId: string, kind: "title" | "text" | "stats", label: string): Promise<void> {
  const coords = await page.evaluate<{ tipLeft: number; tipRight: number; tipTop: number; tipBottom: number; anchorLeft: number; anchorRight: number; anchorTop: number; anchorBottom: number } | null>(`(() => {
    const card = document.querySelector('li.focus-item[data-focus-id="${focusId}"]')
    const tipId = ${JSON.stringify(kind === "title" ? TITLE_TIP_ID : kind === "text" ? TEXT_TIP_ID : STATS_TIP_ID)}
    const tip = document.getElementById(tipId)
    const anchor = card ? card.querySelector(${JSON.stringify(kind === "title" ? ".focus-title" : kind === "text" ? ".focus-text" : ".focus-state")}) : null
    if (!tip || !anchor) return null
    const tr = tip.getBoundingClientRect()
    const ar = anchor.getBoundingClientRect()
    return { tipLeft: tr.left, tipRight: tr.right, tipTop: tr.top, tipBottom: tr.bottom, anchorLeft: ar.left, anchorRight: ar.right, anchorTop: ar.top, anchorBottom: ar.bottom }
  })()`)
  assert.ok(coords, `${label} anchor and tooltip exist`)
  assert.ok(coords.tipRight > coords.anchorLeft - 80 && coords.tipLeft < coords.anchorRight + 80, `${label} tooltip is anchored near its trigger horizontally`)
  assert.ok(coords.tipBottom <= coords.anchorTop + 24 || coords.tipTop >= coords.anchorBottom - 24, `${label} tooltip sits above or below its trigger`)
}

function rowValue(facts: PageFacts, key: string): string {
  return facts.statsRows.find((row) => row.key === key)?.value || ""
}

async function revealWork(page: PageContext, mobile: boolean, focusId: string): Promise<void> {
  if (mobile) {
    const toggle = await pointOf(page, "#panel-toggle")
    await tap(page.devtools, page, toggle)
    await page.waitFor("document.body.classList.contains('panel-open')", 5000)
    await sleep(260)
  }
  const entry = await pointOf(page, '[data-work-open="focus"]')
  if (mobile) await tap(page.devtools, page, entry)
  else await leftClick(page.devtools, page, entry)
  await page.waitFor(
    `!document.getElementById("work").hidden && document.querySelector('.focus-item[data-focus-id="${focusId}"]')?.getBoundingClientRect().width > 0`,
    10000,
  )
  await sleep(360)
}

function recordUsage(db: any, prefix: string, focusId: string, input: number, output: number, durationMs: number): void {
  recordLlmRequest(db, {
    id: `${prefix}-${focusId}`,
    ts: new Date().toISOString(),
    kind: "focus_actor",
    agentKind: "focus",
    focusId,
    inputTokens: input,
    outputTokens: output,
    totalTokens: input + output,
    durationMs,
    ok: true,
  })
}

function seedUsage(db: any, prefix: string): void {
  recordUsage(db, prefix, RUN_ONE, 12000, 345, 800)
  recordUsage(db, prefix, RUN_TWO, 5800, 200, 500)
  recordUsage(db, prefix, DONE_ONE, 45000, 678, 900)
}

function resetUsage(fixture: Fixture, prefix: string): void {
  fixture.db.exec("DELETE FROM llm_requests")
  fixture.db.exec("DELETE FROM focus_llm_usage")
  seedUsage(fixture.db, prefix)
}

function seedFocusRows(fixture: Fixture): void {
  const db = fixture.db
  const now = Date.now()
  createActorFocus(db, {
    id: RUN_ONE,
    title: RUN_ONE_TITLE,
    goal: RUN_ONE_GOAL,
    cwd: fixture.workspace,
    sessionDir: path.join(fixture.root, "focus", RUN_ONE),
    stages: ["调研", "实现", "验收"],
    stageCurrent: "实现",
    now: new Date(now - 374_000).toISOString(),
  })
  updateActorFocusStatus(db, RUN_ONE, "running")
  createActorFocus(db, {
    id: RUN_TWO,
    title: RUN_TWO_TITLE,
    goal: RUN_TWO_GOAL,
    cwd: fixture.workspace,
    sessionDir: path.join(fixture.root, "focus", RUN_TWO),
    stages: ["实现", "报告"],
    stageCurrent: "实现",
    now: new Date(now - 185_000).toISOString(),
  })
  updateActorFocusStatus(db, RUN_TWO, "running")
  const doneStart = new Date(now - 900_000)
  const doneEnd = new Date(doneStart.getTime() + 754_000)
  createActorFocus(db, {
    id: DONE_ONE,
    title: DONE_TITLE,
    goal: "验证完成卡片的状态区点击显示总消耗与总耗时。",
    cwd: fixture.workspace,
    sessionDir: path.join(fixture.root, "focus", DONE_ONE),
    stages: ["实现", "报告"],
    stageCurrent: "报告",
    actorState: "done",
    now: doneStart.toISOString(),
  })
  db.prepare("UPDATE focus SET delivered_at = ?, updated_at = ?, notice_summary = ? WHERE id = ?").run(doneEnd.toISOString(), doneEnd.toISOString(), DONE_SUMMARY, DONE_ONE)
  updateActorFocusStatus(db, DONE_ONE, "hibernated")
  createActorFocus(db, {
    id: QUEUED_ONE,
    title: QUEUED_TITLE,
    goal: QUEUED_GOAL,
    cwd: fixture.workspace,
    sessionDir: path.join(fixture.root, "focus", QUEUED_ONE),
    stages: ["排队"],
    stageCurrent: "排队",
    actorState: "queued",
    now: new Date(now - 60_000).toISOString(),
  })
}

function seedFocuses(fixture: Fixture): void {
  seedFocusRows(fixture)
  seedUsage(fixture.db, "hover-seed")
}

async function openFixture(): Promise<Fixture> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-hover-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-hover-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-hover-chrome-"))
  const running = await startServer({
    root,
    agent: "focus-hover-e2e",
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    focusRuntime: new FakeFocusActorRuntime(),
  })
  const db = running.ctx.memory.handle()
  assert.ok(db)
  const fixture: Fixture = { root, workspace, profile, running, db }
  seedFocuses(fixture)
  return fixture
}

async function closeFixture(fixture: Fixture, chrome: ReturnType<typeof spawnChrome>): Promise<void> {
  await closeChrome(chrome)
  await fixture.running.close()
  await rmTree(fixture.root)
  await rmTree(fixture.workspace)
  await rmTree(fixture.profile)
}

async function openFocusPanel(devtools: Devtools, url: string, viewport: Viewport, theme: "light" | "dark", firstId: string): Promise<PageContext> {
  const page = await openPage(devtools, url, viewport, theme)
  await revealWork(page, viewport.mobile, firstId)
  return page
}

async function waitWorkCard(page: PageContext, id: string): Promise<void> {
  await page.waitFor(`Boolean(document.querySelector('li.focus-item[data-focus-id="${id}"]'))`, 5000)
  await sleep(250)
}

async function verifyKeyboardSplit(page: PageContext): Promise<void> {
  await sleep(460)
  await page.evaluate(`document.querySelector('li.focus-item[data-focus-id="${RUN_ONE}"] .focus-title').focus()`)
  let facts = await waitTipVisible(page, RUN_ONE, "title", 1200)
  assertSingleton(facts, "keyboard title")
  assertOnly(facts, [TITLE_TIP_ID], "keyboard title")
  tipInsideViewport(facts, facts.title, "keyboard title")
  assert.equal(facts.title.text, RUN_ONE_TITLE, "keyboard title focus shows the complete title")
  assert.equal(facts.text.visible, false, "keyboard title focus keeps the content tip hidden")
  assert.equal(facts.stats.visible, false, "keyboard title focus shows no realtime stats")
  assert.equal(facts.cardDescribedBy, TITLE_TIP_ID, "keyboard title links the title tooltip from the card")
  assert.equal(facts.titleDescribedBy, TITLE_TIP_ID, "keyboard title links the title tooltip from the title")
  assert.equal(facts.statsRows.length, 0, "keyboard title focus shows no stats rows")
  await pressEscape(page.devtools, page)
  facts = await waitNoOverlay(page, RUN_ONE)
  assert.equal(facts.cardDescribedBy, "", "Escape clears title aria-describedby from the card")
  assert.equal(facts.titleDescribedBy, "", "Escape clears title aria-describedby from the title")
  await page.evaluate(`document.querySelector('li.focus-item[data-focus-id="${RUN_ONE}"] .focus-text').focus()`)
  facts = await waitTipVisible(page, RUN_ONE, "text", 1200)
  assertSingleton(facts, "keyboard text")
  assertOnly(facts, [TEXT_TIP_ID], "keyboard text")
  tipInsideViewport(facts, facts.text, "keyboard text")
  assert.equal(facts.text.text, RUN_ONE_GOAL, "keyboard content focus shows the complete content")
  assert.equal(facts.title.visible, false, "keyboard content focus keeps the title tip hidden")
  assert.equal(facts.stats.visible, false, "keyboard content focus shows no realtime stats")
  assert.equal(facts.cardDescribedBy, TEXT_TIP_ID, "keyboard content links the content tooltip from the card")
  assert.equal(facts.textDescribedBy, TEXT_TIP_ID, "keyboard content links the content tooltip from the summary")
  await pressEscape(page.devtools, page)
  await waitNoOverlay(page, RUN_ONE)
  await page.evaluate(`document.querySelector('li.focus-item[data-focus-id="${RUN_ONE}"]').focus()`)
  facts = await waitTipVisible(page, RUN_ONE, "title", 1200)
  assertOnly(facts, [TITLE_TIP_ID], "keyboard card focus")
  assert.equal(facts.title.text, RUN_ONE_TITLE, "keyboard card focus opens the title tooltip")
  await page.evaluate(`document.getElementById("focus-input").focus()`)
  await waitNoOverlay(page, RUN_ONE)
  await page.evaluate(`document.querySelector('li.focus-item[data-focus-id="${RUN_ONE}"] .focus-state').focus()`)
  await pressEnter(page.devtools, page)
  facts = await waitTipVisible(page, RUN_ONE, "stats", 1500)
  assertOnly(facts, [STATS_TIP_ID], "keyboard chip Enter")
  assert.equal(facts.statsRows.length, 3, "keyboard Enter on the state chip opens live stats")
  assert.equal(facts.chipDescribedBy, STATS_TIP_ID, "keyboard stats links the chip through aria-describedby")
  assert.equal(await page.evaluate(`document.getElementById("focus-detail").hidden`), true, "keyboard stats never opens focus detail")
  await pressEscape(page.devtools, page)
  await waitNoOverlay(page, RUN_ONE)
}

async function verifyHoverSplit(page: PageContext): Promise<void> {
  const title = await titlePoint(page, RUN_ONE)
  await mouseMove(page.devtools, page, title)
  let facts = await waitTipVisible(page, RUN_ONE, "title")
  assertSingleton(facts, "hover title")
  assertOnly(facts, [TITLE_TIP_ID], "hover title")
  tipInsideViewport(facts, facts.title, "hover title")
  await assertNearAnchor(page, RUN_ONE, "title", "hover title")
  assert.equal(facts.title.text, RUN_ONE_TITLE, "hovering the title shows only the complete untruncated title")
  assert.equal(facts.text.visible, false, "hovering the title keeps the content tooltip hidden")
  assert.equal(facts.stats.visible, false, "hovering the title shows no stats popup")
  assert.equal(facts.statsRows.length, 0, "hovering the title renders no stats rows")
  assert.equal(facts.cardDescribedBy, TITLE_TIP_ID, "hovered title card exposes the title tooltip through aria-describedby")
  assert.equal(facts.titleDescribedBy, TITLE_TIP_ID, "hovered title node exposes the title tooltip")
  assert.equal(facts.textDescribedBy, "", "hovered title leaves the summary unlinked")
  for (const ratio of [0.2, 0.8, 0.5]) {
    await mouseMove(page.devtools, page, await pointOf(page, `li.focus-item[data-focus-id="${RUN_ONE}"] .focus-title`, ratio, 0.5, false))
    await sleep(90)
    facts = await allFacts(page, RUN_ONE)
    assertOnly(facts, [TITLE_TIP_ID], `moving within the title at ${ratio}`)
    assert.equal(facts.title.text, RUN_ONE_TITLE, "moving inside the title keeps the same complete title")
  }
  const summary = await summaryPoint(page, RUN_ONE)
  await mouseMove(page.devtools, page, summary)
  facts = await waitTipVisible(page, RUN_ONE, "text")
  assertSingleton(facts, "hover summary")
  assertOnly(facts, [TEXT_TIP_ID], "hover summary")
  tipInsideViewport(facts, facts.text, "hover summary")
  await assertNearAnchor(page, RUN_ONE, "text", "hover summary")
  assert.equal(facts.title.visible, false, "moving to the summary hides the title tooltip")
  assert.equal(facts.title.hidden, true, "title tooltip is hidden on the summary")
  assert.equal(facts.text.text, RUN_ONE_GOAL, "hovering the summary shows only the complete content without ellipsis")
  assert.equal(facts.stats.visible, false, "hovering the summary shows no stats popup")
  assert.equal(facts.statsRows.length, 0, "hovering the summary renders no stats rows")
  assert.equal(facts.cardDescribedBy, TEXT_TIP_ID, "hovered summary card exposes the content tooltip through aria-describedby")
  assert.equal(facts.titleDescribedBy, "", "hovered summary leaves the title unlinked")
  assert.equal(facts.textDescribedBy, TEXT_TIP_ID, "hovered summary node exposes the content tooltip")
  await mouseMove(page.devtools, page, await titlePoint(page, RUN_ONE, false))
  facts = await waitTipVisible(page, RUN_ONE, "title")
  assertOnly(facts, [TITLE_TIP_ID], "hover back to title")
  assert.equal(facts.text.visible, false, "moving back to the title hides the content tooltip")
  const blank = await blankPoint(page, RUN_ONE)
  await mouseMove(page.devtools, page, blank)
  await waitNoOverlay(page, RUN_ONE)
  const chip = await chipPoint(page, RUN_ONE, false)
  await mouseMove(page.devtools, page, chip)
  await sleep(420)
  facts = await allFacts(page, RUN_ONE)
  assertOnly(facts, [], "hover state chip")
  assert.equal(facts.stats.visible, false, "hovering the state chip never opens stats before a click")
  const rolePoint = await pointOf(page, `li.focus-item[data-focus-id="${RUN_ONE}"] .focus-role`, 0.5, 0.5, false).catch(() => blank)
  await mouseMove(page.devtools, page, rolePoint)
  await sleep(380)
  facts = await allFacts(page, RUN_ONE)
  assertOnly(facts, [], "hover role tag")
  const second = await titlePoint(page, RUN_TWO, false)
  await mouseMove(page.devtools, page, second)
  facts = await waitTipVisible(page, RUN_TWO, "title")
  assertOnly(facts, [TITLE_TIP_ID], "hover second card title")
  assert.equal(facts.title.text, RUN_TWO_TITLE, "moving to another card swaps the title tooltip")
  assert.equal(facts.stats.visible, false, "second card hover still shows no stats")
  await sleep(420)
  facts = await allFacts(page, RUN_TWO)
  assertOnly(facts, [TITLE_TIP_ID], "second card hover remains stable")
  assert.equal(facts.title.text, RUN_TWO_TITLE, "second card hover never merges content or stats")
}

async function verifyStageRegionsAndQuote(page: PageContext): Promise<void> {
  const title = await titlePoint(page, RUN_ONE)
  await mouseMove(page.devtools, page, title)
  await waitTipVisible(page, RUN_ONE, "title")
  const seg = await stagePoint(page, RUN_ONE, "实现")
  await mouseMove(page.devtools, page, seg)
  await sleep(180)
  let stageFacts = await page.evaluate<{ overlayHidden: boolean; stageVisible: boolean; stageTitle: string | null }>(`(() => {
    const seg = document.querySelector('li.focus-item[data-focus-id="${RUN_ONE}"] .focus-stage-seg[data-stage="实现"]')
    const stageTip = seg ? seg.querySelector(".focus-seg-tip") : null
    const style = stageTip ? getComputedStyle(stageTip) : null
    const rect = stageTip ? stageTip.getBoundingClientRect() : null
    const ids = ["${TITLE_TIP_ID}", "${TEXT_TIP_ID}", "${STATS_TIP_ID}"]
    const overlayHidden = ids.every((id) => {
      const node = document.getElementById(id)
      return !node || node.hidden === true
    })
    return {
      overlayHidden,
      stageVisible: Boolean(style && style.visibility === "visible" && rect && rect.width > 0),
      stageTitle: seg ? seg.getAttribute("title") : null,
    }
  })()`)
  assert.equal(stageFacts.overlayHidden, true, "stage hover hides all focus hover and stats tooltips")
  assert.equal(stageFacts.stageVisible, true, "stage tooltip still shows on hover")
  assert.equal(stageFacts.stageTitle, null, "stage segments carry no native title")
  await leftClick(page.devtools, page, seg)
  const clicked = await page.evaluate<{ tipped: boolean; overlayHidden: boolean; detailHidden: boolean }>(`(() => {
    const seg = document.querySelector('li.focus-item[data-focus-id="${RUN_ONE}"] .focus-stage-seg[data-stage="实现"]')
    const ids = ["${TITLE_TIP_ID}", "${TEXT_TIP_ID}", "${STATS_TIP_ID}"]
    const overlayHidden = ids.every((id) => {
      const node = document.getElementById(id)
      return !node || node.hidden === true
    })
    return { tipped: Boolean(seg && seg.classList.contains("is-tip")), overlayHidden, detailHidden: document.getElementById("focus-detail").hidden }
  })()`)
  assert.equal(clicked.tipped, true, "clicking a stage segment still opens its stage tooltip")
  assert.equal(clicked.overlayHidden, true, "stage click never opens stats")
  assert.equal(clicked.detailHidden, true, "stage click never opens focus detail")
  await mouseMove(page.devtools, page, title)
  await waitTipVisible(page, RUN_ONE, "title")
  const band = await bandPoint(page, RUN_ONE)
  await mouseMove(page.devtools, page, band)
  await waitNoOverlay(page, RUN_ONE)
  const blank = await blankPoint(page, RUN_ONE)
  await mouseMove(page.devtools, page, blank)
  await sleep(420)
  let facts = await allFacts(page, RUN_ONE)
  assertOnly(facts, [], "hover card padding")
  await mouseMove(page.devtools, page, title)
  await waitTipVisible(page, RUN_ONE, "title")
  await rightClick(page.devtools, page, title)
  await page.waitFor(`document.getElementById("quote-menu") && !document.getElementById("quote-menu").hidden`, 3000)
  facts = await allFacts(page, RUN_ONE)
  assertOnly(facts, [], "right click on hovered title")
  assert.equal(await page.evaluate(`document.getElementById("quote-menu").hidden`), false, "right-click still opens the quote menu")
  await pressEscape(page.devtools, page)
  await page.waitFor(`document.getElementById("quote-menu").hidden`, 2000)
  await mouseMove(page.devtools, page, { x: 4, y: 4 })
  await mouseMove(page.devtools, page, title)
  await waitTipVisible(page, RUN_ONE, "title")
  await page.evaluate(`(() => {
    window.dispatchEvent(new Event("scroll"))
    return true
  })()`)
  await waitNoOverlay(page, RUN_ONE)
}

async function verifyRunningStats(page: PageContext, fixture: Fixture, theme: "light" | "dark"): Promise<void> {
  fixture.running.ctx.focusSpeed?.event({ focusId: RUN_ONE, kind: "text", data: { delta: "a".repeat(846) } })
  await page.evaluate(`import("/focus.js").then((module) => module.refreshFocus())`)
  await sleep(180)
  const chip = await chipPoint(page, RUN_ONE)
  await leftClick(page.devtools, page, chip)
  let facts = await waitTipVisible(page, RUN_ONE, "stats", 1800)
  assertSingleton(facts, "running stats")
  assertOnly(facts, [STATS_TIP_ID], "running stats")
  tipInsideViewport(facts, facts.stats, "running stats")
  await assertNearAnchor(page, RUN_ONE, "stats", "running stats")
  assert.equal(facts.stats.text.includes("在跑 Focus"), false, "stats popup no longer carries the title copy")
  assert.equal(facts.stats.text.includes(RUN_ONE_GOAL.split("\n")[0]), false, "stats popup no longer carries the detail copy")
  assert.equal(facts.statsRows.length, 3, "running stats shows three live rows")
  assert.match(rowValue(facts, "当前速率"), /^≈ \d+(?:\.\d+)?k? tok\/s$/u, `${theme} running stats shows a live per-focus rate`)
  assert.equal(rowValue(facts, "已消耗"), "12.3k tok", "running stats shows consumed tokens")
  assert.match(rowValue(facts, "已执行"), /^\d+:\d{2}$/u, "running stats shows elapsed time")
  assert.equal(facts.chipDescribedBy, STATS_TIP_ID, "clicked state chip describes the stats popup")
  assert.equal(facts.cardDescribedBy, STATS_TIP_ID, "clicked card describes the stats popup")
  assert.equal(await page.evaluate(`document.getElementById("focus-detail").hidden`), true, "clicking the state chip never opens focus detail")
  assert.equal(await page.evaluate(`!document.getElementById("work").hidden`), true, "clicking the state chip keeps the work panel open")
  const elapsedBefore = rowValue(facts, "已执行")
  await page.waitFor(`(() => {
    const tip = document.getElementById("${STATS_TIP_ID}")
    const row = tip ? tip.querySelector('[data-stat="elapsed"]') : null
    return Boolean(row) && row.textContent !== ${JSON.stringify(elapsedBefore)}
  })()`, 2600)
  recordUsage(fixture.db, `live-${theme}-${Date.now()}`, RUN_ONE, 2000, 100, 200)
  await page.waitFor(`document.getElementById("${STATS_TIP_ID}")?.textContent.includes("14.4k tok")`, 3200)
  facts = await allFacts(page, RUN_ONE)
  assert.equal(rowValue(facts, "已消耗"), "14.4k tok", "stats popup picks up fresh tokens from the stats endpoint")
  assertOnly(facts, [STATS_TIP_ID], "running stats stays sole overlay")
  await leftClick(page.devtools, page, await chipPoint(page, RUN_ONE, false))
  facts = await waitTipHidden(page, RUN_ONE, "stats")
  assert.equal(facts.chipDescribedBy, "", "closing stats clears chip aria-describedby")
  assert.equal(facts.cardDescribedBy, "", "closing stats clears card aria-describedby")
  assert.equal(await page.evaluate(`document.getElementById("focus-detail").hidden`), true, "clicking the state chip again closes stats without opening detail")
  await leftClick(page.devtools, page, await chipPoint(page, RUN_ONE, false))
  await waitTipVisible(page, RUN_ONE, "stats", 1500)
  const outside = await pointOf(page, "#focus-input")
  await leftClick(page.devtools, page, outside)
  await waitTipHidden(page, RUN_ONE, "stats")
  await leftClick(page.devtools, page, await chipPoint(page, RUN_ONE, false))
  await waitTipVisible(page, RUN_ONE, "stats", 1500)
  await pressEscape(page.devtools, page)
  await waitTipHidden(page, RUN_ONE, "stats")
  await leftClick(page.devtools, page, await chipPoint(page, RUN_ONE, false))
  await waitTipVisible(page, RUN_ONE, "stats", 1500)
  await page.evaluate(`(() => { document.getElementById("work").dispatchEvent(new Event("scroll")); window.dispatchEvent(new Event("scroll")); return true })()`)
  await waitTipHidden(page, RUN_ONE, "stats")
  await leftClick(page.devtools, page, await chipPoint(page, RUN_ONE, false))
  await waitTipVisible(page, RUN_ONE, "stats", 1500)
  const title = await titlePoint(page, RUN_ONE, false)
  await mouseMove(page.devtools, page, title)
  facts = await waitTipVisible(page, RUN_ONE, "title", 1800)
  assertOnly(facts, [TITLE_TIP_ID], "hovering the title replaces an open stats popup with the title tooltip")
  await sleep(340)
  facts = await allFacts(page, RUN_ONE)
  assertOnly(facts, [TITLE_TIP_ID], "hover title after stats keeps one overlay")
}

async function verifySwitchAndDoneStats(page: PageContext): Promise<void> {
  await leftClick(page.devtools, page, await chipPoint(page, RUN_ONE, false))
  await waitTipVisible(page, RUN_ONE, "stats", 1500)
  await leftClick(page.devtools, page, await chipPoint(page, RUN_TWO, false))
  let facts = await waitTipVisible(page, RUN_TWO, "stats", 1600)
  assertSingleton(facts, "switch stats")
  assertOnly(facts, [STATS_TIP_ID], "switch stats")
  assert.equal(facts.statsRows.length, 3, "switching cards keeps one stats popup")
  assert.equal(rowValue(facts, "已消耗"), "6.0k tok", "switching cards updates the stats popup to the second focus")
  assert.equal(await page.evaluate(`document.getElementById("focus-detail").hidden`), true, "switching state chips never opens focus detail")
  await leftClick(page.devtools, page, await chipPoint(page, RUN_TWO, false))
  await waitTipHidden(page, RUN_TWO, "stats")
  await page.evaluate(`document.getElementById("focus-done-toggle").click()`)
  await page.waitFor(`Boolean(document.querySelector('li.focus-item[data-focus-id="${DONE_ONE}"]'))`, 6000)
  await sleep(240)
  const doneTitle = await titlePoint(page, DONE_ONE)
  await mouseMove(page.devtools, page, doneTitle)
  facts = await waitTipVisible(page, DONE_ONE, "title")
  assertOnly(facts, [TITLE_TIP_ID], "done hover title")
  assert.equal(facts.title.text, DONE_TITLE, "done hover title shows only the complete title")
  const doneSummary = await summaryPoint(page, DONE_ONE)
  await mouseMove(page.devtools, page, doneSummary)
  facts = await waitTipVisible(page, DONE_ONE, "text")
  assertOnly(facts, [TEXT_TIP_ID], "done hover summary")
  assert.equal(facts.text.text, DONE_SUMMARY, "done hover summary shows only the complete content")
  await mouseMove(page.devtools, page, await chipPoint(page, DONE_ONE, false))
  await leftClick(page.devtools, page, await chipPoint(page, DONE_ONE, false))
  facts = await waitTipVisible(page, DONE_ONE, "stats", 1800)
  assertOnly(facts, [STATS_TIP_ID], "done stats")
  tipInsideViewport(facts, facts.stats, "done stats")
  assert.equal(facts.statsRows.length, 2, "done stats shows only two rows")
  assert.equal(rowValue(facts, "总消耗"), "45.7k tok", "done stats shows total consumed tokens")
  assert.equal(rowValue(facts, "总耗时"), "12:34", "done stats shows total wall-clock duration")
  assert.equal(facts.stats.text.includes("tok/s"), false, "done stats has no rate")
  assert.equal(await page.evaluate(`document.getElementById("focus-detail").hidden`), true, "done state chip click never opens detail")
  await sleep(1200)
  const still = await allFacts(page, DONE_ONE)
  assert.equal(still.stats.text, facts.stats.text, "done stats never ticks")
  await leftClick(page.devtools, page, await chipPoint(page, DONE_ONE, false))
  await waitTipHidden(page, DONE_ONE, "stats")
  await page.evaluate(`document.getElementById("focus-done-toggle").click()`)
  await sleep(220)
}

async function verifyQueuedAndDetail(page: PageContext): Promise<void> {
  const queuedTitle = await titlePoint(page, QUEUED_ONE, false)
  await mouseMove(page.devtools, page, queuedTitle)
  let facts = await waitTipVisible(page, QUEUED_ONE, "title")
  assertOnly(facts, [TITLE_TIP_ID], "queued hover title")
  assert.equal(facts.title.text, QUEUED_TITLE, "queued hover title shows the full title")
  const queuedSummary = await summaryPoint(page, QUEUED_ONE)
  await mouseMove(page.devtools, page, queuedSummary)
  facts = await waitTipVisible(page, QUEUED_ONE, "text")
  assertOnly(facts, [TEXT_TIP_ID], "queued hover summary")
  assert.equal(facts.text.text, QUEUED_GOAL, "queued hover summary shows the full content")
  const queuedChip = await chipPoint(page, QUEUED_ONE, false)
  await leftClick(page.devtools, page, queuedChip)
  await sleep(260)
  facts = await allFacts(page, QUEUED_ONE)
  assertOnly(facts, [], "queued chip click")
  assert.equal(facts.stats.visible, false, "a queued focus with no usage opens no empty stats popup")
  assert.equal(await page.evaluate(`document.getElementById("focus-detail").hidden`), true, "clicking a queued state chip never opens detail")
  const title = await titlePoint(page, RUN_ONE)
  await mouseMove(page.devtools, page, title)
  await waitTipVisible(page, RUN_ONE, "title")
  await leftClick(page.devtools, page, title)
  await page.waitFor(`!document.getElementById("focus-detail").hidden && location.hash.startsWith("#/focus/${RUN_ONE}")`, 5000)
  facts = await allFacts(page, RUN_ONE)
  assertOnly(facts, [], "click opening detail")
  await page.evaluate(`history.back()`)
  await waitWorkCard(page, RUN_ONE)
}

async function verifyDesktop(devtools: Devtools, url: string, viewport: Viewport, theme: "light" | "dark", fixture: Fixture): Promise<void> {
  const from = devtools.events.length
  resetUsage(fixture, `theme-${theme}-${viewport.width}`)
  const page = await openFocusPanel(devtools, url, viewport, theme, RUN_ONE)
  try {
    await verifyKeyboardSplit(page)
    await verifyHoverSplit(page)
    await verifyStageRegionsAndQuote(page)
    await verifyRunningStats(page, fixture, theme)
    await verifySwitchAndDoneStats(page)
    await verifyQueuedAndDetail(page)
    await assertNoNativeTitles(page, `${theme} desktop ${viewport.width}`)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${theme} desktop ${viewport.width} logs no console errors`)
  } finally {
    await page.close()
  }
}

async function verifyMobile(devtools: Devtools, url: string, theme: "light" | "dark", fixture: Fixture): Promise<void> {
  const from = devtools.events.length
  resetUsage(fixture, `mobile-${theme}`)
  const page = await openFocusPanel(devtools, url, MOBILE, theme, RUN_ONE)
  try {
    const layout = await page.evaluate<{ overflow: number; cardHeight: number }>(`(() => {
      const card = document.querySelector('li.focus-item[data-focus-id="${RUN_ONE}"]')
      const rect = card ? card.getBoundingClientRect() : { height: 0 }
      return {
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        cardHeight: rect.height,
      }
    })()`)
    assert.equal(layout.overflow, 0, `${theme} mobile has no horizontal overflow`)
    assert.ok(layout.cardHeight > 100, `${theme} mobile card keeps its large card height`)
    await assertNoNativeTitles(page, `${theme} mobile`)
    const chip = await chipPoint(page, RUN_ONE)
    await tap(page.devtools, page, chip)
    let pageFacts = await waitTipVisible(page, RUN_ONE, "stats", 1800)
    assertSingleton(pageFacts, "mobile stats")
    assertOnly(pageFacts, [STATS_TIP_ID], "mobile stats")
    tipInsideViewport(pageFacts, pageFacts.stats, "mobile stats")
    assert.equal(pageFacts.statsRows.length, 3, "mobile tap on the running state chip opens three live rows")
    assert.match(rowValue(pageFacts, "当前速率"), /^(?:≈ \d+(?:\.\d+)?k? tok\/s|0 tok\/s)$/u)
    assert.equal(rowValue(pageFacts, "已消耗"), "12.3k tok")
    assert.match(rowValue(pageFacts, "已执行"), /^\d+:\d{2}$/u)
    assert.equal(pageFacts.chipDescribedBy, STATS_TIP_ID)
    assert.equal(await page.evaluate(`document.getElementById("focus-detail").hidden`), true, `${theme} mobile tap on the state chip never opens detail`)
    const elapsedBefore = rowValue(pageFacts, "已执行")
    await page.waitFor(`(() => {
      const tip = document.getElementById("${STATS_TIP_ID}")
      const row = tip ? tip.querySelector('[data-stat="elapsed"]') : null
      return Boolean(row) && row.textContent !== ${JSON.stringify(elapsedBefore)}
    })()`, 2600)
    await tap(page.devtools, page, await chipPoint(page, RUN_ONE, false))
    await waitTipHidden(page, RUN_ONE, "stats")
    assert.equal(await page.evaluate(`document.getElementById("focus-detail").hidden`), true, `${theme} mobile second tap closes stats without opening detail`)
    await tap(page.devtools, page, await chipPoint(page, RUN_ONE, false))
    await waitTipVisible(page, RUN_ONE, "stats", 1500)
    const outside = await pointOf(page, "#focus-input")
    await tap(page.devtools, page, outside)
    await waitTipHidden(page, RUN_ONE, "stats")
    assert.equal(await page.evaluate(`document.getElementById("focus-detail").hidden`), true, `${theme} mobile outside tap closes stats without opening detail`)
    await tap(page.devtools, page, await chipPoint(page, RUN_ONE, false))
    await waitTipVisible(page, RUN_ONE, "stats", 1500)
    await pressEscape(page.devtools, page)
    await waitTipHidden(page, RUN_ONE, "stats")
    await tap(page.devtools, page, await titlePoint(page, RUN_ONE, false))
    await page.waitFor(`!document.getElementById("focus-detail").hidden`, 4000)
    const detailLayout = await page.evaluate<{ overflow: number }>(`(() => ({ overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth }))()`)
    assert.equal(detailLayout.overflow, 0, `${theme} mobile detail has no horizontal overflow`)
    pageFacts = await allFacts(page, RUN_ONE)
    assert.equal(pageFacts.title.visible, false, `${theme} mobile tap never opens the title hover tooltip`)
    assert.equal(pageFacts.text.visible, false, `${theme} mobile tap never opens the content hover tooltip`)
    await page.evaluate(`history.back()`)
    await waitWorkCard(page, RUN_ONE)
    await sleep(320)
    const holdPoint = await titlePoint(page, RUN_ONE)
    await touchStart(page.devtools, page, holdPoint)
    await sleep(650)
    await page.waitFor(`document.getElementById("quote-menu") && !document.getElementById("quote-menu").hidden`, 3000)
    pageFacts = await allFacts(page, RUN_ONE)
    assert.equal(pageFacts.title.visible, false, `${theme} mobile long press never opens the title hover tooltip`)
    assert.equal(pageFacts.text.visible, false, `${theme} mobile long press never opens the content hover tooltip`)
    assert.equal(pageFacts.stats.visible, false, `${theme} mobile long press never opens stats`)
    await touchEnd(page.devtools, page)
    await pressEscape(page.devtools, page)
    await page.waitFor(`document.getElementById("quote-menu").hidden`, 2000)
    await assertNoNativeTitles(page, `${theme} mobile after taps`)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${theme} mobile logs no console errors`)
  } finally {
    await page.close()
  }
}

test("focus card hover splits title and content while state clicks open live stats", { timeout: 300_000 }, async () => {
  const fixture = await openFixture()
  const port = await freePort()
  const chrome = spawnChrome(fixture.profile, port, [
    "--hide-scrollbars",
    "--blink-settings=availableHoverTypes=2,primaryHoverType=2,availablePointerTypes=4,primaryPointerType=4",
  ])
  try {
    const devtools = await connect(await waitForSocket(port))
    const url = `http://127.0.0.1:${fixture.running.port}/`
    for (const theme of ["light", "dark"] as const) {
      await verifyDesktop(devtools, url, DESKTOP, theme, fixture)
      await verifyMobile(devtools, url, theme, fixture)
    }
    await verifyDesktop(devtools, url, WIDE, "light", fixture)
    devtools.close()
  } finally {
    await closeFixture(fixture, chrome)
  }
})
