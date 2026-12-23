import assert from "node:assert/strict"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { createActorFocus, updateActorFocusState } from "../../src/memory/focus-actor-ledger.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import {
  closeChrome,
  connect,
  freePort,
  openPage,
  sleep,
  spawnChrome,
  waitForSocket,
  type Devtools,
  type PageContext,
} from "../support/cdp-page.ts"
import { rmTree } from "../support/scratch.ts"

const FOCUS_ID = "foc-topbar-drawer-e2e"
const FOCUS_TITLE = "顶栏抽屉统一验证"
const DEMO = "topbar-demo.html"

interface Fixture {
  root: string
  workspace: string
  profile: string
  running: RunningServer
  devtools: Devtools
  url: string
  cleanup: () => Promise<void>
}

interface Shell {
  top: number
  height: number
  radius: string
  bg: string
  borderTop: string
  borderColor: string
  z: string
  pad: string
}

interface Head {
  top: number
  height: number
  pad: string
  padTop: string
  padRight: string
  padBottom: string
  padLeft: string
  border: string
}

interface Box {
  top: number
  left: number
  w: number
  h: number
  cx: number
  cy: number
}

interface PreviewControl {
  sel: string
  w: number
  h: number
  cx: number
  cy: number
  left: number
  display: string
  alignItems: string
  justifyContent: string
  margin: string
  padding: string
  radius: string
  icon: { w: number; h: number; cx: number; cy: number }
  svg: { w: number; h: number; cx: number; cy: number; viewBox: string | null; strokes: string[] }
}

interface DesktopState {
  heads: Array<{ sel: string; top: number; height: number; pad: string; border: string; borderColor: string; bg: string; backdrop: string }>
  titles: Array<{ sel: string; size: string; weight: string }>
  buttons: Array<{ sel: string; w: number; h: number; radius: string; icon: string; aria: string; title: string }>
  overflow: number
}

interface FocusState {
  aside: Shell
  asideHead: Head
  grips: number
  headClasses: boolean
  closeClasses: boolean
  close: Box
  closeStyle: { display: string; alignItems: string; justifyContent: string }
  grip: Box
  brand: Box | null
  sideConn: boolean
  work: { head: Box; back: Box; name: Box } | null
  backdrop: { opacity: string; visibility: string; pointer: string; z: string }
  icon: string
  body: string
}

interface GripMeasure {
  top: number
  left: number
  w: number
  h: number
  cx: number
  cy: number
  bg: string
  title: string
  aria: string
}

interface FaceMeasure {
  cls: string
  fill: string
  glow: string
  visible: boolean
  svgW: number
  svgH: number
  w: number
  h: number
  dx: number
  dy: number
}

interface ConnState {
  mode: string
  ok: boolean
  warn: boolean
  fail: boolean
  barText: string
  barDot: string
  sideConn: boolean
  brandLabel: string
  brandTitle: string
  brand: { left: number; right: number; cy: number; w: number; h: number; visible: boolean }
  close: { left: number; right: number; cy: number; w: number; h: number; visible: boolean }
  faces: FaceMeasure[]
  asideGrip: GripMeasure
  previewGrip: GripMeasure
  headHeight: number
  headOverflow: number
  previewHeadOverflow: number
}

interface PreviewState {
  panel: Shell
  head: Head
  name: { size: string; weight: string; top: number; cy: number; bottom: number; clientWidth: number; scrollWidth: number; textOverflow: string; whiteSpace: string; overflow: string }
  close: Box
  grip: Box
  controls: PreviewControl[]
  backdrop: { opacity: string; visibility: string; pointer: string; z: string }
  body: string
  ariaModal: string | null
  overflow: number
}

const DESKTOP_MEASURE = `(async () => {
  const iconMarkup = (await import('/icons.js')).iconMarkup
  const parsed = (name) => {
    const host = document.createElement('span')
    host.innerHTML = iconMarkup(name)
    return host.firstElementChild ? host.firstElementChild.innerHTML : ''
  }
  const xHtml = parsed('x')
  const chevronHtml = parsed('chevron-left')
  const box = (sel) => {
    const el = document.querySelector(sel)
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    return { sel, top: r.top, height: r.height, pad: cs.padding, border: cs.borderBottomWidth, borderColor: cs.borderBottomColor, bg: cs.backgroundColor, backdrop: cs.backdropFilter }
  }
  const heads = ['.side-head', '.work-head', '.bar', '.preview-panel-head'].map(box)
  const titles = ['.work-name', '.agent-name', '.preview-panel-name'].map((sel) => {
    const el = document.querySelector(sel)
    if (!el) return { sel, size: '', weight: '' }
    const cs = getComputedStyle(el)
    return { sel, size: cs.fontSize, weight: cs.fontWeight }
  }).filter((row) => row.size !== '')
  const buttons = ['#rail-collapse', '#work-back', '#preview-back', '#preview-max', '#preview-reload', '#preview-open-tab'].map((sel) => {
    const el = document.querySelector(sel)
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    const icon = el.querySelector('.icon')
    const html = icon ? icon.innerHTML : ''
    return { sel, w: r.width, h: r.height, radius: cs.borderRadius, icon: html === xHtml ? 'x' : html === chevronHtml ? 'chevron-left' : 'other', aria: el.getAttribute('aria-label'), title: el.getAttribute('title') || '' }
  })
  return { heads, titles, buttons, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth }
})()`

const FOCUS_MEASURE = `(async () => {
  const iconMarkup = (await import('/icons.js')).iconMarkup
  const host = document.createElement('span')
  host.innerHTML = iconMarkup('x')
  const xSvg = host.querySelector('svg') ? host.querySelector('svg').innerHTML : ''
  const closeIcon = document.querySelector('#side-close .icon svg')
  const aside = document.getElementById('aside')
  const shape = (el) => {
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    return { top: r.top, height: r.height, radius: cs.borderRadius, bg: cs.backgroundColor, borderTop: cs.borderTopWidth, borderColor: cs.borderTopColor, z: cs.zIndex, pad: cs.padding }
  }
  const head = (sel) => {
    const el = document.querySelector(sel)
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    return {
      top: r.top,
      height: r.height,
      pad: cs.padding,
      padTop: cs.paddingTop,
      padRight: cs.paddingRight,
      padBottom: cs.paddingBottom,
      padLeft: cs.paddingLeft,
      border: cs.borderBottomWidth,
      borderColor: cs.borderBottomColor,
    }
  }
  const box = (el) => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { top: r.top, left: r.left, w: r.width, h: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 }
  }
  const visible = (el) => Boolean(el && el.getClientRects().length > 0 && getComputedStyle(el).display !== 'none')
  const backdrop = getComputedStyle(document.getElementById('panel-backdrop'))
  const closeEl = document.getElementById('side-close')
  const closeStyle = getComputedStyle(closeEl)
  const brandEl = document.querySelector('#aside .side-brand')
  const workHeadEl = document.querySelector('#aside .work-head')
  return {
    aside: shape(aside),
    asideHead: head('.side-head'),
    grips: document.querySelectorAll('.sheet .sheet-grip').length,
    headClasses: document.querySelector('.side-head').classList.contains('sheet-head') && document.querySelector('.preview-panel-head').classList.contains('sheet-head'),
    closeClasses: closeEl.classList.contains('sheet-close') && document.getElementById('preview-back').classList.contains('sheet-close'),
    close: box(closeEl),
    closeStyle: { display: closeStyle.display, alignItems: closeStyle.alignItems, justifyContent: closeStyle.justifyContent },
    grip: box(document.querySelector('#aside .sheet-grip')),
    brand: visible(brandEl) ? box(brandEl) : null,
    sideConn: visible(document.getElementById('side-conn')),
    work: visible(workHeadEl) ? { head: box(workHeadEl), back: box(document.getElementById('work-back')), name: box(document.getElementById('work-name')) } : null,
    backdrop: { opacity: backdrop.opacity, visibility: backdrop.visibility, pointer: backdrop.pointerEvents, z: backdrop.zIndex },
    icon: closeIcon && closeIcon.innerHTML === xSvg ? 'x' : 'other',
    body: document.body.className,
  }
})()`

const CONN_MEASURE = `(() => {
  const grip = (sel) => {
    const el = document.querySelector(sel)
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    return { top: r.top, left: r.left, w: r.width, h: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2, bg: cs.backgroundColor, title: el.getAttribute('title'), aria: el.getAttribute('aria-label') }
  }
  const rectOf = (el) => {
    const r = el.getBoundingClientRect()
    return { left: r.left, right: r.right, cy: r.top + r.height / 2, w: r.width, h: r.height, visible: Boolean(el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden') }
  }
  const brandEl = document.querySelector('#aside .side-brand')
  const faces = [...document.querySelectorAll('#aside .face-mouth')].map((el) => {
    const svg = el.closest('svg')
    const sr = svg.getBoundingClientRect()
    const r = el.getBoundingClientRect()
    const scs = getComputedStyle(svg)
    const glow = svg.querySelector('.face-mouth-glow')
    return { cls: svg.getAttribute('class'), fill: getComputedStyle(el).fill, glow: getComputedStyle(glow).fill, visible: scs.display !== 'none' && Number(scs.opacity) > 0.5, svgW: +sr.width.toFixed(2), svgH: +sr.height.toFixed(2), w: +r.width.toFixed(2), h: +r.height.toFixed(2), dx: +(r.left - sr.left).toFixed(2), dy: +(r.top - sr.top).toFixed(2) }
  })
  const head = document.querySelector('.side-head')
  const previewHead = document.querySelector('.preview-panel-head')
  return {
    mode: document.body.getAttribute('data-conn'),
    ok: document.body.classList.contains('is-conn-ok'),
    warn: document.body.classList.contains('is-conn-warn'),
    fail: document.body.classList.contains('is-conn-fail'),
    barText: document.getElementById('bar-conn').textContent,
    barDot: getComputedStyle(document.querySelector('.bar .agent-name'), '::before').backgroundColor,
    sideConn: Boolean(document.getElementById('side-conn')),
    brandLabel: brandEl.getAttribute('aria-label'),
    brandTitle: brandEl.getAttribute('title'),
    brand: rectOf(brandEl),
    close: rectOf(document.getElementById('side-close')),
    faces,
    asideGrip: grip('#aside .sheet-grip'),
    previewGrip: grip('#preview-panel .sheet-grip'),
    headHeight: head.getBoundingClientRect().height,
    headOverflow: head.scrollWidth - head.clientWidth,
    previewHeadOverflow: previewHead.scrollWidth - previewHead.clientWidth,
  }
})()`

const PREVIEW_MEASURE = `(() => {
  const panel = document.getElementById('preview-panel')
  const r = panel.getBoundingClientRect()
  const cs = getComputedStyle(panel)
  const head = document.querySelector('.preview-panel-head')
  const hr = head.getBoundingClientRect()
  const hcs = getComputedStyle(head)
  const nameEl = document.getElementById('preview-panel-name')
  const name = getComputedStyle(nameEl)
  const nameRect = nameEl.getBoundingClientRect()
  const box = (el) => {
    const r = el.getBoundingClientRect()
    return { top: r.top, left: r.left, w: r.width, h: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 }
  }
  const close = box(document.getElementById('preview-back'))
  const b = getComputedStyle(document.getElementById('panel-backdrop'))
  const controls = ['#preview-open-tab', '#preview-max', '#preview-reload', '#preview-back'].map((sel) => {
    const el = document.querySelector(sel)
    const c = box(el)
    const ccs = getComputedStyle(el)
    const icon = box(el.querySelector('.icon'))
    const svgEl = el.querySelector('svg')
    const svg = box(svgEl)
    const strokes = [...new Set(Array.from(svgEl.querySelectorAll('[stroke-width]')).map((node) => node.getAttribute('stroke-width')))]
    return {
      sel,
      w: c.w,
      h: c.h,
      cx: c.cx,
      cy: c.cy,
      left: c.left,
      display: ccs.display,
      alignItems: ccs.alignItems,
      justifyContent: ccs.justifyContent,
      margin: ccs.margin,
      padding: ccs.padding,
      radius: ccs.borderRadius,
      icon: { w: icon.w, h: icon.h, cx: icon.cx, cy: icon.cy },
      svg: { w: svg.w, h: svg.h, cx: svg.cx, cy: svg.cy, viewBox: svgEl.getAttribute('viewBox'), strokes },
    }
  })
  return {
    panel: { top: r.top, height: r.height, radius: cs.borderRadius, bg: cs.backgroundColor, borderTop: cs.borderTopWidth, borderColor: cs.borderTopColor, z: cs.zIndex, pad: cs.padding },
    head: { top: hr.top, height: hr.height, pad: hcs.padding, padTop: hcs.paddingTop, padRight: hcs.paddingRight, padBottom: hcs.paddingBottom, padLeft: hcs.paddingLeft, border: hcs.borderBottomWidth },
    name: {
      size: name.fontSize,
      weight: name.fontWeight,
      top: nameRect.top,
      cy: nameRect.top + nameRect.height / 2,
      bottom: nameRect.bottom,
      clientWidth: nameEl.clientWidth,
      scrollWidth: nameEl.scrollWidth,
      textOverflow: name.textOverflow,
      whiteSpace: name.whiteSpace,
      overflow: name.overflow,
    },
    close: { top: close.top, left: close.left, w: close.w, h: close.h, cx: close.cx, cy: close.cy },
    grip: box(document.querySelector('#preview-panel .sheet-grip')),
    controls,
    backdrop: { opacity: b.opacity, visibility: b.visibility, pointer: b.pointerEvents, z: b.zIndex },
    body: document.body.className,
    ariaModal: panel.getAttribute('aria-modal'),
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }
})()`

const CLOSED_FOCUS = `(() => {
  const b = getComputedStyle(document.getElementById('panel-backdrop'))
  return { bubbled: window.__bubbled, opacity: b.opacity, visibility: b.visibility, pointer: b.pointerEvents, sheetOpen: document.body.classList.contains('sheet-open'), isOpen: document.getElementById('aside').classList.contains('is-open') }
})()`

const CLOSED_PREVIEW = `(() => {
  const b = getComputedStyle(document.getElementById('panel-backdrop'))
  return { bubbled: window.__bubbled, opacity: b.opacity, visibility: b.visibility, sheetOpen: document.body.classList.contains('sheet-open'), panelOpen: document.body.classList.contains('panel-open') }
})()`

const OVER = `(() => {
  const b = getComputedStyle(document.getElementById('panel-backdrop'))
  return { aside: getComputedStyle(document.getElementById('aside')).visibility, opacity: b.opacity, visibility: b.visibility, sheetOpen: document.body.classList.contains('sheet-open') }
})()`

const UNDER = `({ panelOpen: document.body.classList.contains('panel-open'), aside: getComputedStyle(document.getElementById('aside')).visibility, sheetOpen: document.body.classList.contains('sheet-open') })`

const GONE = `({ sheetOpen: document.body.classList.contains('sheet-open'), opacity: getComputedStyle(document.getElementById('panel-backdrop')).opacity })`

async function startFixture(): Promise<Fixture> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-topbar-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-topbar-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-topbar-chrome-"))
  await mkdir(path.join(workspace, ".previews"), { recursive: true })
  await writeFile(path.join(workspace, ".previews", DEMO), "<!doctype html><html><body><h1>Topbar demo</h1></body></html>")
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  let running: RunningServer | null = null
  try {
    const devtools = await connect(await waitForSocket(port))
    running = await startServer({ root, agent: "topbar-drawer-e2e", workspace, port: 0, host: "127.0.0.1", dream: false, scheduler: { enabled: false } })
    const db = running.ctx.memory.handle()
    assert.ok(db, "the memory database is open")
    createActorFocus(db, { id: FOCUS_ID, title: FOCUS_TITLE, goal: "验证顶栏与抽屉的统一表达", cwd: workspace, sessionDir: path.join(root, "focus", FOCUS_ID, "pi"), checks: [], deployRequired: false })
    updateActorFocusState(db, FOCUS_ID, "active", { deliverable: "产物：.previews/topbar-demo.html", evidence: ["mock evidence"] })
    const server = running
    return {
      root, workspace, profile, running: server, devtools, url: `http://127.0.0.1:${server.port}/`,
      cleanup: async () => {
        devtools.close()
        await closeChrome(chrome)
        await server.close()
        await rmTree(root)
        await rmTree(workspace)
        await rmTree(profile)
      },
    }
  } catch (error) {
    if (running !== null) await running.close()
    await closeChrome(chrome)
    throw error
  }
}

async function openPreview(page: PageContext, file: string): Promise<void> {
  await page.evaluate(`(async () => {
    const mod = await import('/preview.js')
    const trigger = document.createElement('button')
    trigger.hidden = true
    document.body.appendChild(trigger)
    window.__previewTrigger = trigger
    await mod.openPreview(${JSON.stringify(file)}, trigger)
    return true
  })()`)
  await page.waitFor(`document.getElementById('preview-panel').classList.contains('is-open')`)
}

const CONN_LABELS: Record<ConnMode, string> = { live: "已连接", polling: "轮询中", down: "已断开" }

type ConnMode = "live" | "polling" | "down"

const CONN_COLORS: Record<"light" | "dark", Record<ConnMode, string>> = {
  light: { live: "rgb(74, 124, 99)", polling: "rgb(190, 138, 24)", down: "rgb(139, 132, 148)" },
  dark: { live: "rgb(118, 174, 145)", polling: "rgb(224, 174, 62)", down: "rgb(142, 135, 146)" },
}

function gripBox(grip: GripMeasure): string {
  return `${grip.top},${grip.left},${grip.w},${grip.h},${grip.cx},${grip.cy}`
}

async function setConnState(page: PageContext, ok: boolean, live?: boolean): Promise<void> {
  const liveArg = live === undefined ? "undefined" : String(live)
  await page.evaluate(`(async () => {
    const api = await import('/api.js')
    api.setConnected(${String(ok)}, ${liveArg})
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    return true
  })()`)
}

async function measureConn(page: PageContext): Promise<ConnState> {
  return page.evaluate<ConnState>(CONN_MEASURE)
}

function assertPhoneHeader(state: ConnState, theme: string): void {
  assert.equal(state.sideConn, false, `${theme} the phone sheet drops the header connection row`)
  assert.equal(state.brand.visible, true, `${theme} the sheet logo stays visible on the menu head`)
  assert.ok(Math.abs(state.brand.left - 16) < 0.5, `${theme} the sheet logo keeps the 16px left edge`)
  assert.ok(Math.abs(state.close.right - (390 - 16)) < 0.5, `${theme} the close X keeps the 16px right edge`)
  assert.ok(Math.abs(state.brand.cy - state.close.cy) < 0.5, `${theme} logo and close X share one row centre`)
}

function assertConnState(state: ConnState, theme: "light" | "dark", mode: ConnMode, mobile: boolean, baseGrip?: GripMeasure): void {
  const label = CONN_LABELS[mode]
  const color = CONN_COLORS[theme][mode]
  assert.equal(state.mode, mode, `${theme} body enumerates ${mode}`)
  assert.equal(state.ok, mode === "live")
  assert.equal(state.warn, mode === "polling")
  assert.equal(state.fail, mode === "down")
  assert.equal(state.barText, label, `${theme} phone bar text follows ${mode}`)
  assert.equal(state.sideConn, false, `${theme} no standalone connection dot or words remain`)
  assert.equal(state.brandLabel, `ctrl · ${label}`, `${theme} brand aria follows ${mode}`)
  assert.equal(state.brandTitle, label, `${theme} brand title follows ${mode}`)
  assert.equal(state.faces.length, 3, `${theme} every brand face carries one mouth`)
  const visibleFaces = state.faces.filter((face) => face.visible)
  assert.equal(visibleFaces.length, 1, `${theme} one face paints per theme and rail mode`)
  for (const face of state.faces) {
    assert.equal(face.fill, color, `${theme} ${face.cls} mouth fill paints ${mode}`)
    assert.equal(face.glow, color, `${theme} ${face.cls} mouth glow paints ${mode}`)
  }
  const face = visibleFaces[0]
  assert.ok(Math.abs(face.w - 8.25) < 0.1, `${theme} the face mouth keeps its 8.25px width`)
  assert.ok(Math.abs(face.h - 2) < 0.1, `${theme} the face mouth keeps its 2px height`)
  assert.ok(Math.abs(face.dx - 11.88) < 0.1, `${theme} the face mouth keeps its x position`)
  assert.ok(Math.abs(face.dy - 19) < 0.1, `${theme} the face mouth keeps its y position`)
  assert.ok(Math.abs(face.svgH - 32) < 0.1, `${theme} the brand face keeps its 32px height`)
  if (face.cls.includes("side-logo-mark")) assert.ok(Math.abs(face.svgW - 32) < 0.1, `${theme} the collapsed mark stays 32px square`)
  else assert.ok(Math.abs(face.svgW - 76.25) < 0.1, `${theme} the expanded lockup keeps its width`)
  assert.equal(state.asideGrip.title, label)
  assert.equal(state.asideGrip.aria, label)
  assert.equal(state.previewGrip.title, label)
  assert.equal(state.previewGrip.aria, label)
  assert.equal(state.headOverflow, 0, `${theme} ${mode} keeps the sheet head inside its track`)
  assert.equal(state.previewHeadOverflow, 0, `${theme} ${mode} keeps the preview head inside its track`)
  if (mobile) {
    assert.equal(state.asideGrip.bg, color, `${theme} focus grip paints ${mode}`)
    assert.equal(state.previewGrip.bg, color, `${theme} preview grip paints ${mode}`)
    assert.equal(state.barDot, color, `${theme} phone status dot paints ${mode}`)
    assert.equal(state.headHeight, 72, `${theme} ${mode} keeps the 72px sheet head`)
    if (baseGrip) assert.equal(gripBox(state.asideGrip), gripBox(baseGrip), `${theme} ${mode} leaves the grip box in place`)
  } else {
    assert.equal(state.headHeight, 48, `${theme} ${mode} keeps the 48px desktop head`)
  }
}

async function verifyConnFocus(page: PageContext, theme: "light" | "dark", mobile: boolean): Promise<void> {
  await setConnState(page, true, true)
  const base = await measureConn(page)
  assertConnState(base, theme, "live", mobile)
  if (mobile) assertPhoneHeader(base, theme)
  for (const [mode, ok, live] of [["live", true, true], ["polling", true, false], ["down", false, undefined], ["live", true, true]] as const) {
    await setConnState(page, ok, live)
    const state = await measureConn(page)
    assertConnState(state, theme, mode, mobile, mobile ? base.asideGrip : undefined)
  }
}

async function verifyConnPreview(page: PageContext, theme: "light" | "dark"): Promise<void> {
  await openPreview(page, DEMO)
  await sleep(300)
  await setConnState(page, true, true)
  const base = await measureConn(page)
  assertConnState(base, theme, "live", true, base.previewGrip)
  for (const [mode, ok, live] of [["polling", true, false], ["down", false, undefined], ["live", true, true]] as const) {
    await setConnState(page, ok, live)
    const state = await measureConn(page)
    assertConnState(state, theme, mode, true, base.previewGrip)
  }
  await page.evaluate(`document.getElementById('preview-back').click(); true`)
  await page.waitFor(`document.getElementById('preview-panel').hidden`)
}

async function clickOutside(page: PageContext, x = 195, y = 80): Promise<void> {
  await page.devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 }, page.sessionId)
  await page.devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 }, page.sessionId)
}

async function pressEscape(page: PageContext): Promise<void> {
  await page.devtools.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, page.sessionId)
  await page.devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, page.sessionId)
}

function assertDesktopState(state: DesktopState, theme: string): void {
  for (const head of state.heads) {
    assert.equal(head.top, 0, `${theme} ${head.sel} shares the top edge`)
    assert.equal(head.height, 48, `${theme} ${head.sel} shares the 48px height`)
    assert.equal(head.pad, "0px 16px", `${theme} ${head.sel} shares the 16px inset`)
    assert.equal(head.border, "1px", `${theme} ${head.sel} shares one rule`)
    assert.equal(head.bg, state.heads[0].bg, `${theme} ${head.sel} shares the header ground`)
  }
  assert.equal(new Set(state.heads.map((head) => head.borderColor)).size, 1, `${theme} header rules share one ink`)
  assert.equal(state.heads.every((head) => head.backdrop === "none"), true, `${theme} headers are opaque, not blurred`)
  for (const title of state.titles) {
    assert.equal(title.size, "14px", `${theme} ${title.sel} title size matches`)
    assert.equal(title.weight, "600", `${theme} ${title.sel} title weight matches`)
  }
  for (const button of state.buttons) {
    assert.equal(button.w, 40, `${theme} ${button.sel} keeps the 40px target`)
    assert.equal(button.h, 40, `${theme} ${button.sel} keeps the 40px target`)
    assert.equal(button.radius, "12px", `${theme} ${button.sel} shares one corner radius`)
  }
  const byId = new Map(state.buttons.map((button) => [button.sel, button]))
  assert.equal(byId.get("#rail-collapse")?.icon, "x")
  assert.equal(byId.get("#rail-collapse")?.aria, "收起侧栏")
  assert.equal(byId.get("#rail-collapse")?.title, "收起侧栏")
  assert.equal(byId.get("#preview-back")?.icon, "x")
  assert.equal(byId.get("#preview-back")?.aria, "关闭预览")
  assert.equal(byId.get("#preview-back")?.title, "关闭预览")
  assert.equal(byId.get("#work-back")?.icon, "chevron-left")
  assert.equal(byId.get("#work-back")?.aria, "返回")
  assert.equal(state.overflow, 0, `${theme} desktop keeps no horizontal overflow`)
}

function contentCenter(head: Head): number {
  return head.top + Number.parseFloat(head.padTop) + (head.height - Number.parseFloat(head.padTop) - Number.parseFloat(head.border)) / 2
}

function assertFocusState(state: FocusState, theme: string): void {
  assert.equal(state.grips, 2, `${theme} both sheets carry the shared grip`)
  assert.equal(state.headClasses, true, `${theme} both heads wear the shared class`)
  assert.equal(state.closeClasses, true, `${theme} both close buttons wear the shared class`)
  assert.equal(state.icon, "x")
  assert.equal(state.close.w, 44)
  assert.equal(state.close.h, 44)
  assert.equal(state.closeStyle.display, "flex", `${theme} focus close is a flex item`)
  assert.equal(state.closeStyle.alignItems, "center")
  assert.equal(state.closeStyle.justifyContent, "center")
  assert.equal(state.asideHead.height, 72, `${theme} focus sheet head adds a 24px handle band above the 48px row`)
  assert.equal(state.asideHead.padTop, "24px")
  assert.equal(state.asideHead.padRight, "16px")
  assert.equal(state.asideHead.padBottom, "0px")
  assert.equal(state.asideHead.padLeft, "16px")
  assert.equal(state.asideHead.border, "1px")
  assert.equal(state.grip.w, 36)
  assert.equal(state.grip.h, 4)
  assert.ok(Math.abs(state.grip.top - (state.aside.top + Number.parseFloat(state.aside.borderTop) + 16)) < 0.5, `${theme} grip sits 16px inside the sheet top`)
  assert.ok(state.grip.top - state.aside.top >= 16, `${theme} grip leaves comfortable air below the top edge`)
  assert.ok(Math.abs(state.grip.cx - 195) < 0.5, `${theme} grip stays horizontally centred`)
  const center = contentCenter(state.asideHead)
  assert.equal(state.sideConn, false, `${theme} the phone drawer header drops the connection row`)
  assert.ok(Math.abs(state.close.cy - center) < 0.5, `${theme} focus close vertical centre agrees with the sheet row`)
  assert.ok(Math.abs(state.close.cx - 352) < 0.5, `${theme} focus close keeps its 16px right edge`)
  if (state.brand) assert.ok(Math.abs(state.brand.cy - center) < 0.5, `${theme} focus brand centres on the same row`)
  if (state.work) {
    assert.ok(Math.abs(state.work.head.top - (state.asideHead.top + 24)) < 0.5, `${theme} work head starts inside the row below the handle band`)
    assert.equal(state.work.head.h, 47, `${theme} work head fills the 48px row less its 1px rule`)
    assert.ok(Math.abs(state.work.back.cy - center) < 0.5, `${theme} work back centres on the row`)
    assert.ok(Math.abs(state.work.name.cy - center) < 0.5, `${theme} work title centres on the row`)
  }
  assert.equal(state.backdrop.opacity, "1")
  assert.equal(state.backdrop.visibility, "visible")
  assert.equal(state.backdrop.pointer, "auto")
  assert.ok(Number(state.backdrop.z) < Number(state.aside.z), `${theme} scrim sits under the sheet`)
  assert.ok(state.body.includes("sheet-open"), `${theme} one body class tracks the open sheet`)
}

function assertPreviewState(state: PreviewState, focus: FocusState, theme: string): void {
  assert.deepEqual(state.panel, focus.aside, `${theme} preview and focus sheets share one shell`)
  for (const field of ["height", "padTop", "padRight", "padBottom", "padLeft", "border"] as const) {
    assert.equal(state.head[field], focus.asideHead[field], `${theme} sheet heads share ${field}`)
  }
  assert.equal(state.head.height, 72)
  assert.equal(state.head.padTop, "24px")
  assert.equal(state.head.padRight, "16px")
  assert.equal(state.head.padBottom, "0px")
  assert.equal(state.head.padLeft, "16px")
  assert.equal(state.head.border, "1px")
  assert.equal(state.name.size, "14px")
  assert.equal(state.name.weight, "600")
  assert.equal(state.grip.w, 36)
  assert.equal(state.grip.h, 4)
  assert.ok(Math.abs(state.grip.top - (state.panel.top + Number.parseFloat(state.panel.borderTop) + 16)) < 0.5, `${theme} preview grip sits 16px inside the sheet top`)
  assert.ok(state.grip.top - state.panel.top >= 16, `${theme} preview grip leaves comfortable air below the top edge`)
  assert.ok(Math.abs(state.grip.cx - 195) < 0.5, `${theme} preview grip stays horizontally centred`)
  assert.ok(state.name.top - (state.grip.top + state.grip.h) >= 16, `${theme} the handle leaves real air above the title`)
  const center = contentCenter(state.head)
  assert.ok(Math.abs(state.name.cy - center) < 0.5, `${theme} preview title centres on the row`)
  assert.equal(state.controls.length, 4)
  const sorted = [...state.controls].sort((a, b) => a.cx - b.cx)
  for (const control of state.controls) {
    assert.equal(control.w, 44, `${theme} ${control.sel} keeps the 44px target`)
    assert.equal(control.h, 44, `${theme} ${control.sel} keeps the 44px target`)
    assert.equal(control.display, "flex", `${theme} ${control.sel} is a centred flex item`)
    assert.equal(control.alignItems, "center", `${theme} ${control.sel} centres vertically`)
    assert.equal(control.justifyContent, "center", `${theme} ${control.sel} centres horizontally`)
    assert.equal(control.margin, "0px", `${theme} ${control.sel} carries no offset margin`)
    assert.equal(control.padding, "0px", `${theme} ${control.sel} carries no offset padding`)
    assert.equal(control.radius, "12px")
    assert.ok(Math.abs(control.cy - center) < 0.5, `${theme} ${control.sel} sits on the title row`)
    assert.equal(control.icon.w, 24)
    assert.equal(control.icon.h, 24)
    assert.ok(Math.abs(control.icon.cx - control.cx) < 0.01, `${theme} ${control.sel} icon is centred horizontally`)
    assert.ok(Math.abs(control.icon.cy - control.cy) < 0.01, `${theme} ${control.sel} icon is centred vertically`)
    assert.equal(control.svg.w, 18)
    assert.equal(control.svg.h, 18)
    assert.ok(Math.abs(control.svg.cx - control.cx) < 0.01, `${theme} ${control.sel} svg is centred horizontally`)
    assert.ok(Math.abs(control.svg.cy - control.cy) < 0.01, `${theme} ${control.sel} svg is centred vertically`)
    assert.equal(control.svg.viewBox, "0 0 24 24")
    for (const stroke of control.svg.strokes) assert.equal(stroke, "1.5", `${theme} ${control.sel} keeps one stroke weight`)
  }
  assert.ok(Math.abs(sorted[0].cy - sorted[1].cy) < 0.01, `${theme} all four preview icons share one centre line`)
  for (let index = 1; index < sorted.length; index += 1) {
    assert.ok(Math.abs(sorted[index].cx - sorted[index - 1].cx - 52) < 0.01, `${theme} button centres are evenly spaced`)
    assert.ok(Math.abs(sorted[index].left - (sorted[index - 1].left + 44) - 8) < 0.01, `${theme} buttons keep one 8px gap`)
  }
  assert.equal(state.backdrop.opacity, "1")
  assert.equal(state.backdrop.pointer, "auto")
  assert.ok(state.body.includes("preview-sheet-open"))
  assert.equal(state.ariaModal, "true")
  assert.equal(state.overflow, 0)
}

async function assertLongPreviewTitle(page: PageContext, preview: PreviewState, theme: string): Promise<void> {
  const longTitle = await page.evaluate<any>(`(async () => {
    const el = document.getElementById('preview-panel-name')
    const old = el.textContent
    el.textContent = '这是一个非常非常长的预览文件名用于测试省略号截断时右侧按钮依然严格对齐-0123456789abcdef.html'
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const name = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    const controls = ['#preview-open-tab', '#preview-max', '#preview-reload', '#preview-back'].map((sel) => {
      const r = document.querySelector(sel).getBoundingClientRect()
      return { cx: r.left + r.width / 2, cy: r.top + r.height / 2, w: r.width, h: r.height }
    })
    const result = {
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      textOverflow: cs.textOverflow,
      whiteSpace: cs.whiteSpace,
      overflow: cs.overflow,
      nameRight: name.right,
      pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      controls,
    }
    el.textContent = old
    return result
  })()`)
  assert.ok(longTitle.scrollWidth > longTitle.clientWidth, `${theme} long preview title ellipsizes`)
  assert.equal(longTitle.textOverflow, "ellipsis")
  assert.equal(longTitle.whiteSpace, "nowrap")
  assert.equal(longTitle.overflow, "hidden")
  assert.equal(longTitle.pageOverflow, 0, `${theme} long title never overflows the sheet`)
  assert.ok(longTitle.nameRight <= longTitle.controls[0].cx - longTitle.controls[0].w / 2 - 8 + 0.5, `${theme} long title stops before the trailing controls`)
  for (let index = 0; index < preview.controls.length; index += 1) {
    assert.ok(Math.abs(longTitle.controls[index].cx - preview.controls[index].cx) < 0.01, `${theme} long title leaves the controls in place`)
    assert.ok(Math.abs(longTitle.controls[index].cy - preview.controls[index].cy) < 0.01)
  }
}

test("desktop headers align on one 48px bar with X close controls and true work back", async () => {
  const fixture = await startFixture()
  try {
    for (const theme of ["light", "dark"] as const) {
      const page = await openPage(fixture.devtools, `${fixture.url}#/focus`, { width: 1280, height: 900, mobile: false }, theme)
      try {
        await page.evaluate(`(() => {
          if (document.documentElement.getAttribute('data-rail-open') !== 'true') document.getElementById('rail-expand').click()
          if (document.getElementById('work').hidden) document.querySelector('[data-work-open="focus"]').click()
          return true
        })()`)
        await page.waitFor(`document.getElementById('work') && !document.getElementById('work').hidden`)
        await openPreview(page, DEMO)
        await sleep(300)
        assertDesktopState(await page.evaluate<DesktopState>(DESKTOP_MEASURE), theme)
        await page.evaluate(`document.getElementById('preview-back').click(); true`)
        await page.waitFor(`document.getElementById('preview-panel').hidden`)
        await page.evaluate(`document.getElementById('rail-collapse').click(); true`)
        await page.waitFor(`document.documentElement.getAttribute('data-rail-open') === 'false'`)
        assert.equal(await page.evaluate<string>(`location.hash`), "#/focus", "collapsing the side rail never navigates")
        assert.equal(await page.evaluate<boolean>(`!document.getElementById('work').hidden`), true, "the work pane survives collapsing the rail")
        const errors = fixture.devtools.events.filter((event) => event.sessionId === page.sessionId && event.method === "Runtime.exceptionThrown")
        assert.equal(errors.length, 0, `${theme} desktop throws no runtime error`)
      } finally {
        await page.close()
      }
    }
  } finally {
    await fixture.cleanup()
  }
})

test("phone focus and preview share one sheet shell, grip, backdrop and outside dismissal", async () => {
  const fixture = await startFixture()
  try {
    for (const theme of ["light", "dark"] as const) {
      const page = await openPage(fixture.devtools, `${fixture.url}#/focus`, { width: 390, height: 844, mobile: true }, theme)
      try {
        await page.waitFor(`document.body.classList.contains('panel-open')`)
        await sleep(300)
        const focus = await page.evaluate<FocusState>(FOCUS_MEASURE)
        assertFocusState(focus, theme)
        await page.evaluate(`window.__bubbled = 0; document.querySelector('.page').addEventListener('click', () => { window.__bubbled += 1 }); true`)
        await clickOutside(page)
        await page.waitFor(`!document.body.classList.contains('panel-open')`)
        await sleep(260)
        const closedFocus = await page.evaluate<any>(CLOSED_FOCUS)
        assert.equal(closedFocus.bubbled, 0, `${theme} an outside tap stops at the scrim`)
        assert.equal(closedFocus.opacity, "0")
        assert.equal(closedFocus.visibility, "hidden")
        assert.equal(closedFocus.pointer, "none")
        assert.equal(closedFocus.sheetOpen, false)
        assert.equal(closedFocus.isOpen, false)
        await page.evaluate(`document.getElementById('panel-toggle').click(); true`)
        await page.waitFor(`document.body.classList.contains('panel-open')`)
        await openPreview(page, DEMO)
        await sleep(300)
        const preview = await page.evaluate<PreviewState>(PREVIEW_MEASURE)
        assertPreviewState(preview, focus, theme)
        await assertLongPreviewTitle(page, preview, theme)
        await page.evaluate(`window.__bubbled = 0; true`)
        await clickOutside(page)
        await page.waitFor(`document.getElementById('preview-panel').hidden`)
        const closed = await page.evaluate<any>(CLOSED_PREVIEW)
        assert.equal(closed.bubbled, 0, `${theme} preview outside tap stops at the shared scrim`)
        assert.equal(closed.opacity, "1", `${theme} the shared scrim stays for the focus sheet underneath`)
        assert.equal(closed.visibility, "visible")
        assert.equal(closed.sheetOpen, true)
        assert.equal(closed.panelOpen, true, `${theme} closing preview restores the focus sheet underneath`)
        const errors = fixture.devtools.events.filter((event) => event.sessionId === page.sessionId && event.method === "Runtime.exceptionThrown")
        assert.equal(errors.length, 0, `${theme} phone throws no runtime error`)
      } finally {
        await page.close()
      }
    }
  } finally {
    await fixture.cleanup()
  }
})

test("connection status paints the face mouth, grip and status dots green, yellow and grey in both themes", async () => {
  const fixture = await startFixture()
  try {
    for (const viewport of [{ name: "phone", width: 390, height: 844, mobile: true }, { name: "desktop", width: 1280, height: 900, mobile: false }] as const) {
      for (const theme of ["light", "dark"] as const) {
        const page = await openPage(fixture.devtools, `${fixture.url}#/focus`, { width: viewport.width, height: viewport.height, mobile: viewport.mobile }, theme)
        try {
          if (viewport.mobile) {
            await page.waitFor(`document.body.classList.contains('panel-open')`)
            await page.evaluate(`(() => { const back = document.getElementById('work-back'); if (back && back.getClientRects().length) back.click(); return true })()`)
            await page.waitFor(`getComputedStyle(document.querySelector('#aside .side-brand')).visibility !== 'hidden'`)
            await sleep(260)
          } else {
            await page.evaluate(`(() => { if (document.documentElement.getAttribute('data-rail-open') !== 'true') document.getElementById('rail-expand').click(); return true })()`)
            await page.waitFor(`document.documentElement.getAttribute('data-rail-open') === 'true'`)
            await sleep(260)
          }
          await verifyConnFocus(page, theme, viewport.mobile)
          if (viewport.mobile) await verifyConnPreview(page, theme)
          const errors = fixture.devtools.events.filter((event) => event.sessionId === page.sessionId && event.method === "Runtime.exceptionThrown")
          assert.equal(errors.length, 0, `${viewport.name} ${theme} connection switches throw no runtime error`)
        } finally {
          await page.close()
        }
      }
    }
  } finally {
    await fixture.cleanup()
  }
})

test("phone preview closes alone on Escape or outside tap and returns the focus sheet beneath", async () => {
  const fixture = await startFixture()
  try {
    for (const theme of ["light", "dark"] as const) {
      const page = await openPage(fixture.devtools, `${fixture.url}#/focus`, { width: 390, height: 844, mobile: true }, theme)
      try {
        await page.waitFor(`document.body.classList.contains('panel-open')`)
        await openPreview(page, DEMO)
        await sleep(260)
        const over = await page.evaluate<any>(OVER)
        assert.equal(over.aside, "hidden", `${theme} preview sheet covers the rail sheet`)
        assert.equal(over.opacity, "1")
        assert.equal(over.visibility, "visible")
        assert.equal(over.sheetOpen, true)
        await pressEscape(page)
        await page.waitFor(`document.getElementById('preview-panel').hidden`)
        const under = await page.evaluate<any>(UNDER)
        assert.equal(under.panelOpen, true, `${theme} Escape closes only the top sheet`)
        assert.equal(under.aside, "visible")
        assert.equal(under.sheetOpen, true)
        await page.evaluate(`window.__bubbled = 0; true`)
        await clickOutside(page)
        await page.waitFor(`!document.body.classList.contains('panel-open')`)
        await sleep(260)
        const gone = await page.evaluate<any>(GONE)
        assert.equal(gone.sheetOpen, false)
        assert.equal(gone.opacity, "0")
      } finally {
        await page.close()
      }
    }
  } finally {
    await fixture.cleanup()
  }
})
