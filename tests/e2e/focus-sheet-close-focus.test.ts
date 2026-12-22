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

const FOCUS_ID = "foc-sheet-close-focus-e2e"
const STAGES = ["复现两问题", "修默认阶段名", "修X按钮红框", "验证上线7333", "报告"]
const CURRENT = STAGES[1]
const MOBILE: Viewport = { width: 390, height: 844, mobile: true }
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false }

interface CloseFacts {
  panelOpen: boolean
  asideRole: string | null
  asideModal: string | null
  asideTabIndex: string | null
  asideOutlineStyle: string
  asideOutlineWidth: string
  activeId: string
  activeTag: string
  closeDisplay: string
  closeFocus: boolean
  closeFocusVisible: boolean
  closeOutlineStyle: string
  closeOutlineWidth: string
  closeOutlineColor: string
  closeBoxShadow: string
  closeBorderWidth: string
  closeBackground: string
  strokeControlRgb: string
  accentRgb: string
  bgRgb: string
  docOverflow: number
  bodyOverflow: number
}

function readCloseFacts(context: PageContext): Promise<CloseFacts> {
  return context.evaluate<CloseFacts>(`(() => {
    const aside = document.getElementById("aside")
    const close = document.getElementById("side-close")
    const active = document.activeElement
    const css = getComputedStyle(close)
    const asideCss = getComputedStyle(aside)
    const probe = document.createElement("span")
    probe.style.color = "var(--stroke-control)"
    document.body.appendChild(probe)
    const strokeRgb = getComputedStyle(probe).color
    probe.style.color = "var(--accent)"
    const accentRgb = getComputedStyle(probe).color
    probe.style.color = "var(--bg)"
    const bgRgb = getComputedStyle(probe).color
    probe.remove()
    return {
      panelOpen: document.body.classList.contains("panel-open"),
      asideRole: aside.getAttribute("role"),
      asideModal: aside.getAttribute("aria-modal"),
      asideTabIndex: aside.getAttribute("tabindex"),
      asideOutlineStyle: asideCss.outlineStyle,
      asideOutlineWidth: asideCss.outlineWidth,
      activeId: active && active.id ? active.id : "",
      activeTag: active && active.tagName ? active.tagName : "",
      closeDisplay: css.display,
      closeFocus: close.matches(":focus"),
      closeFocusVisible: close.matches(":focus-visible"),
      closeOutlineStyle: css.outlineStyle,
      closeOutlineWidth: css.outlineWidth,
      closeOutlineColor: css.outlineColor,
      closeBoxShadow: css.boxShadow,
      closeBorderWidth: css.borderWidth,
      closeBackground: css.backgroundColor,
      strokeControlRgb: strokeRgb,
      accentRgb,
      bgRgb,
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
    }
  })()`)
}

function parseRgb(color: string): [number, number, number] {
  const parts = (String(color).match(/[0-9.]+/g) ?? []).map(Number)
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0]
}

function luminance(color: string): number {
  const values = parseRgb(color).map((value) => {
    const c = value / 255
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * values[0] + 0.7152 * values[1] + 0.0722 * values[2]
}

function contrast(left: string, right: string): number {
  const a = luminance(left)
  const b = luminance(right)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

async function pressKey(context: PageContext, key: string, code: string, keyCode: number): Promise<void> {
  const base = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode }
  await context.devtools.send("Input.dispatchKeyEvent", { ...base, type: "keyDown" }, context.sessionId)
  await context.devtools.send("Input.dispatchKeyEvent", { ...base, type: "keyUp" }, context.sessionId)
  await sleep(160)
}

async function tapPoint(context: PageContext, x: number, y: number): Promise<void> {
  await context.devtools.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] }, context.sessionId)
  await sleep(40)
  await context.devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, context.sessionId)
  await sleep(320)
}

async function verifyMobile(devtools: Devtools, url: string, theme: "light" | "dark"): Promise<void> {
  const from = devtools.events.length
  const label = `390px ${theme}`
  const page = await openPage(devtools, `${url}#/focus`, MOBILE, theme)
  try {
    await devtools.send("Emulation.setDeviceMetricsOverride", { width: MOBILE.width, height: MOBILE.height, deviceScaleFactor: 3, mobile: true }, page.sessionId)
    await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, page.sessionId)
    await page.waitFor(`document.body.classList.contains("panel-open") && document.querySelector(".focus-item") && document.getElementById("aside").getAttribute("role") === "dialog"`, 20_000)
    await sleep(420)
    const initial = await readCloseFacts(page)
    assert.equal(initial.panelOpen, true, `${label} sheet starts open`)
    assert.equal(initial.asideRole, "dialog", `${label} open sheet is a dialog`)
    assert.equal(initial.asideModal, "true", `${label} open sheet is modal`)
    assert.equal(initial.asideTabIndex, "-1", `${label} sheet container is focusable`)
    assert.equal(initial.activeId, "aside", `${label} opening focus lands on the sheet container, not the close button`)
    assert.equal(initial.closeFocus, false, `${label} close button does not own opening focus`)
    assert.equal(initial.closeFocusVisible, false, `${label} close button does not match focus-visible after touch open`)
    assert.equal(initial.closeOutlineStyle, "none", `${label} close button draws no focus outline on touch open`)
    assert.equal(initial.closeBoxShadow, "none", `${label} close button draws no focus shadow`)
    assert.equal(initial.closeBorderWidth, "0px", `${label} close button draws no border`)
    assert.equal(initial.asideOutlineStyle, "none", `${label} sheet container draws no focus outline`)
    assert.equal(initial.docOverflow, 0, `${label} document does not overflow`)
    assert.equal(initial.bodyOverflow, 0, `${label} body does not overflow`)
    await pressKey(page, "Tab", "Tab", 9)
    await page.waitFor(`document.activeElement?.id === "side-close"`, 5_000)
    const keyboard = await readCloseFacts(page)
    assert.equal(keyboard.closeFocus, true, `${label} Tab reaches the close button`)
    assert.equal(keyboard.closeFocusVisible, true, `${label} keyboard focus matches focus-visible`)
    assert.equal(keyboard.closeOutlineStyle, "solid", `${label} keyboard focus shows a solid ring`)
    assert.equal(keyboard.closeOutlineWidth, "2px", `${label} keyboard focus ring is 2px`)
    assert.equal(keyboard.closeOutlineColor, keyboard.strokeControlRgb, `${label} keyboard focus ring uses the neutral stroke-control token`)
    assert.notEqual(keyboard.closeOutlineColor, keyboard.accentRgb, `${label} keyboard focus ring stays off the accent red`)
    assert.ok(contrast(keyboard.closeOutlineColor, keyboard.bgRgb) >= 3, `${label} keyboard focus ring keeps 3:1 contrast against the page`)
    assert.equal(keyboard.closeBoxShadow, "none", `${label} keyboard focus keeps the ring flat`)
    assert.equal(keyboard.closeBorderWidth, "0px", `${label} keyboard focus adds no border`)
    await page.evaluate(`document.getElementById("side-close").click()`)
    await page.waitFor(`!document.body.classList.contains("panel-open")`, 5_000)
    await sleep(320)
    const closed = await readCloseFacts(page)
    assert.equal(closed.panelOpen, false, `${label} close button closes the sheet`)
    assert.equal(closed.asideRole, null, `${label} closed sheet drops its dialog role`)
    assert.equal(closed.asideModal, null, `${label} closed sheet drops aria-modal`)
    assert.equal(closed.activeId, "panel-toggle", `${label} closing returns focus to the panel toggle`)
    const point = await page.evaluate<{ x: number; y: number }>(`(() => {
      const rect = document.getElementById("panel-toggle").getBoundingClientRect()
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
    })()`)
    await tapPoint(page, point.x, point.y)
    await page.waitFor(`document.body.classList.contains("panel-open") && document.getElementById("aside").getAttribute("role") === "dialog"`, 5_000)
    await sleep(360)
    const reopened = await readCloseFacts(page)
    assert.equal(reopened.activeId, "aside", `${label} touch reopen lands focus on the sheet container`)
    assert.equal(reopened.closeFocus, false, `${label} touch reopen leaves focus off the close button`)
    assert.equal(reopened.closeFocusVisible, false, `${label} touch reopen does not light focus-visible on the close button`)
    assert.equal(reopened.closeOutlineStyle, "none", `${label} touch reopen shows no close ring`)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${label} console has no errors`)
  } finally {
    await page.close()
  }
}

async function verifyDesktop(devtools: Devtools, url: string, theme: "light" | "dark"): Promise<void> {
  const from = devtools.events.length
  const label = `1280px ${theme}`
  const page = await openPage(devtools, `${url}#/focus`, DESKTOP, theme)
  try {
    await page.waitFor(`document.querySelector(".focus-item") && document.querySelector(".focus-stage-seg.is-now .focus-seg-current")`, 20_000)
    await sleep(260)
    const facts = await page.evaluate<{ activeId: string; asideRole: string | null; closeDisplay: string; labelText: string; labelVisible: boolean; docOverflow: number; bodyOverflow: number }>(`(() => {
      const close = document.getElementById("side-close")
      const current = document.querySelector(".focus-item .focus-stage-seg.is-now .focus-seg-current")
      const style = current ? getComputedStyle(current) : null
      return {
        activeId: document.activeElement && document.activeElement.id ? document.activeElement.id : "",
        asideRole: document.getElementById("aside").getAttribute("role"),
        closeDisplay: getComputedStyle(close).display,
        labelText: current ? current.textContent || "" : "",
        labelVisible: Boolean(style && style.visibility === "visible" && Number(style.opacity) > 0.5),
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      }
    })()`)
    assert.equal(facts.activeId, "", `${label} desktop open does not park focus on the sheet close`)
    assert.equal(facts.asideRole, null, `${label} desktop sidebar is not a modal dialog`)
    assert.equal(facts.closeDisplay, "none", `${label} desktop sheet close stays hidden`)
    assert.equal(facts.labelText, `${CURRENT} · 进行中`, `${label} current stage label names the active stage`)
    assert.equal(facts.labelVisible, true, `${label} current stage label starts visible`)
    assert.equal(facts.docOverflow, 0, `${label} document does not overflow`)
    assert.equal(facts.bodyOverflow, 0, `${label} body does not overflow`)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${label} console has no errors`)
  } finally {
    await page.close()
  }
}

test("phone sheet open lands focus on the container and keeps a neutral keyboard ring on close across themes", { timeout: 180_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-sheet-close-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-sheet-close-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-sheet-close-chrome-"))
  let running: RunningServer | null = null
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  try {
    running = await startServer({ root, agent: "sheet-close-e2e", workspace, port: 0, host: "127.0.0.1", dream: false, scheduler: { enabled: false } })
    const db = running.ctx.memory.handle()
    assert.ok(db)
    createActorFocus(db, {
      id: FOCUS_ID,
      title: "手机抽屉关闭按钮焦点验证",
      goal: "刚打开抽屉时关闭按钮不应出现红框，键盘 Tab 聚焦时有中性可见焦点环。",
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
