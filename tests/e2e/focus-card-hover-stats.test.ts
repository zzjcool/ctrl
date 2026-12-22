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
const TIP_ID = "focus-card-stats-tip"
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false }
const MOBILE: Viewport = { width: 390, height: 844, mobile: true }

interface Fixture {
  root: string
  workspace: string
  profile: string
  running: RunningServer
  db: any
}

interface TipFacts {
  exists: boolean
  hidden: boolean
  text: string
  role: string
  rows: Array<{ key: string; value: string }>
  width: number
  height: number
  left: number
  top: number
  right: number
  bottom: number
  viewportWidth: number
  viewportHeight: number
  docOverflow: number
  bodyOverflow: number
  describedBy: string
  tooltipCount: number
  pointerEvents: string
  zIndex: number
  visible: boolean
}

async function pointOf(page: PageContext, selector: string, xRatio = 0.5, yRatio = 0.5): Promise<{ x: number; y: number }> {
  const point = await page.evaluate<{ x: number; y: number } | null>(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) return null
    if (typeof node.scrollIntoView === "function") node.scrollIntoView({ block: "center", behavior: "instant" })
    const rect = node.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    return { x: Math.round(rect.left + rect.width * ${xRatio}), y: Math.round(rect.top + rect.height * ${yRatio}) }
  })()`)
  assert.ok(point, `missing visible element for ${selector}`)
  return point
}

async function cardPoint(page: PageContext, id: string): Promise<{ x: number; y: number }> {
  return await pointOf(page, `li.focus-item[data-focus-id="${id}"]`, 0.45, 0.22)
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

async function pressEscape(devtools: Devtools, page: PageContext): Promise<void> {
  await devtools.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, page.sessionId)
  await devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, page.sessionId)
  await sleep(100)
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

function tipFacts(page: PageContext, focusId: string): Promise<TipFacts> {
  return page.evaluate<TipFacts>(`(() => {
    const tip = document.getElementById(${JSON.stringify(TIP_ID)})
    const card = document.querySelector('li.focus-item[data-focus-id="${focusId}"]')
    const hidden = !tip || tip.hidden === true
    const rect = tip ? tip.getBoundingClientRect() : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }
    const style = tip ? getComputedStyle(tip) : null
    const rows = tip ? Array.from(tip.querySelectorAll(".focus-stats-row")).map((row) => ({
      key: String(row.querySelector(".focus-stats-key")?.textContent || ""),
      value: String(row.querySelector(".focus-stats-value")?.textContent || ""),
    })) : []
    return {
      exists: Boolean(tip),
      hidden,
      text: tip ? String(tip.textContent || "").replace(/\\s+/g, " ").trim() : "",
      role: tip ? String(tip.getAttribute("role") || "") : "",
      rows,
      width: rect.width,
      height: rect.height,
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      describedBy: card ? String(card.getAttribute("aria-describedby") || "") : "",
      tooltipCount: document.querySelectorAll("#${TIP_ID}").length,
      pointerEvents: style ? style.pointerEvents : "",
      zIndex: style ? Number(style.zIndex) : 0,
      visible: Boolean(tip) && tip.hidden !== true && rect.width > 0 && rect.height > 0,
    }
  })()`)
}

async function waitTipVisible(page: PageContext, focusId: string, timeoutMs = 3000): Promise<TipFacts> {
  const deadline = Date.now() + timeoutMs
  let last: TipFacts | null = null
  while (Date.now() < deadline) {
    last = await tipFacts(page, focusId)
    if (last.visible) return last
    await sleep(80)
  }
  assert.fail(`tooltip never became visible for ${focusId}: ${JSON.stringify(last)}`)
}

async function waitTipHidden(page: PageContext, focusId: string, timeoutMs = 1500): Promise<TipFacts> {
  const deadline = Date.now() + timeoutMs
  let last: TipFacts | null = null
  while (Date.now() < deadline) {
    last = await tipFacts(page, focusId)
    if (!last.visible && last.hidden) return last
    await sleep(80)
  }
  assert.fail(`tooltip never hid for ${focusId}: ${JSON.stringify(last)}`)
}

function tipInsideViewport(facts: TipFacts, label: string): void {
  assert.ok(facts.visible, `${label} tooltip is visible`)
  assert.equal(facts.role, "tooltip", `${label} tooltip carries the tooltip role`)
  assert.equal(facts.tooltipCount, 1, `${label} there is one global tooltip singleton`)
  assert.ok(facts.left >= 7.5 && facts.right <= facts.viewportWidth - 7.5, `${label} tooltip stays horizontally inside the viewport`)
  assert.ok(facts.top >= 7.5 && facts.bottom <= facts.viewportHeight - 7.5, `${label} tooltip stays vertically inside the viewport`)
  assert.equal(facts.docOverflow, 0, `${label} tooltip causes no document overflow`)
  assert.equal(facts.bodyOverflow, 0, `${label} tooltip causes no body overflow`)
  assert.equal(facts.pointerEvents, "none", `${label} tooltip never blocks the pointer`)
  assert.ok(facts.zIndex > 0 && facts.zIndex < 60, `${label} tooltip sits below the quote menu`)
  assert.equal(facts.describedBy, TIP_ID, `${label} anchor card links the tooltip through aria-describedby`)
}

function rowValue(facts: TipFacts, key: string): string {
  return facts.rows.find((row) => row.key === key)?.value || ""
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
    title: "在跑 Focus：hover 统计",
    goal: "验证运行中卡片的实时速率、已消耗 token 与已执行时间。",
    cwd: fixture.workspace,
    sessionDir: path.join(fixture.root, "focus", RUN_ONE),
    stages: ["调研", "实现", "验收"],
    stageCurrent: "实现",
    now: new Date(now - 374_000).toISOString(),
  })
  updateActorFocusStatus(db, RUN_ONE, "running")
  createActorFocus(db, {
    id: RUN_TWO,
    title: "在跑 Focus：第二张卡片",
    goal: "验证移入另一张卡片时立即切换且仍只有一个 tooltip。",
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
    title: "已完成 Focus：只显示总消耗与总耗时",
    goal: "验证完成卡片不显示速率也不走秒。",
    cwd: fixture.workspace,
    sessionDir: path.join(fixture.root, "focus", DONE_ONE),
    stages: ["实现", "报告"],
    stageCurrent: "报告",
    actorState: "done",
    now: doneStart.toISOString(),
  })
  db.prepare("UPDATE focus SET delivered_at = ?, updated_at = ? WHERE id = ?").run(doneEnd.toISOString(), doneEnd.toISOString(), DONE_ONE)
  updateActorFocusStatus(db, DONE_ONE, "hibernated")
  createActorFocus(db, {
    id: QUEUED_ONE,
    title: "排队 Focus：无用量不弹",
    goal: "验证无数据的卡片不画空提示。",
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

async function verifyKeyboard(page: PageContext): Promise<void> {
  await page.evaluate(`document.querySelector('li.focus-item[data-focus-id="${RUN_ONE}"]').focus()`)
  const tip = await waitTipVisible(page, RUN_ONE, 1000)
  tipInsideViewport(tip, "keyboard focus")
  assert.equal(rowValue(tip, "当前速率").startsWith("≈ ") || rowValue(tip, "当前速率").endsWith(" tok/s"), true, "keyboard tooltip shows the rate row")
  assert.ok(rowValue(tip, "已消耗").endsWith(" tok"), "keyboard tooltip shows consumed tokens")
  await pressEscape(page.devtools, page)
  const hidden = await waitTipHidden(page, RUN_ONE, 800)
  assert.equal(hidden.describedBy, "", "Escape clears aria-describedby")
  await page.evaluate(`document.querySelector('li.focus-item[data-focus-id="${RUN_ONE}"]').focus()`)
  await waitTipVisible(page, RUN_ONE, 1000)
  await page.evaluate(`document.getElementById("focus-input").focus()`)
  await waitTipHidden(page, RUN_ONE, 800)
}

async function verifyRunningHover(page: PageContext, fixture: Fixture): Promise<void> {
  const point = await cardPoint(page, RUN_ONE)
  await mouseMove(page.devtools, page, point)
  const tip = await waitTipVisible(page, RUN_ONE)
  tipInsideViewport(tip, "running")
  assert.equal(tip.rows.length, 3, "running tooltip shows three rows")
  assert.match(rowValue(tip, "当前速率"), /^(?:≈ \d+(?:\.\d+)?k? tok\/s|0 tok\/s)$/u)
  assert.equal(rowValue(tip, "已消耗"), "12.3k tok")
  assert.match(rowValue(tip, "已执行"), /^\d+:\d{2}$/u)
  const elapsedBefore = rowValue(tip, "已执行")
  await page.waitFor(`(() => {
    const tip = document.getElementById("${TIP_ID}")
    const row = tip ? tip.querySelector('[data-stat="elapsed"]') : null
    return Boolean(row) && row.textContent !== ${JSON.stringify(elapsedBefore)}
  })()`, 2600)
  recordUsage(fixture.db, `live-${Date.now()}`, RUN_ONE, 2000, 100, 200)
  await page.waitFor(`document.getElementById("${TIP_ID}")?.textContent.includes("14.4k tok")`, 3200)
  const updated = await tipFacts(page, RUN_ONE)
  assert.ok(updated.visible, "the tooltip stays visible while hovering")
  assert.equal(rowValue(updated, "已消耗"), "14.4k tok", "tooltip picks up fresh tokens from the stats endpoint")
}

async function verifySwitchAndDone(page: PageContext): Promise<void> {
  const second = await cardPoint(page, RUN_TWO)
  await mouseMove(page.devtools, page, second)
  const switched = await waitTipVisible(page, RUN_TWO, 800)
  tipInsideViewport(switched, "switch")
  assert.equal(switched.text.includes("6.0k tok"), true, "moving to another card switches the tooltip immediately")
  await page.evaluate(`document.getElementById("focus-done-toggle").click()`)
  await page.waitFor(`Boolean(document.querySelector('li.focus-item[data-focus-id="${DONE_ONE}"]'))`, 6000)
  const donePoint = await cardPoint(page, DONE_ONE)
  await mouseMove(page.devtools, page, donePoint)
  const done = await waitTipVisible(page, DONE_ONE)
  tipInsideViewport(done, "done")
  assert.equal(done.rows.length, 2, "done tooltip shows only two rows")
  assert.equal(done.text.includes("tok/s"), false, "done tooltip has no rate")
  assert.equal(rowValue(done, "总消耗"), "45.7k tok")
  assert.equal(rowValue(done, "总耗时"), "12:34")
  await sleep(1200)
  const still = await tipFacts(page, DONE_ONE)
  assert.equal(still.text, done.text, "done tooltip never ticks")
}

async function verifyStageConflict(page: PageContext): Promise<void> {
  const card = await cardPoint(page, RUN_ONE)
  await mouseMove(page.devtools, page, card)
  await waitTipVisible(page, RUN_ONE)
  const seg = await pointOf(page, `li.focus-item[data-focus-id="${RUN_ONE}"] .focus-stage-seg[data-stage="实现"]`)
  await mouseMove(page.devtools, page, seg)
  await sleep(180)
  const stageFacts = await page.evaluate<{ statsHidden: boolean; stageVisible: boolean }>(`(() => {
    const tip = document.getElementById("${TIP_ID}")
    const seg = document.querySelector('li.focus-item[data-focus-id="${RUN_ONE}"] .focus-stage-seg[data-stage="实现"]')
    const stageTip = seg ? seg.querySelector(".focus-seg-tip") : null
    const style = stageTip ? getComputedStyle(stageTip) : null
    const rect = stageTip ? stageTip.getBoundingClientRect() : null
    return {
      statsHidden: !tip || tip.hidden === true,
      stageVisible: Boolean(style && style.visibility === "visible" && rect && rect.width > 0),
    }
  })()`)
  assert.equal(stageFacts.statsHidden, true, "stats hides while the pointer is on a stage segment")
  assert.equal(stageFacts.stageVisible, true, "stage tooltip still shows on hover")
  await leftClick(page.devtools, page, seg)
  const clicked = await page.evaluate<{ tipped: boolean; statsHidden: boolean }>(`(() => {
    const seg = document.querySelector('li.focus-item[data-focus-id="${RUN_ONE}"] .focus-stage-seg[data-stage="实现"]')
    const tip = document.getElementById("${TIP_ID}")
    return { tipped: Boolean(seg && seg.classList.contains("is-tip")), statsHidden: !tip || tip.hidden === true }
  })()`)
  assert.equal(clicked.tipped, true, "clicking a stage segment still opens its stage tooltip")
  assert.equal(clicked.statsHidden, true, "stage click never shows the stats tooltip")
  await mouseMove(page.devtools, page, card)
  await waitTipVisible(page, RUN_ONE)
}

async function verifyQuoteAndScroll(page: PageContext): Promise<void> {
  const point = await cardPoint(page, RUN_ONE)
  await mouseMove(page.devtools, page, point)
  await waitTipVisible(page, RUN_ONE)
  await rightClick(page.devtools, page, point)
  await page.waitFor(`document.getElementById("quote-menu") && !document.getElementById("quote-menu").hidden`, 3000)
  const menuFacts = await page.evaluate<{ open: boolean; statsHidden: boolean }>(`(() => {
    const menu = document.getElementById("quote-menu")
    const tip = document.getElementById("${TIP_ID}")
    return { open: Boolean(menu && !menu.hidden), statsHidden: !tip || tip.hidden === true }
  })()`)
  assert.equal(menuFacts.open, true, "right-click still opens the quote menu")
  assert.equal(menuFacts.statsHidden, true, "right-click hides the stats tooltip")
  await pressEscape(page.devtools, page)
  await page.waitFor(`document.getElementById("quote-menu").hidden`, 2000)
  await mouseMove(page.devtools, page, { x: 4, y: 4 })
  await sleep(200)
  await mouseMove(page.devtools, page, point)
  await waitTipVisible(page, RUN_ONE)
  await page.evaluate(`(() => {
    const list = document.getElementById("focus-run")
    if (list) list.dispatchEvent(new Event("scroll"))
    window.dispatchEvent(new Event("scroll"))
    return true
  })()`)
  await waitTipHidden(page, RUN_ONE, 1000)
}

async function verifyDesktop(devtools: Devtools, url: string, theme: "light" | "dark", fixture: Fixture): Promise<void> {
  const from = devtools.events.length
  resetUsage(fixture, `theme-${theme}`)
  const page = await openFocusPanel(devtools, url, DESKTOP, theme, RUN_ONE)
  try {
    await verifyKeyboard(page)
    await sleep(450)
    fixture.running.ctx.focusSpeed?.event({ focusId: RUN_ONE, kind: "text", data: { delta: "a".repeat(846) } })
    await page.evaluate(`import("/focus.js").then((module) => module.refreshFocus())`)
    await sleep(140)
    const point = await cardPoint(page, RUN_ONE)
    await mouseMove(page.devtools, page, point)
    const tip = await waitTipVisible(page, RUN_ONE, 1500)
    assert.equal(rowValue(tip, "当前速率"), "≈ 141 tok/s", `${theme} desktop shows the live per-focus rate`)
    await mouseMove(page.devtools, page, { x: 4, y: 4 })
    await waitTipHidden(page, RUN_ONE, 800)
    await verifyRunningHover(page, fixture)
    await verifySwitchAndDone(page)
    await verifyStageConflict(page)
    await verifyQuoteAndScroll(page)
    const lastPoint = await cardPoint(page, RUN_ONE)
    await mouseMove(page.devtools, page, lastPoint)
    await waitTipVisible(page, RUN_ONE)
    await leftClick(page.devtools, page, lastPoint)
    await page.waitFor(`!document.getElementById("focus-detail").hidden && location.hash.startsWith("#/focus/${RUN_ONE}")`, 5000)
    const hidden = await tipFacts(page, RUN_ONE)
    assert.equal(hidden.visible, false, "opening detail closes the tooltip")
    await page.evaluate(`history.back()`)
    await waitWorkCard(page, RUN_ONE)
    const queuedPoint = await cardPoint(page, QUEUED_ONE)
    await mouseMove(page.devtools, page, queuedPoint)
    await sleep(650)
    const queued = await tipFacts(page, QUEUED_ONE)
    assert.equal(queued.visible, false, "a focus with no usage shows no empty tooltip")
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${theme} desktop logs no console errors`)
  } finally {
    await page.close()
  }
}

async function verifyMobile(devtools: Devtools, url: string, theme: "light" | "dark"): Promise<void> {
  const from = devtools.events.length
  const page = await openFocusPanel(devtools, url, MOBILE, theme, RUN_ONE)
  try {
    const facts = await page.evaluate<{ overflow: number; cardHeight: number }>(`(() => {
      const card = document.querySelector('li.focus-item[data-focus-id="${RUN_ONE}"]')
      const rect = card ? card.getBoundingClientRect() : { height: 0 }
      return {
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        cardHeight: rect.height,
      }
    })()`)
    assert.equal(facts.overflow, 0, `${theme} mobile has no horizontal overflow`)
    assert.ok(facts.cardHeight > 100, `${theme} mobile card keeps its large card height`)
    const point = await cardPoint(page, RUN_ONE)
    await tap(page.devtools, page, point)
    await page.waitFor(`!document.getElementById("focus-detail").hidden`, 4000)
    const afterTap = await tipFacts(page, RUN_ONE)
    assert.equal(afterTap.visible, false, `${theme} mobile tap never opens the hover tooltip`)
    await page.evaluate(`history.back()`)
    await waitWorkCard(page, RUN_ONE)
    await sleep(300)
    const holdPoint = await cardPoint(page, RUN_ONE)
    await touchStart(page.devtools, page, holdPoint)
    await sleep(650)
    await page.waitFor(`document.getElementById("quote-menu") && !document.getElementById("quote-menu").hidden`, 3000)
    const duringHold = await tipFacts(page, RUN_ONE)
    assert.equal(duringHold.visible, false, `${theme} mobile long press keeps the quote menu without stats`)
    await touchEnd(page.devtools, page)
    await pressEscape(page.devtools, page)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${theme} mobile logs no console errors`)
  } finally {
    await page.close()
  }
}

async function waitWorkCard(page: PageContext, id: string): Promise<void> {
  await page.waitFor(`Boolean(document.querySelector('li.focus-item[data-focus-id="${id}"]'))`, 5000)
  await sleep(250)
}

test("focus card hover stats show live running numbers, finished totals, and never fight stage, quote or touch", { timeout: 240_000 }, async () => {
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
      await verifyDesktop(devtools, url, theme, fixture)
      await verifyMobile(devtools, url, theme)
    }
    devtools.close()
  } finally {
    await closeFixture(fixture, chrome)
  }
})
