import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { createActorFocus, updateActorFocusStage, updateActorFocusState, updateActorFocusStatus } from "../../src/memory/focus-actor-ledger.ts"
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

const REPRO_ID = "foc-auto-repro"
const SECOND_ID = "foc-auto-second"
const DONE_ID = "foc-auto-done"
const QUEUED_ID = "foc-auto-queued"
const REPRO_STAGES = ["复现查口径", "查历史根因", "修复计数一致", "验证上线7333", "报告"]
const SECOND_STAGES = ["查限流入口", "写结论报告"]
const QUEUED_STAGES = ["排队一", "排队二"]
const MOBILE: Viewport = { width: 390, height: 844, mobile: true }
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false }

interface AutoSnapshot {
  active: { key: string; focusId: string; stage: string; phase: string } | null
  durationMs: number
  fadeMs: number
  virtual: boolean
  seen: Record<string, string>
  visibleCount: number
  visibleTexts: string[]
  permanentCount: number
  focusId: string
  text: string
  innerText: string
  aria: string | null
  visibility: string
  opacity: number
  width: number
  height: number
  scrollWidth: number
  clientWidth: number
  maxWidth: string
  whiteSpace: string
  overflowWrap: string
  textOverflow: string
  rect: { left: number; right: number; top: number; bottom: number; width: number; height: number }
  stageLeft: number
  stageRight: number
  docOverflow: number
  bodyOverflow: number
  cardHeight: number
  clippedLeft: boolean
  clippedRight: boolean
}

interface FrameSample {
  at: number
  label: string
  visible: boolean
  opacity: number
  text: string
  phase: string | null
  autoOut: boolean
}

function readSnapshot(context: PageContext): Promise<AutoSnapshot> {
  return context.evaluate<AutoSnapshot>(`(() => {
    const api = window.__ctrlStageAutoTip
    const state = api ? api.state() : { active: null, durationMs: 0, fadeMs: 0, virtual: false, seen: {} }
    const segs = [...document.querySelectorAll(".focus-stage-seg.is-tip")]
    const seg = segs[0] || null
    const tip = seg ? seg.querySelector(".focus-seg-tip") : null
    const visibleTips = [...document.querySelectorAll(".focus-seg-tip")].filter((node) => {
      const style = getComputedStyle(node)
      const rect = node.getBoundingClientRect()
      return style.visibility === "visible" && Number(style.opacity) > 0.5 && rect.width > 0 && rect.height > 0
    })
    const card = seg ? seg.closest(".focus-item") : document.querySelector('.focus-item[data-focus-id="foc-auto-repro"]')
    const stage = seg ? seg.closest(".focus-stage") : card ? card.querySelector(".focus-stage") : null
    const rect = tip ? tip.getBoundingClientRect() : { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }
    const stageRect = stage ? stage.getBoundingClientRect() : { left: 0, right: 0 }
    const style = tip ? getComputedStyle(tip) : null
    return {
      active: state.active,
      durationMs: state.durationMs,
      fadeMs: state.fadeMs,
      virtual: state.virtual,
      seen: state.seen || {},
      visibleCount: visibleTips.length,
      visibleTexts: visibleTips.map((node) => node.textContent || ""),
      permanentCount: document.querySelectorAll(".focus-seg-current").length,
      focusId: card ? String(card.dataset.focusId || "") : "",
      text: tip ? tip.textContent || "" : "",
      innerText: tip ? tip.innerText || "" : "",
      aria: seg ? seg.getAttribute("aria-label") : null,
      visibility: style ? style.visibility : "hidden",
      opacity: style ? Number(style.opacity) : 0,
      width: rect.width,
      height: rect.height,
      scrollWidth: tip ? tip.scrollWidth : 0,
      clientWidth: tip ? tip.clientWidth : 0,
      maxWidth: style ? style.maxWidth : "",
      whiteSpace: style ? style.whiteSpace : "",
      overflowWrap: style ? style.overflowWrap : "",
      textOverflow: style ? style.textOverflow : "",
      rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height },
      stageLeft: stageRect.left,
      stageRight: stageRect.right,
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      cardHeight: card ? card.getBoundingClientRect().height : 0,
      clippedLeft: rect.left < stageRect.left - 0.5,
      clippedRight: rect.right > stageRect.right + 0.5,
    }
  })()`)
}

function assertAutoShown(facts: AutoSnapshot, focusId: string, stage: string, text: string, viewportWidth: number, label: string): void {
  assert.ok(facts.active, `${label} auto tooltip has an active tracked segment`)
  assert.equal(facts.active.focusId, focusId, `${label} auto tooltip belongs to the expected focus`)
  assert.equal(facts.active.stage, stage, `${label} auto tooltip tracks the current stage`)
  assert.equal(facts.active.phase, "show", `${label} auto tooltip starts in the show phase`)
  assert.equal(facts.focusId, focusId, `${label} tooltip DOM belongs to the expected focus`)
  assert.equal(facts.visibleCount, 1, `${label} exactly one global tooltip is visible`)
  assert.equal(facts.visibleTexts[0], text, `${label} visible tooltip text is the complete stage name`)
  assert.equal(facts.text, text, `${label} tooltip DOM text is complete`)
  assert.equal(facts.innerText, text, `${label} tooltip rendered text loses no character`)
  assert.equal(facts.aria, text, `${label} aria label matches the complete stage name`)
  assert.equal(facts.permanentCount, 0, `${label} there is no permanent inline current-stage label`)
  assert.equal(facts.visibility, "visible", `${label} auto tooltip is visible`)
  assert.ok(facts.opacity > 0.95, `${label} auto tooltip is opaque while held`)
  assert.ok(facts.width > 0 && facts.width <= 304.5, `${label} tooltip respects the max width (${facts.width}px)`)
  assert.equal(facts.whiteSpace, "normal", `${label} tooltip can wrap`)
  assert.equal(facts.overflowWrap, "anywhere", `${label} tooltip can break long names`)
  assert.notEqual(facts.textOverflow, "ellipsis", `${label} tooltip has no ellipsis`)
  assert.ok(facts.scrollWidth <= facts.clientWidth + 1, `${label} tooltip has no hidden horizontal content`)
  assert.equal(facts.clippedLeft, false, `${label} tooltip left stays inside the stage`)
  assert.equal(facts.clippedRight, false, `${label} tooltip right stays inside the stage`)
  assert.ok(facts.rect.left >= 0 && facts.rect.right <= viewportWidth + 0.5, `${label} tooltip stays inside the viewport`)
  assert.equal(facts.docOverflow, 0, `${label} tooltip causes no document overflow`)
  assert.equal(facts.bodyOverflow, 0, `${label} tooltip causes no body overflow`)
}

async function tap(context: PageContext, x: number, y: number): Promise<void> {
  await context.devtools.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] }, context.sessionId)
  await sleep(35)
  await context.devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, context.sessionId)
  await sleep(180)
}

async function click(context: PageContext, x: number, y: number): Promise<void> {
  await context.devtools.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, context.sessionId)
  await context.devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 }, context.sessionId)
  await context.devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 }, context.sessionId)
  await sleep(180)
}

async function revealWork(page: PageContext, mobile: boolean, focusId: string): Promise<void> {
  if (mobile) {
    const toggle = await page.evaluate<{ x: number; y: number }>(`(() => {
      const rect = document.getElementById("panel-toggle").getBoundingClientRect()
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
    })()`)
    await tap(page, toggle.x, toggle.y)
    await page.waitFor(`document.body.classList.contains("panel-open")`, 5_000)
    await sleep(260)
  }
  const entry = await page.evaluate<{ x: number; y: number }>(`(() => {
    const rect = document.querySelector('[data-work-open="focus"]').getBoundingClientRect()
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
  })()`)
  if (mobile) await tap(page, entry.x, entry.y)
  else await click(page, entry.x, entry.y)
  await page.waitFor(`!document.getElementById("work").hidden && document.querySelector('.focus-item[data-focus-id="${focusId}"]')?.getBoundingClientRect().width > 0`, 10_000)
  await sleep(320)
}

async function refreshFocus(page: PageContext): Promise<void> {
  await page.evaluate(`import("/app.js").then((module) => module.__testOnly.refreshFocus())`)
  await sleep(120)
}

function seedFocuses(db: any, workspace: string, root: string): void {
  createActorFocus(db, {
    id: SECOND_ID, title: "另一个在跑 Focus", goal: "用于验证多张在跑卡按顺序单例展示。", cwd: workspace, sessionDir: path.join(root, "focus", SECOND_ID),
    stages: SECOND_STAGES, stageCurrent: SECOND_STAGES[1], now: "2026-12-20T02:00:00.000Z",
  })
  updateActorFocusStatus(db, SECOND_ID, "running")
  createActorFocus(db, {
    id: DONE_ID, title: "已完成的 Focus", goal: "已完成卡片不自动弹出。", cwd: workspace, sessionDir: path.join(root, "focus", DONE_ID),
    stages: ["调研", "报告"], stageCurrent: "报告", actorState: "done", now: "2026-12-20T01:00:00.000Z",
  })
  createActorFocus(db, {
    id: QUEUED_ID, title: "排队中的 Focus", goal: "排队转在跑时自动弹出。", cwd: workspace, sessionDir: path.join(root, "focus", QUEUED_ID),
    stages: QUEUED_STAGES, stageCurrent: QUEUED_STAGES[0], actorState: "queued", now: "2026-12-20T00:30:00.000Z",
  })
  createActorFocus(db, {
    id: REPRO_ID, title: "ctrl 状态栏显示还有 Focus 处理中...", goal: "复现查口径开头不能丢字。", cwd: workspace, sessionDir: path.join(root, "focus", REPRO_ID),
    stages: REPRO_STAGES, stageCurrent: REPRO_STAGES[0], now: "2026-12-20T03:00:00.000Z",
  })
  updateActorFocusStatus(db, REPRO_ID, "running")
  for (let index = 0; index < 6; index += 1) {
    const id = `foc-auto-open-${index}`
    createActorFocus(db, {
      id, title: `待处理的 Focus ${index + 1}`, goal: "用于让 Focus 列表出现真实滚动区域。", cwd: workspace, sessionDir: path.join(root, "focus", id),
      stages: ["调研", "报告"], stageCurrent: "调研", now: `2026-12-19T0${index}:00:00.000Z`,
    })
  }
}

async function resetMode(db: any, now: string): Promise<void> {
  updateActorFocusStage(db, REPRO_ID, { stages: REPRO_STAGES, stageCurrent: REPRO_STAGES[0], now })
  updateActorFocusState(db, QUEUED_ID, "queued", { now })
  updateActorFocusStatus(db, QUEUED_ID, "idle")
}

async function dismissIdle(page: PageContext, label: string): Promise<void> {
  await page.evaluate(`window.__ctrlStageAutoTip.advance(3200); window.__ctrlStageAutoTip.advance(220); true`)
  await page.waitFor(`window.__ctrlStageAutoTip.state().active === null && document.querySelectorAll(".focus-stage-seg.is-tip").length === 0`, 3_000)
  await sleep(40)
  const quiet = await readSnapshot(page)
  assert.equal(quiet.visibleCount, 0, `${label} the auto tooltip disappears after the timer`)
}

async function captureFrames(page: PageContext): Promise<{ holds: FrameSample[]; fade: FrameSample[] }> {
  const holds: FrameSample[] = []
  let at = 0
  for (const delta of [0, 800, 800, 800]) {
    if (delta > 0) await page.evaluate(`window.__ctrlStageAutoTip.advance(${delta}); true`)
    at += delta
    const snap = await readSnapshot(page)
    holds.push({ at, label: "hold", visible: snap.visibility === "visible" && snap.opacity > 0.5, opacity: snap.opacity, text: snap.text, phase: snap.active ? snap.active.phase : null, autoOut: false })
  }
  const fade = await page.evaluate<FrameSample[]>(`(async () => {
    const api = window.__ctrlStageAutoTip
    const seg = document.querySelector('.focus-item[data-focus-id="${REPRO_ID}"] .focus-stage-seg[data-stage="复现查口径"]')
    const tip = seg.querySelector(".focus-seg-tip")
    const samples = []
    const start = performance.now()
    let advanced = false
    await new Promise((resolve) => {
      const loop = () => {
        const style = getComputedStyle(tip)
        const rect = tip.getBoundingClientRect()
        const state = api.state()
        const elapsed = performance.now() - start
        samples.push({
          at: Math.round(elapsed),
          label: "fade",
          visible: style.visibility === "visible" && Number(style.opacity) > 0.5 && rect.width > 0,
          opacity: Number(style.opacity),
          text: tip.textContent || "",
          phase: state.active ? state.active.phase : null,
          autoOut: seg.classList.contains("is-auto-out"),
        })
        if (!advanced) {
          advanced = true
          api.advance(800)
        } else if (elapsed >= 240 && api.state().active && api.state().active.phase === "fade") {
          api.advance(220)
        }
        if (elapsed >= 420 || samples.length >= 32) {
          resolve()
          return
        }
        requestAnimationFrame(loop)
      }
      requestAnimationFrame(loop)
    })
    return samples
  })()`)
  return { holds, fade }
}

async function openAutoPage(devtools: Devtools, url: string, viewport: Viewport, theme: "light" | "dark", focusId: string): Promise<PageContext> {
  const page = await openPage(devtools, url, viewport, theme)
  if (viewport.mobile) {
    await devtools.send("Emulation.setDeviceMetricsOverride", { width: viewport.width, height: viewport.height, deviceScaleFactor: 3, mobile: true }, page.sessionId)
    await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, page.sessionId)
  }
  await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${focusId}"]') !== null && document.getElementById("work").hidden === true`, 20_000)
  await page.evaluate(`window.__ctrlStageAutoTip.installFakeClock(0); true`)
  await revealWork(page, viewport.mobile, focusId)
  await page.waitFor(`window.__ctrlStageAutoTip.state().active?.focusId === "${focusId}" && document.querySelector('.focus-item[data-focus-id="${focusId}"] .focus-stage-seg.is-tip .focus-seg-tip')?.getBoundingClientRect().width > 0`, 8_000)
  return page
}

async function verifyInitialAutoFrames(page: PageContext, label: string): Promise<void> {
  const initial = await readSnapshot(page)
  assertAutoShown(initial, REPRO_ID, "复现查口径", "复现查口径 · 进行中", MOBILE.width, `${label} initial`)
  assert.equal(initial.durationMs, 3200, `${label} default auto hold is 3200ms`)
  assert.equal(initial.fadeMs, 220, `${label} default fade is 220ms`)
  const backgroundScroll = await page.evaluate<boolean>(`(() => {
    const timeline = document.getElementById("timeline")
    if (!timeline) return false
    timeline.dispatchEvent(new Event("scroll"))
    return true
  })()`)
  assert.equal(backgroundScroll, true, `${label} a background timeline exists for the scroll isolation check`)
  await sleep(60)
  const afterBackgroundScroll = await readSnapshot(page)
  assert.equal(afterBackgroundScroll.visibleCount, 1, `${label} an unrelated background timeline scroll does not dismiss the focus tooltip`)
  assert.equal(afterBackgroundScroll.text, "复现查口径 · 进行中", `${label} background scroll leaves the same auto tooltip visible`)
  const frames = await captureFrames(page)
  assert.ok(frames.holds.length >= 3 && frames.holds.every((frame) => frame.visible && frame.opacity === 1 && frame.text === "复现查口径 · 进行中"), `${label} hold frames stay visible with full opacity`)
  assert.ok(frames.fade.length >= 6, `${label} fade sampled ${frames.fade.length} frames`)
  assert.ok(frames.fade.some((frame) => frame.autoOut && frame.opacity > 0.01 && frame.opacity < 0.99), `${label} fade has intermediate opacity frames`)
  assert.equal(frames.fade[frames.fade.length - 1]?.visible, false, `${label} fade ends hidden`)
  await page.waitFor(`window.__ctrlStageAutoTip.state().active?.focusId === "${SECOND_ID}"`, 3_000)
  assertAutoShown(await readSnapshot(page), SECOND_ID, "写结论报告", "写结论报告 · 进行中", MOBILE.width, `${label} second queued card`)
  await dismissIdle(page, `${label} second card`)
}

async function verifyStageChangeAndScroll(page: PageContext, db: any, label: string): Promise<void> {
  await updateActorFocusStage(db, REPRO_ID, { stageCurrent: "查历史根因", now: "2026-12-20T03:10:00.000Z" })
  await refreshFocus(page)
  await page.waitFor(`window.__ctrlStageAutoTip.state().active?.focusId === "${REPRO_ID}" && window.__ctrlStageAutoTip.state().active?.stage === "查历史根因"`, 5_000)
  assertAutoShown(await readSnapshot(page), REPRO_ID, "查历史根因", "查历史根因 · 进行中", MOBILE.width, `${label} stage change`)
  const scrollMove = await page.evaluate<{ tag: string; before: number; after: number }>(`(() => {
    const card = document.querySelector('.focus-item[data-focus-id="${REPRO_ID}"]')
    let node = card ? card.parentElement : null
    while (node) {
      const style = getComputedStyle(node)
      if (/(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 4) {
        const before = node.scrollTop
        node.scrollTop = before + 40
        return { tag: node.tagName, before, after: node.scrollTop }
      }
      node = node.parentElement
    }
    const before = window.scrollY
    window.scrollBy(0, 40)
    return { tag: "window", before, after: window.scrollY }
  })()`)
  assert.ok(scrollMove.after !== scrollMove.before, `${label} scrolling the focus pane moves it`)
  await page.waitFor(`window.__ctrlStageAutoTip.state().active === null && document.querySelectorAll(".focus-stage-seg.is-tip").length === 0`, 3_000)
  assert.equal((await readSnapshot(page)).visibleCount, 0, `${label} scrolling closes the auto tooltip`)
  await refreshFocus(page)
  await refreshFocus(page)
  const steady = await readSnapshot(page)
  assert.equal(steady.active, null, `${label} unchanged polling does not replay the auto tooltip`)
  assert.equal(steady.visibleCount, 0, `${label} unchanged polling leaves no tooltip visible`)
}

async function verifyClickDuringAuto(page: PageContext, db: any, label: string): Promise<void> {
  await updateActorFocusStage(db, REPRO_ID, { stageCurrent: "修复计数一致", now: "2026-12-20T03:20:00.000Z" })
  await refreshFocus(page)
  await page.waitFor(`window.__ctrlStageAutoTip.state().active?.focusId === "${REPRO_ID}" && window.__ctrlStageAutoTip.state().active?.stage === "修复计数一致"`, 5_000)
  assertAutoShown(await readSnapshot(page), REPRO_ID, "修复计数一致", "修复计数一致 · 进行中", MOBILE.width, `${label} third stage`)
  const point = await page.evaluate<{ x: number; y: number }>(`(() => {
    const seg = document.querySelectorAll('.focus-item[data-focus-id="${REPRO_ID}"] .focus-stage-seg')[3]
    const rect = seg.getBoundingClientRect()
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
  })()`)
  await tap(page, point.x, point.y)
  await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${REPRO_ID}"] .focus-stage-seg[data-stage="验证上线7333"]')?.classList.contains("is-tip")`, 3_000)
  const clicked = await readSnapshot(page)
  assert.equal(clicked.active, null, `${label} user tap replaces auto state with a held tooltip`)
  assert.equal(clicked.text, "验证上线7333 · 未开始", `${label} tap switches to the tapped segment full name`)
  assert.equal(clicked.visibleCount, 1, `${label} only one tooltip remains after tap`)
  await page.evaluate(`window.__ctrlStageAutoTip.advance(6000); true`)
  await sleep(60)
  assert.equal((await readSnapshot(page)).visibleCount, 1, `${label} clicked tooltip survives the auto timer`)
  const outside = await page.evaluate<{ x: number; y: number }>(`(() => {
    const rect = document.querySelector('.focus-item[data-focus-id="${REPRO_ID}"]').getBoundingClientRect()
    return { x: 4, y: Math.max(8, Math.min(innerHeight - 8, rect.top + rect.height / 2)) }
  })()`)
  await tap(page, outside.x, outside.y)
  await page.waitFor(`document.querySelectorAll(".focus-stage-seg.is-tip").length === 0`, 3_000)
  assert.equal((await readSnapshot(page)).visibleCount, 0, `${label} tapping outside closes the clicked tooltip`)
}

async function verifyRenameQueuedAndDone(page: PageContext, db: any, label: string): Promise<void> {
  await updateActorFocusStage(db, REPRO_ID, { stages: ["复现查口径新", ...REPRO_STAGES.slice(1)], stageCurrent: "复现查口径新", now: "2026-12-20T03:30:00.000Z" })
  await refreshFocus(page)
  await page.waitFor(`window.__ctrlStageAutoTip.state().active?.focusId === "${REPRO_ID}" && window.__ctrlStageAutoTip.state().active?.stage === "复现查口径新"`, 5_000)
  assertAutoShown(await readSnapshot(page), REPRO_ID, "复现查口径新", "复现查口径新 · 进行中", MOBILE.width, `${label} stage rename`)
  await dismissIdle(page, `${label} stage rename`)
  await updateActorFocusState(db, QUEUED_ID, "active", { now: "2026-12-20T03:40:00.000Z" })
  await updateActorFocusStatus(db, QUEUED_ID, "running")
  await refreshFocus(page)
  await page.waitFor(`window.__ctrlStageAutoTip.state().active?.focusId === "${QUEUED_ID}" && window.__ctrlStageAutoTip.state().active?.stage === "排队一"`, 5_000)
  assertAutoShown(await readSnapshot(page), QUEUED_ID, "排队一", "排队一 · 进行中", MOBILE.width, `${label} queued to running`)
  await dismissIdle(page, `${label} queued to running`)
  const done = await page.evaluate<{ seen: boolean; tip: boolean }>(`(() => ({
    seen: Object.prototype.hasOwnProperty.call(window.__ctrlStageAutoTip.state().seen, "${DONE_ID}"),
    tip: Boolean(document.querySelector('.focus-item[data-focus-id="${DONE_ID}"] .focus-stage-seg.is-tip')),
  }))()`)
  assert.equal(done.seen, false, `${label} completed focus never enters the auto queue`)
  assert.equal(done.tip, false, `${label} completed focus never shows an auto tooltip`)
}

async function verifyMobileFlow(devtools: Devtools, db: any, url: string, theme: "light" | "dark"): Promise<void> {
  const from = devtools.events.length
  const label = `390px ${theme}`
  const page = await openAutoPage(devtools, url, MOBILE, theme, REPRO_ID)
  try {
    await verifyInitialAutoFrames(page, label)
    await verifyStageChangeAndScroll(page, db, label)
    await verifyClickDuringAuto(page, db, label)
    await verifyRenameQueuedAndDone(page, db, label)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${label} console has no errors`)
  } finally {
    await page.close()
  }
}

async function verifyDesktopFlow(devtools: Devtools, db: any, url: string, theme: "light" | "dark"): Promise<void> {
  const from = devtools.events.length
  const label = `1280px ${theme}`
  const page = await openAutoPage(devtools, url, DESKTOP, theme, REPRO_ID)
  try {
    assertAutoShown(await readSnapshot(page), REPRO_ID, "复现查口径", "复现查口径 · 进行中", DESKTOP.width, `${label} initial`)
    await page.evaluate(`window.__ctrlStageAutoTip.advance(3200); true`)
    assert.equal((await readSnapshot(page)).active?.phase, "fade", `${label} desktop auto tooltip fades at 3200ms`)
    await page.evaluate(`window.__ctrlStageAutoTip.advance(220); true`)
    await page.waitFor(`window.__ctrlStageAutoTip.state().active?.focusId === "${SECOND_ID}"`, 3_000)
    assertAutoShown(await readSnapshot(page), SECOND_ID, "写结论报告", "写结论报告 · 进行中", DESKTOP.width, `${label} second queued card`)
    await page.evaluate(`window.__ctrlStageAutoTip.advance(3200); window.__ctrlStageAutoTip.advance(220); true`)
    await page.waitFor(`window.__ctrlStageAutoTip.state().active === null`, 3_000)
    await updateActorFocusStage(db, REPRO_ID, { stageCurrent: "查历史根因", now: "2026-12-20T05:00:00.000Z" })
    await refreshFocus(page)
    await page.waitFor(`window.__ctrlStageAutoTip.state().active?.focusId === "${REPRO_ID}" && window.__ctrlStageAutoTip.state().active?.stage === "查历史根因"`, 5_000)
    assertAutoShown(await readSnapshot(page), REPRO_ID, "查历史根因", "查历史根因 · 进行中", DESKTOP.width, `${label} stage change`)
    const point = await page.evaluate<{ x: number; y: number }>(`(() => {
      const seg = document.querySelectorAll('.focus-item[data-focus-id="${REPRO_ID}"] .focus-stage-seg')[4]
      const rect = seg.getBoundingClientRect()
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
    })()`)
    await click(page, point.x, point.y)
    await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${REPRO_ID}"] .focus-stage-seg[data-stage="报告"]')?.classList.contains("is-tip")`, 3_000)
    const clicked = await readSnapshot(page)
    assert.equal(clicked.active, null, `${label} desktop click replaces auto with held tooltip`)
    assert.equal(clicked.text, "报告 · 未开始", `${label} desktop click shows the clicked segment full name`)
    assert.equal(clicked.clippedRight, false, `${label} right-edge clicked tooltip stays inside the stage`)
    await page.evaluate(`window.__ctrlStageAutoTip.advance(6000); true`)
    await sleep(60)
    assert.equal((await readSnapshot(page)).visibleCount, 1, `${label} clicked desktop tooltip stays open past the auto timer`)
    await page.evaluate(`document.body.dispatchEvent(new MouseEvent("click", { bubbles: true })); true`)
    await page.waitFor(`document.querySelectorAll(".focus-stage-seg.is-tip").length === 0`, 3_000)
    assert.equal((await readSnapshot(page)).visibleCount, 0, `${label} outside click closes the desktop tooltip`)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${label} console has no errors`)
  } finally {
    await page.close()
  }
}

function makeServerFixture(): Promise<{ root: string; workspace: string; profile: string }> {
  return Promise.all([
    mkdtemp(path.join(tmpdir(), "ctrl-auto-tip-root-")),
    mkdtemp(path.join(tmpdir(), "ctrl-auto-tip-work-")),
    mkdtemp(path.join(tmpdir(), "ctrl-auto-tip-chrome-")),
  ]).then(([root, workspace, profile]) => ({ root, workspace, profile }))
}

async function startFixture(): Promise<{ running: RunningServer; db: any; fixture: { root: string; workspace: string; profile: string }; chrome: ReturnType<typeof spawnChrome>; devtools: Devtools; url: string }> {
  const fixture = await makeServerFixture()
  const port = await freePort()
  const chrome = spawnChrome(fixture.profile, port)
  const running = await startServer({ root: fixture.root, agent: "auto-tip-e2e", workspace: fixture.workspace, port: 0, host: "127.0.0.1", dream: false, scheduler: { enabled: false } })
  const db = running.ctx.memory.handle()
  assert.ok(db)
  seedFocuses(db, fixture.workspace, fixture.root)
  const devtools = await connect(await waitForSocket(port))
  return { running, db, fixture, chrome, devtools, url: `http://127.0.0.1:${running.port}/` }
}

async function stopFixture(context: { running: RunningServer; fixture: { root: string; workspace: string; profile: string }; chrome: ReturnType<typeof spawnChrome> }): Promise<void> {
  await closeChrome(context.chrome)
  await context.running.close()
  await rmTree(context.fixture.root)
  await rmTree(context.fixture.workspace)
  await rmTree(context.fixture.profile)
}

test("390×844 DPR3 touch light and dark auto-show the full current stage name, fade, dedupe, update and stay single", { timeout: 240_000 }, async () => {
  const ctx = await startFixture()
  try {
    for (const theme of ["light", "dark"] as const) {
      await resetMode(ctx.db, theme === "light" ? "2026-12-20T04:00:00.000Z" : "2026-12-20T06:00:00.000Z")
      await verifyMobileFlow(ctx.devtools, ctx.db, ctx.url, theme)
    }
  } finally {
    await stopFixture(ctx)
  }
})

test("1280×900 light and dark auto-show the full current stage name, fade and keep click behavior", { timeout: 240_000 }, async () => {
  const ctx = await startFixture()
  try {
    for (const theme of ["light", "dark"] as const) {
      await resetMode(ctx.db, theme === "light" ? "2026-12-20T07:00:00.000Z" : "2026-12-20T08:00:00.000Z")
      await verifyDesktopFlow(ctx.devtools, ctx.db, ctx.url, theme)
    }
  } finally {
    await stopFixture(ctx)
  }
})

test("reduced motion hides the auto tooltip instantly without a fade class", { timeout: 120_000 }, async () => {
  const ctx = await startFixture()
  try {
    const page = await openPage(ctx.devtools, `${ctx.url}#/focus`, MOBILE, "light")
    await ctx.devtools.send("Emulation.setDeviceMetricsOverride", { width: MOBILE.width, height: MOBILE.height, deviceScaleFactor: 3, mobile: true }, page.sessionId)
    await ctx.devtools.send("Emulation.setEmulatedMedia", { media: "", features: [
      { name: "prefers-color-scheme", value: "light" },
      { name: "prefers-reduced-motion", value: "reduce" },
      { name: "hover", value: "none" },
      { name: "pointer", value: "coarse" },
    ] }, page.sessionId)
    await page.waitFor(`window.__ctrlStageAutoTip && window.__ctrlStageAutoTip.state().active?.focusId === "${REPRO_ID}"`, 15_000)
    await page.evaluate(`window.__ctrlStageAutoTip.installFakeClock(0); true`)
    await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${REPRO_ID}"] .focus-stage-seg.is-tip .focus-seg-tip')?.getBoundingClientRect().width > 0`, 5_000)
    assertAutoShown(await readSnapshot(page), REPRO_ID, "复现查口径", "复现查口径 · 进行中", MOBILE.width, "390px reduced motion")
    const before = await readSnapshot(page)
    await page.evaluate(`window.__ctrlStageAutoTip.advance(3200); true`)
    await sleep(40)
    const after = await readSnapshot(page)
    const fadeSeen = await page.evaluate<number>(`document.querySelectorAll(".focus-stage-seg.is-auto-out").length`)
    assert.equal(fadeSeen, 0, "reduced motion never adds the fade class")
    assert.equal(after.active?.focusId, SECOND_ID, "reduced motion instantly retires the first auto tooltip and moves to the queued card")
    assert.ok(before.opacity === 1 && after.opacity > 0.95, "reduced motion keeps the next tooltip fully opaque")
    await page.evaluate(`window.__ctrlStageAutoTip.advance(3200); true`)
    await sleep(40)
    assert.equal((await readSnapshot(page)).visibleCount, 0, "reduced motion dismisses the queued tooltip instantly")
    await page.close()
  } finally {
    await stopFixture(ctx)
  }
})
