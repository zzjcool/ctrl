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
const STAGES = ["调研现状", "定位根因", "实现内联 stage 名称展开", "验证双端亮暗与长阶段名字换行不溢出390", "测试上线7333并写报告"]
const CURRENT = STAGES[2]
const TITLE = "手机点击 stage 显示名字"
const GOAL = "用户反馈：手机点 stage 看不到名字；修复为卡片内联展开全部阶段并高亮当前阶段。"
const MOBILE: Viewport = { width: 390, height: 844, mobile: true }
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false }

interface StageFacts {
  cardHeight: number
  cardOverflow: number
  docOverflow: number
  bodyOverflow: number
  panelHeight: number
  panelOpen: string
  panelAriaHidden: string | null
  panelRole: string | null
  panelPosition: string
  panelText: string
  names: Array<{ text: string; state: string | undefined; now: boolean }>
  segs: Array<{ width: number; height: number; expanded: string | null; controls: string | null; focusable: boolean; hitTest: boolean }>
  summaryName: string
  summaryHeight: number
}

function readFacts(context: PageContext, scroll: boolean): Promise<StageFacts> {
  return context.evaluate<StageFacts>(`(() => {
    const card = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]')
    if (!card) throw new Error("stage card missing")
    if (${scroll}) card.scrollIntoView({ block: "center", inline: "nearest" })
    const panel = card.querySelector(".focus-stage-detail")
    const rows = [...panel.querySelectorAll(".focus-stage-name-row")]
    const segs = [...card.querySelectorAll(".focus-stage-seg")]
    const summary = card.querySelector(".focus-band .focus-stage-name")
    const list = segs.map((seg) => {
      const rect = seg.getBoundingClientRect()
      const x = rect.left + rect.width / 2
      const y = rect.top + rect.height / 2
      const hit = document.elementFromPoint(x, y)
      return {
        width: rect.width,
        height: rect.height,
        expanded: seg.getAttribute("aria-expanded"),
        controls: seg.getAttribute("aria-controls"),
        focusable: seg.tagName === "BUTTON" && seg.tabIndex >= 0,
        hitTest: Boolean(hit && (hit === seg || seg.contains(hit))),
      }
    })
    return {
      cardHeight: card.getBoundingClientRect().height,
      cardOverflow: card.scrollWidth - card.clientWidth,
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      panelHeight: panel.getBoundingClientRect().height,
      panelOpen: panel.dataset.open || "",
      panelAriaHidden: panel.getAttribute("aria-hidden"),
      panelRole: panel.getAttribute("role"),
      panelPosition: getComputedStyle(panel).position,
      panelText: panel.innerText,
      names: rows.map((row) => ({
        text: row.querySelector(".focus-stage-name-text").textContent,
        state: row.dataset.state,
        now: row.className.includes("is-now"),
      })),
      segs: list,
      summaryName: summary ? summary.textContent : "",
      summaryHeight: summary ? summary.getBoundingClientRect().height : 0,
    }
  })()`)
}

function panelContrast(context: PageContext): Promise<number> {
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
    const background = (node) => {
      for (let current = node; current; current = current.parentElement) {
        const raw = getComputedStyle(current).backgroundColor
        const parts = (String(raw).match(/[0-9.]+/g) || []).map(Number)
        if (parts.length >= 3 && (parts.length < 4 || parts[3] > 0.1)) return parseColor(raw)
      }
      return [255, 255, 255]
    }
    const card = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]')
    const nodes = [
      card.querySelector(".focus-stage-name-row .focus-stage-name-text"),
      card.querySelector(".focus-stage-name-row.is-now .focus-stage-name-state"),
      card.querySelector(".focus-stage-name-row .focus-stage-name-state"),
    ]
    let min = Infinity
    for (const node of nodes) {
      const l1 = lum(parseColor(getComputedStyle(node).color))
      const l2 = lum(background(node))
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
      if (ratio < min) min = ratio
    }
    return min
  })()`)
}

async function tap(context: PageContext, x: number, y: number): Promise<void> {
  await context.devtools.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] }, context.sessionId)
  await sleep(40)
  await context.devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, context.sessionId)
  await sleep(320)
}

async function tapSeg(context: PageContext, index: number): Promise<void> {
  await context.evaluate(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg[data-stage="${STAGES[index]}"]').scrollIntoView({ block: "center" })`)
  await sleep(80)
  const rect = await context.evaluate<{ x: number; y: number }>(`(() => {
    const seg = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg[data-stage="${STAGES[index]}"]')
    const rect = seg.getBoundingClientRect()
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
  })()`)
  await tap(context, rect.x, rect.y)
}

async function pressKey(context: PageContext, key: string, code: string, keyCode: number): Promise<void> {
  const base = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode }
  await context.devtools.send("Input.dispatchKeyEvent", key === "Enter" ? { ...base, type: "keyDown", text: "\r" } : { ...base, type: "keyDown" }, context.sessionId)
  await context.devtools.send("Input.dispatchKeyEvent", { ...base, type: "keyUp" }, context.sessionId)
  await sleep(320)
}

function assertCollapsed(facts: StageFacts, label: string, mobile: boolean): void {
  assert.equal(facts.docOverflow, 0, `${label} document overflows`)
  assert.equal(facts.bodyOverflow, 0, `${label} body overflows`)
  assert.equal(facts.cardOverflow, 0, `${label} card overflows`)
  assert.equal(facts.panelOpen, "0", `${label} stage names start folded`)
  assert.equal(facts.panelAriaHidden, "true", `${label} folded panel is hidden from assistive tech`)
  assert.equal(facts.panelRole, "region", `${label} stage names are a region`)
  assert.equal(facts.panelPosition, "static", `${label} stage names stay in the card flow, not an overlay`)
  assert.ok(facts.panelHeight <= 0.5, `${label} collapsed stage names take no height at ${facts.panelHeight}px`)
  assert.equal(facts.summaryName, CURRENT, `${label} summary keeps the current stage name`)
  assert.equal(facts.names.length, STAGES.length)
  assert.deepEqual(facts.names.map((row) => row.text), STAGES, `${label} all stage names are present in the card`)
  assert.deepEqual(facts.names.map((row) => row.state), ["done", "done", "now", "future", "future"])
  assert.deepEqual(facts.names.map((row) => row.now), [false, false, true, false, false])
  assert.ok(facts.names[2]?.text === CURRENT)
  assert.equal(facts.segs.length, STAGES.length)
  for (const [index, seg] of facts.segs.entries()) {
    assert.equal(seg.expanded, "false", `${label} segment ${index + 1} aria-expanded starts false`)
    assert.ok(seg.controls !== null && seg.controls.includes(FOCUS_ID), `${label} segment ${index + 1} controls the stage region`)
    assert.equal(seg.focusable, true, `${label} segment ${index + 1} is keyboard reachable`)
    assert.equal(seg.hitTest, true, `${label} segment ${index + 1} receives its center tap`)
    if (mobile) {
      assert.ok(seg.height >= 43.5, `${label} segment ${index + 1} touch height ${seg.height}px`)
      assert.ok(seg.width >= 43.5, `${label} segment ${index + 1} touch width ${seg.width}px`)
    }
  }
}

function assertExpanded(facts: StageFacts, collapsed: StageFacts, label: string): void {
  assert.equal(facts.docOverflow, 0, `${label} expanded document overflows`)
  assert.equal(facts.bodyOverflow, 0, `${label} expanded body overflows`)
  assert.equal(facts.cardOverflow, 0, `${label} expanded card overflows`)
  assert.equal(facts.panelOpen, "1", `${label} tap expands stage names`)
  assert.equal(facts.panelAriaHidden, "false", `${label} expanded panel is exposed`)
  assert.ok(facts.panelHeight > 40, `${label} stage names grow to ${facts.panelHeight}px`)
  assert.ok(facts.cardHeight > collapsed.cardHeight + 30, `${label} card grows to show names`)
  assert.ok(Math.abs(facts.summaryHeight - collapsed.summaryHeight) <= 0.5, `${label} summary line does not move`)
  for (const [index, seg] of facts.segs.entries()) {
    assert.equal(seg.expanded, "true", `${label} segment ${index + 1} aria-expanded turns true`)
  }
  for (const name of STAGES) assert.ok(facts.panelText.includes(name), `${label} expanded panel shows ${name}`)
  assert.ok(facts.panelText.includes("当前"), `${label} current stage carries the current flag`)
  assert.ok(facts.panelText.includes("已完成") && facts.panelText.includes("进行中") && facts.panelText.includes("未开始"))
}

function assertSmooth(frames: Array<{ height: number; panel: number; opacity: number }>, from: number, to: number, label: string): void {
  assert.ok(frames.length >= 6, `${label} transition sampled ${frames.length} frames`)
  const first = frames[0] as { height: number; panel: number; opacity: number }
  const last = frames[frames.length - 1] as { height: number; panel: number; opacity: number }
  assert.ok(Math.abs(first.height - from) <= 1, `${label} transition starts at ${from}px`)
  assert.ok(Math.abs(last.height - to) <= 1, `${label} transition settles at ${to}px`)
  const minPanel = Math.min(1, Math.abs(to - from) - 1)
  const moving = frames.filter((frame) => frame.panel > minPanel && frame.height > Math.min(from, to) + 1 && frame.height < Math.max(from, to) - 1)
  assert.ok(moving.length >= 3, `${label} transition has ${moving.length} intermediate frames`)
  assert.ok(frames.some((frame) => frame.opacity > 0.01 && frame.opacity < 0.99), `${label} transition fades through opacity`)
}

function sampleClickFrames(context: PageContext): Promise<Array<{ height: number; panel: number; opacity: number }>> {
  return context.evaluate(`(async () => {
    const card = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]')
    const panel = card.querySelector(".focus-stage-detail")
    const seg = card.querySelector(".focus-stage-seg")
    const snap = () => ({
      height: card.getBoundingClientRect().height,
      panel: panel.getBoundingClientRect().height,
      opacity: Number.parseFloat(getComputedStyle(panel).opacity),
    })
    const frames = [snap()]
    seg.click()
    const start = performance.now()
    await new Promise((resolve) => {
      const loop = () => {
        const elapsed = performance.now() - start
        frames.push(snap())
        if (elapsed < 420) requestAnimationFrame(loop)
        else resolve(null)
      }
      requestAnimationFrame(loop)
    })
    return frames
  })()`)
}

async function verifyReducedMotion(devtools: Devtools, page: PageContext, label: string, mobile: boolean): Promise<void> {
  await devtools.send("Emulation.setEmulatedMedia", { media: "", features: [{ name: "prefers-reduced-motion", value: "reduce" }, { name: "hover", value: mobile ? "none" : "hover" }] }, page.sessionId)
  await sleep(80)
  const reduced = await page.evaluate<{ before: number; openedHeight: number; openedOpacity: number; open: string; closedHeight: number; close: string }>(`(() => {
    const card = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]')
    const seg = card.querySelector(".focus-stage-seg")
    const panel = card.querySelector(".focus-stage-detail")
    const before = card.getBoundingClientRect().height
    seg.click()
    const openedHeight = card.getBoundingClientRect().height
    const openedOpacity = Number.parseFloat(getComputedStyle(panel).opacity)
    const open = panel.dataset.open
    seg.click()
    const closedHeight = card.getBoundingClientRect().height
    const close = panel.dataset.open
    return { before, openedHeight, openedOpacity, open, closedHeight, close }
  })()`)
  assert.equal(reduced.open, "1", `${label} reduced motion opens`)
  assert.equal(reduced.close, "0", `${label} reduced motion closes`)
  assert.ok(reduced.openedHeight > reduced.before + 30, `${label} reduced motion opens in the same task`)
  assert.equal(reduced.openedOpacity, 1, `${label} reduced motion shows content immediately`)
  assert.ok(Math.abs(reduced.closedHeight - reduced.before) <= 1, `${label} reduced motion folds in the same task`)
}

async function verifyViewport(devtools: Devtools, url: string, viewport: Viewport, theme: "light" | "dark"): Promise<void> {
  const from = devtools.events.length
  const label = `${viewport.width}px ${theme}`
  const page = await openPage(devtools, `${url}#/focus`, viewport, theme)
  try {
    await page.waitFor(`(() => { const card = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]'); return Boolean(card && card.querySelector(".focus-stage-detail")) })()`, 20_000)
    await sleep(300)
    const collapsed = await readFacts(page, true)
    assertCollapsed(collapsed, label, viewport.mobile)
    if (viewport.mobile) assert.ok(Math.abs(collapsed.cardHeight - 132) <= 1, `${label} folded card stays 132px at ${collapsed.cardHeight}px`)
    const contrast = await panelContrast(page)
    assert.ok(contrast >= 4.5, `${label} stage names contrast ${contrast.toFixed(2)}`)
    if (viewport.mobile) {
      const hashBefore = await page.evaluate<string>(`location.hash`)
      await tapSeg(page, 1)
      await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-detail')?.dataset.open === '1'`)
      assert.equal(await page.evaluate<string>(`location.hash`), hashBefore, `${label} tapping a stage does not open the focus detail`)
      const expanded = await readFacts(page, false)
      assertExpanded(expanded, collapsed, label)
      assert.ok(Math.abs(expanded.cardHeight - 132) > 30)
      await tapSeg(page, 1)
      await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg[data-stage="${STAGES[1]}"]')?.getAttribute('aria-expanded') === 'false'`)
      await sleep(260)
      const folded = await readFacts(page, false)
      assert.ok(Math.abs(folded.cardHeight - collapsed.cardHeight) <= 1, `${label} tap again folds back to ${folded.cardHeight}px`)
      assert.equal(folded.panelOpen, "0")
      await tapSeg(page, 2)
      await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-detail')?.dataset.open === '1'`)
      const pinned = await readFacts(page, false)
      assertExpanded(pinned, collapsed, label)
      await tapSeg(page, 2)
      await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-detail')?.dataset.open === '0'`)
      await sleep(260)
    } else {
      const opened = await sampleClickFrames(page)
      await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-detail')?.dataset.open === '1'`)
      const expanded = await readFacts(page, false)
      assertExpanded(expanded, collapsed, label)
      assertSmooth(opened, collapsed.cardHeight, expanded.cardHeight, `${label} open`)
      const closed = await sampleClickFrames(page)
      await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-detail')?.dataset.open === '0'`)
      await sleep(260)
      const folded = await readFacts(page, false)
      assert.ok(Math.abs(folded.cardHeight - collapsed.cardHeight) <= 1, `${label} click again folds back to ${folded.cardHeight}px`)
      assertSmooth(closed, expanded.cardHeight, collapsed.cardHeight, `${label} close`)
      const seg0 = await page.evaluate(`(() => { const seg = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg'); seg.focus(); return document.activeElement === seg })()`)
      assert.equal(seg0, true, `${label} stage segment takes keyboard focus`)
      await pressKey(page, " ", "Space", 32)
      await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-detail')?.dataset.open === '1'`)
      assertExpanded(await readFacts(page, false), collapsed, label)
      await pressKey(page, "Enter", "Enter", 13)
      await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-detail')?.dataset.open === '0'`)
      await sleep(260)
      const keyboardFolded = await readFacts(page, false)
      assert.ok(Math.abs(keyboardFolded.cardHeight - collapsed.cardHeight) <= 1, `${label} keyboard closes back to ${keyboardFolded.cardHeight}px`)
    }
    await verifyReducedMotion(devtools, page, label, viewport.mobile)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${label} console has errors`)
  } finally {
    await page.close()
  }
}

test("phone stage tap reveals inline stage names without growing folded cards, and desktop keeps hover/keyboard access", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-stage-name-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-stage-name-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-stage-name-chrome-"))
  let running: RunningServer | null = null
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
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
      id: "foc-stage-name-tail",
      title: "列表尾部占位 focus",
      goal: "让被测卡片不是最后一张，保持卡片底部规则一致。",
      cwd: workspace,
      sessionDir: path.join(root, "focus", "foc-stage-name-tail"),
      now: "2026-12-20T01:00:00.000Z",
    })
    updateActorFocusStatus(db, "foc-stage-name-tail", "running")
    const devtools = await connect(await waitForSocket(port))
    const url = `http://127.0.0.1:${running.port}/`
    for (const theme of ["light", "dark"] as const) {
      await verifyViewport(devtools, url, MOBILE, theme)
      await verifyViewport(devtools, url, DESKTOP, theme)
    }
  } finally {
    await closeChrome(chrome)
    if (running !== null) await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
})
