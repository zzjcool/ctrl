import assert from "node:assert/strict"
import { test } from "node:test"
import { element, loadApp, tick } from "./app-module.ts"

await loadApp()

const scope = globalThis as unknown as Record<string, any>
delete scope.IntersectionObserver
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

test("without IntersectionObserver the fallback timer loads queued charts once visible", async () => {
  const doc = (globalThis as unknown as { document: { visibilityState: string } }).document
  const before = scripts().length
  doc.visibilityState = "hidden"
  const hiddenBlock = charts.chartBlock(() => charts.daySpec([{ date: "2026-11-30", calls: 8, promptTokens: 1, completionTokens: 1, cachedTokens: 0 }]))
  charts.flushCharts()
  tick(100)
  await settle()
  assert.equal(scripts().length, before, "a hidden tab never schedules or runs the fallback load")
  assert.equal(hiddenBlock.dataset.state, undefined)
  doc.visibilityState = "visible"
  charts.flushCharts()
  await settle()
  assert.equal(scripts().length, before, "the fallback waits for its timer instead of loading synchronously")
  tick(100)
  await settle()
  assert.equal(scripts().length, before + 1, "the fallback timer loads the queued visible chart")
  assert.match(scripts()[scripts().length - 1], /\/vendor\/chartjs\/chart\.umd\.min\.js/)
})
