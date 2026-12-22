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

const FOCUS_ID = "foc-stage-full-name-e2e"
const STAGES = ["复现查口径", "查历史根因", "修复计数一致", "验证上线7333", "报告"]
const WORDS = ["进行中", "未开始", "未开始", "未开始", "未开始"]
const CURRENT = STAGES[0]
const TITLE = "ctrl 状态栏显示还有 Focus 处理中..."
const MOBILE: Viewport = { width: 390, height: 844, mobile: true }
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false }

interface RectFacts {
  x: number
  y: number
  width: number
  height: number
  left: number
  right: number
  top: number
  bottom: number
}

interface DefaultLabelFacts {
  present: boolean
  text: string
  innerText: string
  styleLeft: string
  rect: RectFacts
  stageRect: RectFacts
  scrollWidth: number
  clientWidth: number
  visibility: string
  opacity: number
  clippedLeft: boolean
  clippedRight: boolean
}

interface TipFacts {
  visibleCount: number
  index: number
  stage: string
  state: string
  isTip: boolean
  text: string
  innerText: string
  ariaLabel: string | null
  rect: RectFacts
  stageRect: RectFacts
  width: number
  height: number
  scrollWidth: number
  clientWidth: number
  offsetWidth: number
  maxWidth: string
  whiteSpace: string
  overflowWrap: string
  textOverflow: string
  visibility: string
  opacity: number
  docOverflow: number
  bodyOverflow: number
  cardHeight: number
}

function readDefaultLabel(context: PageContext): Promise<DefaultLabelFacts> {
  return context.evaluate<DefaultLabelFacts>(`(() => {
    const card = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]')
    if (!card) throw new Error("stage card missing")
    const stage = card.querySelector(".focus-stage")
    const seg = card.querySelector(".focus-stage-seg.is-now")
    const label = seg ? seg.querySelector(".focus-seg-current") : null
    if (!label || !stage) {
      return { present: false, text: "", innerText: "", styleLeft: "", rect: { x: 0, y: 0, width: 0, height: 0, left: 0, right: 0, top: 0, bottom: 0 }, stageRect: { x: 0, y: 0, width: 0, height: 0, left: 0, right: 0, top: 0, bottom: 0 }, scrollWidth: 0, clientWidth: 0, visibility: "hidden", opacity: 0, clippedLeft: true, clippedRight: true }
    }
    const rect = label.getBoundingClientRect()
    const stageRect = stage.getBoundingClientRect()
    const style = getComputedStyle(label)
    return {
      present: true,
      text: label.textContent || "",
      innerText: label.innerText || "",
      styleLeft: label.style.left,
      rect: rect.toJSON(),
      stageRect: stageRect.toJSON(),
      scrollWidth: label.scrollWidth,
      clientWidth: label.clientWidth,
      visibility: style.visibility,
      opacity: Number(style.opacity),
      clippedLeft: rect.left < stageRect.left,
      clippedRight: rect.right > stageRect.right,
    }
  })()`)
}

function assertDefaultLabel(facts: DefaultLabelFacts, label: string): void {
  assert.equal(facts.present, true, `${label} default current label exists`)
  assert.equal(facts.text, `${CURRENT} · 进行中`, `${label} default current label keeps the full repro stage name`)
  assert.equal(facts.innerText, `${CURRENT} · 进行中`, `${label} visible default current label text is whole`)
  assert.equal(facts.visibility, "visible", `${label} default current label is visible`)
  assert.ok(facts.opacity > 0.5, `${label} default current label is opaque`)
  assert.notEqual(facts.styleLeft, "", `${label} default current label receives a clamped left edge after hidden render`)
  assert.ok(Number.parseFloat(facts.styleLeft) > 0, `${label} clamped left is a real pixel value`)
  assert.equal(facts.clippedLeft, false, `${label} default current label is not clipped by the stage left edge (${facts.rect.left.toFixed(2)} vs ${facts.stageRect.left.toFixed(2)})`)
  assert.equal(facts.clippedRight, false, `${label} default current label is not clipped by the stage right edge`)
  assert.ok(facts.scrollWidth <= facts.clientWidth + 1, `${label} default current label needs no internal clipping ${facts.scrollWidth} <= ${facts.clientWidth}`)
}

function readTipFacts(context: PageContext, index: number): Promise<TipFacts> {
  return context.evaluate<TipFacts>(`(() => {
    const card = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]')
    if (!card) throw new Error("stage card missing")
    const segs = [...card.querySelectorAll(".focus-stage-seg")]
    const visibleTips = [...document.querySelectorAll(".focus-seg-tip")].filter((tip) => {
      const style = getComputedStyle(tip)
      const rect = tip.getBoundingClientRect()
      return style.visibility === "visible" && Number(style.opacity) > 0.5 && rect.width > 0 && rect.height > 0
    })
    const seg = segs[${index}]
    const tip = seg.querySelector(".focus-seg-tip")
    const stage = card.querySelector(".focus-stage")
    const rect = tip.getBoundingClientRect()
    const stageRect = stage.getBoundingClientRect()
    const style = getComputedStyle(tip)
    return {
      visibleCount: visibleTips.length,
      index: segs.indexOf(seg),
      stage: seg.dataset.stage || "",
      state: seg.dataset.state || "",
      isTip: seg.classList.contains("is-tip"),
      text: tip.textContent || "",
      innerText: tip.innerText || "",
      ariaLabel: seg.getAttribute("aria-label"),
      rect: rect.toJSON(),
      stageRect: stageRect.toJSON(),
      width: rect.width,
      height: rect.height,
      scrollWidth: tip.scrollWidth,
      clientWidth: tip.clientWidth,
      offsetWidth: tip.offsetWidth,
      maxWidth: style.maxWidth,
      whiteSpace: style.whiteSpace,
      overflowWrap: style.overflowWrap,
      textOverflow: style.textOverflow,
      visibility: style.visibility,
      opacity: Number(style.opacity),
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      cardHeight: card.getBoundingClientRect().height,
    }
  })()`)
}

function assertTipFacts(facts: TipFacts, index: number, label: string, foldedHeight: number): void {
  const expectedText = `${STAGES[index]} · ${WORDS[index]}`
  assert.equal(facts.visibleCount, 1, `${label} only one global tooltip is visible`)
  assert.equal(facts.index, index, `${label} the clicked segment owns the tooltip`)
  assert.equal(facts.stage, STAGES[index], `${label} tooltip belongs to the clicked stage segment`)
  assert.equal(facts.isTip, true, `${label} clicked segment carries is-tip`)
  assert.equal(facts.text, expectedText, `${label} tooltip DOM text is the complete stage name`)
  assert.equal(facts.innerText, expectedText, `${label} tooltip rendered text loses no character`)
  assert.equal(facts.ariaLabel, expectedText, `${label} aria label matches the complete stage name`)
  assert.equal(facts.visibility, "visible", `${label} tooltip is visible on the click frame`)
  assert.ok(facts.opacity > 0.95, `${label} tooltip is opaque`)
  assert.ok(facts.width > 0 && facts.height > 0, `${label} tooltip has a measured box`)
  assert.ok(facts.width <= 304.5, `${label} tooltip respects the max width (${facts.width}px)`)
  assert.equal(facts.whiteSpace, "normal", `${label} tooltip can wrap long stage names`)
  assert.equal(facts.overflowWrap, "anywhere", `${label} tooltip can break long stage names`)
  assert.notEqual(facts.textOverflow, "ellipsis", `${label} tooltip never ellipsizes stage names`)
  assert.ok(facts.scrollWidth <= facts.clientWidth + 1, `${label} tooltip has no hidden horizontal content ${facts.scrollWidth} <= ${facts.clientWidth}`)
  assert.ok(facts.rect.left >= facts.stageRect.left - 0.5, `${label} tooltip left stays inside the stage (${facts.rect.left.toFixed(2)} >= ${facts.stageRect.left.toFixed(2)})`)
  assert.ok(facts.rect.right <= facts.stageRect.right + 0.5, `${label} tooltip right stays inside the stage (${facts.rect.right.toFixed(2)} <= ${facts.stageRect.right.toFixed(2)})`)
  assert.ok(facts.rect.left >= 0 && facts.rect.right <= 390.5, `${label} tooltip stays inside the 390px viewport`)
  assert.equal(facts.docOverflow, 0, `${label} tooltip causes no document overflow`)
  assert.equal(facts.bodyOverflow, 0, `${label} tooltip causes no body overflow`)
  assert.ok(Math.abs(facts.cardHeight - foldedHeight) <= 1, `${label} folded card height stays ${foldedHeight}px while the tooltip is open`)
}

async function tapPoint(context: PageContext, x: number, y: number): Promise<void> {
  await context.devtools.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] }, context.sessionId)
  await sleep(40)
  await context.devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, context.sessionId)
  await sleep(180)
}

async function clickPoint(context: PageContext, x: number, y: number): Promise<void> {
  await context.devtools.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, context.sessionId)
  await context.devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 }, context.sessionId)
  await context.devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 }, context.sessionId)
  await sleep(180)
}

async function revealFocusWork(page: PageContext, mobile: boolean, label: string): Promise<void> {
  if (mobile) {
    const toggle = await page.evaluate<{ x: number; y: number }>(`(() => {
      const rect = document.getElementById("panel-toggle").getBoundingClientRect()
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
    })()`)
    await tapPoint(page, toggle.x, toggle.y)
    await page.waitFor(`document.body.classList.contains("panel-open")`, 5_000)
    await sleep(260)
  }
  const entry = await page.evaluate<{ x: number; y: number }>(`(() => {
    const target = document.querySelector('[data-work-open="focus"]')
    if (!target) throw new Error("focus work entry missing")
    const rect = target.getBoundingClientRect()
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
  })()`)
  if (mobile) await tapPoint(page, entry.x, entry.y)
  else await clickPoint(page, entry.x, entry.y)
  await page.waitFor(`!document.getElementById("work").hidden && document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]')?.getBoundingClientRect().width > 0`, 10_000)
  await sleep(360)
  assert.equal(await page.evaluate<boolean>(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-seg-current')?.textContent === "${CURRENT} · 进行中"`), true, `${label} repro card renders its current stage name`)
}

async function verifyMobile(devtools: Devtools, url: string, theme: "light" | "dark"): Promise<void> {
  const from = devtools.events.length
  const label = `390px ${theme}`
  const page = await openPage(devtools, url, MOBILE, theme)
  try {
    await devtools.send("Emulation.setDeviceMetricsOverride", { width: MOBILE.width, height: MOBILE.height, deviceScaleFactor: 3, mobile: true }, page.sessionId)
    await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, page.sessionId)
    await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]') !== null && document.getElementById("work").hidden === true`, 20_000)
    await sleep(260)
    assert.equal(await page.evaluate<boolean>(`document.getElementById("work").hidden`), true, `${label} focus card first renders while the work pane is hidden`)
    await revealFocusWork(page, true, label)
    assertDefaultLabel(await readDefaultLabel(page), `${label} after hidden render reveal`)
    const foldedHeight = await page.evaluate<number>(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]').getBoundingClientRect().height`)
    for (let index = 0; index < STAGES.length; index += 1) {
      const point = await page.evaluate<{ x: number; y: number }>(`(() => {
        const seg = document.querySelectorAll('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg')[${index}]
        const rect = seg.getBoundingClientRect()
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
      })()`)
      await tapPoint(page, point.x, point.y)
      assertTipFacts(await readTipFacts(page, index), index, `${label} tap segment ${index + 1}`, foldedHeight)
      const hiddenLabel = await page.evaluate<boolean>(`(() => {
        const el = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-seg-current')
        const style = getComputedStyle(el)
        return style.visibility === "hidden" || Number(style.opacity) <= 0.01
      })()`)
      assert.equal(hiddenLabel, true, `${label} default label yields while tooltip ${index + 1} is open`)
    }
    const outside = await page.evaluate<{ x: number; y: number }>(`(() => {
      const rect = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-text').getBoundingClientRect()
      return { x: rect.left + 20, y: rect.top + 10 }
    })()`)
    await tapPoint(page, outside.x, outside.y)
    const afterClose = await page.evaluate<{ visible: number; labelVisible: boolean }>(`(() => {
      const visible = [...document.querySelectorAll(".focus-seg-tip")].filter((tip) => {
        const style = getComputedStyle(tip)
        const rect = tip.getBoundingClientRect()
        return style.visibility === "visible" && Number(style.opacity) > 0.5 && rect.width > 0 && rect.height > 0
      }).length
      const label = document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-seg-current')
      const style = label ? getComputedStyle(label) : null
      return { visible, labelVisible: Boolean(style && style.visibility === "visible" && Number(style.opacity) > 0.5) }
    })()`)
    assert.equal(afterClose.visible, 0, `${label} tapping outside closes the global tooltip`)
    assert.equal(afterClose.labelVisible, true, `${label} closing the tooltip restores the default current label`)
    assertDefaultLabel(await readDefaultLabel(page), `${label} restored after close`)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${label} console has no errors`)
  } finally {
    await page.close()
  }
}

async function verifyDesktop(devtools: Devtools, url: string, theme: "light" | "dark"): Promise<void> {
  const from = devtools.events.length
  const label = `1280px ${theme}`
  const page = await openPage(devtools, url, DESKTOP, theme)
  try {
    await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ID}"]') !== null && document.getElementById("work").hidden === true`, 20_000)
    await sleep(260)
    await revealFocusWork(page, false, label)
    const defaultFacts = await readDefaultLabel(page)
    assert.equal(defaultFacts.present, true, `${label} default current label exists on desktop`)
    assert.equal(defaultFacts.text, `${CURRENT} · 进行中`, `${label} default current label keeps the full name on desktop`)
    assert.equal(defaultFacts.clippedLeft, false, `${label} desktop default current label is not clipped on the left`)
    assert.equal(defaultFacts.clippedRight, false, `${label} desktop default current label is not clipped on the right`)
    for (const index of [0, 1, 2, 3, 4]) {
      const point = await page.evaluate<{ x: number; y: number }>(`(() => {
        const seg = document.querySelectorAll('.focus-item[data-focus-id="${FOCUS_ID}"] .focus-stage-seg')[${index}]
        const rect = seg.getBoundingClientRect()
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
      })()`)
      await clickPoint(page, point.x, point.y)
      const facts = await readTipFacts(page, index)
      const expected = `${STAGES[index]} · ${WORDS[index]}`
      assert.equal(facts.visibleCount, 1, `${label} click segment ${index + 1} shows one global tooltip`)
      assert.equal(facts.text, expected, `${label} click segment ${index + 1} keeps the complete stage name`)
      assert.equal(facts.innerText, expected, `${label} click segment ${index + 1} renders every character`)
      assert.ok(facts.rect.left >= facts.stageRect.left - 0.5 && facts.rect.right <= facts.stageRect.right + 0.5, `${label} tooltip ${index + 1} stays inside the stage bounds`)
      assert.ok(facts.scrollWidth <= facts.clientWidth + 1, `${label} tooltip ${index + 1} has no hidden content`)
      assert.equal(facts.textOverflow === "ellipsis", false, `${label} tooltip ${index + 1} has no ellipsis`)
      assert.equal(facts.docOverflow, 0, `${label} tooltip ${index + 1} causes no document overflow`)
    }
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${label} console has no errors`)
  } finally {
    await page.close()
  }
}

test("hidden-rendered focus cards position the default stage label and every clicked tooltip keeps the full stage name", { timeout: 240_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-full-name-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-full-name-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-full-name-chrome-"))
  let running: RunningServer | null = null
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  try {
    running = await startServer({ root, agent: "full-name-e2e", workspace, port: 0, host: "127.0.0.1", dream: false, scheduler: { enabled: false } })
    const db = running.ctx.memory.handle()
    assert.ok(db)
    createActorFocus(db, {
      id: FOCUS_ID,
      title: TITLE,
      goal: "阶段进度条名字必须完整显示，不能因为首次藏在隐藏工作面板里而丢失前缀。",
      cwd: workspace,
      sessionDir: path.join(root, "focus", FOCUS_ID),
      stages: STAGES,
      stageCurrent: CURRENT,
      now: "2026-12-20T02:00:00.000Z",
    })
    updateActorFocusStatus(db, FOCUS_ID, "running")
    const devtools = await connect(await waitForSocket(port))
    const url = `http://127.0.0.1:${running.port}/`
    for (const theme of ["light", "dark"] as const) await verifyMobile(devtools, url, theme)
    for (const theme of ["light", "dark"] as const) await verifyDesktop(devtools, url, theme)
  } finally {
    await closeChrome(chrome)
    if (running !== null) await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
})
