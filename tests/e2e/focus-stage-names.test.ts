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
const OTHER_ID = "foc-stage-name-other"
const OTHER_STAGES = ["查限流入口", "查限流SDK架构", "写结论报告"]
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

interface CurrentLabelFacts {
  present: boolean
  text: string
  visibility: string
  opacity: number
  fontSize: string
  left: number
  right: number
  top: number
  bottom: number
  width: number
  height: number
  stageLeft: number
  stageRight: number
  bandTop: number
  cardHeight: number
  docOverflow: number
  bodyOverflow: number
  cardOverflow: number
  segIndex: number
  currentSegIndex: number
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
  layoutWidth: number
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

function readCurrentLabelFacts(context: PageContext): Promise<CurrentLabelFacts> {
  return context.evaluate<CurrentLabelFacts>(`(() => {
    const card = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]')
    if (!card) throw new Error("stage card missing")
    const stage = card.querySelector(".focus-stage")
    const stageRect = stage.getBoundingClientRect()
    const segs = [...card.querySelectorAll(".focus-stage-seg")]
    const seg = card.querySelector(".focus-stage-seg.is-now")
    const label = seg ? seg.querySelector(".focus-seg-current") : null
    const band = card.querySelector(".focus-band")
    if (!label || !band) {
      return {
        present: false, text: "", visibility: "hidden", opacity: 0, fontSize: "",
        left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0,
        stageLeft: stageRect.left, stageRight: stageRect.right, bandTop: band ? band.getBoundingClientRect().top : 0,
        cardHeight: card.getBoundingClientRect().height,
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
        cardOverflow: card.scrollWidth - card.clientWidth,
        segIndex: -1, currentSegIndex: -1,
      }
    }
    const rect = label.getBoundingClientRect()
    const style = getComputedStyle(label)
    return {
      present: true,
      text: label.textContent || "",
      visibility: style.visibility,
      opacity: Number(style.opacity),
      fontSize: style.fontSize,
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height,
      stageLeft: stageRect.left,
      stageRight: stageRect.right,
      bandTop: band.getBoundingClientRect().top,
      cardHeight: card.getBoundingClientRect().height,
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      cardOverflow: card.scrollWidth - card.clientWidth,
      segIndex: segs.indexOf(seg),
      currentSegIndex: segs.findIndex((entry) => entry.classList.contains("is-now")),
    }
  })()`)
}

function assertCurrentLabelShown(facts: CurrentLabelFacts, label: string, mobile: boolean): void {
  assert.equal(facts.present, true, `${label} current stage label is present`)
  assert.equal(facts.text, expectedTip(2), `${label} current stage label names the current stage`)
  assert.equal(facts.visibility, "visible", `${label} current stage label is visible initially`)
  assert.ok(facts.opacity >= 0.95, `${label} current stage label is opaque`)
  assert.equal(facts.fontSize, "12px", `${label} current stage label uses the micro rung`)
  assert.equal(facts.height, 16, `${label} current stage label stays a compact 16px pill`)
  assert.ok(facts.width > 60 && facts.width <= 280, `${label} current stage label keeps a readable width at ${facts.width}px`)
  assert.equal(facts.segIndex, facts.currentSegIndex, `${label} current stage label belongs to the now segment`)
  assert.ok(facts.left >= facts.stageLeft - 1 && facts.right <= facts.stageRight + 1, `${label} current stage label stays inside the stage bounds ${facts.left.toFixed(1)}..${facts.right.toFixed(1)} vs ${facts.stageLeft.toFixed(1)}..${facts.stageRight.toFixed(1)}`)
  assert.ok(facts.bottom <= facts.bandTop + 1, `${label} current stage label stays above the band row ${facts.bottom.toFixed(1)} <= ${facts.bandTop.toFixed(1)}`)
  assert.equal(facts.docOverflow, 0, `${label} current stage label causes no document overflow`)
  assert.equal(facts.bodyOverflow, 0, `${label} current stage label causes no body overflow`)
  assert.equal(facts.cardOverflow, 0, `${label} current stage label causes no card overflow`)
  if (mobile) assert.ok(Math.abs(facts.cardHeight - 132) <= 1, `${label} current stage label keeps the 132px folded card`)
}

function currentLabelHiddenByTip(context: PageContext): Promise<boolean> {
  return context.evaluate<boolean>(`(() => {
    const label = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-seg-current')
    if (!label) return true
    const style = getComputedStyle(label)
    return style.visibility === "hidden" || Number(style.opacity) <= 0.01
  })()`)
}

function currentLabelVisible(context: PageContext): Promise<boolean> {
  return context.evaluate<boolean>(`(() => {
    const label = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-seg-current')
    if (!label) return false
    const style = getComputedStyle(label)
    return style.visibility === "visible" && Number(style.opacity) > 0.5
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
      layoutWidth: typeof tip.offsetWidth === "number" && tip.offsetWidth > 0 ? tip.offsetWidth : tipRect.width,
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
  assert.ok(tip.width >= 80 && tip.width > tip.height, `${label} tooltip lays out horizontally at ${tip.width}x${tip.height}`)
  assert.ok(tip.height <= 80, `${label} tooltip wraps within a compact height at ${tip.height}px`)
  assert.ok(tip.insideStage, `${label} tooltip stays inside the stage bounds ${tip.left.toFixed(1)}..${tip.right.toFixed(1)} vs ${tip.stageLeft.toFixed(1)}..${tip.stageRight.toFixed(1)}`)
  assert.ok(tip.insideViewport, `${label} tooltip stays inside the viewport`)
  assert.ok(tip.covered, `${label} tooltip stays anchored over the clicked segment`)
  assert.ok(tip.aboveTrack, `${label} tooltip sits above its stage block`)
  const minCenter = tip.stageLeft + 4 + tip.layoutWidth / 2
  const maxCenter = tip.stageRight - 4 - tip.layoutWidth / 2
  const expectedCenter = Math.max(minCenter, Math.min(tip.segCenter, maxCenter))
  const actualCenter = (tip.left + tip.right) / 2
  assert.ok(Math.abs(actualCenter - expectedCenter) <= 2, `${label} tooltip arrow aligns to clicked segment center ${actualCenter.toFixed(1)} vs ${expectedCenter.toFixed(1)}`)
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

async function tapSegOpen(page: PageContext, index: number): Promise<TipFacts | null> {
  await tapSeg(page, index)
  await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg[data-stage="${STAGES[index]}"]')?.classList.contains("is-tip")`)
  await sleep(120)
  return await readTipFacts(page, index)
}

async function cardTitlePoint(page: PageContext, scroll: boolean): Promise<{ x: number; y: number }> {
  return page.evaluate<{ x: number; y: number }>(`(() => {
    const card = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]')
    if (${scroll}) card.scrollIntoView({ block: "center" })
    const title = card.querySelector(".focus-title") || card.querySelector(".focus-goal") || card
    const rect = title.getBoundingClientRect()
    return { x: rect.left + Math.min(rect.width - 12, 80), y: rect.top + rect.height / 2 }
  })()`)
}

interface VisibleTipState {
  activeCount: number
  activeVisible: number
  active: Array<{ focusId: string; stage: string; text: string; visible: boolean }>
  visibleTips: string[]
  visibleCount: number
}

function readVisibleTips(context: PageContext): Promise<VisibleTipState> {
  return context.evaluate<VisibleTipState>(`(() => {
    const active = [...document.querySelectorAll(".focus-stage-seg.is-tip")].map((seg) => {
      const card = seg.closest(".focus-item")
      const tip = seg.querySelector(".focus-seg-tip")
      const cs = getComputedStyle(tip)
      const rect = tip.getBoundingClientRect()
      return {
        focusId: card ? String(card.dataset.focusId || "") : "",
        stage: String(seg.dataset.stage || ""),
        text: tip.textContent || "",
        visible: cs.visibility === "visible" && Number(cs.opacity) > 0.5 && rect.width > 0,
      }
    })
    const visibleTips = [...document.querySelectorAll(".focus-seg-tip")].filter((tip) => {
      const cs = getComputedStyle(tip)
      const rect = tip.getBoundingClientRect()
      return cs.visibility === "visible" && Number(cs.opacity) > 0.5 && rect.width > 0
    }).map((tip) => tip.textContent || "")
    return { activeCount: active.length, activeVisible: active.filter((entry) => entry.visible).length, active, visibleTips, visibleCount: visibleTips.length }
  })()`)
}

async function cardSegPoint(page: PageContext, focusId: string, index: number): Promise<{ x: number; y: number; visible: boolean }> {
  return page.evaluate<{ x: number; y: number; visible: boolean }>(`(() => {
    const card = document.querySelector('.focus-item[data-focus-id="${focusId}"]')
    const seg = [...card.querySelectorAll(".focus-stage-seg")][${index}]
    const rect = seg.getBoundingClientRect()
    return {
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
      visible: rect.top >= 0 && rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth,
    }
  })()`)
}

async function tapCardSeg(page: PageContext, focusId: string, index: number): Promise<void> {
  const point = await cardSegPoint(page, focusId, index)
  assert.equal(point.visible, true, `${focusId} stage ${index + 1} is visible for tap`)
  await tap(page, point.x, point.y)
}

async function clickCardSeg(page: PageContext, focusId: string, index: number): Promise<void> {
  const point = await cardSegPoint(page, focusId, index)
  assert.equal(point.visible, true, `${focusId} stage ${index + 1} is visible for click`)
  await clickMouse(page, point.x, point.y)
}

async function clickSegOpen(page: PageContext, index: number): Promise<TipFacts | null> {
  const point = await segPoint(page, index)
  await clickMouse(page, point.x, point.y)
  await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg[data-stage="${STAGES[index]}"]')?.classList.contains("is-tip")`)
  await sleep(120)
  return await readTipFacts(page, index)
}

async function verifyCrossCard(page: PageContext, label: string, mobile: boolean): Promise<void> {
  await page.evaluate(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]').scrollIntoView({ block: "center" })`)
  await sleep(160)
  if (mobile) await tapCardSeg(page, FOCUS_ID, 1)
  else await clickCardSeg(page, FOCUS_ID, 1)
  await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg[data-stage="${STAGES[1]}"]')?.classList.contains("is-tip")`)
  await sleep(100)
  const first = await readVisibleTips(page)
  assert.equal(first.activeCount, 1, `${label} one active tooltip on card A`)
  assert.equal(first.visibleCount, 1, `${label} one visible tooltip on card A`)
  assert.equal(first.active[0]?.focusId, FOCUS_ID)
  if (mobile) await tapCardSeg(page, OTHER_ID, 0)
  else await clickCardSeg(page, OTHER_ID, 0)
  await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${OTHER_ID}"] .focus-stage-seg[data-stage="${OTHER_STAGES[0]}"]')?.classList.contains("is-tip")`)
  await sleep(100)
  const second = await readVisibleTips(page)
  assert.equal(second.activeCount, 1, `${label} tapping card B closes card A's tooltip`)
  assert.equal(second.visibleCount, 1, `${label} only card B tooltip is visible`)
  assert.equal(second.active[0]?.focusId, OTHER_ID)
  assert.equal(second.active[0]?.text, `${OTHER_STAGES[0]} · 已完成`)
  assert.equal(await page.evaluate<boolean>(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg[data-stage="${STAGES[1]}"]')?.classList.contains("is-tip") === false`), true, `${label} card A stage is cleared after tapping card B`)
  if (mobile) await tapCardSeg(page, OTHER_ID, 0)
  else await clickCardSeg(page, OTHER_ID, 0)
  await page.waitFor(`document.querySelectorAll(".focus-stage-seg.is-tip").length === 0`)
  await sleep(80)
  const closed = await readVisibleTips(page)
  assert.equal(closed.visibleCount, 0, `${label} tapping the same card B segment closes it`)
}

async function verifyFirstFrame(page: PageContext, label: string, mobile: boolean): Promise<void> {
  await page.evaluate(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]').scrollIntoView({ block: "center" })`)
  await sleep(120)
  const point = await segPoint(page, 1)
  await page.evaluate(`(() => {
    const card = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]')
    const segs = [...card.querySelectorAll(".focus-stage-seg")]
    segs[2]?.classList.add("is-peek")
    window.__tipFrames = []
    window.__tipRecording = false
    window.__tipSnap = () => {
      const target = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]')
      const targetSegs = [...target.querySelectorAll(".focus-stage-seg")]
      const visible = [...document.querySelectorAll(".focus-seg-tip")].map((tip) => {
        const seg = tip.closest(".focus-stage-seg")
        const siblings = [...seg.closest(".focus-stage").querySelectorAll(".focus-stage-seg")]
        const style = getComputedStyle(tip)
        const rect = tip.getBoundingClientRect()
        const segRect = seg.getBoundingClientRect()
        const trackRect = seg.querySelector(".focus-seg-track").getBoundingClientRect()
        return {
          text: tip.textContent || "",
          index: siblings.indexOf(seg),
          cardId: seg.closest(".focus-item")?.dataset.focusId || "",
          visible: style.visibility === "visible" && rect.width > 0,
          visibility: style.visibility,
          opacity: style.opacity,
          width: rect.width,
          active: seg.classList.contains("is-tip"),
          center: rect.left + rect.width / 2,
          segCenter: segRect.left + segRect.width / 2,
          bottom: rect.bottom,
          trackTop: trackRect.top,
        }
      })
      return { activeIndex: targetSegs.findIndex((seg) => seg.classList.contains("is-tip")), peek: targetSegs.map((seg, index) => seg.classList.contains("is-peek") ? index : -1).filter((index) => index >= 0), visible: visible.filter((entry) => entry.visible) }
    }
    document.addEventListener("click", () => {
      if (window.__tipRecording) return
      window.__tipRecording = true
      const started = performance.now()
      const loop = () => {
        window.__tipFrames.push(window.__tipSnap())
        if (performance.now() - started < 260) requestAnimationFrame(loop)
      }
      requestAnimationFrame(loop)
    }, true)
  })()`)
  const before = await page.evaluate<{ visible: unknown[] }>(`window.__tipSnap()`)
  assert.equal(before.visible.length, 0, `${label} the peek class shows no tooltip before tap`)
  if (mobile) await tap(page, point.x, point.y)
  else await clickMouse(page, point.x, point.y)
  await sleep(300)
  const frames = await page.evaluate<Array<{ activeIndex: number; peek: number[]; visible: Array<{ text: string; index: number; cardId: string; center: number; segCenter: number; bottom: number; trackTop: number }> }>>(`window.__tipFrames`)
  assert.ok(frames.length >= 2, `${label} first-frame recorder sampled ${frames.length} frames`)
  for (const frame of frames) {
    assert.equal(frame.activeIndex, 1, `${label} active segment is the tapped one on every frame`)
    assert.equal(frame.visible.length, 1, `${label} exactly one tooltip is visible per frame`)
    assert.equal(frame.visible[0]?.cardId, FOCUS_ID, `${label} frame tooltip belongs to the tapped card`)
    assert.equal(frame.visible[0]?.index, 1, `${label} frame tooltip belongs to the tapped segment`)
    assert.equal(frame.visible[0]?.text, expectedTip(1), `${label} first frame names the tapped stage`)
    assert.ok(Math.abs((frame.visible[0]?.center ?? 0) - (frame.visible[0]?.segCenter ?? -99)) <= 2, `${label} first frame tooltip is centered on the tapped segment`)
    assert.ok((frame.visible[0]?.bottom ?? 999) <= (frame.visible[0]?.trackTop ?? 0) + 1, `${label} first frame tooltip sits above the tapped segment`)
  }
  if (mobile) await tap(page, point.x, point.y)
  else await clickMouse(page, point.x, point.y)
  await page.waitFor(`document.querySelectorAll('.focus-stage-seg.is-tip').length === 0`)
  await page.evaluate(`document.querySelectorAll('.focus-stage-seg.is-peek').forEach((seg) => seg.classList.remove("is-peek"))`)
  if (!mobile) await moveMouse(page, 4, 4)
}

async function verifyLifecycleClose(page: PageContext, label: string, mobile: boolean): Promise<void> {
  await page.evaluate(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]').scrollIntoView({ block: "center" })`)
  await sleep(140)
  if (mobile) await tapSegOpen(page, 1)
  else await clickSegOpen(page, 1)
  await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg.is-tip') !== null`)
  await page.evaluate(`window.dispatchEvent(new Event("hashchange"))`)
  await page.waitFor(`document.querySelectorAll(".focus-stage-seg.is-tip").length === 0`)
  await sleep(80)
  assert.ok(tipHidden(await readTipFacts(page, 1)), `${label} a route change closes the tooltip`)
  if (mobile) await tapSegOpen(page, 1)
  else await clickSegOpen(page, 1)
  await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg.is-tip') !== null`)
  await page.evaluate(`(() => {
    const input = document.getElementById("focus-search-input")
    input.value = "手机"
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })()`)
  await page.waitFor(`document.querySelectorAll(".focus-stage-seg.is-tip").length === 0`, 3_000)
  await sleep(100)
  const repainted = await readTipFacts(page, 1)
  assert.ok(tipHidden(repainted), `${label} a list repaint closes the tooltip`)
  assert.equal(repainted.visibleCount, 0, `${label} no tooltip is visible after list repaint`)
  await page.evaluate(`(() => {
    const input = document.getElementById("focus-search-input")
    input.value = ""
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })()`)
  await sleep(260)
  if (!mobile) await moveMouse(page, 4, 4)
}

async function verifyMobileTaps(page: PageContext, folded: CardFacts, label: string, hashBefore: string): Promise<void> {
  assertTipShown(await tapSegOpen(page, 1), 1, folded, `${label} tap segment 2`, true)
  assert.equal(await currentLabelHiddenByTip(page), true, `${label} the default current label yields to the open tooltip`)
  assert.equal(await page.evaluate<string>(`location.hash`), hashBefore, `${label} tapping a stage keeps the route`)
  assertTipShown(await tapSegOpen(page, 3), 3, folded, `${label} tap long segment`, true)
  assert.equal(await page.evaluate<boolean>(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg[data-stage="${STAGES[1]}"]')?.classList.contains("is-tip") === false`), true, `${label} switching segments hides the previous tooltip`)
  await tapSeg(page, 3)
  await page.waitFor(`!document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg[data-stage="${STAGES[3]}"]')?.classList.contains("is-tip")`)
  await sleep(120)
  const closed = await readTipFacts(page, 3)
  assert.ok(tipHidden(closed), `${label} tapping the same segment hides its tooltip`)
  assert.equal(closed.visibleCount, 0, `${label} no tooltip remains after tapping the same segment`)
  assert.equal(closed.hash, hashBefore, `${label} closing the tooltip keeps the route`)
  assert.equal(await currentLabelVisible(page), true, `${label} closing the tooltip restores the default current label`)
  assertTipShown(await tapSegOpen(page, 4), 4, folded, `${label} right edge segment`, true)
  assertTipShown(await tapSegOpen(page, 0), 0, folded, `${label} left edge segment`, true)
}

async function verifyMobileDismiss(page: PageContext, folded: CardFacts, label: string, hashBefore: string): Promise<void> {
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
  assertTipShown(await tapSegOpen(page, 2), 2, folded, `${label} scroll target segment`, true)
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
}

async function verifyMobileDetail(page: PageContext, label: string, hashBefore: string): Promise<void> {
  await page.evaluate(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]').scrollIntoView({ block: "center" })`)
  await sleep(160)
  const contrast = await tipContrast(page, 2)
  assert.ok(contrast >= 4.5, `${label} tooltip contrast ${contrast.toFixed(2)}`)
  await verifyReducedMotion(page, label, true)
  const point = await cardTitlePoint(page, true)
  await tap(page, point.x, point.y)
  await page.waitFor(`location.hash.includes("${FOCUS_ID}") || document.getElementById("focus-detail")?.hidden === false`, 10_000)
  assert.ok(await page.evaluate<boolean>(`location.hash.includes("${FOCUS_ID}") || document.getElementById("focus-detail")?.hidden === false`), `${label} tapping the card outside the stage bar still opens the focus detail`)
  assert.ok(await page.evaluate<boolean>(`location.hash !== ${JSON.stringify(hashBefore)} || document.getElementById("focus-detail")?.hidden === false`), `${label} card detail opens after the stage tooltip interaction`)
}

async function verifyMobile(page: PageContext, label: string): Promise<void> {
  const folded = await readCardFacts(page, true)
  assertFolded(folded, label, true)
  const hashBefore = folded.hash
  await verifyMobileTaps(page, folded, label, hashBefore)
  await verifyCrossCard(page, label, true)
  await verifyMobileDismiss(page, folded, label, hashBefore)
  await verifyLifecycleClose(page, label, true)
  await verifyMobileDetail(page, label, hashBefore)
}

async function desktopOutsidePoint(page: PageContext): Promise<{ x: number; y: number }> {
  return page.evaluate<{ x: number; y: number }>(`(() => {
    const card = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]')
    const cardRect = card.getBoundingClientRect()
    const candidates = [...document.querySelectorAll(".work-head, .aside-head, .focus-head, .run-head, header, .work-hero")]
    for (const node of candidates) {
      if (node.closest(".focus-item")) continue
      const rect = node.getBoundingClientRect()
      if (rect.width < 24 || rect.height < 16) continue
      for (const offset of [12, rect.width / 2, rect.width - 12]) {
        const x = rect.left + offset
        const y = rect.top + rect.height / 2
        const hit = document.elementFromPoint(x, y)
        if (hit && !hit.closest("button, a, input, textarea, select, [role='button']")) return { x, y }
      }
    }
    return { x: 4, y: Math.max(8, cardRect.top - 12) }
  })()`)
}

async function verifyDesktopHover(page: PageContext, folded: CardFacts, label: string): Promise<void> {
  await moveMouse(page, 4, 4)
  const hoverPoint = await segPoint(page, 2)
  await moveMouse(page, hoverPoint.x, hoverPoint.y)
  await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg:nth-child(3):hover .focus-seg-tip')?.getBoundingClientRect().width > 0`)
  await sleep(160)
  assertTipShown(await readTipFacts(page, 2), 2, folded, `${label} hover`, false)
  await moveMouse(page, 4, 4)
  await page.waitFor(`[...document.querySelectorAll('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-seg-tip')].every((tip) => getComputedStyle(tip).visibility === "hidden")`)
  assert.ok(tipHidden(await readTipFacts(page, 2)), `${label} leaving hover hides the tooltip`)
  assert.equal(await currentLabelVisible(page), true, `${label} leaving hover restores the default current label`)
}

async function verifyDesktopClick(page: PageContext, folded: CardFacts, label: string): Promise<void> {
  const point = await segPoint(page, 1)
  await clickMouse(page, point.x, point.y)
  await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg[data-stage="${STAGES[1]}"]')?.classList.contains("is-tip")`)
  await sleep(120)
  assertTipShown(await readTipFacts(page, 1), 1, folded, `${label} click`, false)
  await clickMouse(page, point.x, point.y)
  await page.waitFor(`!document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg[data-stage="${STAGES[1]}"]')?.classList.contains("is-tip")`)
  await sleep(80)
  assert.ok(tipHidden(await readTipFacts(page, 1)), `${label} clicking the same segment closes the tooltip even under hover`)
  await clickMouse(page, point.x, point.y)
  await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg[data-stage="${STAGES[1]}"]')?.classList.contains("is-tip")`)
  await sleep(100)
  const outsidePoint = await desktopOutsidePoint(page)
  await clickMouse(page, outsidePoint.x, outsidePoint.y)
  await page.waitFor(`document.querySelectorAll('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg.is-tip').length === 0`)
  await sleep(80)
  assert.ok(tipHidden(await readTipFacts(page, 1)), `${label} clicking outside closes the tooltip`)
}

async function verifyDesktopKeyboard(page: PageContext, folded: CardFacts, label: string): Promise<void> {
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
  assertTipShown(await readTipFacts(page, 0), 0, folded, `${label} Enter opens`, false)
  await pressKey(page, "Enter", "Enter", 13)
  await page.waitFor(`!document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg')?.classList.contains("is-tip")`)
  await sleep(120)
  assert.ok(tipHidden(await readTipFacts(page, 0)), `${label} Enter closes the tooltip`)
  const tabbed = await page.evaluate<boolean>(`(() => {
    const seg = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg')
    seg.focus()
    return document.activeElement === seg
  })()`)
  assert.equal(tabbed, true, `${label} first segment is focusable again`)
  await pressKey(page, "Tab", "Tab", 9)
  const tabbedTip = await readTipFacts(page, 1)
  assert.equal(await page.evaluate<boolean>(`document.activeElement === [...document.querySelectorAll('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg')][1]`), true, `${label} Tab moves to the next segment`)
  assertTipShown(tabbedTip, 1, folded, `${label} Tab focus`, false)
  await pressKey(page, "Escape", "Escape", 27)
  await sleep(120)
  assert.ok(tipHidden(await readTipFacts(page, 1)), `${label} Escape closes the tooltip`)
}

async function verifyDesktopDetail(page: PageContext, label: string): Promise<void> {
  const contrast = await tipContrast(page, 0)
  assert.ok(contrast >= 4.5, `${label} tooltip contrast ${contrast.toFixed(2)}`)
  await verifyReducedMotion(page, label, false)
  const point = await cardTitlePoint(page, false)
  await clickMouse(page, point.x, point.y)
  await page.waitFor(`location.hash.includes("${FOCUS_ID}") || document.getElementById("focus-detail")?.hidden === false`, 10_000)
  assert.ok(await page.evaluate<boolean>(`location.hash.includes("${FOCUS_ID}") || document.getElementById("focus-detail")?.hidden === false`), `${label} clicking the card outside the stage bar still opens the focus detail`)
}

async function verifyDesktop(page: PageContext, label: string): Promise<void> {
  const hoverMedia = await page.evaluate<boolean>(`matchMedia("(hover: hover)").matches && matchMedia("(pointer: fine)").matches`)
  assert.equal(hoverMedia, true, `${label} desktop chrome exposes hover and fine pointer media`)
  const folded = await readCardFacts(page, true)
  assertFolded(folded, label, false)
  await verifyDesktopHover(page, folded, label)
  await verifyDesktopClick(page, folded, label)
  await verifyDesktopKeyboard(page, folded, label)
  await verifyCrossCard(page, label, false)
  await verifyLifecycleClose(page, label, false)
  await verifyDesktopDetail(page, label)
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
    await sleep(100)
    assertCurrentLabelShown(await readCurrentLabelFacts(page), label, viewport.mobile)
    await verifyFirstFrame(page, label, viewport.mobile)
    if (viewport.mobile) await verifyMobile(page, label)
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
    createActorFocus(db, {
      id: OTHER_ID,
      title: "跨卡片 tooltip 互斥用例",
      goal: "同一页面存在两张 stage 卡片时，任何时刻只能亮一个 tooltip。",
      cwd: workspace,
      sessionDir: path.join(root, "focus", OTHER_ID),
      stages: OTHER_STAGES,
      stageCurrent: OTHER_STAGES[1],
      now: "2026-12-20T01:30:00.000Z",
    })
    updateActorFocusStatus(db, OTHER_ID, "running")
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
