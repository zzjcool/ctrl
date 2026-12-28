import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { createActorFocus, updateActorFocusStage, updateActorFocusStatus } from "../../src/memory/focus-actor-ledger.ts"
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

const FOCUS_ID = "foc-stage-replay-e2e"
const STAGES = ["复现重播", "幂等修复", "验证亮暗", "测试上线", "报告"]
const TITLE = "stage 动画只在真实推进时播放"
const GOAL = "验证 Focus 详情相同数据轮询不重播动画、不重建 stage，真实推进播放一次。"
const MOBILE: Viewport = { width: 390, height: 844, mobile: true }
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false }

interface ReplayAudit {
  animations: string[]
  mutations: number
  sameStage: boolean
  enter: string | null
  stageText: string
  pct: string
  peek: boolean
  roll: boolean
  feedRequests: number
  docOverflow: number
  bodyOverflow: number
}

function installAudit(page: PageContext): Promise<boolean> {
  return page.evaluate<boolean>(`(() => {
    performance.setResourceTimingBufferSize(2000)
    const detail = document.getElementById("focus-detail")
    const stage = detail.querySelector(".focus-stage")
    const countFeed = () => performance.getEntriesByType("resource").filter((entry) => entry.name.includes("/api/v1/focus/${FOCUS_ID}/events?limit=1")).length
    const audit = { animations: [], mutations: 0, stageRef: stage, countFeed }
    window.__replayAudit = audit
    document.addEventListener("animationstart", (event) => {
      const target = event.target
      if (!(target instanceof Element)) return
      const owner = target.closest(".focus-stage")
      if (owner && detail.contains(owner)) audit.animations.push(event.animationName)
    }, true)
    const observer = new MutationObserver((records) => {
      audit.mutations += records.length
    })
    observer.observe(detail, { childList: true, subtree: true, attributes: true })
    window.__replayObserver = observer
    return true
  })()`)
}

function resetAudit(page: PageContext): Promise<boolean> {
  return page.evaluate<boolean>(`(() => {
    performance.setResourceTimingBufferSize(2000)
    const detail = document.getElementById("focus-detail")
    const audit = window.__replayAudit
    audit.animations.length = 0
    audit.mutations = 0
    audit.stageRef = detail.querySelector(".focus-stage")
    audit.feedBase = audit.countFeed()
    return true
  })()`)
}

function readAudit(page: PageContext): Promise<ReplayAudit> {
  return page.evaluate<ReplayAudit>(`(() => {
    const detail = document.getElementById("focus-detail")
    const audit = window.__replayAudit
    const stage = detail.querySelector(".focus-stage")
    const segs = [...detail.querySelectorAll(".focus-stage-seg")]
    return {
      animations: audit.animations.slice(),
      mutations: audit.mutations,
      sameStage: stage === audit.stageRef,
      enter: stage ? stage.dataset.enter || null : null,
      stageText: detail.querySelector(".focus-stage-name")?.textContent || "",
      pct: detail.querySelector(".focus-percent-value")?.textContent || detail.querySelector(".focus-stage-pct")?.textContent || "",
      peek: segs.some((seg) => seg.classList.contains("is-peek")),
      roll: Boolean(detail.querySelector(".focus-detail-stage-status")?.classList.contains("is-roll")),
      feedRequests: audit.countFeed() - audit.feedBase,
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
    }
  })()`)
}

async function openReplayPage(devtools: Devtools, url: string, viewport: Viewport, theme: "light" | "dark"): Promise<PageContext> {
  const page = await openPage(devtools, url, viewport, theme)
  if (viewport.mobile) {
    await devtools.send("Emulation.setDeviceMetricsOverride", { width: viewport.width, height: viewport.height, deviceScaleFactor: 3, mobile: true }, page.sessionId)
    await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, page.sessionId)
  }
  await page.evaluate(`(() => { location.hash = "#/focus/${FOCUS_ID}"; return true })()`)
  await page.waitFor(`(() => {
    const detail = document.getElementById("focus-detail")
    const stage = detail && detail.querySelector(".focus-stage")
    return Boolean(detail && !detail.hidden && stage && detail.querySelector(".focus-detail-stages"))
  })()`, 20_000)
  await sleep(1300)
  return page
}

async function verifyQuietPolling(page: PageContext, label: string): Promise<void> {
  const before = await page.evaluate<number>(`(() => {
    const audit = window.__replayAudit
    return audit ? audit.countFeed() : performance.getEntriesByType("resource").filter((entry) => entry.name.includes("/api/v1/focus/${FOCUS_ID}/events?limit=1")).length
  })()`)
  await installAudit(page)
  await resetAudit(page)
  await page.waitFor(`(() => {
    const count = performance.getEntriesByType("resource").filter((entry) => entry.name.includes("/api/v1/focus/${FOCUS_ID}/events?limit=1")).length
    return count > ${before}
  })()`, 15_000)
  await sleep(250)
  const quiet = await readAudit(page)
  assert.ok(quiet.feedRequests >= 1, `${label} a same-data detail poll happened`)
  assert.deepEqual(quiet.animations, [], `${label} unchanged poll does not replay stage animations`)
  assert.equal(quiet.mutations, 0, `${label} unchanged poll has zero DOM mutations`)
  assert.equal(quiet.sameStage, true, `${label} unchanged poll keeps the exact stage node`)
  assert.equal(quiet.enter, null, `${label} enter animation flag was cleared after one shot`)
  assert.equal(quiet.stageText, STAGES[0], `${label} current stage stays put`)
  assert.equal(quiet.docOverflow, 0, `${label} document does not overflow`)
  assert.equal(quiet.bodyOverflow, 0, `${label} body does not overflow`)
}

async function verifyRealAdvance(page: PageContext, db: any, running: RunningServer, label: string, now: string): Promise<void> {
  await resetAudit(page)
  updateActorFocusStage(db, FOCUS_ID, { stageCurrent: STAGES[1], now })
  running.ctx.eventBus?.publish("focus.update", { id: FOCUS_ID })
  await page.waitFor(`document.querySelector('#focus-detail .focus-stage-name')?.textContent === ${JSON.stringify(STAGES[1])} && document.querySelector('#focus-detail .focus-stage')?.dataset.enter === "1"`, 8_000)
  await sleep(140)
  const advanced = await readAudit(page)
  assert.equal(advanced.sameStage, false, `${label} real stage advance draws a fresh stage bar`)
  assert.equal(advanced.stageText, STAGES[1], `${label} stage name updates promptly`)
  assert.equal(advanced.pct, "20%", `${label} stage percent advances with the stage`)
  assert.equal(advanced.peek, true, `${label} new current segment peeks`)
  assert.equal(advanced.roll, true, `${label} stage status rolls on a real advance`)
  assert.ok(advanced.animations.includes("focus-seg-fill-in"), `${label} new bar plays the fill animation once`)
  assert.equal(advanced.mutations > 0, true, `${label} real change updates the DOM`)
  await sleep(1200)
  await resetAudit(page)
  running.ctx.eventBus?.publish("focus.update", { id: FOCUS_ID })
  await page.waitFor(`(() => {
    const audit = window.__replayAudit
    return audit.countFeed() - audit.feedBase > 0
  })()`, 5_000)
  await sleep(250)
  const quiet = await readAudit(page)
  assert.deepEqual(quiet.animations, [], `${label} same data after advance does not replay`)
  assert.equal(quiet.mutations, 0, `${label} same data after advance has zero mutations`)
  assert.equal(quiet.sameStage, true, `${label} same data after advance keeps the new bar`)
  assert.equal(quiet.enter, null, `${label} new bar flag clears after the one-shot animation`)
}

async function verifyReducedMotion(page: PageContext, devtools: Devtools, db: any, running: RunningServer, label: string, now: string): Promise<void> {
  await devtools.send("Emulation.setEmulatedMedia", {
    media: "",
    features: [
      { name: "prefers-reduced-motion", value: "reduce" },
      { name: "prefers-color-scheme", value: "dark" },
      { name: "hover", value: "hover" },
      { name: "pointer", value: "fine" },
    ],
  }, page.sessionId)
  await sleep(80)
  const css = await page.evaluate<{ animationName: string; transitionDuration: string }>(`(() => {
    const fill = document.querySelector("#focus-detail .focus-seg-fill")
    const style = getComputedStyle(fill)
    return { animationName: style.animationName, transitionDuration: style.transitionDuration }
  })()`)
  assert.equal(css.animationName, "none", `${label} reduced motion disables stage animations`)
  assert.equal(css.transitionDuration, "0s", `${label} reduced motion disables stage transitions`)
  await resetAudit(page)
  updateActorFocusStage(db, FOCUS_ID, { stageCurrent: STAGES[2], now })
  running.ctx.eventBus?.publish("focus.update", { id: FOCUS_ID })
  await page.waitFor(`document.querySelector('#focus-detail .focus-stage-name')?.textContent === ${JSON.stringify(STAGES[2])}`, 8_000)
  await sleep(200)
  const audit = await readAudit(page)
  assert.deepEqual(audit.animations, [], `${label} reduced motion stage change fires no animation events`)
}

test("focus detail stage stays quiet on polling and animates once on real advance", { timeout: 180_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-stage-replay-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-stage-replay-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-stage-replay-chrome-"))
  let running: RunningServer | null = null
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  try {
    running = await startServer({
      root,
      agent: "focus-stage-replay-e2e",
      workspace,
      port: 0,
      host: "127.0.0.1",
      dream: false,
      scheduler: { enabled: false },
    })
    const db = running.ctx.memory.handle()
    assert.ok(db)
    createActorFocus(db, {
      id: FOCUS_ID,
      title: TITLE,
      goal: GOAL,
      cwd: workspace,
      sessionDir: path.join(root, "focus", FOCUS_ID),
      stages: STAGES,
      stageCurrent: STAGES[0],
      now: "2026-12-23T06:00:00.000Z",
    })
    updateActorFocusStatus(db, FOCUS_ID, "running")
    const devtools = await connect(await waitForSocket(port))
    const url = `http://127.0.0.1:${running.port}/`
    const combos = [[MOBILE, "light"], [DESKTOP, "dark"]] as const
    for (let index = 0; index < combos.length; index += 1) {
      const [viewport, theme] = combos[index]
      const base = `2026-12-23T06:${String(index * 30).padStart(2, "0")}:00.000Z`
      const advancedAt = `2026-12-23T06:${String(index * 30 + 10).padStart(2, "0")}:00.000Z`
      const reducedAt = `2026-12-23T06:${String(index * 30 + 20).padStart(2, "0")}:00.000Z`
      updateActorFocusStage(db, FOCUS_ID, { stageCurrent: STAGES[0], now: base })
      const from = devtools.events.length
      const label = `${viewport.width}px ${theme}`
      const page = await openReplayPage(devtools, url, viewport, theme)
      try {
        assert.equal(await page.evaluate<number>(`devicePixelRatio`), viewport.mobile ? 3 : 1, `${label} DPR matches`)
        assert.equal(await page.evaluate<number>(`navigator.maxTouchPoints`), viewport.mobile ? 5 : 0, `${label} touch matches`)
        await verifyQuietPolling(page, label)
        await verifyRealAdvance(page, db, running, label, advancedAt)
        if (viewport.mobile) await verifyReducedMotion(page, devtools, db, running, label, reducedAt)
        assert.deepEqual(consoleErrors(devtools.events, from), [], `${label} console stays clean`)
      } finally {
        await page.close()
      }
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
