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

const STAGE_ID = "foc-spacing-stage"
const WORKER_ID = "foc-spacing-worker"
const MOBILE: Viewport = { width: 390, height: 844, mobile: true }
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false }

interface CardSpacing {
  id: string
  cardHeight: number
  padTop: string
  padRight: string
  padBottom: string
  padLeft: string
  rowGap: string
  listGap: string
  tagsHeight: number
  tagsOverflow: number
  stageToTags: number
  stageToWorkers: number | null
  workersToTags: number | null
  tagsToBand: number
  bandToCardBottom: number
  stripHeight: number | null
  stripRect: { left: number; top: number; bottom: number; width: number } | null
  actionBeyondCard: number
  docOverflow: number
  bodyOverflow: number
  cardOverflow: number
}

function readSpacing(page: PageContext, id: string): Promise<CardSpacing> {
  return page.evaluate<CardSpacing>(`(() => {
    const card = document.querySelector('.focus-item[data-focus-id="${id}"]')
    if (!card) throw new Error("spacing card missing")
    const round = (n) => Math.round(n * 10) / 10
    const rectOf = (node) => node.getBoundingClientRect()
    const style = getComputedStyle(card)
    const stage = card.querySelector(".focus-stage")
    const band = card.querySelector(".focus-band")
    const tags = card.querySelector(".focus-head-tags")
    const workers = card.querySelector(".focus-workers")
    const strip = card.querySelector(".focus-workers-strip")
    const cardRect = rectOf(card)
    const stageRect = rectOf(stage)
    const bandRect = rectOf(band)
    const tagsRect = tags ? rectOf(tags) : null
    const workersRect = workers ? rectOf(workers) : null
    const stripRect = strip ? rectOf(strip) : null
    const actions = [...band.querySelectorAll(".focus-actions > *")]
    const actionBottom = actions.length === 0 ? cardRect.bottom : Math.max(...actions.map((node) => rectOf(node).bottom))
    const list = card.closest("ul")
    return {
      id: "${id}",
      cardHeight: round(cardRect.height),
      padTop: style.paddingTop,
      padRight: style.paddingRight,
      padBottom: style.paddingBottom,
      padLeft: style.paddingLeft,
      rowGap: style.rowGap,
      listGap: list ? getComputedStyle(list).gap : "",
      tagsHeight: tagsRect === null ? 0 : round(tagsRect.height),
      tagsOverflow: tags ? tags.scrollWidth - tags.clientWidth : 0,
      stageToTags: tagsRect === null ? -1 : round(tagsRect.top - stageRect.bottom),
      stageToWorkers: workersRect === null ? null : round(workersRect.top - stageRect.bottom),
      workersToTags: workersRect === null || tagsRect === null ? null : round(tagsRect.top - workersRect.bottom),
      tagsToBand: tagsRect === null ? -1 : round(bandRect.top - tagsRect.bottom),
      bandToCardBottom: round(cardRect.bottom - bandRect.bottom),
      stripHeight: stripRect === null ? null : round(stripRect.height),
      stripRect: stripRect === null ? null : { left: round(stripRect.left), top: round(stripRect.top), bottom: round(stripRect.bottom), width: round(stripRect.width) },
      actionBeyondCard: round(actionBottom - cardRect.bottom),
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      cardOverflow: card.scrollWidth - card.clientWidth,
    }
  })()`)
}

async function attachWorkers(page: PageContext): Promise<void> {
  await page.evaluate(`(async () => {
    const store = await import("/store.js")
    const focus = await import("/focus.js")
    store.state.workerJobs = [{
      id: "20261221T040000Z-jobab",
      focusId: "${WORKER_ID}",
      state: "exited",
      task: "核对卡片间距与 worker 行触控区",
      startedAt: "2026-12-21T04:00:00.000Z",
      elapsedMs: 32000,
      code: 0,
    }]
    focus.renderFocus()
    return true
  })()`)
  await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${WORKER_ID}"] .focus-workers-strip')`)
  await sleep(120)
}

async function tap(page: PageContext, x: number, y: number): Promise<void> {
  await page.devtools.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] }, page.sessionId)
  await sleep(35)
  await page.devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, page.sessionId)
  await sleep(180)
}

async function verifyMobileTap(page: PageContext, label: string): Promise<void> {
  const wrap = `.focus-item[data-focus-id="${WORKER_ID}"] .focus-workers`
  await page.evaluate(`document.querySelector('.focus-item[data-focus-id="${WORKER_ID}"]').scrollIntoView({ block: "center" }); true`)
  await sleep(120)
  const rect = await page.evaluate<{ left: number; top: number; bottom: number; width: number }>(`(() => {
    const r = document.querySelector('.focus-item[data-focus-id="${WORKER_ID}"] .focus-workers-strip').getBoundingClientRect()
    return { left: r.left, top: r.top, bottom: r.bottom, width: r.width }
  })()`)
  const hitBelow = await page.evaluate<boolean>(`(() => {
    const hit = document.elementFromPoint(${rect.left + 16}, ${rect.bottom + 5})
    return Boolean(hit && hit.closest(".focus-workers-strip"))
  })()`)
  const hitAbove = await page.evaluate<boolean>(`(() => {
    const hit = document.elementFromPoint(${rect.left + 16}, ${rect.top - 5})
    return Boolean(hit && hit.closest(".focus-workers-strip"))
  })()`)
  assert.equal(hitBelow, true, `${label} worker strip keeps hit area below its 28px rail`)
  assert.equal(hitAbove, true, `${label} worker strip keeps hit area above its 28px rail`)
  assert.equal(await page.evaluate<boolean>(`document.querySelector('${wrap}').dataset.open === "0"`), true, `${label} ended workers start folded`)
  await tap(page, rect.left + 16, rect.bottom + 5)
  await page.waitFor(`document.querySelector('${wrap}').dataset.open === "1"`)
  assert.equal(await page.evaluate<boolean>(`document.getElementById("focus-detail").hidden`), true, `${label} tapping the worker strip edge toggles workers without opening detail`)
  await sleep(120)
  const topAfter = await page.evaluate<{ top: number; bottom: number; left: number }>(`(() => {
    const r = document.querySelector('.focus-item[data-focus-id="${WORKER_ID}"] .focus-workers-strip').getBoundingClientRect()
    return { top: r.top, bottom: r.bottom, left: r.left }
  })()`)
  await tap(page, topAfter.left + 16, topAfter.top - 5)
  await page.waitFor(`document.querySelector('${wrap}').dataset.open === "0"`)
}

async function verifyDesktopClick(page: PageContext, label: string): Promise<void> {
  const strip = await readSpacing(page, WORKER_ID)
  assert.ok(strip.stripRect !== null, `${label} desktop worker strip rect present`)
  await page.evaluate(`document.querySelector('.focus-item[data-focus-id="${WORKER_ID}"] .focus-workers-strip').scrollIntoView({ block: "center" }); true`)
  await sleep(100)
  const point = await page.evaluate<{ x: number; y: number }>(`(() => {
    const r = document.querySelector('.focus-item[data-focus-id="${WORKER_ID}"] .focus-workers-strip').getBoundingClientRect()
    return { x: r.left + 16, y: r.top + r.height / 2 }
  })()`)
  await page.devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 }, page.sessionId)
  await page.devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 }, page.sessionId)
  await sleep(180)
  await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${WORKER_ID}"] .focus-workers').dataset.open === "1"`)
}

async function verifyViewport(devtools: Devtools, url: string, viewport: Viewport, theme: "light" | "dark"): Promise<void> {
  const from = devtools.events.length
  const label = `${viewport.width}px ${theme}`
  const page = await openPage(devtools, `${url}#/focus`, viewport, theme)
  try {
    if (viewport.mobile) {
      await page.devtools.send("Emulation.setDeviceMetricsOverride", { width: viewport.width, height: viewport.height, deviceScaleFactor: 3, mobile: true }, page.sessionId)
      await page.devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, page.sessionId)
    }
    await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${STAGE_ID}"]') && document.querySelector('.focus-item[data-focus-id="${WORKER_ID}"]')`)
    await attachWorkers(page)
    await sleep(150)
    const plain = await readSpacing(page, STAGE_ID)
    const worker = await readSpacing(page, WORKER_ID)
    for (const [kind, facts] of [["stage", plain], ["worker", worker]] as const) {
      assert.equal(facts.padTop, "16px", `${label} ${kind} card keeps a 16px top inset`)
      assert.equal(facts.padRight, "16px", `${label} ${kind} card keeps a 16px right inset`)
      assert.equal(facts.padBottom, "16px", `${label} ${kind} card keeps a 16px bottom inset`)
      assert.equal(facts.padLeft, "16px", `${label} ${kind} card keeps a 16px left inset`)
      assert.equal(facts.rowGap, "8px", `${label} ${kind} card keeps an 8px row rhythm`)
      assert.equal(facts.listGap, "12px", `${label} ${kind} list keeps the 12px track`)
      assert.equal(facts.tagsHeight, 24, `${label} ${kind} tags row keeps one compact 24px line`)
      assert.ok(facts.tagsOverflow <= 0, `${label} ${kind} tags row overflows by ${facts.tagsOverflow}px`)
      assert.equal(facts.tagsToBand, 8, `${label} ${kind} tags row sits 8px above the band`)
      assert.equal(facts.bandToCardBottom, 16, `${label} ${kind} footer clears the card bottom by 16px`)
      assert.ok(facts.actionBeyondCard <= 0.5, `${label} ${kind} actions stay inside the card at ${facts.actionBeyondCard}px`)
      assert.equal(facts.docOverflow, 0, `${label} ${kind} document overflows`)
      assert.equal(facts.bodyOverflow, 0, `${label} ${kind} body overflows`)
      assert.equal(facts.cardOverflow, 0, `${label} ${kind} card overflows`)
    }
    assert.equal(plain.stageToTags, 8, `${label} stage sits 8px above the tags row without workers`)
    assert.equal(worker.stageToWorkers, 8, `${label} stage sits 8px above the worker strip`)
    assert.equal(worker.workersToTags, 8, `${label} worker strip sits 8px above the tags row`)
    assert.equal(worker.stripHeight, viewport.mobile ? 28 : 32, `${label} worker strip rail height`)
    if (viewport.mobile) await verifyMobileTap(page, label)
    else await verifyDesktopClick(page, label)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${label} console has errors`)
  } finally {
    await page.close()
  }
}

test("focus cards keep a 16px inset, an 8px block rhythm and a 44px worker strip target at 1280 and 390 in light and dark", { timeout: 180_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-card-spacing-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-card-spacing-work-"))
  const mobileProfile = await mkdtemp(path.join(tmpdir(), "ctrl-card-spacing-chrome-mobile-"))
  const desktopProfile = await mkdtemp(path.join(tmpdir(), "ctrl-card-spacing-chrome-desktop-"))
  let running: RunningServer | null = null
  const mobilePort = await freePort()
  const desktopPort = await freePort()
  const mobileChrome = spawnChrome(mobileProfile, mobilePort)
  const desktopChrome = spawnChrome(desktopProfile, desktopPort, ["--blink-settings=availableHoverTypes=2,primaryHoverType=2,availablePointerTypes=4,primaryPointerType=4"])
  try {
    running = await startServer({ root, agent: "focus-card-spacing-e2e", workspace, port: 0, host: "127.0.0.1", dream: false, scheduler: { enabled: false } })
    const db = running.ctx.memory.handle()
    assert.ok(db)
    for (const [id, title, now] of [
      [STAGE_ID, "间距卡片无 worker", "2026-12-21T03:00:00.000Z"],
      [WORKER_ID, "间距卡片有 worker", "2026-12-21T02:00:00.000Z"],
    ] as const) {
      createActorFocus(db, {
        id,
        title,
        goal: "卡片内边距、stage 下方留白与底部留白回归。",
        cwd: workspace,
        sessionDir: path.join(root, "focus", id),
        stages: ["调研", "实现", "验收"],
        stageCurrent: "实现",
        now,
      })
      updateActorFocusStatus(db, id, "running")
    }
    const mobileDevtools = await connect(await waitForSocket(mobilePort))
    const desktopDevtools = await connect(await waitForSocket(desktopPort))
    const url = `http://127.0.0.1:${running.port}/`
    for (const theme of ["light", "dark"] as const) {
      await verifyViewport(mobileDevtools, url, MOBILE, theme)
      await verifyViewport(desktopDevtools, url, DESKTOP, theme)
    }
  } finally {
    await closeChrome(mobileChrome)
    await closeChrome(desktopChrome)
    if (running !== null) await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(mobileProfile)
    await rmTree(desktopProfile)
  }
})
