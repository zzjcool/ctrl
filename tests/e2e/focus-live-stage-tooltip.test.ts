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

const STAGES = ["量行距并定标准", "调整卡片间距", "四端与0px回归", "上线7333", "回报"]
const MOBILE: Viewport = { width: 390, height: 844, mobile: true }
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false }

interface StageSnapshot {
  segments: Array<{ stage: string; state: string; aria: string | null; tip: string }>
  summary: string
  percent: string
  state: string
}

function readCard(page: PageContext, id: string): Promise<StageSnapshot> {
  return page.evaluate<StageSnapshot>(`(() => {
    const card = document.querySelector('.focus-item[data-focus-id="${id}"]')
    if (!card) throw new Error("card missing")
    const segments = [...card.querySelectorAll(".focus-stage-seg")].map((seg) => ({
      stage: seg.dataset.stage || "",
      state: seg.dataset.state || "",
      aria: seg.getAttribute("aria-label"),
      tip: seg.querySelector(".focus-seg-tip")?.textContent || "",
    }))
    return {
      segments,
      summary: card.querySelector(".focus-stage-name")?.textContent || "",
      percent: card.querySelector(".focus-percent-value")?.textContent || "",
      state: card.dataset.state || "",
    }
  })()`)
}

function waitLiveCard(page: PageContext, id: string): Promise<void> {
  return page.waitFor(`(() => {
    const card = document.querySelector('#focus-run .focus-item[data-focus-id="${id}"]')
    return Boolean(card && card.querySelectorAll(".focus-stage-seg").length === ${STAGES.length} && !card.dataset.roll)
  })()`, 10_000)
}

function waitStageSettled(page: PageContext, id: string): Promise<void> {
  return page.waitFor(`(() => {
    const card = document.querySelector('#focus-run .focus-item[data-focus-id="${id}"]')
    if (!card || card.dataset.roll) return false
    const stage = card.querySelector(".focus-stage")
    if (!stage) return false
    const style = getComputedStyle(stage)
    return style.transform === "none" && style.overflowX === "visible" && style.overflowY === "visible"
  })()`, 5_000)
}

async function activateSegment(page: PageContext, id: string, index: number, mobile: boolean): Promise<void> {
  await page.evaluate(`document.querySelector('#focus-run .focus-item[data-focus-id="${id}"]').scrollIntoView({ block: "center" }); true`)
  await sleep(160)
  const point = await page.evaluate<{ x: number; y: number }>(`(() => {
    const seg = document.querySelectorAll('#focus-run .focus-item[data-focus-id="${id}"] .focus-stage-seg')[${index}]
    const rect = seg.getBoundingClientRect()
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
  })()`)
  if (mobile) {
    await page.devtools.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: point.x, y: point.y, id: 1, radiusX: 4, radiusY: 4, force: 1 }] }, page.sessionId)
    await sleep(40)
    await page.devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, page.sessionId)
  } else {
    await page.evaluate(`(() => { const seg = document.querySelectorAll('#focus-run .focus-item[data-focus-id="${id}"] .focus-stage-seg')[${index}]; seg.focus(); return true })()`)
    const base = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }
    await page.devtools.send("Input.dispatchKeyEvent", { ...base, type: "keyDown", text: "\r" }, page.sessionId)
    await page.devtools.send("Input.dispatchKeyEvent", { ...base, type: "keyUp" }, page.sessionId)
  }
  await sleep(260)
}

async function verifyStageTooltip(page: PageContext, id: string, index: number, label: string): Promise<void> {
  await page.waitFor(`document.querySelectorAll('#focus-run .focus-item[data-focus-id="${id}"] .focus-stage-seg')[${index}]?.classList.contains("is-tip")`)
  const tip = await page.evaluate<any>(`(() => {
    const card = document.querySelector('#focus-run .focus-item[data-focus-id="${id}"]')
    const stage = card.querySelector(".focus-stage")
    const seg = [...card.querySelectorAll(".focus-stage-seg")][${index}]
    const box = seg.querySelector(".focus-seg-tip")
    const cs = getComputedStyle(box)
    const rect = box.getBoundingClientRect()
    const stageRect = stage.getBoundingClientRect()
    return {
      text: box.textContent || "",
      visibility: cs.visibility,
      opacity: Number(cs.opacity),
      background: cs.backgroundColor,
      width: rect.width,
      height: rect.height,
      top: rect.top,
      bottom: rect.bottom,
      left: rect.left,
      right: rect.right,
      stageTop: stageRect.top,
      stageLeft: stageRect.left,
      stageRight: stageRect.right,
      cardHeight: card.getBoundingClientRect().height,
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      visibleCount: [...card.querySelectorAll(".focus-seg-tip")].filter((node) => {
        const nodeStyle = getComputedStyle(node)
        return nodeStyle.visibility === "visible" && Number(nodeStyle.opacity) > 0.5 && node.getBoundingClientRect().width > 0
      }).length,
    }
  })()`)
  assert.equal(tip.text, `${STAGES[index]} · 未开始`, `${label} tooltip names the live stage`)
  assert.equal(tip.visibility, "visible", `${label} tooltip is visible`)
  assert.ok(tip.opacity >= 0.95, `${label} tooltip is opaque`)
  assert.notEqual(tip.background, "rgba(0, 0, 0, 0)", `${label} tooltip paints its own box`)
  assert.ok(tip.width > 40 && tip.height > 24, `${label} tooltip box keeps a readable size ${tip.width}x${tip.height}`)
  assert.ok(tip.left >= tip.stageLeft - 1 && tip.right <= tip.stageRight + 1, `${label} tooltip stays inside the stage width`)
  assert.ok(tip.top >= 0 && tip.bottom <= tip.stageTop + 1, `${label} tooltip sits above the stage inside the viewport`)
  assert.equal(tip.visibleCount, 1, `${label} only one stage tooltip is visible`)
  assert.equal(tip.docOverflow, 0, `${label} document never overflows`)
  assert.equal(tip.bodyOverflow, 0, `${label} body never overflows`)
}

function watchRoll(page: PageContext): Promise<boolean> {
  return page.evaluate<boolean>(`(() => {
    window.__rollSeen = false
    window.__rollObs?.disconnect()
    const root = document.getElementById("focus-panel")
    const mark = () => {
      if (!window.__rollSeen && root.querySelector('.focus-item[data-roll="1"]')) window.__rollSeen = true
    }
    window.__rollObs = new MutationObserver(mark)
    window.__rollObs.observe(root, { subtree: true, attributes: true, attributeFilter: ["data-roll"], childList: true })
    return true
  })()`)
}

function readRollSeen(page: PageContext): Promise<boolean> {
  return page.evaluate<boolean>(`(() => {
    window.__rollObs?.disconnect()
    return window.__rollSeen === true
  })()`)
}

async function verifyCombo(
  devtools: Devtools,
  url: string,
  db: any,
  running: RunningServer,
  viewport: Viewport,
  theme: "light" | "dark",
): Promise<void> {
  const id = `foc-live-stage-${viewport.width}-${theme}`
  const label = `${viewport.width}px ${theme}`
  createActorFocus(db, {
    id,
    title: "实时 stage 加载回归",
    goal: "验证实时状态变化后的阶段条与悬浮名称",
    cwd: running.ctx.agentHome,
    sessionDir: path.join(running.ctx.agentHome, "focus", id),
    stages: STAGES,
    stageCurrent: STAGES[0],
    now: "2026-12-25T01:00:00.000Z",
  })
  const from = devtools.events.length
  const page = await openPage(devtools, `${url}#/focus`, viewport, theme)
  try {
    await devtools.send("Emulation.setDeviceMetricsOverride", { width: viewport.width, height: viewport.height, deviceScaleFactor: viewport.mobile ? 3 : 1, mobile: viewport.mobile }, page.sessionId)
    if (viewport.mobile) await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, page.sessionId)
    await page.waitFor(`document.querySelectorAll('.focus-item[data-focus-id="${id}"] .focus-stage-seg').length === ${STAGES.length}`, 15_000)
    await sleep(500)
    await page.evaluate(`window.__ctrlStageAutoTip?.reset?.(); true`)
    await page.waitFor(`document.querySelectorAll(".focus-stage-seg.is-tip").length === 0`)
    await watchRoll(page)
    updateActorFocusStatus(db, id, "running")
    running.ctx.eventBus?.publish("focus.update", { id, state: "doing" })
    await waitLiveCard(page, id)
    assert.equal(await readRollSeen(page), true, `${label} live state change runs the roll once`)
    await waitStageSettled(page, id)
    const live = await readCard(page, id)
    assert.equal(live.state, "doing", `${label} live card state advanced`)
    assert.deepEqual(live.segments.map((seg) => seg.stage), STAGES, `${label} live card keeps every stage name`)
    assert.equal(live.segments[0]?.state, "now", `${label} current stage stays first`)
    assert.equal(live.segments[1]?.state, "future", `${label} second stage is pending`)
    assert.equal(live.summary, STAGES[0], `${label} summary names current stage`)
    assert.equal(live.percent, "0%", `${label} live card percent`)
    const heightBefore = await page.evaluate<number>(`document.querySelector('#focus-run .focus-item[data-focus-id="${id}"]').getBoundingClientRect().height`)
    await activateSegment(page, id, 1, viewport.mobile)
    await verifyStageTooltip(page, id, 1, label)
    const heightAfter = await page.evaluate<number>(`document.querySelector('#focus-run .focus-item[data-focus-id="${id}"]').getBoundingClientRect().height`)
    assert.ok(Math.abs(heightAfter - heightBefore) <= 1, `${label} tooltip does not shift card height`)
    await devtools.send("Page.navigate", { url: `${url}#/focus` }, page.sessionId)
    await page.waitFor(`document.querySelectorAll('#focus-run .focus-item[data-focus-id="${id}"] .focus-stage-seg').length === ${STAGES.length}`, 15_000)
    await sleep(600)
    await page.evaluate(`window.__ctrlStageAutoTip?.reset?.(); true`)
    const reloaded = await readCard(page, id)
    assert.deepEqual(reloaded, live, `${label} reload matches live DOM text and stage data`)
    assert.equal(await page.evaluate<boolean>(`document.querySelector('.focus-item[data-focus-id="${id}"]').dataset.roll === undefined`), true, `${label} reload has no roll flag`)
    await activateSegment(page, id, 1, viewport.mobile)
    await verifyStageTooltip(page, id, 1, `${label} reloaded`)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${label} console stays clean`)
  } finally {
    await page.close()
  }
}

test("live state changes keep stage names, unclipped tooltips and reload parity", { timeout: 240_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-live-stage-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-live-stage-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-live-stage-chrome-"))
  let running: RunningServer | null = null
  const port = await freePort()
  const chrome = spawnChrome(profile, port, ["--blink-settings=availableHoverTypes=2,primaryHoverType=2,availablePointerTypes=4,primaryPointerType=4"])
  try {
    running = await startServer({ root, agent: "focus-live-stage-e2e", workspace, port: 0, host: "127.0.0.1", dream: false, scheduler: { enabled: false } })
    const db = running.ctx.memory.handle()
    assert.ok(db)
    const devtools = await connect(await waitForSocket(port))
    const url = `http://127.0.0.1:${running.port}/`
    for (const theme of ["light", "dark"] as const) {
      for (const viewport of [MOBILE, DESKTOP]) await verifyCombo(devtools, url, db, running, viewport, theme)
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
