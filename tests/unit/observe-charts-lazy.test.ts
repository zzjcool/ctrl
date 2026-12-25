import assert from "node:assert/strict"
import { test } from "node:test"
import { element, loadApp } from "./app-module.ts"

await loadApp()

const scope = globalThis as unknown as Record<string, any>
const charts = (await import(new URL("../../src/web/public/charts.js", import.meta.url).href)) as Record<string, any>

const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 30; turn += 1) await Promise.resolve()
}

function scripts(): string[] {
  const head = element("head")
  assert.ok(head !== undefined, "the fake document has a head")
  const found: string[] = []
  for (const child of head.children) {
    if (child === null || child === undefined || typeof child !== "object") continue
    const src = (child as Record<string, unknown>).src ?? (typeof (child as any).getAttribute === "function" ? (child as any).getAttribute("src") : null)
    if (typeof src === "string" && src !== "") found.push(src)
  }
  return found
}

class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = []
  callback: (entries: unknown[]) => void
  observed: unknown[] = []
  constructor(callback: (entries: unknown[]) => void) {
    this.callback = callback
    FakeIntersectionObserver.instances.push(this)
  }
  observe(target: unknown) {
    this.observed.push(target)
  }
  unobserve(target: unknown) {
    this.observed = this.observed.filter((entry) => entry !== target)
  }
  disconnect() {
    this.observed = []
  }
  fire(targets: unknown[], intersecting: boolean) {
    this.callback(targets.map((target) => ({ target, isIntersecting: intersecting, intersectionRatio: intersecting ? 1 : 0 })))
  }
}

test("chart.js loads only when a chart container enters the viewport and never while hidden", async () => {
  const doc = (globalThis as unknown as { document: { visibilityState: string } }).document
  scope.IntersectionObserver = FakeIntersectionObserver
  FakeIntersectionObserver.instances = []
  const before = scripts().length
  const block = charts.chartBlock(() => charts.daySpec([{ date: "2026-11-30", calls: 8, promptTokens: 1, completionTokens: 1, cachedTokens: 0 }]))
  charts.flushCharts()
  await settle()
  assert.equal(scripts().length, before, "building and flushing a chart does not fetch Chart.js before it is visible")
  assert.ok(FakeIntersectionObserver.instances.length >= 1, "the chart container is observed")
  const observer = FakeIntersectionObserver.instances[0]
  assert.equal(observer.observed.includes(block), true, "the chart block itself is the observed container")
  doc.visibilityState = "hidden"
  observer.fire([block], true)
  await settle()
  assert.equal(scripts().length, before, "a hidden tab does not load Chart.js even on an intersection report")
  doc.visibilityState = "visible"
  observer.fire([block], true)
  await settle()
  assert.equal(scripts().length, before + 1, "entering the viewport starts the Chart.js script load")
  assert.match(scripts()[scripts().length - 1], /\/vendor\/chartjs\/chart\.umd\.min\.js/)
  delete scope.IntersectionObserver
})
