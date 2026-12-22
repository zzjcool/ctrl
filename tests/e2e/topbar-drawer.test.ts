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
  height: number
  pad: string
  border: string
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
  close: { w: number; h: number }
  backdrop: { opacity: string; visibility: string; pointer: string; z: string }
  icon: string
  body: string
}

interface PreviewState {
  panel: Shell
  head: Head
  name: { size: string; weight: string }
  close: { w: number; h: number }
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
    return { top: r.top, height: r.height, pad: cs.padding, border: cs.borderBottomWidth, borderColor: cs.borderBottomColor }
  }
  const backdrop = getComputedStyle(document.getElementById('panel-backdrop'))
  const close = document.getElementById('side-close').getBoundingClientRect()
  return {
    aside: shape(aside),
    asideHead: head('.side-head'),
    grips: document.querySelectorAll('.sheet .sheet-grip').length,
    headClasses: document.querySelector('.side-head').classList.contains('sheet-head') && document.querySelector('.preview-panel-head').classList.contains('sheet-head'),
    closeClasses: document.getElementById('side-close').classList.contains('sheet-close') && document.getElementById('preview-back').classList.contains('sheet-close'),
    close: { w: close.width, h: close.height },
    backdrop: { opacity: backdrop.opacity, visibility: backdrop.visibility, pointer: backdrop.pointerEvents, z: backdrop.zIndex },
    icon: closeIcon && closeIcon.innerHTML === xSvg ? 'x' : 'other',
    body: document.body.className,
  }
})()`

const PREVIEW_MEASURE = `(() => {
  const panel = document.getElementById('preview-panel')
  const r = panel.getBoundingClientRect()
  const cs = getComputedStyle(panel)
  const head = document.querySelector('.preview-panel-head')
  const hr = head.getBoundingClientRect()
  const hcs = getComputedStyle(head)
  const name = getComputedStyle(document.getElementById('preview-panel-name'))
  const close = document.getElementById('preview-back').getBoundingClientRect()
  const b = getComputedStyle(document.getElementById('panel-backdrop'))
  return {
    panel: { top: r.top, height: r.height, radius: cs.borderRadius, bg: cs.backgroundColor, borderTop: cs.borderTopWidth, borderColor: cs.borderTopColor, z: cs.zIndex, pad: cs.padding },
    head: { height: hr.height, pad: hcs.padding, border: hcs.borderBottomWidth },
    name: { size: name.fontSize, weight: name.fontWeight },
    close: { w: close.width, h: close.height },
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

function assertFocusState(state: FocusState, theme: string): void {
  assert.equal(state.grips, 2, `${theme} both sheets carry the shared grip`)
  assert.equal(state.headClasses, true, `${theme} both heads wear the shared class`)
  assert.equal(state.closeClasses, true, `${theme} both close buttons wear the shared class`)
  assert.equal(state.icon, "x")
  assert.equal(state.close.w, 44)
  assert.equal(state.close.h, 44)
  assert.equal(state.asideHead.height, 48, `${theme} focus sheet head is 48px`)
  assert.equal(state.asideHead.pad, "0px 16px")
  assert.equal(state.asideHead.border, "1px")
  assert.equal(state.backdrop.opacity, "1")
  assert.equal(state.backdrop.visibility, "visible")
  assert.equal(state.backdrop.pointer, "auto")
  assert.ok(Number(state.backdrop.z) < Number(state.aside.z), `${theme} scrim sits under the sheet`)
  assert.ok(state.body.includes("sheet-open"), `${theme} one body class tracks the open sheet`)
}

function assertPreviewState(state: PreviewState, focus: FocusState, theme: string): void {
  assert.deepEqual(state.panel, focus.aside, `${theme} preview and focus sheets share one shell`)
  assert.equal(state.head.height, focus.asideHead.height, `${theme} sheet heads share one height`)
  assert.equal(state.head.pad, "0px 16px")
  assert.equal(state.head.border, "1px")
  assert.equal(state.name.size, "14px")
  assert.equal(state.name.weight, "600")
  assert.equal(state.close.w, 44)
  assert.equal(state.close.h, 44)
  assert.equal(state.backdrop.opacity, "1")
  assert.equal(state.backdrop.pointer, "auto")
  assert.ok(state.body.includes("preview-sheet-open"))
  assert.equal(state.ariaModal, "true")
  assert.equal(state.overflow, 0)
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
