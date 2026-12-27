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
  openPage,
  sleep,
  spawnChrome,
  waitForSocket,
  type Devtools,
  type PageContext,
  type Viewport,
} from "../support/cdp-page.ts"
import { rmTree } from "../support/scratch.ts"

const CASES: Array<{ viewport: Viewport; theme: "light" | "dark"; label: string }> = [
  { viewport: { width: 390, height: 844, mobile: true, dpr: 3 }, theme: "light", label: "390 light" },
  { viewport: { width: 390, height: 844, mobile: true, dpr: 3 }, theme: "dark", label: "390 dark" },
  { viewport: { width: 1280, height: 900, mobile: false, dpr: 1 }, theme: "light", label: "1280 light" },
  { viewport: { width: 1280, height: 900, mobile: false, dpr: 1 }, theme: "dark", label: "1280 dark" },
]
const LOCALES = ["zh-CN", "en-US"] as const
const VALUES: Array<{ tps: number; text: string }> = [
  { tps: 0, text: "0 tok/s" },
  { tps: 999, text: "999 tok/s" },
  { tps: 1000, text: "1.0k tok/s" },
  { tps: 1200, text: "1.2k tok/s" },
  { tps: 9999, text: "10.0k tok/s" },
  { tps: 100000, text: "100k tok/s" },
]
const EN_VALUES = [VALUES[1], VALUES[2], VALUES[4]]

interface TokMeasure {
  text: string
  lang: string
  numberFont: string
  unitFont: string
  numberLineHeight: string
  unitLineHeight: string
  numberRectHeight: number
  unitRectHeight: number
  numberRangeHeight: number
  unitRangeHeight: number
  dCenterUnit: number
  dCenterKey: number
  dBaseline: number
  valueScroll: number
  valueClient: number
  docOverflow: number
  barItemsOverflow: number
  nameRight: number
  itemsLeft: number
  barHeight: number
  boxes: Record<string, { x: number; y: number; w: number; h: number }>
}

function measureExpression(expected: string): string {
  return `(() => {
    const el = document.getElementById("status-speed")
    const item = document.getElementById("status-speed-item")
    const key = item.querySelector(".status-key-icon")
    const bar = document.querySelector(".bar")
    const items = document.querySelector(".bar-items")
    const name = document.querySelector(".bar .agent-name")
    const value = el
    const part = value.querySelector(".num-part")
    const unit = value.querySelector(".num-unit")
    const box = (node) => { const r = node.getBoundingClientRect(); return { x: +r.x.toFixed(2), y: +r.y.toFixed(2), w: +r.width.toFixed(2), h: +r.height.toFixed(2), cy: +(r.y + r.height / 2).toFixed(3) } }
    const rangeUnion = (nodes) => {
      const rects = []
      for (const node of nodes) {
        const target = node.querySelector(".num-glyph") || node
        const range = document.createRange()
        range.selectNodeContents(target)
        for (const r of range.getClientRects()) if (r.width > 0 && r.height > 0) rects.push(r)
      }
      if (rects.length === 0) return null
      const top = Math.min(...rects.map((r) => r.top))
      const bottom = Math.max(...rects.map((r) => r.bottom))
      return { top: +top.toFixed(2), bottom: +bottom.toFixed(2), h: +(bottom - top).toFixed(2), cy: +((top + bottom) / 2).toFixed(3) }
    }
    const baselineOf = (node) => {
      const holder = node.querySelector(".num-glyph") || node
      const probe = document.createElement("span")
      probe.style.cssText = "display:inline-block;width:0;height:0;vertical-align:baseline;pointer-events:none;"
      holder.appendChild(probe)
      const y = +probe.getBoundingClientRect().top.toFixed(3)
      probe.remove()
      return y
    }
    const numCells = Array.from(part.querySelectorAll(".num-cell")).filter((cell) => cell.getBoundingClientRect().width > 0)
    const unitCells = Array.from(unit.querySelectorAll(".num-cell"))
    const numRange = rangeUnion(numCells)
    const unitRange = rangeUnion(unitCells)
    const [numBase, unitBase] = [baselineOf(numCells[0]), baselineOf(unitCells[0])]
    const keyBox = box(key)
    const partBox = box(part)
    const unitBox = box(unit)
    const itemBox = box(item)
    const valueBox = box(value)
    const barBox = box(bar)
    const itemsBox = box(items)
    return {
      text: value.textContent,
      lang: document.documentElement.lang,
      numberFont: getComputedStyle(numCells[0]).fontSize,
      unitFont: getComputedStyle(unitCells[0]).fontSize,
      numberLineHeight: getComputedStyle(numCells[0]).lineHeight,
      unitLineHeight: getComputedStyle(unitCells[0]).lineHeight,
      numberRectHeight: +numCells[0].getBoundingClientRect().height.toFixed(2),
      unitRectHeight: +unitCells[0].getBoundingClientRect().height.toFixed(2),
      numberRangeHeight: numRange.h,
      unitRangeHeight: unitRange.h,
      dCenterUnit: +(numRange.cy - unitRange.cy).toFixed(3),
      dCenterKey: +(numRange.cy - keyBox.cy).toFixed(3),
      dBaseline: +(numBase - unitBase).toFixed(3),
      valueScroll: value.scrollWidth,
      valueClient: value.clientWidth,
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      barItemsOverflow: items.scrollWidth - items.clientWidth,
      nameRight: +name.getBoundingClientRect().right.toFixed(2),
      itemsLeft: +items.getBoundingClientRect().left.toFixed(2),
      barHeight: +bar.getBoundingClientRect().height.toFixed(2),
      boxes: {
        bar: barBox,
        items: itemsBox,
        item: itemBox,
        key: keyBox,
        value: valueBox,
        part: partBox,
        unit: unitBox,
      },
      expected: ${JSON.stringify(expected)},
    }
  })()`
}

async function setSpeed(page: PageContext, tps: number): Promise<void> {
  await page.evaluate(`Promise.all([import("/speed.js"), Promise.resolve()]).then(([speed]) => {
    speed.applyTokenSpeed(${tps}, { item: document.getElementById("status-speed-item"), value: document.getElementById("status-speed") })
  })`)
}

async function settle(page: PageContext, expected: string): Promise<void> {
  await page.waitFor(
    `(() => {
      const el = document.getElementById("status-speed")
      return Boolean(el) && el.textContent === ${JSON.stringify(expected)} &&
        el.querySelectorAll(".is-rolling, .is-format-rolling, .num-wheel, .num-roll-layer").length === 0 &&
        el.getAnimations({ subtree: true }).length === 0
    })()`,
    4000,
  )
}

function assertMeasure(entry: (typeof CASES)[number], locale: string, value: (typeof VALUES)[number], facts: TokMeasure): void {
  const label = `${entry.label} ${locale} ${value.text}`
  assert.equal(facts.text, value.text, `${label}: text settled`)
  assert.equal(facts.lang, locale, `${label}: locale active`)
  assert.equal(facts.numberFont, "12px", `${label}: number matches micro type`)
  assert.equal(facts.unitFont, "12px", `${label}: unit matches micro type`)
  assert.equal(facts.numberLineHeight, "18px", `${label}: number line-height matches cell`)
  assert.equal(facts.unitLineHeight, "18px", `${label}: unit line-height matches cell`)
  assert.equal(facts.numberRectHeight, 18, `${label}: number cell height`)
  assert.equal(facts.unitRectHeight, 18, `${label}: unit cell height`)
  assert.equal(facts.numberRangeHeight, facts.unitRangeHeight, `${label}: number and unit ink height match`)
  assert.ok(facts.numberRangeHeight >= 13, `${label}: digits keep full visual height, got ${facts.numberRangeHeight}`)
  assert.ok(Math.abs(facts.dCenterUnit) <= 0.5, `${label}: number centered against unit, delta ${facts.dCenterUnit}px`)
  assert.ok(Math.abs(facts.dCenterKey) <= 0.5, `${label}: number centered against icon, delta ${facts.dCenterKey}px`)
  assert.ok(Math.abs(facts.dBaseline) <= 0.5, `${label}: baseline matches unit, delta ${facts.dBaseline}px`)
  assert.ok(facts.valueScroll <= facts.valueClient, `${label}: value fits its fixed slot`)
  assert.ok(facts.docOverflow <= 0 && facts.barItemsOverflow <= 0, `${label}: no horizontal overflow`)
  assert.ok(facts.itemsLeft >= facts.nameRight, `${label}: status items clear the agent name`)
  assert.ok(facts.barHeight <= (entry.viewport.mobile ? 36 : 60), `${label}: bar height stays compact, got ${facts.barHeight}`)
}

function assertStableBoxes(label: string, measures: TokMeasure[]): void {
  const first = measures[0]
  assert.ok(first)
  for (const key of ["bar", "items", "item", "key", "value", "part", "unit"]) {
    for (const field of ["x", "y", "w", "h"] as const) {
      const values = measures.map((entry) => entry.boxes[key][field])
      const spread = Math.max(...values) - Math.min(...values)
      assert.ok(spread <= 0.05, `${label}: ${key}.${field} drifts ${spread.toFixed(2)}px across tok formats`)
    }
  }
}

async function runTransitions(page: PageContext, label: string): Promise<void> {
  for (const next of [VALUES[2], VALUES[4], VALUES[1]]) {
    const frames = await page.evaluate<Array<{ text: string; fonts: string[]; boxes: Record<string, { x: number; y: number; w: number; h: number }>; docOverflow: number }>>(`(async () => {
      const speed = await import("/speed.js")
      const el = document.getElementById("status-speed")
      const item = document.getElementById("status-speed-item")
      speed.applyTokenSpeed(${next.tps}, { item, value: el })
      const samples = []
      const started = performance.now()
      await new Promise((resolve) => {
        const tick = () => {
          const part = el.querySelector(".num-part")
          const unit = el.querySelector(".num-unit")
          const box = (node) => { const r = node.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height } }
          samples.push({
            text: el.textContent,
            fonts: Array.from(el.querySelectorAll(".num-cell")).map((cell) => getComputedStyle(cell).fontSize),
            boxes: { item: box(item), value: box(el), part: box(part), unit: box(unit) },
            docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          })
          const done = el.textContent === ${JSON.stringify(next.text)} && el.querySelectorAll(".is-rolling, .is-format-rolling, .num-wheel, .num-roll-layer").length === 0 && el.getAnimations({ subtree: true }).length === 0
          if ((done && performance.now() - started > 80) || performance.now() - started > 1800) resolve(null)
          else requestAnimationFrame(tick)
        }
        requestAnimationFrame(tick)
      })
      return samples
    })()`)
    assert.ok(frames.length >= 3, `${label}: transition to ${next.text} samples frames`)
    assert.equal(frames[frames.length - 1]?.text, next.text, `${label}: transition settles on ${next.text}`)
    for (const frame of frames) {
      assert.ok(frame.fonts.every((font) => font === "12px"), `${label}: transition to ${next.text} keeps 12px cells, saw ${frame.fonts.join(",")}`)
      assert.ok(frame.docOverflow <= 0, `${label}: transition to ${next.text} keeps overflow contained`)
      for (const key of ["item", "value", "part", "unit"]) {
        for (const field of ["x", "y", "w", "h"] as const) {
          const values = frames.map((sample) => sample.boxes[key][field])
          const spread = Math.max(...values) - Math.min(...values)
          assert.ok(spread <= 0.05, `${label}: transition to ${next.text} ${key}.${field} drifts ${spread.toFixed(2)}px`)
        }
      }
    }
  }
}

async function verifyLocale(devtools: Devtools, url: string, entry: (typeof CASES)[number], locale: string, values: Array<{ tps: number; text: string }>): Promise<void> {
  const from = devtools.events.length
  const page = await openPage(devtools, url, entry.viewport, entry.theme)
  try {
    await page.waitFor(`Boolean(document.getElementById("timeline")) && !document.getElementById("timeline").classList.contains("is-booting")`, 25_000)
    await page.evaluate(`import("/i18n.js").then((i18n) => { i18n.setLocale(${JSON.stringify(locale)}); return document.documentElement.lang })`)
    await page.evaluate(`import("/stream.js").then((stream) => { stream.stopStream(); window.EventSource = undefined; return true })`)
    await page.waitFor(`document.body.dataset.conn === "polling"`, 6000)
    await page.waitFor(`document.fonts.status === "loaded"`, 8000)
    await sleep(200)
    const measures: TokMeasure[] = []
    for (const value of values) {
      await setSpeed(page, value.tps)
      try { await settle(page, value.text) } catch (error) {
        const state = await page.evaluate(`(() => { const el = document.getElementById("status-speed"); return JSON.stringify({ text: el.textContent, anims: el.getAnimations({ subtree: true }).length, wheels: el.querySelectorAll(".num-wheel").length, layers: el.querySelectorAll(".num-roll-layer").length, html: el.outerHTML.slice(0, 500), title: document.getElementById("status-speed-item").title }) })()`)
        throw new Error(`${entry.label} ${locale} ${value.text}: ${String(state)} ${String(error)}`)
      }
      const facts = await page.evaluate<TokMeasure>(measureExpression(value.text))
      assertMeasure(entry, locale, value, facts)
      measures.push(facts)
    }
    assertStableBoxes(`${entry.label} ${locale}`, measures)
    if (values.length > EN_VALUES.length) await runTransitions(page, `${entry.label} ${locale}`)
    const pk = await page.evaluate<TokMeasure>(measureExpression(values[values.length - 1].text))
    const shot = await page.screenshot()
    assert.ok(shot.length > 1000, `${entry.label} ${locale}: renders 10.0k screenshot`)
    assert.ok(pk.numberFont === "12px", `${entry.label} ${locale}: 10.0k keeps centered type`)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${entry.label} ${locale}: logs no console errors`)
  } finally {
    await page.close()
  }
}

test("tok speed keeps 12px centered digits and baseline from 0 through 10.0k and 100k at phone and desktop light and dark", { timeout: 220_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-status-tok-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-status-tok-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-status-tok-chrome-"))
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  let running: RunningServer | null = null
  try {
    running = await startServer({
      root,
      agent: "status-tok-e2e",
      workspace,
      port: 0,
      host: "127.0.0.1",
      dream: false,
      scheduler: { enabled: false },
      focusRuntime: new FakeFocusActorRuntime(),
    })
    const devtools = await connect(await waitForSocket(port))
    const url = `http://127.0.0.1:${running.port}/`
    for (const entry of CASES) await verifyLocale(devtools, url, entry, LOCALES[0], VALUES)
    for (const entry of CASES) await verifyLocale(devtools, url, entry, LOCALES[1], EN_VALUES)
    devtools.close()
  } finally {
    await closeChrome(chrome)
    if (running !== null) await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
})
