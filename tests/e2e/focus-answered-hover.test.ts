import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { createActorFocus, updateActorFocusStatus } from "../../src/memory/focus-actor-ledger.ts"
import { answerQuestion, createQuestion } from "../../src/memory/questions.ts"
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

const ANSWERED_ID = "foc-hover-answer"
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false }
const MOBILE: Viewport = { width: 390, height: 844, mobile: true }
const QUESTIONS = [
  { text: "已完成本轮处理，请确认是否收尾或告知下一步", answer: "确认收尾，下面继续观察。" },
  { text: "第二问：已回答行还要不要整行悬停底色？", answer: "不要整行底色，改成文字与箭头强调。" },
  { text: "第三问：键盘聚焦与触屏点击如何反馈？", answer: "键盘保留 focus-visible 描边，触屏给按压缩放与展开态。" },
]

interface RectFacts {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

interface RowFacts {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
  insetLeft: number
  insetRight: number
  background: string
  boxShadow: string
  transitionProperty: string
  outlineStyle: string
  outlineWidth: string
  outlineColor: string
  outlineOffset: string
  transform: string
}

interface Facts {
  card: RectFacts & { padLeft: string; padRight: string; padBottom: string }
  row: RowFacts
  colors: { question: string; label: string; chev: string }
  chevTransform: string
  hover: boolean
  focusVisible: boolean
  active: boolean
  expanded: string | null
  detailHidden: boolean
  detailHeight: number
  mediaHover: boolean
  docOverflow: number
  bodyOverflow: number
  cardOverflow: number
  otherRows: Array<{ background: string; boxShadow: string }>
}

function readFacts(page: PageContext, index = 0): Promise<Facts> {
  return page.evaluate<Facts>(`(() => {
    const round = (n) => Math.round(n * 10) / 10
    const card = document.querySelector('.focus-item[data-focus-id="${ANSWERED_ID}"]')
    if (!card) throw new Error("answered card missing")
    const toggles = [...card.querySelectorAll(".focus-card-answered-toggle")]
    const toggle = toggles[${index}]
    if (!toggle) throw new Error("answered row missing")
    const details = [...card.querySelectorAll(".focus-card-answered-detail")]
    const detail = details[${index}]
    const cr = card.getBoundingClientRect()
    const tr = toggle.getBoundingClientRect()
    const cs = getComputedStyle(card)
    const ts = getComputedStyle(toggle)
    const q = toggle.querySelector(".focus-card-answered-question")
    const l = toggle.querySelector(".focus-card-answered-label")
    const ch = toggle.querySelector(".focus-card-answered-chev")
    return {
      card: {
        left: round(cr.left), top: round(cr.top), right: round(cr.right), bottom: round(cr.bottom),
        width: round(cr.width), height: round(cr.height),
        padLeft: cs.paddingLeft, padRight: cs.paddingRight, padBottom: cs.paddingBottom,
      },
      row: {
        left: round(tr.left), top: round(tr.top), right: round(tr.right), bottom: round(tr.bottom),
        width: round(tr.width), height: round(tr.height),
        insetLeft: round(tr.left - cr.left), insetRight: round(cr.right - tr.right),
        background: ts.backgroundColor, boxShadow: ts.boxShadow, transitionProperty: ts.transitionProperty,
        outlineStyle: ts.outlineStyle, outlineWidth: ts.outlineWidth, outlineColor: ts.outlineColor,
        outlineOffset: ts.outlineOffset, transform: ts.transform,
      },
      colors: {
        question: q ? getComputedStyle(q).color : "",
        label: l ? getComputedStyle(l).color : "",
        chev: ch ? getComputedStyle(ch).color : "",
      },
      chevTransform: ch ? getComputedStyle(ch).transform : "",
      hover: toggle.matches(":hover"),
      focusVisible: toggle.matches(":focus-visible"),
      active: document.activeElement === toggle,
      expanded: toggle.getAttribute("aria-expanded"),
      detailHidden: detail ? detail.hidden : true,
      detailHeight: detail ? round(detail.getBoundingClientRect().height) : 0,
      mediaHover: matchMedia("(hover: hover)").matches,
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      cardOverflow: card.scrollWidth - card.clientWidth,
      otherRows: toggles.filter((_, i) => i !== ${index}).map((node) => {
        const s = getComputedStyle(node)
        return { background: s.backgroundColor, boxShadow: s.boxShadow }
      }),
    }
  })()`)
}

function colorAlpha(raw: string): number {
  if (raw === "transparent") return 0
  const nums = (raw.match(/[0-9.]+/g) ?? []).map(Number)
  if (raw.startsWith("color(")) return nums.length >= 4 ? nums[3] : 1
  if (raw.startsWith("rgba")) return nums.length >= 4 ? nums[3] : 1
  if (raw.startsWith("rgb")) return 1
  return 1
}

function assertClear(row: RowFacts, label: string): void {
  assert.ok(colorAlpha(row.background) <= 0.001, `${label} paints no row background`)
  assert.equal(row.boxShadow, "none", `${label} casts no shadow`)
  assert.equal(row.transform, "none", `${label} never moves the row`)
}

function assertGeometry(row: RowFacts, card: Facts["card"], label: string): void {
  assert.equal(card.padLeft, "16px", `${label} card keeps its 16px left inset`)
  assert.equal(card.padRight, "16px", `${label} card keeps its 16px right inset`)
  assert.ok(Math.abs(row.insetLeft - 16) <= 0.5, `${label} row starts inside the 16px content column at ${row.insetLeft}`)
  assert.ok(Math.abs(row.insetRight - 16) <= 0.5, `${label} row ends inside the 16px content column at ${row.insetRight}`)
}

function assertSameRect(a: RowFacts, b: RowFacts, label: string): void {
  for (const key of ["left", "top", "right", "bottom", "width", "height"] as const) {
    assert.ok(Math.abs(a[key] - b[key]) <= 0.2, `${label} ${key} stays ${b[key]} (was ${a[key]})`)
  }
}

function assertPageClean(facts: Facts, label: string): void {
  assert.equal(facts.docOverflow, 0, `${label} document does not overflow`)
  assert.equal(facts.bodyOverflow, 0, `${label} body does not overflow`)
  assert.equal(facts.cardOverflow, 0, `${label} card does not overflow`)
  for (const row of facts.otherRows) {
    assert.ok(colorAlpha(row.background) <= 0.001, `${label} sibling rows stay unfilled`)
    assert.equal(row.boxShadow, "none", `${label} sibling rows cast no shadow`)
  }
}

async function moveMouse(page: PageContext, x: number, y: number): Promise<void> {
  await page.devtools.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, page.sessionId)
  await sleep(220)
}

async function clickAt(page: PageContext, x: number, y: number): Promise<void> {
  await page.devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 }, page.sessionId)
  await page.devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 }, page.sessionId)
  await sleep(200)
}

async function tapAt(page: PageContext, x: number, y: number): Promise<void> {
  await page.devtools.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }] }, page.sessionId)
  await sleep(35)
  await page.devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, page.sessionId)
  await sleep(200)
}

async function pressEnter(page: PageContext): Promise<void> {
  await page.devtools.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", unmodifiedText: "\r", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, page.sessionId)
  await page.devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, page.sessionId)
  await sleep(120)
}

async function toggleCenter(page: PageContext): Promise<{ x: number; y: number }> {
  return page.evaluate<{ x: number; y: number }>(`(() => {
    const r = document.querySelector('.focus-item[data-focus-id="${ANSWERED_ID}"] .focus-card-answered-toggle').getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
  })()`)
}

async function verifyBaselineAndHover(page: PageContext, viewport: Viewport, label: string): Promise<{ base: Facts; emphasized: Facts }> {
  if (!viewport.mobile) await moveMouse(page, 2, 2)
  const base = await readFacts(page)
  assertGeometry(base.row, base.card, `${label} baseline`)
  assertClear(base.row, `${label} baseline`)
  assertPageClean(base, `${label} baseline`)
  assert.equal(base.expanded, "false")
  assert.equal(base.detailHidden, true)
  assert.equal(base.mediaHover, !viewport.mobile, `${label} hover media matches the input mode`)
  let emphasized = base
  if (!viewport.mobile) {
    const point = await toggleCenter(page)
    await moveMouse(page, point.x, point.y)
    const hovered = await readFacts(page)
    assert.equal(hovered.hover, true, `${label} pointer enters the answered row`)
    assertGeometry(hovered.row, hovered.card, `${label} hover`)
    assertClear(hovered.row, `${label} hover`)
    assertPageClean(hovered, `${label} hover`)
    assertSameRect(hovered.row, base.row, `${label} hover`)
    assert.notEqual(hovered.colors.question, base.colors.question, `${label} hover deepens the question`)
    assert.notEqual(hovered.colors.label, base.colors.label, `${label} hover deepens the label`)
    assert.notEqual(hovered.colors.chev, base.colors.chev, `${label} hover deepens the chevron`)
    assert.equal(hovered.chevTransform, base.chevTransform, `${label} hover keeps the chevron steady`)
    await moveMouse(page, 2, 2)
    const left = await readFacts(page)
    assert.equal(left.hover, false)
    assert.equal(left.colors.question, base.colors.question, `${label} hover clears the question`)
    assert.equal(left.colors.chev, base.colors.chev, `${label} hover clears the chevron`)
    emphasized = hovered
  }
  return { base, emphasized }
}

async function verifyFocus(page: PageContext, viewport: Viewport, label: string, base: Facts, emphasized: Facts): Promise<void> {
  await moveMouse(page, 2, 2)
  await page.evaluate(`(() => { const t = document.querySelector('.focus-item[data-focus-id="${ANSWERED_ID}"] .focus-card-answered-toggle'); if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); t.focus(); return true })()`)
  await sleep(150)
  const focused = await readFacts(page)
  assert.equal(focused.focusVisible, true, `${label} keyboard focus paints focus-visible`)
  assert.equal(focused.row.outlineStyle, "solid", `${label} focus ring stays visible`)
  assert.ok(Number.parseFloat(focused.row.outlineWidth) >= 2, `${label} focus ring keeps its width`)
  assert.equal(focused.row.outlineOffset, "2px", `${label} focus ring clears the row`)
  assert.ok(colorAlpha(focused.row.outlineColor) > 0.5, `${label} focus ring uses a visible accent`)
  assertGeometry(focused.row, focused.card, `${label} focus`)
  assertClear(focused.row, `${label} focus`)
  assertSameRect(focused.row, base.row, `${label} focus`)
  assert.notEqual(focused.colors.question, base.colors.question, `${label} focus deepens the question`)
  assert.notEqual(focused.colors.label, base.colors.label, `${label} focus deepens the label`)
  assert.notEqual(focused.colors.chev, base.colors.chev, `${label} focus deepens the chevron`)
  const ringOutset = Number.parseFloat(focused.row.outlineOffset) + Number.parseFloat(focused.row.outlineWidth)
  assert.ok(focused.row.insetLeft - ringOutset >= 12, `${label} focus ring stays away from the card edge`)
  assert.ok(focused.row.insetRight - ringOutset >= 12, `${label} focus ring stays away from the right card edge`)
  if (!viewport.mobile) {
    assert.equal(focused.colors.question, emphasized.colors.question, `${label} focus shares the quiet hover emphasis`)
    assert.equal(focused.colors.chev, emphasized.colors.chev, `${label} focus shares the quiet chevron emphasis`)
  }
  await pressEnter(page)
  await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${ANSWERED_ID}"] .focus-card-answered-toggle').getAttribute('aria-expanded') === 'true'`, 5_000)
  await sleep(260)
  const keyOpen = await readFacts(page)
  assert.equal(keyOpen.expanded, "true", `${label} Enter expands the answered detail`)
  assert.equal(keyOpen.detailHidden, false)
  assert.ok(keyOpen.detailHeight > 20, `${label} expanded detail has height`)
  assertGeometry(keyOpen.row, keyOpen.card, `${label} keyboard open`)
  assertClear(keyOpen.row, `${label} keyboard open`)
  await pressEnter(page)
  await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${ANSWERED_ID}"] .focus-card-answered-toggle').getAttribute('aria-expanded') === 'false'`, 5_000)
  await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${ANSWERED_ID}"] .focus-card-answered-detail').hidden === true`, 5_000)
  await sleep(120)
  const keyClosed = await readFacts(page)
  assertGeometry(keyClosed.row, keyClosed.card, `${label} keyboard close`)
  assertClear(keyClosed.row, `${label} keyboard close`)
  assertSameRect(keyClosed.row, base.row, `${label} keyboard close`)
  await page.evaluate(`(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); return true })()`)
  await sleep(120)
}

async function verifyActivation(page: PageContext, viewport: Viewport, label: string, base: Facts): Promise<void> {
  const point = await toggleCenter(page)
  if (viewport.mobile) await tapAt(page, point.x, point.y)
  else await clickAt(page, point.x, point.y)
  await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${ANSWERED_ID}"] .focus-card-answered-toggle').getAttribute('aria-expanded') === 'true'`, 5_000)
  await sleep(280)
  const open = await readFacts(page)
  assert.equal(open.expanded, "true", `${label} pointer or touch expands the answered detail`)
  assert.equal(open.detailHidden, false)
  assert.ok(open.detailHeight > 20, `${label} opened detail has height`)
  assertGeometry(open.row, open.card, `${label} open`)
  assertClear(open.row, `${label} open`)
  assert.notEqual(open.chevTransform, "none", `${label} open rotates the chevron`)
  assertPageClean(open, `${label} open`)
  if (viewport.mobile) {
    assert.equal(open.hover, false, `${label} touch tap never sticks a hover state`)
    assert.equal(open.mediaHover, false, `${label} touch mode has no hover media`)
    assert.equal(open.colors.question, base.colors.question, `${label} touch tap keeps the baseline text color`)
    await tapAt(page, point.x, point.y)
  } else {
    await clickAt(page, point.x, point.y)
  }
  await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${ANSWERED_ID}"] .focus-card-answered-toggle').getAttribute('aria-expanded') === 'false'`, 5_000)
  await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${ANSWERED_ID}"] .focus-card-answered-detail').hidden === true`, 5_000)
  await sleep(120)
  if (!viewport.mobile) await moveMouse(page, 2, 2)
  const closed = await readFacts(page)
  assertGeometry(closed.row, closed.card, `${label} closed`)
  assertClear(closed.row, `${label} closed`)
  assertSameRect(closed.row, base.row, `${label} closed`)
  assert.equal(closed.detailHidden, true, `${label} second press folds the detail`)
  assert.equal(closed.chevTransform, base.chevTransform, `${label} closed chevron returns to rest`)
  assert.equal(closed.colors.question, base.colors.question, `${label} closed restores the question color`)
  assert.equal(closed.colors.chev, base.colors.chev, `${label} closed restores the chevron color`)
}

async function verifyViewport(devtools: Devtools, url: string, viewport: Viewport, theme: "light" | "dark"): Promise<void> {
  const from = devtools.events.length
  const label = `${viewport.width}px ${theme}`
  const page = await openPage(devtools, `${url}#/focus`, viewport, theme)
  try {
    await page.setColorScheme(theme)
    await page.evaluate(`(() => { document.documentElement.dataset.theme = ${JSON.stringify(theme)}; document.documentElement.dataset.themeMode = ${JSON.stringify(theme)}; return true })()`)
    await page.waitFor(`document.querySelectorAll('.focus-item[data-focus-id="${ANSWERED_ID}"] .focus-card-answered-toggle').length === ${QUESTIONS.length}`, 10_000)
    await sleep(300)
    await page.evaluate(`document.querySelector('.focus-item[data-focus-id="${ANSWERED_ID}"]').scrollIntoView({ block: "center", inline: "nearest" }); true`)
    await sleep(150)
    const { base, emphasized } = await verifyBaselineAndHover(page, viewport, label)
    await verifyFocus(page, viewport, label, base, emphasized)
    await verifyActivation(page, viewport, label, base)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${label} console has no errors`)
  } finally {
    await page.close()
  }
}

test("answered rows drop the hover highlight for quiet color emphasis with a visible focus ring", { timeout: 180_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-answered-hover-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-answered-hover-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-answered-hover-chrome-"))
  const port = await freePort()
  const chrome = spawnChrome(profile, port, ["--blink-settings=availableHoverTypes=2,primaryHoverType=2,availablePointerTypes=4,primaryPointerType=4"])
  let running: RunningServer | null = null
  try {
    running = await startServer({ root, agent: "focus-answered-hover-e2e", workspace, port: 0, host: "127.0.0.1", dream: false, scheduler: { enabled: false } })
    const db = running.ctx.memory.handle()
    assert.ok(db)
    createActorFocus(db, {
      id: ANSWERED_ID,
      title: "已回答行悬停强调",
      goal: "验证已回答折叠行不再整行高亮，改用文字与箭头颜色强调。",
      cwd: workspace,
      sessionDir: path.join(root, "focus", ANSWERED_ID),
      stages: ["调研", "实现", "验收"],
      stageCurrent: "实现",
      now: "2026-12-21T03:00:00.000Z",
    })
    updateActorFocusStatus(db, ANSWERED_ID, "running")
    for (const [index, entry] of QUESTIONS.entries()) {
      const question = createQuestion(db, { text: entry.text, focusId: ANSWERED_ID, now: new Date(`2026-12-21T03:0${index + 1}:00.000Z`) })
      answerQuestion(db, { id: question.id, answer: entry.answer, now: new Date(`2026-12-21T03:0${index + 1}:30.000Z`) })
    }
    const devtools = await connect(await waitForSocket(port))
    const url = `http://127.0.0.1:${running.port}/`
    for (const viewport of [DESKTOP, MOBILE]) {
      for (const theme of ["light", "dark"] as const) await verifyViewport(devtools, url, viewport, theme)
    }
    devtools.close()
  } finally {
    await closeChrome(chrome)
    if (running !== null) await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
})
