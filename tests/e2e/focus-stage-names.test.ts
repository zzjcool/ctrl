import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { createActorFocus, updateActorFocusStatus } from "../../src/memory/focus-actor-ledger.ts"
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

const FOCUS_ID = "foc-stage-name-e2e"
const STAGES = ["调研现状", "定位根因", "实现悬浮 stage 名称", "验证双端亮暗与长阶段名字换行不溢出390并确认贴边翻转与键盘可用", "测试上线7333并写报告"]
const CURRENT = STAGES[2]
const TITLE = "手机点击 stage 显示名字"
const GOAL = "用户反馈：手机点 stage 看不到名字；修复为点击或触碰某块时在该块附近悬浮显示阶段名。"
const WORDS = ["已完成", "已完成", "进行中", "未开始", "未开始"]
const MOBILE: Viewport = { width: 390, height: 844, mobile: true }
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false }

interface SegFacts {
  width: number
  height: number
  hitTest: boolean
  focusable: boolean
  ariaLabel: string | null
  describedBy: string | null
  isTip: boolean
  isTipOff: boolean
  tipId: string | null
  tipRole: string | null
  tipText: string
  tipVisible: boolean
  tipOpacity: number
  tipWidth: number
  tipHeight: number
  tipPosition: string
}

interface CardFacts {
  cardHeight: number
  summaryHeight: number
  cardOverflow: number
  docOverflow: number
  bodyOverflow: number
  hash: string
  detailHidden: boolean
  hasPanel: boolean
  nameRows: number
  dpr: number
  touchPoints: number
  stageTop: number
  stageBottom: number
  stageLeft: number
  stageRight: number
  segs: SegFacts[]
}

interface TipFacts {
  index: number
  text: string
  visibility: string
  opacity: number
  position: string
  width: number
  height: number
  left: number
  right: number
  top: number
  bottom: number
  segTop: number
  segLeft: number
  segCenter: number
  segWidth: number
  segHeight: number
  trackTop: number
  trackBottom: number
  stageLeft: number
  stageRight: number
  cardHeight: number
  summaryHeight: number
  hash: string
  detailHidden: boolean
  docOverflow: number
  bodyOverflow: number
  cardOverflow: number
  covered: boolean
  aboveTrack: boolean
  insideStage: boolean
  insideViewport: boolean
  visibleCount: number
}

function readCardFacts(context: PageContext, scroll: boolean): Promise<CardFacts> {
  return context.evaluate<CardFacts>(`(() => {
    const card = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]')
    if (!card) throw new Error("stage card missing")
    if (${scroll}) card.scrollIntoView({ block: "center" })
    const stage = card.querySelector(".focus-stage")
    const stageRect = stage.getBoundingClientRect()
    const summary = card.querySelector(".focus-band .focus-stage-name")
    const detail = document.getElementById("focus-detail")
    const segs = [...card.querySelectorAll(".focus-stage-seg")].map((seg) => {
      const rect = seg.getBoundingClientRect()
      const tip = seg.querySelector(".focus-seg-tip")
      const style = getComputedStyle(tip)
      const tipRect = tip.getBoundingClientRect()
      const x = rect.left + rect.width / 2
      const y = rect.top + rect.height / 2
      const hit = document.elementFromPoint(x, y)
      return {
        width: rect.width,
        height: rect.height,
        hitTest: Boolean(hit && (hit === seg || seg.contains(hit))),
        focusable: seg.tagName === "BUTTON" && seg.tabIndex >= 0,
        ariaLabel: seg.getAttribute("aria-label"),
        describedBy: seg.getAttribute("aria-describedby"),
        isTip: seg.classList.contains("is-tip"),
        isTipOff: seg.classList.contains("is-tip-off"),
        tipId: tip.id || null,
        tipRole: tip.getAttribute("role"),
        tipText: tip.textContent || "",
        tipVisible: style.visibility === "visible" && Number(style.opacity) > 0.5 && tipRect.width > 0,
        tipOpacity: Number(style.opacity),
        tipWidth: tipRect.width,
        tipHeight: tipRect.height,
        tipPosition: style.position,
      }
    })
    return {
      cardHeight: card.getBoundingClientRect().height,
      summaryHeight: summary ? summary.getBoundingClientRect().height : 0,
      cardOverflow: card.scrollWidth - card.clientWidth,
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      hash: location.hash,
      detailHidden: detail ? detail.hidden : true,
      hasPanel: Boolean(card.querySelector(".focus-stage-detail")),
      nameRows: card.querySelectorAll(".focus-stage-name-row").length,
      dpr: window.devicePixelRatio,
      touchPoints: navigator.maxTouchPoints,
      stageTop: stageRect.top,
      stageBottom: stageRect.bottom,
      stageLeft: stageRect.left,
      stageRight: stageRect.right,
      segs,
    }
  })()`)
}

function readTipFacts(context: PageContext, index: number): Promise<TipFacts | null> {
  return context.evaluate<TipFacts | null>(`(() => {
    const card = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]')
    if (!card) return null
    const stage = card.querySelector(".focus-stage")
    const stageRect = stage.getBoundingClientRect()
    const segs = [...card.querySelectorAll(".focus-stage-seg")]
    const seg = segs[${index}]
    if (!seg) return null
    const tip = seg.querySelector(".focus-seg-tip")
    const style = getComputedStyle(tip)
    const tipRect = tip.getBoundingClientRect()
    const segRect = seg.getBoundingClientRect()
    const trackRect = seg.querySelector(".focus-seg-track").getBoundingClientRect()
    const detail = document.getElementById("focus-detail")
    const summary = card.querySelector(".focus-band .focus-stage-name")
    const segCenter = segRect.left + segRect.width / 2
    const visibleCount = [...card.querySelectorAll(".focus-seg-tip")].filter((node) => {
      const cs = getComputedStyle(node)
      const rect = node.getBoundingClientRect()
      return cs.visibility === "visible" && Number(cs.opacity) > 0.5 && rect.width > 0
    }).length
    return {
      index: segs.indexOf(seg),
      text: tip.textContent || "",
      visibility: style.visibility,
      opacity: Number(style.opacity),
      position: style.position,
      width: tipRect.width,
      height: tipRect.height,
      left: tipRect.left,
      right: tipRect.right,
      top: tipRect.top,
      bottom: tipRect.bottom,
      segTop: segRect.top,
      segLeft: segRect.left,
      segCenter,
      segWidth: segRect.width,
      segHeight: segRect.height,
      trackTop: trackRect.top,
      trackBottom: trackRect.bottom,
      stageLeft: stageRect.left,
      stageRight: stageRect.right,
      cardHeight: card.getBoundingClientRect().height,
      summaryHeight: summary ? summary.getBoundingClientRect().height : 0,
      hash: location.hash,
      detailHidden: detail ? detail.hidden : true,
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      cardOverflow: card.scrollWidth - card.clientWidth,
      covered: tipRect.left <= segCenter + 1 && tipRect.right >= segCenter - 1,
      aboveTrack: tipRect.bottom <= trackRect.top + 1,
      insideStage: tipRect.left >= stageRect.left - 1 && tipRect.right <= stageRect.right + 1,
      insideViewport: tipRect.left >= -1 && tipRect.right <= window.innerWidth + 1,
      visibleCount,
    }
  })()`)
}

function tipContrast(context: PageContext, index: number): Promise<number> {
  return context.evaluate<number>(`(() => {
    const parseColor = (value) => {
      const text = String(value)
      const parts = (text.match(/[0-9.]+/g) || []).map(Number)
      if (text.startsWith("color(")) return parts.slice(0, 3).map((n) => n * 255)
      return parts.slice(0, 3)
    }
    const lum = (rgb) => {
      const values = rgb.map((v) => {
        const c = v / 255
        return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
      })
      return 0.2126 * values[0] + 0.7152 * values[1] + 0.0722 * values[2]
    }
    const card = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]')
    const seg = [...card.querySelectorAll(".focus-stage-seg")][${index}]
    seg.click()
    const tip = seg.querySelector(".focus-seg-tip")
    const style = getComputedStyle(tip)
    const l1 = lum(parseColor(style.color))
    const l2 = lum(parseColor(style.backgroundColor))
    const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
    seg.click()
    return ratio
  })()`)
}

async function tap(context: PageContext, x: number, y: number): Promise<void> {
  await context.devtools.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] }, context.sessionId)
  await sleep(40)
  await context.devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, context.sessionId)
  await sleep(280)
}

async function segPoint(context: PageContext, index: number): Promise<{ x: number; y: number; visible: boolean }> {
  return context.evaluate<{ x: number; y: number; visible: boolean }>(`(() => {
    const card = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]')
    const seg = [...card.querySelectorAll(".focus-stage-seg")][${index}]
    const rect = seg.getBoundingClientRect()
    return {
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
      visible: rect.top >= 0 && rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth,
    }
  })()`)
}

async function tapSeg(context: PageContext, index: number): Promise<void> {
  let point = await segPoint(context, index)
  if (!point.visible) {
    await context.evaluate(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]').scrollIntoView({ block: "center" })`)
    await sleep(120)
    point = await segPoint(context, index)
  }
  await tap(context, point.x, point.y)
}

async function moveMouse(context: PageContext, x: number, y: number): Promise<void> {
  await context.devtools.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" }, context.sessionId)
  await sleep(220)
}

async function clickMouse(context: PageContext, x: number, y: number): Promise<void> {
  await context.devtools.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" }, context.sessionId)
  await context.devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 }, context.sessionId)
  await context.devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 }, context.sessionId)
  await sleep(260)
}

async function pressKey(context: PageContext, key: string, code: string, keyCode: number): Promise<void> {
  const base = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode }
  await context.devtools.send("Input.dispatchKeyEvent", key === "Enter" ? { ...base, type: "keyDown", text: "\r" } : { ...base, type: "keyDown" }, context.sessionId)
  await context.devtools.send("Input.dispatchKeyEvent", { ...base, type: "keyUp" }, context.sessionId)
  await sleep(240)
}

function expectedTip(index: number): string {
  return `${STAGES[index]} · ${WORDS[index]}`
}

function tipHidden(tip: TipFacts | null): tip is TipFacts {
  return tip !== null && (tip.visibility === "hidden" || (tip.opacity <= 0.01 && tip.width <= 0.5 && tip.height <= 0.5))
}

function assertFolded(facts: CardFacts, label: string, mobile: boolean): void {
  assert.equal(facts.hasPanel, false, `${label} draws no inline stage list panel`)
  assert.equal(facts.nameRows, 0, `${label} draws no stage name rows`)
  assert.equal(facts.docOverflow, 0, `${label} document overflows`)
  assert.equal(facts.bodyOverflow, 0, `${label} body overflows`)
  assert.equal(facts.cardOverflow, 0, `${label} card overflows`)
  assert.equal(facts.detailHidden, true, `${label} detail starts closed`)
  if (mobile) {
    assert.ok(Math.abs(facts.cardHeight - 132) <= 1, `${label} folded card stays 132px at ${facts.cardHeight}px`)
    assert.equal(facts.dpr, 3, `${label} device pixel ratio is 3`)
    assert.ok(facts.touchPoints >= 1, `${label} touch emulation is active`)
  }
  assert.equal(facts.segs.length, STAGES.length, `${label} has one segment per stage`)
  for (const [index, seg] of facts.segs.entries()) {
    assert.equal(seg.ariaLabel, expectedTip(index), `${label} segment ${index + 1} aria-label`)
    assert.equal(seg.tipRole, "tooltip", `${label} segment ${index + 1} tooltip role`)
    assert.ok(seg.tipId !== null && seg.describedBy === seg.tipId, `${label} segment ${index + 1} is described by its tooltip`)
    assert.equal(seg.tipText, expectedTip(index), `${label} segment ${index + 1} tooltip text`)
    assert.equal(seg.tipVisible, false, `${label} segment ${index + 1} tooltip starts hidden`)
    assert.ok(seg.tipOpacity <= 0.01, `${label} segment ${index + 1} tooltip starts transparent`)
    assert.ok(seg.tipWidth <= 0.5 && seg.tipHeight <= 0.5, `${label} segment ${index + 1} hidden tooltip takes no space`)
    assert.equal(seg.tipPosition, "absolute", `${label} segment ${index + 1} tooltip is a local popover`)
    assert.equal(seg.focusable, true, `${label} segment ${index + 1} is keyboard reachable`)
    assert.equal(seg.hitTest, true, `${label} segment ${index + 1} receives its center tap`)
    if (mobile) {
      assert.ok(seg.height >= 43.5, `${label} segment ${index + 1} touch height ${seg.height}px`)
      assert.ok(seg.width >= 43.5, `${label} segment ${index + 1} touch width ${seg.width}px`)
    }
  }
}

function assertTipShown(tip: TipFacts | null, index: number, folded: CardFacts, label: string, mobile: boolean): void {
  assert.ok(tip !== null, `${label} tooltip is present`)
  assert.equal(tip.index, index, `${label} tooltip belongs to the active segment`)
  assert.equal(tip.text, expectedTip(index), `${label} tooltip names the active stage`)
  assert.equal(tip.visibility, "visible", `${label} tooltip is visible`)
  assert.ok(tip.opacity >= 0.95, `${label} tooltip opacity ${tip.opacity}`)
  assert.equal(tip.position, "absolute", `${label} tooltip floats locally near its segment`)
  assert.ok(tip.width > 20 && tip.height > 20, `${label} tooltip has readable box ${tip.width}x${tip.height}`)
  assert.ok(tip.insideStage, `${label} tooltip stays inside the stage bounds ${tip.left.toFixed(1)}..${tip.right.toFixed(1)} vs ${tip.stageLeft.toFixed(1)}..${tip.stageRight.toFixed(1)}`)
  assert.ok(tip.insideViewport, `${label} tooltip stays inside the viewport`)
  assert.ok(tip.covered, `${label} tooltip stays anchored over the clicked segment`)
  assert.ok(tip.aboveTrack, `${label} tooltip sits above its stage block`)
  assert.ok(tip.width <= 305, `${label} long stage tooltip wraps below 305px at ${tip.width}px`)
  assert.equal(tip.visibleCount, 1, `${label} only one tooltip is visible`)
  assert.equal(tip.docOverflow, 0, `${label} tooltip causes document overflow`)
  assert.equal(tip.bodyOverflow, 0, `${label} tooltip causes body overflow`)
  assert.equal(tip.cardOverflow, 0, `${label} tooltip causes card overflow`)
  assert.ok(Math.abs(tip.cardHeight - folded.cardHeight) <= 1, `${label} tooltip does not change card height ${tip.cardHeight}px`)
  assert.ok(Math.abs(tip.summaryHeight - folded.summaryHeight) <= 0.5, `${label} tooltip does not move the summary line`)
  assert.equal(tip.hash, folded.hash, `${label} tooltip interaction does not open the focus detail`)
  assert.equal(tip.detailHidden, true, `${label} tooltip interaction leaves the detail hidden`)
  if (mobile) assert.ok(Math.abs(tip.cardHeight - 132) <= 1, `${label} folded card height stays 132px`)
}

async function verifyMobile(devtools: Devtools, page: PageContext, label: string): Promise<void> {
  const folded = await readCardFacts(page, true)
  assertFolded(folded, label, true)
  const hashBefore = folded.hash
  await tapSeg(page, 1)
  await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg[data-stage="${STAGES[1]}"]')?.classList.contains("is-tip")`)
  await sleep(120)
  const first = await readTipFacts(page, 1)
  assertTipShown(first, 1, folded, `${label} tap segment 2`, true)
  assert.equal(await page.evaluate<string>(`location.hash`), hashBefore, `${label} tapping a stage keeps the route`)
  await tapSeg(page, 3)
  await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg[data-stage="${STAGES[3]}"]')?.classList.contains("is-tip")`)
  await sleep(120)
  const longTip = await readTipFacts(page, 3)
  assertTipShown(longTip, 3, folded, `${label} tap long segment`, true)
  assert.equal(await page.evaluate<boolean>(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg[data-stage="${STAGES[1]}"]')?.classList.contains("is-tip") === false`), true, `${label} switching segments hides the previous tooltip`)
  await tapSeg(page, 3)
  await page.waitFor(`!document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg[data-stage="${STAGES[3]}"]')?.classList.contains("is-tip")`)
  await sleep(120)
  const closed = await readTipFacts(page, 3)
  assert.ok(tipHidden(closed), `${label} tapping the same segment hides its tooltip`)
  assert.equal(closed.visibleCount, 0, `${label} no tooltip remains after tapping the same segment`)
  assert.equal(closed.hash, hashBefore, `${label} closing the tooltip keeps the route`)
  await tapSeg(page, 4)
  await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg[data-stage="${STAGES[4]}"]')?.classList.contains("is-tip")`)
  await sleep(120)
  assertTipShown(await readTipFacts(page, 4), 4, folded, `${label} right edge segment`, true)
  await tapSeg(page, 0)
  await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg[data-stage="${STAGES[0]}"]')?.classList.contains("is-tip")`)
  await sleep(120)
  assertTipShown(await readTipFacts(page, 0), 0, folded, `${label} left edge segment`, true)
  const outside = await page.evaluate<{ x: number; y: number; inside: boolean }>(`(() => {
    const card = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]')
    const rect = card.getBoundingClientRect()
    const x = 4
    const y = Math.max(8, Math.min(innerHeight - 8, rect.top + rect.height / 2))
    const hit = document.elementFromPoint(x, y)
    return { x, y, inside: Boolean(hit && card.contains(hit)) }
  })()`)
  assert.equal(outside.inside, false, `${label} outside tap point is outside the card`)
  await tap(page, outside.x, outside.y)
  await page.waitFor(`document.querySelectorAll('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg.is-tip').length === 0`)
  await sleep(120)
  const outsideClosed = await readTipFacts(page, 0)
  assert.ok(tipHidden(outsideClosed), `${label} tapping outside hides the tooltip`)
  assert.equal(outsideClosed.visibleCount, 0, `${label} outside tap leaves no tooltip open`)
  assert.equal(outsideClosed.hash, hashBefore, `${label} outside tap keeps the route`)
  await tapSeg(page, 2)
  await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg[data-stage="${STAGES[2]}"]')?.classList.contains("is-tip")`)
  await sleep(120)
  const scrollResult = await page.evaluate<{ tag: string; before: number; after: number }>(`(() => {
    const card = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]')
    let node = card.parentElement
    while (node) {
      const style = getComputedStyle(node)
      if (/(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 4) {
        const before = node.scrollTop
        node.scrollTop = before + 48
        return { tag: node.tagName, before, after: node.scrollTop }
      }
      node = node.parentElement
    }
    const before = window.scrollY
    window.scrollBy(0, 48)
    return { tag: "window", before, after: window.scrollY }
  })()`)
  assert.ok(scrollResult.after !== scrollResult.before, `${label} scroll container moves`)
  await page.waitFor(`document.querySelectorAll('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg.is-tip').length === 0`)
  await sleep(120)
  const scrolledClosed = await readTipFacts(page, 2)
  assert.ok(tipHidden(scrolledClosed), `${label} scrolling hides the tooltip`)
  assert.equal(scrolledClosed.visibleCount, 0, `${label} scroll leaves no tooltip open`)
  await page.evaluate(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]').scrollIntoView({ block: "center" })`)
  await sleep(160)
  const contrast = await tipContrast(page, 2)
  assert.ok(contrast >= 4.5, `${label} tooltip contrast ${contrast.toFixed(2)}`)
  await verifyReducedMotion(page, label, true)
  const cardPoint = await page.evaluate<{ x: number; y: number }>(`(() => {
    const card = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]')
    card.scrollIntoView({ block: "center" })
    const title = card.querySelector(".focus-title") || card.querySelector(".focus-goal") || card
    const rect = title.getBoundingClientRect()
    return { x: rect.left + Math.min(rect.width - 12, 80), y: rect.top + rect.height / 2 }
  })()`)
  await tap(page, cardPoint.x, cardPoint.y)
  await page.waitFor(`location.hash.includes("${FOCUS_ID}") || document.getElementById("focus-detail")?.hidden === false`, 10_000)
  assert.ok(await page.evaluate<boolean>(`location.hash.includes("${FOCUS_ID}") || document.getElementById("focus-detail")?.hidden === false`), `${label} tapping the card outside the stage bar still opens the focus detail`)
  assert.ok(await page.evaluate<boolean>(`location.hash !== ${JSON.stringify(hashBefore)} || document.getElementById("focus-detail")?.hidden === false`), `${label} card detail opens after the stage tooltip interaction`)
}

async function verifyDesktop(page: PageContext, label: string): Promise<void> {
  const hoverMedia = await page.evaluate<boolean>(`matchMedia("(hover: hover)").matches && matchMedia("(pointer: fine)").matches`)
  assert.equal(hoverMedia, true, `${label} desktop chrome exposes hover and fine pointer media`)
  const folded = await readCardFacts(page, true)
  assertFolded(folded, label, false)
  await moveMouse(page, 4, 4)
  const hoverPoint = await segPoint(page, 2)
  await moveMouse(page, hoverPoint.x, hoverPoint.y)
  await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg:nth-child(3):hover .focus-seg-tip')?.getBoundingClientRect().width > 0`)
  await sleep(160)
  const hovered = await readTipFacts(page, 2)
  assertTipShown(hovered, 2, folded, `${label} hover`, false)
  await moveMouse(page, 4, 4)
  await page.waitFor(`[...document.querySelectorAll('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-seg-tip')].every((tip) => getComputedStyle(tip).visibility === "hidden")`)
  const hoverClosed = await readTipFacts(page, 2)
  assert.ok(tipHidden(hoverClosed), `${label} leaving hover hides the tooltip`)
  const point = await segPoint(page, 1)
  await clickMouse(page, point.x, point.y)
  await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg[data-stage="${STAGES[1]}"]')?.classList.contains("is-tip")`)
  await sleep(120)
  assertTipShown(await readTipFacts(page, 1), 1, folded, `${label} click`, false)
  await moveMouse(page, 4, 4)
  await sleep(120)
  assert.equal((await readTipFacts(page, 1))?.visibility, "visible", `${label} clicked tooltip stays open after the pointer leaves`)
  await clickMouse(page, point.x, point.y)
  await page.waitFor(`!document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg[data-stage="${STAGES[1]}"]')?.classList.contains("is-tip")`)
  await sleep(120)
  const suppressed = await readTipFacts(page, 1)
  assert.ok(tipHidden(suppressed), `${label} clicking the same segment closes the tooltip even under hover`)
  await moveMouse(page, 4, 4)
  await clickMouse(page, point.x, point.y)
  await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg[data-stage="${STAGES[1]}"]')?.classList.contains("is-tip")`)
  await sleep(120)
  const outsidePoint = await page.evaluate<{ x: number; y: number }>(`(() => {
    const card = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]')
    const cardRect = card.getBoundingClientRect()
    const candidates = [...document.querySelectorAll(".work-head, .aside-head, .focus-head, .run-head, header, .work-hero")]
    for (const node of candidates) {
      if (node.closest(".focus-item")) continue
      const rect = node.getBoundingClientRect()
      if (rect.width < 24 || rect.height < 16) continue
      for (const offset of [12, rect.width / 2, rect.width - 12]) {
        for (const yOffset of [rect.height / 2]) {
          const x = rect.left + offset
          const y = rect.top + yOffset
          const hit = document.elementFromPoint(x, y)
          if (hit && !hit.closest("button, a, input, textarea, select, [role='button']")) return { x, y }
        }
      }
    }
    return { x: 4, y: Math.max(8, cardRect.top - 12) }
  })()`)
  await clickMouse(page, outsidePoint.x, outsidePoint.y)
  await page.waitFor(`document.querySelectorAll('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg.is-tip').length === 0`)
  await sleep(120)
  const outsideClosed = await readTipFacts(page, 1)
  assert.ok(tipHidden(outsideClosed), `${label} clicking outside closes the tooltip`)
  const keyboard = await page.evaluate<boolean>(`(() => {
    const seg = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg')
    seg.focus()
    return document.activeElement === seg
  })()`)
  assert.equal(keyboard, true, `${label} stage segment takes keyboard focus`)
  await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg:focus .focus-seg-tip')?.getBoundingClientRect().width > 0`)
  await sleep(140)
  assertTipShown(await readTipFacts(page, 0), 0, folded, `${label} keyboard focus`, false)
  await pressKey(page, "Enter", "Enter", 13)
  await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg')?.classList.contains("is-tip")`)
  await sleep(120)
  const entered = await readTipFacts(page, 0)
  assertTipShown(entered, 0, folded, `${label} Enter opens`, false)
  await pressKey(page, "Enter", "Enter", 13)
  await page.waitFor(`!document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg')?.classList.contains("is-tip")`)
  await sleep(120)
  const enteredClosed = await readTipFacts(page, 0)
  assert.ok(tipHidden(enteredClosed), `${label} Enter closes the tooltip`)
  const tabbed = await page.evaluate<boolean>(`(() => {
    const segs = [...document.querySelectorAll('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg')]
    segs[0].focus()
    return document.activeElement === segs[0]
  })()`)
  assert.equal(tabbed, true, `${label} first segment is focusable again`)
  await pressKey(page, "Tab", "Tab", 9)
  const tabbedTip = await readTipFacts(page, 1)
  assert.equal(await page.evaluate<boolean>(`document.activeElement === [...document.querySelectorAll('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg')][1]`), true, `${label} Tab moves to the next segment`)
  assertTipShown(tabbedTip, 1, folded, `${label} Tab focus`, false)
  await pressKey(page, "Escape", "Escape", 27)
  await sleep(120)
  const escaped = await readTipFacts(page, 1)
  assert.ok(tipHidden(escaped), `${label} Escape closes the tooltip`)
  const contrast = await page.evaluate<number>(`(() => {
    const parseColor = (value) => {
      const text = String(value)
      const parts = (text.match(/[0-9.]+/g) || []).map(Number)
      if (text.startsWith("color(")) return parts.slice(0, 3).map((n) => n * 255)
      return parts.slice(0, 3)
    }
    const lum = (rgb) => {
      const values = rgb.map((v) => {
        const c = v / 255
        return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
      })
      return 0.2126 * values[0] + 0.7152 * values[1] + 0.0722 * values[2]
    }
    const card = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]')
    const seg = card.querySelector(".focus-stage-seg")
    seg.click()
    const style = getComputedStyle(seg.querySelector(".focus-seg-tip"))
    const l1 = lum(parseColor(style.color))
    const l2 = lum(parseColor(style.backgroundColor))
    const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
    seg.click()
    return ratio
  })()`)
  assert.ok(contrast >= 4.5, `${label} tooltip contrast ${contrast.toFixed(2)}`)
  await verifyReducedMotion(page, label, false)
  const cardPoint = await page.evaluate<{ x: number; y: number }>(`(() => {
    const card = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]')
    const title = card.querySelector(".focus-title") || card.querySelector(".focus-goal") || card
    const rect = title.getBoundingClientRect()
    return { x: rect.left + Math.min(rect.width - 12, 80), y: rect.top + rect.height / 2 }
  })()`)
  await clickMouse(page, cardPoint.x, cardPoint.y)
  await sleep(300)
  await page.waitFor(`location.hash.includes("${FOCUS_ID}") || document.getElementById("focus-detail")?.hidden === false`, 10_000)
  assert.ok(await page.evaluate<boolean>(`location.hash.includes("${FOCUS_ID}") || document.getElementById("focus-detail")?.hidden === false`), `${label} clicking the card outside the stage bar still opens the focus detail`)
}

async function verifyReducedMotion(page: PageContext, label: string, mobile: boolean): Promise<void> {
  await page.devtools.send("Emulation.setEmulatedMedia", { media: "", features: [{ name: "prefers-reduced-motion", value: "reduce" }, { name: "hover", value: mobile ? "none" : "hover" }, { name: "pointer", value: mobile ? "coarse" : "fine" }] }, page.sessionId)
  await sleep(100)
  const reduced = await page.evaluate<{ before: number; openVisible: string; openOpacity: number; openText: string; afterOpen: number; closeVisible: string; closeOpacity: number; afterClose: number; openTip: string; closeTip: string }>(`(() => {
    const card = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]')
    const seg = card.querySelector(".focus-stage-seg")
    const tip = seg.querySelector(".focus-seg-tip")
    const snapshot = () => {
      const style = getComputedStyle(tip)
      return { visible: style.visibility, opacity: Number(style.opacity), height: card.getBoundingClientRect().height }
    }
    const before = card.getBoundingClientRect().height
    seg.click()
    const opened = snapshot()
    const openTip = tip.textContent || ""
    seg.click()
    const closed = snapshot()
    return { before, openVisible: opened.visible, openOpacity: opened.opacity, openText: openTip, afterOpen: opened.height, closeVisible: closed.visible, closeOpacity: closed.opacity, afterClose: closed.height, openTip, closeTip: tip.textContent || "" }
  })()`)
  assert.equal(reduced.openVisible, "visible", `${label} reduced motion opens the tooltip immediately`)
  assert.equal(reduced.openOpacity, 1, `${label} reduced motion shows full opacity immediately`)
  assert.equal(reduced.openText, expectedTip(0), `${label} reduced motion shows the stage name`)
  assert.ok(Math.abs(reduced.afterOpen - reduced.before) <= 1, `${label} reduced motion does not change card height on open`)
  assert.equal(reduced.closeVisible, "hidden", `${label} reduced motion closes the tooltip immediately`)
  assert.ok(reduced.closeOpacity <= 0.01, `${label} reduced motion returns opacity to zero`)
  assert.ok(Math.abs(reduced.afterClose - reduced.before) <= 1, `${label} reduced motion does not change card height on close`)
}

async function verifyViewport(devtools: Devtools, url: string, viewport: Viewport, theme: "light" | "dark"): Promise<void> {
  const from = devtools.events.length
  const label = `${viewport.width}px ${theme}`
  const page = await openPage(devtools, `${url}#/focus`, viewport, theme)
  try {
    await page.devtools.send("Emulation.setDeviceMetricsOverride", { width: viewport.width, height: viewport.height, deviceScaleFactor: viewport.mobile ? 3 : 1, mobile: viewport.mobile }, page.sessionId)
    if (viewport.mobile) await page.devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, page.sessionId)
    await page.waitFor(`(() => { const card = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]'); return Boolean(card && card.querySelectorAll(".focus-stage-seg").length === ${STAGES.length}) })()`, 20_000)
    await sleep(1300)
    if (viewport.mobile) await verifyMobile(devtools, page, label)
    else await verifyDesktop(page, label)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${label} console has errors`)
  } finally {
    await page.close()
  }
}

test("phone stage tap and desktop hover reveal a floating stage tooltip without growing folded cards", { timeout: 180_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-stage-name-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-stage-name-work-"))
  const mobileProfile = await mkdtemp(path.join(tmpdir(), "ctrl-stage-name-chrome-mobile-"))
  const desktopProfile = await mkdtemp(path.join(tmpdir(), "ctrl-stage-name-chrome-desktop-"))
  let running: RunningServer | null = null
  const mobilePort = await freePort()
  const desktopPort = await freePort()
  const mobileChrome = spawnChrome(mobileProfile, mobilePort)
  const desktopChrome = spawnChrome(desktopProfile, desktopPort, ["--blink-settings=availableHoverTypes=2,primaryHoverType=2,availablePointerTypes=4,primaryPointerType=4"])
  try {
    running = await startServer({ root, agent: "focus-stage-e2e", workspace, port: 0, host: "127.0.0.1", dream: false, scheduler: { enabled: false } })
    const db = running.ctx.memory.handle()
    assert.ok(db)
    createActorFocus(db, {
      id: FOCUS_ID,
      title: TITLE,
      goal: GOAL,
      cwd: workspace,
      sessionDir: path.join(root, "focus", FOCUS_ID),
      stages: STAGES,
      stageCurrent: CURRENT,
      now: "2026-12-20T02:00:00.000Z",
    })
    updateActorFocusStatus(db, FOCUS_ID, "running")
    for (let index = 0; index < 8; index += 1) {
      const id = `foc-stage-name-tail-${index}`
      createActorFocus(db, {
        id,
        title: `列表尾部占位 focus ${index}`,
        goal: "让被测卡片处于可滚动列表中，验证滚动收起与卡片底部规则。",
        cwd: workspace,
        sessionDir: path.join(root, "focus", id),
        now: `2026-12-20T01:0${index}:00.000Z`,
      })
      updateActorFocusStatus(db, id, "running")
    }
    const mobileDevtools = await connect(await waitForSocket(mobilePort))
    const desktopDevtools = await connect(await waitForSocket(desktopPort))
    const url = `http://127.0.0.1:${running.port}/`
    for (const theme of ["light", "dark"] as const) {
      await verifyViewport(mobileDevtools, url, MOBILE, theme)
    }
    for (const theme of ["light", "dark"] as const) {
      await verifyViewport(desktopDevtools, url, DESKTOP, theme)
    }
  } finally {
    await closeChrome(mobileChrome)
    await closeChrome(desktopChrome)
    if (running !== null) await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(mobileProfile)
    await rmTree(desktopProfile)
  }
})
