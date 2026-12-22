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
  spawnChrome,
  waitForSocket,
  type Devtools,
  type PageContext,
  type Viewport,
} from "../support/cdp-page.ts"
import { rmTree } from "../support/scratch.ts"

const VIEWPORTS: Array<{ viewport: Viewport; dpr: number; themes: Array<"light" | "dark"> }> = [
  { viewport: { width: 1440, height: 900, mobile: false }, dpr: 1, themes: ["light"] },
  { viewport: { width: 1280, height: 900, mobile: false }, dpr: 1, themes: ["light", "dark"] },
  { viewport: { width: 390, height: 844, mobile: true }, dpr: 3, themes: ["light", "dark"] },
]

interface StatusFacts {
  barText: string
  hasLastText: boolean
  hasLastId: boolean
  lastLeafNodes: number
  itemIds: string[]
  visibleIds: string[]
  visibleRows: number[]
  visibleGaps: number[]
  barHeight: number
  barTop: number
  barBottom: number
  docOverflow: number
  bodyOverflow: number
  viewportHeight: number
}

function readFacts(page: PageContext): Promise<StatusFacts> {
  return page.evaluate<StatusFacts>(`(() => {
    const bar = document.querySelector("header.bar")
    const items = Array.from(document.querySelectorAll(".bar-items .status-item"))
    const visible = items.filter((node) => {
      const style = getComputedStyle(node)
      return style.display !== "none" && !node.hidden
    })
    const rects = visible.map((node) => node.getBoundingClientRect())
    const barRect = bar.getBoundingClientRect()
    return {
      barText: bar.textContent.replace(/\\s+/g, " ").trim(),
      hasLastText: bar.textContent.includes("最后活动"),
      hasLastId: Boolean(document.getElementById("status-last")),
      lastLeafNodes: Array.from(bar.querySelectorAll("*")).filter(
        (node) => node.children.length === 0 && (node.textContent.includes("最后活动") || node.id === "status-last"),
      ).length,
      itemIds: items.map((node) => node.querySelector("[id]")?.id || ""),
      visibleIds: visible.map((node) => node.querySelector("[id]")?.id || ""),
      visibleRows: rects.map((rect) => Math.round(rect.top)),
      visibleGaps: rects.slice(1).map((rect, index) => Math.round(rect.left - rects[index].right)),
      barHeight: barRect.height,
      barTop: barRect.top,
      barBottom: barRect.bottom,
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      viewportHeight: window.innerHeight,
    }
  })()`)
}

async function verifyView(devtools: Devtools, url: string, viewport: Viewport, dpr: number, theme: "light" | "dark"): Promise<void> {
  const from = devtools.events.length
  const label = `${viewport.width}px ${theme}`
  const page = await openPage(devtools, url, viewport, theme)
  try {
    await devtools.send(
      "Emulation.setDeviceMetricsOverride",
      { width: viewport.width, height: viewport.height, deviceScaleFactor: dpr, mobile: viewport.mobile },
      page.sessionId,
    )
    if (viewport.mobile) await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, page.sessionId)
    await page.waitFor(
      `Boolean(document.getElementById("timeline")) && !document.getElementById("timeline").classList.contains("is-booting")`,
      25_000,
    )
    const facts = await readFacts(page)
    assert.equal(facts.hasLastText, false, `${label} status bar renders no 最后活动 text`)
    assert.equal(facts.hasLastId, false, `${label} status bar has no #status-last node`)
    assert.equal(facts.lastLeafNodes, 0, `${label} status bar has no leftover last-activity text node`)
    assert.deepEqual(facts.itemIds, [
      "status-events",
      "status-workers",
      "status-focus",
      "status-speed",
      "status-selfedit",
      "status-proposals",
      "status-memory",
      "status-window",
      "status-scheduler",
    ])
    const expectedVisible = viewport.width <= 900 ? ["status-workers", "status-focus", "status-speed"] : ["status-events", "status-workers", "status-focus", "status-speed"]
    assert.deepEqual(facts.visibleIds, expectedVisible, `${label} keeps the remaining status badges`)
    assert.equal(new Set(facts.visibleRows).size, 1, `${label} keeps the visible status badges on one row`)
    for (const gap of facts.visibleGaps) assert.ok(gap >= 0 && gap <= 8, `${label} badge gap stays 0..8px, got ${gap}`)
    assert.ok(facts.docOverflow <= 0 && facts.bodyOverflow <= 0, `${label} has no horizontal overflow`)
    assert.ok(facts.barHeight <= (viewport.mobile ? 36 : 60), `${label} bar height stays compact, got ${facts.barHeight}`)
    assert.ok(facts.barTop >= 0 && facts.barBottom <= facts.viewportHeight + 1, `${label} bar stays inside the viewport`)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${label} logs no console errors`)
  } finally {
    await page.close()
  }
}

test("the status bar drops last activity while keeping its other badges at desktop and phone widths in both themes", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-status-remove-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-status-remove-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-status-remove-chrome-"))
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  let running: RunningServer | null = null
  try {
    running = await startServer({
      root,
      agent: "status-remove-e2e",
      workspace,
      port: 0,
      host: "127.0.0.1",
      dream: false,
      scheduler: { enabled: false },
      focusRuntime: new FakeFocusActorRuntime(),
    })
    const devtools = await connect(await waitForSocket(port))
    const url = `http://127.0.0.1:${running.port}/`
    for (const entry of VIEWPORTS) {
      for (const theme of entry.themes) await verifyView(devtools, url, entry.viewport, entry.dpr, theme)
    }
    devtools.close()
  } finally {
    await closeChrome(chrome)
    if (running !== null) await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
})
