import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import {
  closeChrome,
  connect,
  consoleErrors,
  freePort,
  noOverflow,
  openPage,
  spawnChrome,
  waitForSocket,
  type Devtools,
  type PageContext,
  type Viewport,
} from "../support/cdp-page.ts"
import { rmTree } from "../support/scratch.ts"

const CASES: Array<{ viewport: Viewport; dpr: number; theme: "light" | "dark"; label: string }> = [
  { viewport: { width: 360, height: 800, mobile: true }, dpr: 3, theme: "light", label: "360 light" },
  { viewport: { width: 390, height: 844, mobile: true }, dpr: 3, theme: "light", label: "390 light" },
  { viewport: { width: 390, height: 844, mobile: true }, dpr: 3, theme: "dark", label: "390 dark" },
  { viewport: { width: 1280, height: 900, mobile: false }, dpr: 1, theme: "light", label: "1280 light" },
  { viewport: { width: 1280, height: 900, mobile: false }, dpr: 1, theme: "dark", label: "1280 dark" },
]

const BASE = Date.parse("2026-12-24T12:00:00.000Z")

interface Box {
  x: number
  y: number
  w: number
  h: number
}

interface TokenSample {
  text: string
  aria: string | null
  slot: string | null
  len: string | null
  role: string | null
  partHidden: string | null
}

interface LayerSample {
  className: string
  text: string
}

interface RowStyle {
  height: string
  minHeight: string
  paddingTop: string
  paddingBottom: string
  paddingLeft: string
  paddingRight: string
  gap: string
  lineHeight: string
  fontSize: string
  alignItems: string
}

interface PanelSnap {
  panel: Box | null
  panelStyle: RowStyle | null
  numCell: Box | null
  composer: Box | null
  input: Box | null
  spinner: Box | null
  title: Box | null
  detail: Box | null
  context: Box | null
  clock: Box | null
  timer: Box | null
  timerScroll: number
  turnClock: Box | null
  turnTimer: Box | null
  stop: Box | null
  stopIcon: Box | null
  stopGlyph: Box | null
  stopIconSvg: boolean
  stopText: string
  stopAria: string | null
  stopTitle: string
  titleText: string
  detailText: string
  contextText: string
  timerText: string
  turnTimerText: string
  hasRate: boolean
  panelText: string
  titleAttr: string
  detailAttr: string
  contextAttr: string
  titleOverflow: boolean
  detailOverflow: boolean
  contextDisplay: string
  turnClockHidden: boolean
  rolling: number
  wheels: number
  layers: LayerSample[]
  rollingMasks: string[]
  nonRollingMasks: string[]
  timerTokens: TokenSample[]
  detailTokens: TokenSample[]
  panelScroll: number
  panelClient: number
  docOverflow: boolean
  stopTag: string
  stopType: string
  stopTabIndex: number
}

interface StatusSnap {
  bar: Box | null
  items: Box | null
  workers: Box | null
  focus: Box | null
  events: Box | null
  speedItem: Box | null
  speed: Box | null
  part: Box | null
  unit: Box | null
  texts: Record<string, string>
  rolling: number
  wheels: number
  layers: number
  masks: string[]
  docOverflow: boolean
}

interface TransitionCapture<T> {
  frames: T[]
  sawMotion: boolean
}

const HARNESS_SCRIPT = `(async () => {
    const store = await import('/store.js')
    const pending = await import('/pending.js')
    const timeSync = await import('/time-sync.js')
    timeSync.stopTimeSync()
    timeSync.resetTimeSync()
    const realFetch = window.fetch.bind(window)
    window.__aborts = []
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : (input && input.url) || ''
      if (url.includes('/abort')) {
        window.__aborts.push({ url, method: (init && init.method) || 'GET' })
        return Promise.resolve(new Response(JSON.stringify({ aborted: true }), { status: 200, headers: { 'content-type': 'application/json' } }))
      }
      if (url.includes('/api/')) return new Promise(() => {})
      return realFetch(input, init)
    }
    window.__panel = { store, pending, base: ${BASE}, now: ${BASE} }
    Date.now = () => window.__panel.now
    window.__setTurn = (turn) => {
      window.__panel.store.state.turn = turn
      window.__panel.pending.syncRunPanel()
    }
    window.__setNow = (now) => {
      window.__panel.now = now
      window.__setTurn(window.__panel.store.state.turn)
    }
    window.__box = (node) => {
      if (!node) return null
      const rect = node.getBoundingClientRect()
      return { x: +rect.x.toFixed(3), y: +rect.y.toFixed(3), w: +rect.width.toFixed(3), h: +rect.height.toFixed(3) }
    }
    window.__id = (id) => document.getElementById(id)
    window.__maskOf = (node) => {
      const style = getComputedStyle(node)
      return style.maskImage || style.webkitMaskImage || 'none'
    }
    window.__tokens = (root) => {
      if (!root) return []
      return Array.from(root.querySelectorAll('.num-token')).map((node) => ({
        text: node.textContent,
        aria: node.getAttribute('aria-label'),
        slot: node.getAttribute('data-slot'),
        len: node.getAttribute('data-len'),
        role: node.getAttribute('role'),
        partHidden: node.querySelector('.num-part') ? node.querySelector('.num-part').getAttribute('aria-hidden') : null,
      }))
    }
    window.__snap = () => {
      const panel = window.__id('run-panel')
      const title = window.__id('status-title')
      const detail = window.__id('status-detail')
      const context = window.__id('status-context')
      const timer = window.__id('timer')
      const stop = window.__id('stop-button')
      const stopIcon = stop ? stop.querySelector('.icon') : null
      const rollingCells = panel ? Array.from(panel.querySelectorAll('.num-cell.is-rolling')) : []
      const allCells = panel ? Array.from(panel.querySelectorAll('.num-cell')) : []
      const panelStyle = panel ? getComputedStyle(panel) : null
      const timerCell = timer ? Array.from(timer.querySelectorAll('.num-cell')).find((cell) => { const rect = cell.getBoundingClientRect(); return rect.width > 0 && rect.height > 0 }) : null
      const visibleCell = timerCell || allCells.find((cell) => { const rect = cell.getBoundingClientRect(); return rect.width > 0 && rect.height > 0 }) || null
      return {
        panel: window.__box(panel),
        panelStyle: panelStyle ? {
          height: panelStyle.height,
          minHeight: panelStyle.minHeight,
          paddingTop: panelStyle.paddingTop,
          paddingBottom: panelStyle.paddingBottom,
          paddingLeft: panelStyle.paddingLeft,
          paddingRight: panelStyle.paddingRight,
          gap: panelStyle.gap,
          lineHeight: panelStyle.lineHeight,
          fontSize: panelStyle.fontSize,
          alignItems: panelStyle.alignItems,
        } : null,
        numCell: window.__box(visibleCell),
        composer: window.__box(window.__id('composer-box')),
        input: window.__box(window.__id('input')),
        spinner: window.__box(panel ? panel.querySelector('.spinner') : null),
        title: window.__box(title),
        detail: window.__box(detail),
        context: window.__box(context),
        clock: window.__box(window.__id('status-clock')),
        timer: window.__box(timer),
        timerScroll: timer ? timer.scrollWidth : 0,
        turnClock: window.__box(window.__id('turn-clock')),
        turnTimer: window.__box(window.__id('turn-timer')),
        stop: window.__box(stop),
        stopIcon: window.__box(stopIcon),
        stopGlyph: window.__box(stop ? stop.querySelector('.icon svg rect') : null),
        stopIconSvg: Boolean(stop && stop.querySelector('.icon svg rect')),
        stopText: stop ? stop.textContent : '',
        stopAria: stop ? stop.getAttribute('aria-label') : null,
        stopTitle: stop ? stop.title : '',
        titleText: title ? title.textContent : '',
        detailText: detail ? detail.textContent : '',
        contextText: context ? context.textContent : '',
        timerText: timer ? timer.textContent : '',
        turnTimerText: window.__id('turn-timer') ? window.__id('turn-timer').textContent : '',
        hasRate: Boolean(window.__id('status-rate')),
        panelText: panel ? panel.textContent : '',
        titleAttr: title ? title.title : '',
        detailAttr: detail ? detail.title : '',
        contextAttr: context ? context.title : '',
        titleOverflow: Boolean(title && title.scrollWidth > title.clientWidth),
        detailOverflow: Boolean(detail && detail.scrollWidth > detail.clientWidth),
        contextDisplay: context ? getComputedStyle(context).display : 'none',
        turnClockHidden: window.__id('turn-clock') ? window.__id('turn-clock').hidden : true,
        rolling: rollingCells.length,
        wheels: panel ? panel.querySelectorAll('.num-wheel').length : 0,
        layers: panel ? Array.from(panel.querySelectorAll('.num-roll-layer')).map((node) => ({ className: node.className, text: node.textContent })) : [],
        rollingMasks: rollingCells.map(window.__maskOf),
        nonRollingMasks: allCells.filter((cell) => !cell.classList.contains('is-rolling')).map(window.__maskOf),
        timerTokens: window.__tokens(timer),
        detailTokens: window.__tokens(detail),
        panelScroll: panel ? panel.scrollWidth : 0,
        panelClient: panel ? panel.clientWidth : 0,
        docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        stopTag: stop ? stop.tagName : '',
        stopType: stop ? stop.type : '',
        stopTabIndex: stop ? stop.tabIndex : -1,
      }
    }
    window.__settle = async (maxMs = 1100) => {
      const started = performance.now()
      await new Promise((resolve) => {
        const tick = () => {
          const snap = window.__snap()
          const moving = snap.rolling > 0 || snap.wheels > 0 || snap.layers.length > 0
          const elapsed = performance.now() - started
          if (!moving && elapsed > 70) resolve(null)
          else if (elapsed >= maxMs) resolve(null)
          else requestAnimationFrame(tick)
        }
        requestAnimationFrame(tick)
      })
    }
    window.__capturePanel = async (action, maxMs = 720) => {
      action()
      const frames = []
      let sawMotion = false
      const started = performance.now()
      await new Promise((resolve) => {
        const tick = () => {
          const snap = window.__snap()
          frames.push(snap)
          const moving = snap.rolling > 0 || snap.wheels > 0 || snap.layers.length > 0
          if (moving) sawMotion = true
          const elapsed = performance.now() - started
          if ((sawMotion && !moving && elapsed > 80) || elapsed >= maxMs) resolve(null)
          else requestAnimationFrame(tick)
        }
        requestAnimationFrame(tick)
      })
      return { frames, sawMotion }
    }
    window.__statusSnap = () => {
      const ids = ['status-events', 'status-workers', 'status-focus', 'status-proposals', 'status-memory', 'status-window', 'status-speed']
      const texts = {}
      for (const id of ids) { const node = window.__id(id); texts[id] = node ? node.textContent : '' }
      const speed = window.__id('status-speed')
      return {
        bar: window.__box(document.querySelector('.bar')),
        items: window.__box(document.querySelector('.bar-items')),
        workers: window.__box(window.__id('status-workers')),
        focus: window.__box(window.__id('status-focus')),
        events: window.__box(window.__id('status-events')),
        speedItem: window.__box(window.__id('status-speed-item')),
        speed: window.__box(speed),
        part: window.__box(speed ? speed.querySelector('.num-part') : null),
        unit: window.__box(speed ? speed.querySelector('.num-unit') : null),
        texts,
        rolling: document.querySelectorAll('.bar-items .num-cell.is-rolling').length,
        wheels: document.querySelectorAll('.bar-items .num-wheel').length,
        layers: document.querySelectorAll('.bar-items .num-roll-layer').length,
        masks: Array.from(document.querySelectorAll('.bar-items .num-cell.is-rolling')).map(window.__maskOf),
        docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      }
    }
    window.__prepareStatus = async (id, value) => {
      window.__panel.now += 2100
      const node = window.__id(id)
      if (id === 'status-speed') window.__setStatusSpeed(value)
      else node.textContent = value
      const started = performance.now()
      await new Promise((resolve) => {
        const tick = () => {
          const moving = document.querySelectorAll('.bar-items .num-cell.is-rolling').length > 0 || document.querySelectorAll('.bar-items .num-roll-layer').length > 0
          const elapsed = performance.now() - started
          if ((node.textContent === value && !moving && elapsed > 60) || elapsed >= 1800) resolve(null)
          else requestAnimationFrame(tick)
        }
        requestAnimationFrame(tick)
      })
    }
    window.__captureStatus = async (id, value, maxMs = 1300) => {
      window.__panel.now += 2100
      const node = window.__id(id)
      if (id === 'status-speed') window.__setStatusSpeed(value)
      else node.textContent = value
      const frames = []
      let sawMotion = false
      const started = performance.now()
      await new Promise((resolve) => {
        const tick = () => {
          const snap = window.__statusSnap()
          frames.push(snap)
          const moving = snap.rolling > 0 || snap.wheels > 0 || snap.layers > 0
          if (moving) sawMotion = true
          const elapsed = performance.now() - started
          if ((sawMotion && !moving && elapsed > 110) || elapsed >= maxMs) resolve(null)
          else requestAnimationFrame(tick)
        }
        requestAnimationFrame(tick)
      })
      return { frames, sawMotion }
    }
    window.__prepareSpeedGuard = () => {
      const el = document.getElementById('status-speed')
      const own = Object.getOwnPropertyDescriptor(el, 'textContent')
      if (!own || typeof own.set !== 'function' || typeof own.get !== 'function') return false
      let allow = false
      window.__setStatusSpeed = (value) => { allow = true; own.set.call(el, String(value)); allow = false }
      Object.defineProperty(el, 'textContent', {
        configurable: true,
        get() { return own.get.call(el) },
        set(value) { if (allow) own.set.call(el, String(value)) },
      })
      return true
    }
    return true
  })()`

async function installHarness(page: PageContext): Promise<boolean> {
  return page.evaluate<boolean>(HARNESS_SCRIPT)
}

async function setTurn(page: PageContext, now: number, turn: Record<string, unknown>): Promise<void> {
  await page.evaluate(`(() => { window.__panel.now = ${now}; window.__setTurn(${JSON.stringify(turn)}); return true })()`)
}

async function wait(page: PageContext, ms: number): Promise<void> {
  await page.evaluate(`new Promise((resolve) => setTimeout(resolve, ${ms}))`)
}

async function settle(page: PageContext): Promise<void> {
  await page.evaluate("window.__settle()")
}

async function snap(page: PageContext): Promise<PanelSnap> {
  return page.evaluate<PanelSnap>("window.__snap()")
}

async function capturePanel(page: PageContext, action: string, maxMs = 720): Promise<TransitionCapture<PanelSnap>> {
  return page.evaluate<TransitionCapture<PanelSnap>>(`window.__capturePanel(() => { ${action} }, ${maxMs})`)
}

async function captureStatus(page: PageContext, id: string, value: string, maxMs = 1300): Promise<TransitionCapture<StatusSnap>> {
  return page.evaluate<TransitionCapture<StatusSnap>>(`window.__captureStatus(${JSON.stringify(id)}, ${JSON.stringify(value)}, ${maxMs})`)
}

async function prepareStatus(page: PageContext, id: string, value: string): Promise<void> {
  await page.evaluate(`window.__prepareStatus(${JSON.stringify(id)}, ${JSON.stringify(value)})`)
}

function spread(values: number[]): number {
  return values.length < 2 ? 0 : Math.max(...values) - Math.min(...values)
}

function assertBoxStable(frames: PanelSnap[], keys: Array<keyof PanelSnap>, label: string): void {
  for (const key of keys) {
    for (const field of ["x", "y", "w", "h"] as const) {
      const values = frames
        .map((frame) => frame[key] as Box | null)
        .filter((box): box is Box => Boolean(box && box.w > 0 && box.h > 0))
        .map((box) => box[field])
      if (values.length < 2) continue
      const delta = spread(values)
      assert.ok(delta <= 0.05, `${label}: ${String(key)} ${field} drifts ${delta.toFixed(3)}px`)
    }
  }
}

function assertStopButton(frame: PanelSnap, label: string, mobile: boolean): void {
  assert.ok(frame.panel)
  assert.ok(frame.stop)
  const stop = frame.stop
  const panel = frame.panel
  const size = mobile ? 44 : 32
  assert.ok(Math.abs(stop.w - size) <= 0.05 && Math.abs(stop.h - size) <= 0.05, `${label}: stop icon control is ${size}×${size}`)
  const overhang = mobile ? 6.05 : 2.05
  assert.ok(stop.y >= panel.y - overhang && stop.y + stop.h <= panel.y + panel.h + overhang, `${label}: the ${size}px control stays within its ${mobile ? 6 : 2}px overhang`)
  const rightInset = mobile ? 8 : 12
  assert.ok(Math.abs(stop.x + stop.w - (panel.x + panel.w - rightInset)) <= 0.5, `${label}: stop stays anchored to the panel's right padding`)
  assert.equal(frame.stopText.trim(), "", `${label}: stop button shows no visible word`)
  assert.equal(frame.stopAria, "停止", `${label}: stop aria-label is 停止`)
  assert.equal(frame.stopTitle, "停止", `${label}: stop tooltip is 停止`)
  assert.equal(frame.stopIconSvg, true, `${label}: stop button carries the hydrated stop-square svg`)
  assert.ok(frame.stopIcon && Math.abs(frame.stopIcon.w - 24) <= 0.05 && Math.abs(frame.stopIcon.h - 24) <= 0.05, `${label}: stop icon box is 24px`)
  assert.ok(frame.stopGlyph && Math.abs(frame.stopGlyph.w - 14) <= 0.1 && Math.abs(frame.stopGlyph.h - 14) <= 0.1, `${label}: stop glyph renders a 14px rounded square`)
  assert.ok(frame.stopGlyph && Math.abs(frame.stopGlyph.x + frame.stopGlyph.w / 2 - (stop.x + stop.w / 2)) <= 0.6 && Math.abs(frame.stopGlyph.y + frame.stopGlyph.h / 2 - (stop.y + stop.h / 2)) <= 0.6, `${label}: stop icon is centered in its button`)
  assert.equal(frame.stopTag, "BUTTON", `${label}: stop remains a button`)
  assert.equal(frame.stopType, "button", `${label}: stop remains type button`)
  assert.ok(frame.stopTabIndex >= 0, `${label}: stop remains keyboard focusable`)
}

function assertPanelRow(frame: PanelSnap, label: string, mobile: boolean): void {
  assert.ok(frame.panel)
  assert.ok(frame.panelStyle)
  const style = frame.panelStyle
  const expectedHeight = mobile ? "32px" : "28px"
  assert.equal(style.height, expectedHeight, `${label}: run row height is ${expectedHeight}`)
  assert.equal(style.minHeight, expectedHeight, `${label}: run row min-height is ${expectedHeight}`)
  assert.equal(style.lineHeight, "20px", `${label}: run row uses the 20px line box`)
  assert.equal(style.fontSize, "12px", `${label}: run row keeps the micro type token`)
  assert.equal(style.alignItems, "center", `${label}: run row centers every cell`)
  assert.equal(style.paddingTop, "4px", `${label}: run row vertical padding is 4px`)
  assert.equal(style.paddingBottom, "4px", `${label}: run row vertical padding is 4px`)
  assert.equal(style.paddingLeft, mobile ? "8px" : "12px", `${label}: run row keeps its horizontal inset`)
  assert.equal(style.paddingRight, mobile ? "8px" : "12px", `${label}: run row keeps its horizontal inset`)
  assert.equal(style.gap, "4px", `${label}: every cell sits on the 4px gap`)
  assert.equal(frame.hasRate, false, `${label}: run panel renders no status-rate cell`)
  assert.equal(/tok\/s|≈/.test(frame.panelText), false, `${label}: run panel text carries no tok/s reading`)
  assert.equal(frame.docOverflow, false, `${label}: document never overflows horizontally`)
  assert.ok(frame.panelScroll <= frame.panelClient + 0.5, `${label}: run panel never overflows its row`)
  assert.equal(frame.panel.h, mobile ? 32 : 28, `${label}: panel renders one compact row`)
  assert.ok(frame.numCell && Math.abs(frame.numCell.h - 20) <= 0.05, `${label}: rolling digit cells follow the 20px line box`)
  assert.equal(frame.turnClockHidden, true, `${label}: the duplicate turn clock stays hidden`)
  assert.equal(frame.turnTimerText, "", `${label}: the duplicate turn clock holds no text`)
  assert.equal(frame.turnClock?.w ?? 0, 0, `${label}: the duplicate turn clock occupies no box`)
  const centerY = frame.panel.y + frame.panel.h / 2
  const cells: Array<[string, Box | null]> = [
    ["spinner", frame.spinner],
    ["title", frame.title],
    ["detail", frame.detail],
    ["context", frame.contextDisplay === "none" || !frame.context || frame.context.w < 6 ? null : frame.context],
    ["clock", frame.clock],
    ["timer", frame.timer],
    ["numCell", frame.numCell],
    ["stop", frame.stop],
  ]
  let visibleCount = 0
  for (const [name, box] of cells) {
    if (!box || box.w <= 0 || box.h <= 0) continue
    visibleCount += 1
    const offset = Math.abs(box.y + box.h / 2 - centerY)
    assert.ok(offset <= 0.6, `${label}: ${name} vertically centered within 0.6px, got ${offset.toFixed(2)}`)
    if (name !== "stop") {
      assert.ok(box.h <= 24.05, `${label}: ${name} stays within the one-line height`)
      assert.ok(box.y >= frame.panel.y - 0.5 && box.y + box.h <= frame.panel.y + frame.panel.h + 0.5, `${label}: ${name} stays inside the row`)
    }
    assert.ok(box.x >= frame.panel.x - 0.5 && box.x + box.w <= frame.panel.x + frame.panel.w + 0.5, `${label}: ${name} stays inside the row`)
  }
  assert.ok(visibleCount >= 4, `${label}: row keeps its cells visible`)
  const ordered: Array<[string, Box | null]> = [
    ["spinner", frame.spinner],
    ["title", frame.title],
    ["detail", frame.detail],
    ["context", frame.contextDisplay === "none" || !frame.context || frame.context.w < 6 ? null : frame.context],
    ["clock", frame.clock],
  ]
  const visible = ordered.filter((item): item is [string, Box] => Boolean(item[1] && item[1].w > 0 && item[1].h > 0))
  for (let i = 1; i < visible.length; i += 1) {
    const [prevName, prev] = visible[i - 1]
    const [name, box] = visible[i]
    const gap = box.x - (prev.x + prev.w)
    assert.ok(gap >= -0.5, `${label}: ${name} never overlaps ${prevName}`)
    assert.ok(gap <= 4.6, `${label}: ${prevName} and ${name} sit on the 4px gap, got ${gap.toFixed(2)}`)
  }
  const lastLeft = visible[visible.length - 1]?.[1] ?? null
  assert.ok(frame.stop && (!lastLeft || lastLeft.x + lastLeft.w <= frame.stop.x - 0.5), `${label}: left content never overlaps the fixed stop slot`)
  assertStopButton(frame, label, mobile)
  assert.ok(frame.composer && frame.input, `${label}: composer stays measurable`)
  assert.ok(frame.panel.x >= frame.composer.x - 0.5 && frame.panel.x + frame.panel.w <= frame.composer.x + frame.composer.w + 0.5, `${label}: run panel aligns with the composer box`)
  assert.ok(frame.input.y >= frame.panel.y + frame.panel.h - 0.5, `${label}: field stays below the run row`)
  assert.ok(frame.input.y + frame.input.h <= frame.composer.y + frame.composer.h + 0.5, `${label}: field stays inside the composer box`)
}

function assertFinalSettled(frame: PanelSnap, label: string): void {
  assert.equal(frame.rolling, 0, `${label}: digits settle`)
  assert.equal(frame.wheels, 0, `${label}: wheels are removed after roll`)
  assert.equal(frame.layers.length, 0, `${label}: format layers are removed after roll`)
  assert.ok(frame.nonRollingMasks.every((mask) => mask === "none"), `${label}: settled digits carry no fade mask`)
  assert.equal(frame.docOverflow, false, `${label}: settled page does not overflow`)
}

function assertMotion(frames: PanelSnap[], sawMotion: boolean, label: string): void {
  assert.equal(sawMotion, true, `${label}: transition animates`)
  const moving = frames.find((frame) => frame.rolling > 0 || frame.wheels > 0 || frame.layers.length > 0)
  assert.ok(moving, `${label}: captures at least one animating frame`)
  const masked = frames.find((frame) => frame.rolling > 0 && frame.rollingMasks.length > 0)
  if (masked) {
    assert.ok(
      masked.rollingMasks.every((mask) => /linear-gradient/.test(mask) && /30%/.test(mask) && /70%/.test(mask)),
      `${label}: rolling digits share the 30%/70% status fade mask`,
    )
  }
  assert.ok(frames.every((frame) => frame.nonRollingMasks.every((mask) => mask === "none")), `${label}: static digits carry no mask`)
}

function assertStatusBoxStable(frames: StatusSnap[], keys: Array<keyof StatusSnap>, label: string): void {
  for (const key of keys) {
    for (const field of ["x", "y", "w", "h"] as const) {
      const values = frames
        .map((frame) => frame[key] as Box | null)
        .filter((box): box is Box => Boolean(box && box.w > 0 && box.h > 0))
        .map((box) => box[field])
      if (values.length < 2) continue
      const delta = spread(values)
      assert.ok(delta <= 0.05, `${label}: status ${String(key)} ${field} drifts ${delta.toFixed(3)}px`)
    }
  }
}

async function checkToolStates(page: PageContext, entry: (typeof CASES)[number]): Promise<void> {
  const mobile = entry.viewport.mobile
  const label = entry.label
  const iso = (ms: number): string => new Date(ms).toISOString()
  await setTurn(page, BASE + 15000, { running: true, startedAt: iso(BASE), phase: "tool", tool: "focus_message", step: 1 })
  await settle(page)
  const normal = await snap(page)
  assertPanelRow(normal, `${label} normal`, mobile)
  assert.equal(normal.titleText, "调用 focus_message")
  assert.equal(normal.detailText, "第1步")
  assert.equal(normal.contextText, "")
  assert.equal(normal.timerText, "15s")
  assert.equal(normal.detailAttr, "第1步")
  assert.equal(normal.titleAttr, "调用 focus_message")
  assert.equal(normal.timerTokens.length, 1)
  assert.equal(normal.timerTokens[0].aria, "15")
  assert.equal(normal.timerTokens[0].role, "img")
  assert.equal(normal.timerTokens[0].partHidden, "true")
  assert.equal(normal.detailTokens.length, 1)
  assert.equal(normal.detailTokens[0].aria, "1")
  assert.equal(normal.detailTokens[0].slot, "2")
  assert.equal(normal.detailTokens[0].role, "img")
  assert.equal(normal.detailTokens[0].partHidden, "true")
  assertFinalSettled(normal, `${label} normal`)

  const longTool = "focus_message_with_a_very_long_tool_name_abcdefghijklmnopqrstuvwxyz"
  await setTurn(page, BASE + 15000, { running: true, startedAt: iso(BASE), phase: "tool", tool: longTool, step: 123, detail: "准备上下文一段很长的说明文字", contextTokens: 205_000 })
  await settle(page)
  const long = await snap(page)
  assertPanelRow(long, `${label} long`, mobile)
  assert.equal(long.titleOverflow, true, `${label}: long tool label ellipsizes`)
  assert.equal(long.detailOverflow, true, `${label}: long detail ellipsizes`)
  assert.equal(long.contextText, "上下文 205k", `${label}: context size stays in its own cell`)
  assert.equal(long.contextAttr, "上下文 205k", `${label}: context cell carries its full title`)
  assert.equal(long.detailText, "第123步 · 准备上下文一段很长的说明文字")
  assert.ok(long.titleAttr.includes(longTool), `${label}: title tooltip carries the full tool name`)
  assert.ok(long.detailAttr.includes("准备上下文一段很长的说明文字"), `${label}: detail tooltip carries the full text`)
  assert.ok(long.detailAttr.includes("上下文 205k"), `${label}: detail tooltip includes the context beside it`)
  assert.ok(long.title && long.title.w > 40, `${label}: long tool keeps readable room`)
  assert.ok(long.detail && long.detail.w >= 16, `${label}: long detail keeps its step stub readable`)
  assert.ok(long.clock && Math.abs(long.clock.w - 56.36) <= 0.05, `${label}: long text never shrinks the fixed clock slot`)
  assert.ok(long.stop && normal.stop && Math.abs(long.stop.x - normal.stop.x) <= 0.05 && Math.abs(long.stop.y - normal.stop.y) <= 0.05 && Math.abs(long.stop.w - normal.stop.w) <= 0.05 && Math.abs(long.stop.h - normal.stop.h) <= 0.05, `${label}: long text never moves or shrinks the fixed stop control`)
  if (!mobile) {
    assert.ok(long.context && long.context.w > 24, `${label}: desktop shows the context cell`)
    assert.ok(long.context.x >= (long.detail ? long.detail.x + long.detail.w : 0) - 0.5, `${label}: context follows the detail cell`)
  }
  assertFinalSettled(long, `${label} long`)
}


async function checkStepRolling(page: PageContext, entry: (typeof CASES)[number]): Promise<void> {
  const mobile = entry.viewport.mobile
  const label = entry.label
  const iso = (ms: number): string => new Date(ms).toISOString()
  await setTurn(page, BASE + 15000, { running: true, startedAt: iso(BASE), phase: "tool", tool: "focus_message", step: 1 })
  await settle(page)
  for (const step of [2, 9, 10, 11]) {
    const capture = await capturePanel(page, `const turn = window.__panel.store.state.turn; turn.step = ${step}; window.__panel.store.state.turn = turn; window.__panel.pending.syncRunPanel()`)
    assertMotion(capture.frames, capture.sawMotion, `${label} step ${step}`)
    assertBoxStable(capture.frames, ["panel", "title", "detail", "clock", "timer", "stop", "composer", "input"], `${label} step ${step}`)
    const final = capture.frames[capture.frames.length - 1]
    assert.ok(final)
    assert.equal(final.detailText, `第${step}步`)
    assert.equal(final.detailTokens[0]?.aria, String(step))
    assert.equal(final.detailTokens[0]?.slot, "2")
    assert.equal(final.detailTokens[0]?.len, String(String(step).length))
    assertFinalSettled(final, `${label} step ${step}`)
    assertPanelRow(final, `${label} step ${step}`, mobile)
  }
}

async function checkTimerRolling(page: PageContext, entry: (typeof CASES)[number]): Promise<void> {
  const mobile = entry.viewport.mobile
  const label = entry.label
  const iso = (ms: number): string => new Date(ms).toISOString()
  await setTurn(page, BASE + 9000, { running: true, startedAt: iso(BASE), phase: "tool", tool: "focus_message", step: 10 })
  await settle(page)
  const timerWidths: number[] = []
  const clockWidths: number[] = []
  const settledTimes = await snap(page)
  if (settledTimes.timer) timerWidths.push(settledTimes.timer.w)
  if (settledTimes.clock) clockWidths.push(settledTimes.clock.w)
  for (const [at, expected, arias, formatRoll] of [
    [10000, "10s", ["10"], false],
    [59000, "59s", ["59"], false],
    [60000, "1:00", ["1", "00"], true],
    [3_599_000, "59:59", ["59", "59"], false],
    [5_025_000, "1:23:45", ["1", "23", "45"], true],
  ] as Array<[number, string, string[], boolean]>) {
    const previous = expected === "1:00" ? "59s" : expected === "59:59" ? "1:00" : expected === "1:23:45" ? "59:59" : ""
    const capture = await capturePanel(page, `window.__panel.now = ${BASE + at}; window.__setTurn(window.__panel.store.state.turn)`)
    assertMotion(capture.frames, capture.sawMotion, `${label} timer ${expected}`)
    if (formatRoll) {
      const roll = capture.frames.find((frame) => frame.layers.length === 2)
      assert.ok(roll, `${label}: ${previous} to ${expected} rolls through two format layers`)
      assert.ok(roll.layers.some((layer) => layer.text === previous && layer.className.includes("is-roll-old")))
      assert.ok(roll.layers.some((layer) => layer.text === expected && layer.className.includes("is-roll-new")))
    }
    assertBoxStable(capture.frames, ["panel", "title", "detail", "clock", "timer", "stop", "composer", "input"], `${label} timer ${expected}`)
    const final = capture.frames[capture.frames.length - 1]
    assert.ok(final)
    assert.equal(final.timerText, expected)
    assert.deepEqual(final.timerTokens.map((token) => token.aria), arias)
    assert.equal(final.timerTokens[final.timerTokens.length - 1]?.slot, "2")
    assert.ok(final.timer && final.timerScroll <= final.timer.w + 0.6, `${label}: ${expected} sits inside the fixed 7ch clock slot`)
    assertFinalSettled(final, `${label} timer ${expected}`)
    assertPanelRow(final, `${label} timer ${expected}`, mobile)
    if (final.timer) timerWidths.push(final.timer.w)
    if (final.clock) clockWidths.push(final.clock.w)
  }
  assert.ok(spread(timerWidths) <= 0.05, `${label}: timer width stays fixed across 9s, 10s, 59s, 1:00, 59:59 and 1:23:45`)
  assert.ok(spread(clockWidths) <= 0.05, `${label}: clock container stays fixed across timer formats`)
}


async function checkWritingState(page: PageContext, entry: (typeof CASES)[number]): Promise<void> {
  const mobile = entry.viewport.mobile
  const label = entry.label
  const iso = (ms: number): string => new Date(ms).toISOString()
  await setTurn(page, BASE + 33000, {
    running: true,
    startedAt: iso(BASE),
    requestStartedAt: iso(BASE + 30000),
    phase: "writing",
    step: 2,
    contextTokens: 205_000,
    usage: { outputTokens: 999, generatingMs: 1000, steps: 1, live: true },
  })
  await settle(page)
  const writing = await snap(page)
  assertPanelRow(writing, `${label} writing`, mobile)
  assert.equal(writing.titleText, "生成中")
  assert.equal(writing.detailText, "第2步")
  assert.equal(writing.contextText, "上下文 205k")
  assert.equal(writing.timerText, "33s", `${label}: one clock counts the whole turn, not the last request`)
  assert.equal(writing.turnTimerText, "")
  assert.equal(writing.turnClockHidden, true)
  if (mobile) {
    assert.ok(writing.context && writing.context.w <= 4.1 && writing.context.h <= 4.1, `${label}: phone clips context visually while keeping its text`)
  } else {
    assert.ok(writing.context && writing.context.w > 24, `${label}: desktop keeps the context cell in flow`)
  }
  assert.ok(writing.detail && writing.detail.w >= 30, `${label}: writing keeps step readable beside the single clock`)
  assert.ok(writing.title && writing.title.w > 30, `${label}: writing keeps the phase readable beside the single clock`)
  assertFinalSettled(writing, `${label} writing`)

  const capture = await capturePanel(page, "const turn = window.__panel.store.state.turn; turn.usage = { outputTokens: 1000, generatingMs: 1000, steps: 1, live: true }; window.__panel.store.state.turn = turn; window.__panel.pending.syncRunPanel()")
  assert.equal(capture.sawMotion, false, `${label}: usage updates do not animate a rate cell`)
  assertBoxStable(capture.frames, ["panel", "title", "detail", "context", "clock", "timer", "stop", "composer", "input"], `${label} usage update`)
  const final = capture.frames[capture.frames.length - 1]
  assert.ok(final)
  assertPanelRow(final, `${label} usage update`, mobile)
  assert.equal(final.panelText, writing.panelText, `${label}: usage updates leave the visible run panel text unchanged`)
  assertFinalSettled(final, `${label} usage update`)
}


async function checkStopStability(page: PageContext, entry: (typeof CASES)[number]): Promise<void> {
  const mobile = entry.viewport.mobile
  const label = entry.label
  const iso = (ms: number): string => new Date(ms).toISOString()
  const cases: Array<{ name: string; now: number; turn: Record<string, unknown> }> = [
    { name: "waiting", now: BASE + 5000, turn: { running: true, startedAt: iso(BASE), phase: "waiting", step: 1 } },
    { name: "thinking", now: BASE + 30500, turn: { running: true, startedAt: iso(BASE), requestStartedAt: iso(BASE + 30000), phase: "thinking", step: 2, contextTokens: 205_000, thinking: "x", usage: { outputTokens: 141, generatingMs: 1000, steps: 1, live: true } } },
    { name: "writing", now: BASE + 30500, turn: { running: true, startedAt: iso(BASE), requestStartedAt: iso(BASE + 30000), phase: "writing", step: 2, contextTokens: 205_000, usage: { outputTokens: 999, generatingMs: 1000, steps: 1, live: true } } },
    { name: "tool", now: BASE + 15000, turn: { running: true, startedAt: iso(BASE), phase: "tool", tool: "focus_message", step: 1 } },
    { name: "tool-long", now: BASE + 15000, turn: { running: true, startedAt: iso(BASE), phase: "tool", tool: "focus_message_with_a_very_long_tool_name_abcdefghijklmnopqrstuvwxyz", step: 123, detail: "准备上下文一段很长的说明文字", contextTokens: 205_000 } },
    { name: "long-time", now: BASE + 5_025_000, turn: { running: true, startedAt: iso(BASE), phase: "tool", tool: "focus_message", step: 123, detail: "准备上下文", contextTokens: 205_000 } },
    { name: "compacting", now: BASE + 12000, turn: { running: true, startedAt: iso(BASE), phase: "compacting", step: 4 } },
    { name: "retrying", now: BASE + 12000, turn: { running: true, startedAt: iso(BASE), phase: "retrying", step: 4 } },
  ]
  const stops: Box[] = []
  for (const item of cases) {
    await setTurn(page, item.now, item.turn)
    await settle(page)
    const frame = await snap(page)
    assertPanelRow(frame, `${label} stop ${item.name}`, mobile)
    assert.ok(frame.stop)
    stops.push(frame.stop)
  }
  for (const field of ["x", "y", "w", "h"] as const) {
    const delta = spread(stops.map((box) => box[field]))
    assert.ok(delta <= 0.05, `${label}: stop ${field} stays fixed across all states, drifted ${delta.toFixed(3)}px`)
  }
}


async function checkStopAction(devtools: Devtools, page: PageContext, entry: (typeof CASES)[number]): Promise<void> {
  const label = entry.label
  const iso = (ms: number): string => new Date(ms).toISOString()
  await setTurn(page, BASE + 15000, { running: true, startedAt: iso(BASE), phase: "tool", tool: "focus_message", step: 10 })
  await settle(page)
  const button = await page.evaluate<{ text: string; aria: string | null; title: string; icon: boolean; tag: string; type: string }>(`(() => {
    const node = document.getElementById('stop-button')
    return { text: node.textContent, aria: node.getAttribute('aria-label'), title: node.title, icon: Boolean(node.querySelector('.icon svg rect')), tag: node.tagName, type: node.type }
  })()`)
  assert.equal(button.text.trim(), "", `${label}: stop button has no visible text`)
  assert.equal(button.aria, "停止", `${label}: stop aria-label reads 停止`)
  assert.equal(button.title, "停止", `${label}: stop title reads 停止`)
  assert.equal(button.icon, true, `${label}: stop icon svg is present`)
  assert.equal(button.tag, "BUTTON", `${label}: stop is a button`)
  assert.equal(button.type, "button", `${label}: stop is type button`)
  await page.evaluate("document.getElementById('stop-button').focus()")
  const focus = await page.evaluate<{ active: boolean; visible: boolean; outlineStyle: string; outlineWidth: string }>(`(() => {
    const node = document.getElementById('stop-button')
    const style = getComputedStyle(node)
    return { active: document.activeElement === node, visible: node.matches(':focus-visible'), outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth }
  })()`)
  assert.equal(focus.active, true, `${label}: stop takes keyboard focus`)
  assert.equal(focus.visible, true, `${label}: stop shows focus-visible chrome`)
  assert.equal(focus.outlineStyle, "solid", `${label}: stop focus ring is drawn`)
  assert.equal(focus.outlineWidth, "2px", `${label}: stop focus ring is 2px`)
  await page.evaluate("window.__aborts = []")
  await devtools.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", unmodifiedText: "\r", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, page.sessionId)
  await devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, page.sessionId)
  await wait(page, 140)
  const enterCalls = await page.evaluate<Array<{ url: string; method: string }>>("window.__aborts")
  assert.equal(enterCalls.length, 1, `${label}: Enter on stop calls abort once`)
  assert.match(enterCalls[0].url, /\/abort$/, `${label}: Enter reaches the abort endpoint`)
  await page.evaluate("window.__aborts = []")
  await devtools.send("Input.dispatchKeyEvent", { type: "keyDown", key: " ", code: "Space", text: " ", unmodifiedText: " ", windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32 }, page.sessionId)
  await devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key: " ", code: "Space", windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32 }, page.sessionId)
  await wait(page, 140)
  const spaceCalls = await page.evaluate<Array<{ url: string; method: string }>>("window.__aborts")
  assert.equal(spaceCalls.length, 1, `${label}: Space on stop calls abort once`)
  await page.evaluate("window.__aborts = []")
  await page.evaluate("document.getElementById('stop-button').click()")
  await wait(page, 140)
  const abortCalls = await page.evaluate<Array<{ url: string; method: string }>>("window.__aborts")
  assert.equal(abortCalls.length, 1, `${label}: stop click calls abort once`)
  assert.equal(abortCalls[0].method, "POST", `${label}: stop sends POST`)
  assert.match(abortCalls[0].url, /\/abort$/, `${label}: stop reaches the abort endpoint`)
}

async function runPanelChecks(devtools: Devtools, page: PageContext, entry: (typeof CASES)[number]): Promise<void> {
  await checkToolStates(page, entry)
  await checkStepRolling(page, entry)
  await checkTimerRolling(page, entry)
  await checkWritingState(page, entry)
  await checkStopStability(page, entry)
  await checkStopAction(devtools, page, entry)
}

async function statusBarChecks(page: PageContext, entry: (typeof CASES)[number]): Promise<void> {
  const label = entry.label
  assert.equal(await page.evaluate<boolean>("window.__prepareSpeedGuard()"), true)
  await page.evaluate("(() => { window.__panel.store.state.turn = { running: false }; window.__panel.pending.syncRunPanel(); return true })()")
  await wait(page, 120)
  await prepareStatus(page, "status-workers", "9")
  await prepareStatus(page, "status-focus", "99")
  await prepareStatus(page, "status-events", "999")
  await prepareStatus(page, "status-speed", "999 tok/s")
  const initial = await page.evaluate<StatusSnap>("window.__statusSnap()")
  assert.equal(initial.texts["status-workers"], "9")
  assert.equal(initial.texts["status-focus"], "99")
  assert.equal(initial.texts["status-events"], "999")
  assert.equal(initial.texts["status-speed"], "999 tok/s")
  const checks: Array<{ id: string; to: string; keys: Array<keyof StatusSnap> }> = [
    { id: "status-workers", to: "10", keys: ["bar", "items", "workers", "focus", "speedItem", "speed", "part", "unit"] },
    { id: "status-focus", to: "100", keys: ["bar", "items", "workers", "focus", "speedItem", "speed", "part", "unit"] },
    { id: "status-events", to: "1000", keys: ["bar", "items", "workers", "focus", "events", "speedItem", "speed", "part", "unit"] },
    { id: "status-speed", to: "1.0k tok/s", keys: ["bar", "items", "workers", "focus", "events", "speedItem", "speed", "part", "unit"] },
  ]
  for (const check of checks) {
    const capture = await captureStatus(page, check.id, check.to)
    assert.equal(capture.sawMotion, true, `${label} ${check.id} animates to ${check.to}`)
    assertStatusBoxStable(capture.frames, check.keys, `${label} ${check.id} -> ${check.to}`)
    const final = capture.frames[capture.frames.length - 1]
    assert.ok(final)
    assert.equal(final.texts[check.id], check.to, `${label} ${check.id} settles on ${check.to}`)
    assert.equal(final.rolling, 0, `${label} ${check.id} settles rolling cells`)
    assert.equal(final.wheels, 0, `${label} ${check.id} settles wheels`)
    assert.equal(final.layers, 0, `${label} ${check.id} settles format layers`)
    assert.ok(final.masks.every((mask) => mask === "none"), `${label} ${check.id} settles without mask`)
    assert.equal(final.docOverflow, false, `${label} ${check.id} keeps document within viewport`)
    const masked = capture.frames.find((frame) => frame.masks.length > 0)
    assert.ok(masked?.masks.every((mask) => /linear-gradient/.test(mask) && /30%/.test(mask) && /70%/.test(mask)), `${label} ${check.id} uses the shared fade mask`)
  }
  const a11y = await page.evaluate<Array<{ id: string; role: string | null; aria: string | null; text: string; partHidden: string | null }>>(`(() => {
    return ['status-workers', 'status-focus', 'status-events', 'status-speed'].map((id) => {
      const node = document.getElementById(id)
      const part = node.querySelector('.num-part')
      return { id, role: node.getAttribute('role'), aria: node.getAttribute('aria-label'), text: node.textContent, partHidden: part ? part.getAttribute('aria-hidden') : null }
    })
  })()`)
  for (const item of a11y) {
    assert.equal(item.role, "img", `${label}: ${item.id} exposes a single image label`)
    assert.equal(item.aria, item.text, `${label}: ${item.id} aria-label matches the settled value`)
    assert.equal(item.partHidden, "true", `${label}: ${item.id} hides per-frame wheels from screen readers`)
  }
  assert.equal(await noOverflow(page), true, `${label}: status bar keeps page within viewport`)
}

async function reducedMotionChecks(devtools: Devtools, page: PageContext): Promise<void> {
  await devtools.send(
    "Emulation.setEmulatedMedia",
    {
      media: "",
      features: [
        { name: "prefers-reduced-motion", value: "reduce" },
        { name: "prefers-color-scheme", value: "light" },
        { name: "hover", value: "none" },
        { name: "pointer", value: "coarse" },
      ],
    },
    page.sessionId,
  )
  assert.equal(await page.evaluate<boolean>("matchMedia('(prefers-reduced-motion: reduce)').matches"), true)
  const iso = (ms: number): string => new Date(ms).toISOString()
  await setTurn(page, BASE + 9000, { running: true, startedAt: iso(BASE), phase: "tool", tool: "focus_message", step: 9 })
  await wait(page, 120)
  const before = await snap(page)
  await setTurn(page, BASE + 10000, { running: true, startedAt: iso(BASE), phase: "tool", tool: "focus_message", step: 10 })
  const stepped = await snap(page)
  assert.equal(stepped.timerText, "10s")
  assert.equal(stepped.detailText, "第10步")
  assert.equal(stepped.rolling, 0)
  assert.equal(stepped.wheels, 0)
  assert.equal(stepped.layers.length, 0)
  assertBoxStable([before, stepped], ["panel", "title", "detail", "clock", "timer", "stop"], "390 reduced step/timer")
  await setTurn(page, BASE + 60000, { running: true, startedAt: iso(BASE), phase: "tool", tool: "focus_message", step: 10 })
  const formatted = await snap(page)
  assert.equal(formatted.timerText, "1:00")
  assert.deepEqual(formatted.timerTokens.map((token) => token.aria), ["1", "00"])
  assert.equal(formatted.rolling, 0)
  assert.equal(formatted.wheels, 0)
  assert.equal(formatted.layers.length, 0)
  assertBoxStable([stepped, formatted], ["panel", "title", "detail", "clock", "timer", "stop"], "390 reduced format")
  assertPanelRow(formatted, "390 reduced format", true)
}

const SHOT_DIR = "/tmp/ctrl-run-tok-speed-remove-shots"

async function checkRunPanelLocales(page: PageContext, entry: (typeof CASES)[number]): Promise<void> {
  if (entry.viewport.width === 360) return
  for (const locale of ["zh-CN", "en-US"] as const) {
    const label = `${entry.label} ${locale}`
    await page.evaluate(`import("/i18n.js").then((i18n) => { i18n.setLocale(${JSON.stringify(locale)}); return true })`)
    await setTurn(page, BASE + 12000, {
      running: true,
      startedAt: new Date(BASE).toISOString(),
      requestStartedAt: new Date(BASE).toISOString(),
      phase: "thinking",
      step: 1,
      thinking: "先想一步",
      usage: { outputTokens: 297, generatingMs: 1000, steps: 1, live: true },
    })
    await settle(page)
    const facts = await page.evaluate<{
      lang: string
      hasRate: boolean
      panelText: string
      title: string
      detail: string
      timer: string
      clockHidden: boolean
      speed: string
      overflow: boolean
    }>(`(() => {
      const panel = document.getElementById('run-panel')
      const speed = document.getElementById('status-speed')
      return {
        lang: document.documentElement.lang,
        hasRate: Boolean(document.getElementById('status-rate')),
        panelText: panel ? panel.textContent : '',
        title: document.getElementById('status-title').textContent,
        detail: document.getElementById('status-detail').textContent,
        timer: document.getElementById('timer').textContent,
        clockHidden: document.getElementById('status-clock').hidden,
        speed: speed ? speed.textContent : '',
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      }
    })()`)
    assert.equal(facts.lang, locale, `${label}: locale active`)
    assert.equal(facts.hasRate, false, `${label}: run panel renders no per-turn rate cell`)
    assert.equal(/tok\/s|≈/.test(facts.panelText), false, `${label}: run panel text carries no tok/s or approximation mark`)
    assert.equal(facts.title, locale === "zh-CN" ? "思考中" : "Thinking", `${label}: thinking title`)
    assert.equal(facts.detail, locale === "zh-CN" ? "第1步" : "Step 1", `${label}: step stays beside the title`)
    assert.equal(facts.timer, "12s", `${label}: elapsed time stays on the row`)
    assert.equal(facts.clockHidden, false, `${label}: elapsed clock stays visible`)
    assert.match(facts.speed, /tok\/s$/, `${label}: status bar keeps the unified tok/s reading`)
    assert.equal(facts.overflow, false, `${label}: no horizontal overflow`)
    const shot = await page.screenshot(path.join(SHOT_DIR, `${entry.viewport.width}x${entry.viewport.height}-dpr${entry.dpr}-${entry.theme}-${locale}.png`))
    assert.ok(shot.length > 1000, `${label}: screenshot renders`)
  }
  await page.evaluate('import("/i18n.js").then((i18n) => { i18n.setLocale("zh-CN"); return true })')
}

async function verifyCase(devtools: Devtools, url: string, entry: (typeof CASES)[number]): Promise<void> {
  const from = devtools.events.length
  const page = await openPage(devtools, url, entry.viewport, entry.theme)
  try {
    await devtools.send(
      "Emulation.setDeviceMetricsOverride",
      { width: entry.viewport.width, height: entry.viewport.height, deviceScaleFactor: entry.dpr, mobile: entry.viewport.mobile },
      page.sessionId,
    )
    await page.waitFor(`Boolean(document.getElementById('composer') && document.getElementById('input')) && !document.getElementById('timeline').classList.contains('is-booting')`, 20_000)
    assert.equal(await installHarness(page), true)
    await runPanelChecks(devtools, page, entry)
    await statusBarChecks(page, entry)
    await checkRunPanelLocales(page, entry)
    if (entry.label === "390 light") await reducedMotionChecks(devtools, page)
    assert.equal(await noOverflow(page), true, `${entry.label}: no horizontal overflow`)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${entry.label}: no console errors`)
  } finally {
    await page.close()
  }
}

test("composer run panel stays one stable rolling row across viewports, themes and reduced motion", { timeout: 240_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-composer-row-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-composer-row-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-composer-row-chrome-"))
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  let running: RunningServer | null = null
  try {
    running = await startServer({
      root,
      agent: "composer-row-e2e",
      workspace,
      port: 0,
      host: "127.0.0.1",
      dream: false,
      scheduler: { enabled: false },
      focusRuntime: new FakeFocusActorRuntime(),
    })
    const devtools = await connect(await waitForSocket(port))
    const url = `http://127.0.0.1:${running.port}/`
    for (const entry of CASES) await verifyCase(devtools, url, entry)
    devtools.close()
  } finally {
    await closeChrome(chrome)
    if (running !== null) await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
})
