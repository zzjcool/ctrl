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
  { viewport: { width: 390, height: 844, mobile: true }, dpr: 3, theme: "light", label: "390 light" },
  { viewport: { width: 390, height: 844, mobile: true }, dpr: 3, theme: "dark", label: "390 dark" },
  { viewport: { width: 1280, height: 900, mobile: false }, dpr: 1, theme: "light", label: "1280 light" },
  { viewport: { width: 1280, height: 900, mobile: false }, dpr: 1, theme: "dark", label: "1280 dark" },
]

interface CellSample {
  rolling: boolean
  mask: string
}

interface LayerSample {
  className: string
  compact: boolean
  text: string
  transform: string
  glyphTransform: string
  cells: CellSample[]
}

interface RowBox {
  x: number
  y: number
  w: number
  h: number
}

interface RowGeometry {
  bar: RowBox | null
  items: RowBox | null
  name: RowBox | null
  events: RowBox | null
  workers: RowBox | null
  focus: RowBox | null
  speedItem: RowBox | null
  speed: RowBox | null
  part: RowBox | null
  unit: RowBox | null
}

interface SpeedSample {
  t: number
  text: string
  len: string | null
  compact: boolean
  rolling: number
  wheels: number
  layers: LayerSample[]
  rollingMasks: string[]
  nonRollingMasks: string[]
  allMasks: string[]
  gap: number | null
  partStyle: string | null
  row?: RowGeometry
}

function installSpeedGuard(page: PageContext): Promise<boolean> {
  return page.evaluate<boolean>(`(() => {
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
  })()`)
}

function captureSpeed(page: PageContext, target: string, maxMs = 2200): Promise<SpeedSample[]> {
  return page.evaluate<SpeedSample[]>(`(async () => {
    const el = document.getElementById('status-speed')
    if (!el) throw new Error('missing status-speed')
    window.__setStatusSpeed(${JSON.stringify(target)})
    const samples = []
    const started = performance.now()
    await new Promise((resolve) => {
      const sample = () => {
        const part = el.querySelector('.num-part')
        const cells = part ? Array.from(part.querySelectorAll('.num-cell')) : []
        const readMask = (node) => {
          const style = getComputedStyle(node)
          return style.maskImage || style.webkitMaskImage || 'none'
        }
        const layers = Array.from(el.querySelectorAll('.num-roll-layer')).map((layer) => ({
          className: layer.className,
          compact: layer.getAttribute('data-compact') === 'true',
          text: Array.from(layer.querySelectorAll('.num-cell')).map((cell) => cell.getAttribute('data-digit') ?? cell.textContent).join(''),
          transform: getComputedStyle(layer).transform,
          glyphTransform: getComputedStyle(layer.querySelector('.num-glyph') ?? layer).transform,
          cells: Array.from(layer.querySelectorAll('.num-cell')).map((cell) => ({
            rolling: cell.classList.contains('is-rolling'),
            mask: readMask(cell),
          })),
        }))
        const rollingCells = Array.from(el.querySelectorAll('.num-cell.is-rolling'))
        const partRect = part ? part.getBoundingClientRect() : null
        const unitRect = el.querySelector('.num-unit') ? el.querySelector('.num-unit').getBoundingClientRect() : null
        const cellRects = cells.map((cell) => cell.getBoundingClientRect()).filter((rect) => rect.width > 0)
        const right = cellRects.length > 0 ? Math.max(...cellRects.map((rect) => rect.right)) : null
        const box = (selector) => {
          const node = document.querySelector(selector)
          if (!node) return null
          const rect = node.getBoundingClientRect()
          return { x: rect.x, y: rect.y, w: rect.width, h: rect.height }
        }
        samples.push({
          t: performance.now() - started,
          text: el.textContent,
          len: el.getAttribute('data-len'),
          compact: part ? part.getAttribute('data-compact') === 'true' : false,
          rolling: rollingCells.length,
          wheels: el.querySelectorAll('.num-wheel').length,
          layers,
          rollingMasks: rollingCells.map(readMask),
          nonRollingMasks: cells.filter((cell) => !cell.classList.contains('is-rolling')).map(readMask),
          allMasks: cells.map(readMask),
          gap: partRect && unitRect && right !== null ? unitRect.left - right : null,
          partStyle: part ? getComputedStyle(part).overflow + '|' + getComputedStyle(part).position : null,
          row: {
            bar: box('.bar'),
            items: box('.bar-items'),
            name: box('.agent-name'),
            events: box('#status-events'),
            workers: box('#status-workers'),
            focus: box('#status-focus'),
            speedItem: box('#status-speed-item'),
            speed: box('#status-speed'),
            part: box('#status-speed .num-part'),
            unit: box('#status-speed .num-unit'),
          },
        })
        const elapsed = performance.now() - started
        const settled = elapsed > 160 && samples.some((entry) => entry.rolling > 0) && rollingCells.length === 0 && el.textContent === ${JSON.stringify(target)}
        if (settled || elapsed >= ${maxMs} || samples.length > 240) resolve(null)
        else requestAnimationFrame(sample)
      }
      requestAnimationFrame(sample)
    })
    return samples
  })()`)
}

function captureReduced(page: PageContext, target: string, maxMs = 1600): Promise<SpeedSample[]> {
  return page.evaluate<SpeedSample[]>(`(async () => {
    const el = document.getElementById('status-speed')
    if (!el) throw new Error('missing status-speed')
    const before = el.textContent
    const samples = []
    const started = performance.now()
    window.__setStatusSpeed(${JSON.stringify(target)})
    await new Promise((resolve) => {
      const sample = () => {
        const part = el.querySelector('.num-part')
        const cells = part ? Array.from(part.querySelectorAll('.num-cell')) : []
        const readMask = (node) => {
          const style = getComputedStyle(node)
          return style.maskImage || style.webkitMaskImage || 'none'
        }
        samples.push({
          t: performance.now() - started,
          text: el.textContent,
          len: el.getAttribute('data-len'),
          compact: part ? part.getAttribute('data-compact') === 'true' : false,
          rolling: el.querySelectorAll('.num-cell.is-rolling').length,
          wheels: el.querySelectorAll('.num-wheel').length,
          layers: Array.from(el.querySelectorAll('.num-roll-layer')).map((layer) => ({ className: layer.className, compact: false, text: '', cells: [] })),
          rollingMasks: [],
          nonRollingMasks: cells.map(readMask),
          allMasks: cells.map(readMask),
          gap: null,
          partStyle: null,
          before,
        })
        const elapsed = performance.now() - started
        if ((el.textContent === ${JSON.stringify(target)} && elapsed > 120) || elapsed >= ${maxMs}) resolve(null)
        else requestAnimationFrame(sample)
      }
      requestAnimationFrame(sample)
    })
    return samples
  })()`)
}

async function captureClip(page: PageContext): Promise<{ first: string; second: string }> {
  return page.evaluate<{ first: string; second: string }>(`(async () => {
    const el = document.getElementById('status-speed')
    const rect = el.getBoundingClientRect()
    const clip = { x: rect.left, y: rect.top, width: rect.width, height: rect.height, scale: 1 }
    window.__statusClip = clip
    return { first: '', second: '' }
  })()`).then(async () => {
    const clip = await page.evaluate<{ x: number; y: number; width: number; height: number; scale: number }>(`window.__statusClip`)
    const shoot = async (): Promise<string> => {
      const reply = await page.devtools.send("Page.captureScreenshot", { format: "png", clip }, page.sessionId)
      return String(reply.data ?? "")
    }
    const first = await shoot()
    await new Promise((resolve) => setTimeout(resolve, 120))
    const second = await shoot()
    return { first, second }
  })
}

async function probeCounter(page: PageContext, from: string, to: string): Promise<Array<{ text: string; layers: number; wheels: number; mask: string }>> {
  return page.evaluate<Array<{ text: string; layers: number; wheels: number; mask: string }>>(`(async () => {
    const host = document.querySelector('.bar-items')
    if (!host) throw new Error('missing bar-items')
    const wrap = document.createElement('span')
    wrap.className = 'status-item'
    wrap.style.position = 'absolute'
    wrap.style.opacity = '0'
    wrap.style.pointerEvents = 'none'
    const value = document.createElement('span')
    value.className = 'status-value is-mono'
    value.textContent = ${JSON.stringify(from)}
    wrap.appendChild(value)
    host.appendChild(wrap)
    const module = await import('/status-digits.js')
    const controller = module.wireStatusDigits([value], { intervalMs: 0 })
    value.textContent = ${JSON.stringify(to)}
    const samples = []
    await new Promise((resolve) => {
      let count = 0
      const tick = () => {
        const part = value.querySelector('.num-part')
        const cell = part ? part.querySelector('.num-cell.is-rolling') : null
        samples.push({
          text: value.textContent,
          layers: value.querySelectorAll('.num-roll-layer').length,
          wheels: value.querySelectorAll('.num-wheel').length,
          mask: cell ? getComputedStyle(cell).maskImage || getComputedStyle(cell).webkitMaskImage || 'none' : 'none',
        })
        count += 1
        if ((count > 5 && value.querySelectorAll('.is-rolling').length === 0) || count > 150) resolve(null)
        else requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    })
    if (controller[0]) controller[0].disconnect()
    wrap.remove()
    return samples
  })()`)
}

const ROW_KEYS: Array<keyof RowGeometry> = ["bar", "items", "name", "events", "workers", "focus", "speedItem", "speed", "part", "unit"]
const ROW_SIZE_KEYS: Array<keyof RowGeometry> = ["bar", "items", "speedItem", "speed", "part", "unit"]

function assertRowStable(samples: SpeedSample[], label: string): void {
  const live = samples.filter((sample) => sample.row && sample.row.speed !== null && sample.row.speed.w > 0)
  assert.ok(live.length >= 8, `${label}: captures row geometry frames`)
  const spread = (values: number[]): number => Math.max(...values) - Math.min(...values)
  const check = (key: keyof RowGeometry, field: keyof RowBox): void => {
    const values = live
      .map((sample) => sample.row?.[key])
      .filter((rect): rect is RowBox => Boolean(rect && rect.w > 0 && rect.h > 0))
      .map((rect) => rect[field])
    if (values.length < 2) return
    assert.ok(spread(values) <= 0.05, `${label}: ${key} ${field} drifts ${spread(values).toFixed(2)}px`)
  }
  for (const key of ROW_KEYS) {
    check(key, "x")
    check(key, "y")
  }
  for (const key of ROW_SIZE_KEYS) {
    check(key, "w")
    check(key, "h")
  }
}

function assertPlanASamples(samples: SpeedSample[], label: string): void {
  assert.ok(samples.length >= 8, `${label}: captures animation frames`)
  const roll = samples.find(
    (sample) => sample.layers.length === 2 && sample.layers.some((layer) => layer.text === "400") && sample.layers.some((layer) => layer.text === "0.4k"),
  )
  assert.ok(roll, `${label}: 400 enters compact format through 0.4k roll`)
  assert.match(roll.partStyle ?? "", /hidden\|relative/, `${label}: roll layer clips inside relative num-part`)
  assert.ok(roll.layers.every((layer) => layer.transform === "none"), `${label}: roll layers stay fixed so the cell mask aligns with the window`)
  assert.ok(roll.layers.some((layer) => layer.glyphTransform !== "none"), `${label}: roll layers translate glyphs inside fixed cells`)
  const newLayer = roll.layers.find((layer) => layer.text === "0.4k")
  assert.ok(newLayer)
  assert.equal(newLayer.compact, true)
  assert.ok(newLayer.cells.every((cell) => cell.rolling), `${label}: every roll cell is rolling`)
  const kCell = newLayer.cells[newLayer.cells.length - 1]
  assert.ok(kCell)
  assert.match(kCell.mask, /linear-gradient/, `${label}: k cell shares alpha mask during roll`)
  const rollingSample = samples.find((sample) => sample.rolling > 0 && sample.rollingMasks.length > 0)
  assert.ok(rollingSample, `${label}: samples rolling cells`)
  assert.ok(
    rollingSample.rollingMasks.every((mask) => /linear-gradient/.test(mask) && /30%/.test(mask) && /70%/.test(mask)),
    `${label}: rolling cells use 30% top/bottom linear mask`,
  )
  assert.ok(
    samples.every((sample) => sample.nonRollingMasks.every((mask) => mask === "none")),
    `${label}: non-rolling cells never carry a mask`,
  )
  assert.ok(
    samples.some((sample) => sample.compact && sample.wheels > 0 && sample.text.includes("k")),
    `${label}: compact count rolls through wheels`,
  )
  for (const sample of samples) {
    if (sample.gap !== null) assert.ok(sample.gap >= 3.5 && sample.gap <= 5, `${label}: number keeps 4px gap to tok/s, got ${sample.gap}`)
    assert.ok(sample.text.endsWith(" tok/s"), `${label}: unit stays intact`)
  }
  const final = samples[samples.length - 1]
  assert.ok(final)
  assert.equal(final.text, "1.3k tok/s")
  assert.equal(final.len, "5")
  assert.equal(final.compact, true)
  assert.equal(final.rolling, 0)
  assert.equal(final.wheels, 0)
  assert.ok(final.allMasks.every((mask) => mask === "none"), `${label}: settled 1.3k has no mask`)
}

async function verifyEventsAndReduced(page: PageContext, devtools: Devtools, entry: (typeof CASES)[number]): Promise<void> {
  const counter = await probeCounter(page, "13111", "13200")
  assert.ok(counter.length > 5)
  assert.ok(counter.every((sample) => !sample.text.includes("k")), "events counter is never k-formatted")
  assert.ok(counter.every((sample) => sample.layers === 0), "events counter never uses format roll layers")
  assert.ok(counter.some((sample) => /linear-gradient/.test(sample.mask)), "events rolling digit also uses the shared fade mask")
  assert.equal(counter[counter.length - 1]?.text, "13200")
  await page.setColorScheme(entry.theme)
  await devtools.send(
    "Emulation.setEmulatedMedia",
    {
      media: "",
      features: [
        { name: "prefers-reduced-motion", value: "reduce" },
        { name: "prefers-color-scheme", value: entry.theme },
        { name: "hover", value: entry.viewport.mobile ? "none" : "hover" },
        { name: "pointer", value: entry.viewport.mobile ? "coarse" : "fine" },
      ],
    },
    page.sessionId,
  )
  await page.evaluate("location.reload()")
  await page.waitFor(
    `Boolean(document.getElementById('composer') && document.getElementById('input')) && !document.getElementById('timeline').classList.contains('is-booting')`,
    20_000,
  )
  assert.equal(await installSpeedGuard(page), true)
  await captureReduced(page, "400 tok/s")
  const reduced = await captureReduced(page, "1.3k tok/s")
  assert.ok(reduced.length > 2)
  assert.ok(reduced.every((sample) => sample.rolling === 0 && sample.wheels === 0 && sample.layers.length === 0))
  assert.ok(reduced.every((sample) => sample.allMasks.every((mask) => mask === "none")))
  assert.equal(reduced[reduced.length - 1]?.text, "1.3k tok/s")
  assert.equal(reduced[reduced.length - 1]?.compact, true)
}

async function verifyCase(devtools: Devtools, url: string, entry: (typeof CASES)[number]): Promise<void> {
  const from = devtools.events.length
  const page = await openPage(devtools, url, entry.viewport, entry.theme)
  try {
    assert.equal(await installSpeedGuard(page), true)
    await devtools.send(
      "Emulation.setDeviceMetricsOverride",
      { width: entry.viewport.width, height: entry.viewport.height, deviceScaleFactor: entry.dpr, mobile: entry.viewport.mobile },
      page.sessionId,
    )
    const initial = await captureSpeed(page, "400 tok/s")
    assert.ok(initial.some((sample) => sample.rolling > 0), `${entry.label}: 400 tok/s animates`)
    const settledInitial = initial[initial.length - 1]
    assert.ok(settledInitial)
    assert.equal(settledInitial.text, "400 tok/s")
    assert.equal(settledInitial.rolling, 0)
    assert.ok(settledInitial.allMasks.every((mask) => mask === "none"), `${entry.label}: static 400 has no mask`)
    const samples = await captureSpeed(page, "1.3k tok/s")
    assertPlanASamples(samples, entry.label)
    assertRowStable(initial, `${entry.label} 400`)
    assertRowStable(samples, `${entry.label} 1.3k`)
    for (const target of ["999 tok/s", "1.0k tok/s", "13k tok/s", "623 tok/s", "987 tok/s"]) {
      const step = await captureSpeed(page, target)
      assert.equal(step[step.length - 1]?.text, target, `${entry.label}: settles on ${target}`)
      assertRowStable(step, `${entry.label} -> ${target}`)
    }
    const pix = await captureClip(page)
    assert.ok(pix.first.length > 0)
    assert.equal(pix.first, pix.second, `${entry.label}: static settled digits have zero pixel drift`)
    assert.equal(await noOverflow(page), true)
    if (entry.label === "390 light") await verifyEventsAndReduced(page, devtools, entry)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${entry.label}: no console errors`)
  } finally {
    await page.close()
  }
}

test("status speed tokens roll plan A formats with rolling-only fade masks across viewports, themes and reduced motion", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-status-roll-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-status-roll-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-status-roll-chrome-"))
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  let running: RunningServer | null = null
  try {
    running = await startServer({
      root,
      agent: "status-roll-e2e",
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
