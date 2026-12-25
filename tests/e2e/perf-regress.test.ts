import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { deflateSync } from "node:zlib"
import { after, before, test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { openSession } from "../../src/engine/durable.ts"
import { makeAssistantMessage, makeFocusNotice, makeUserMessage } from "../../src/engine/log.ts"
import { createActorFocus } from "../../src/memory/focus-actor-ledger.ts"
import { transitionFocus, upsertFocus } from "../../src/memory/focus.ts"
import { markFocusDelivered } from "../../src/memory/focus-delivery.ts"
import {
  closeChrome,
  connect,
  consoleErrors,
  freePort,
  noOverflow,
  openPage,
  sleep,
  spawnChrome,
  waitForSocket,
  type Devtools,
  type PageContext,
  type Viewport,
} from "../support/cdp-page.ts"
import { rmTree } from "../support/scratch.ts"

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const MOBILE: Viewport = { width: 390, height: 844, mobile: true, dpr: 3 }
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false }
const NOW = "2026-12-25T18:00:00.000Z"
const NOW_DATE = new Date(NOW)
const MEDIA_NAME = "20261225T120000Z-abcdef.png"

interface Fixture {
  running: RunningServer
  devtools: Devtools
  url: string
  shots: string
  root: string
  workspace: string
  profile: string
  close: () => Promise<void>
}

let fixture: Fixture

function crc32(data: Buffer): number {
  let crc = 0xffffffff
  for (let index = 0; index < data.length; index += 1) {
    crc ^= data[index]
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, "ascii")
  const tail = Buffer.alloc(4)
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0)
  return Buffer.concat([head, data, tail])
}

function solidPng(width: number, height: number): Buffer {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6
  const stride = 1 + width * 4
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y += 1) {
    const row = y * stride
    raw[row] = 0
    for (let x = 0; x < width; x += 1) {
      raw[row + 1 + x * 4] = 42
      raw[row + 2 + x * 4] = 74
      raw[row + 3 + x * 4] = 106
      raw[row + 4 + x * 4] = 255
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ])
}

function seedFocuses(running: RunningServer, workspace: string): void {
  const db = running.ctx.memory.handle()
  assert.ok(db)
  const legacy = (id: string, title: string) => upsertFocus(db, { id, title, text: `${title} 正文`, state: "open", accept: "验收", now: NOW_DATE })
  const move = (id: string, state: string, extra: Record<string, unknown> = {}) =>
    transitionFocus(db, { id, state, system: true, systemKind: "internal-migration", systemReason: "perf regression seed", now: NOW_DATE, ...extra } as Parameters<typeof transitionFocus>[1])
  legacy("foc-a-open", "待做卡片")
  legacy("foc-a-doing", "运行中卡片")
  move("foc-a-doing", "doing")
  legacy("foc-a-review", "待复核卡片")
  move("foc-a-review", "review")
  legacy("foc-a-unread", "未读交付卡片")
  move("foc-a-unread", "done", { evidence: ["做完"] })
  markFocusDelivered(db, { focusId: "foc-a-unread", deliveredAt: NOW })
  legacy("foc-a-done", "已完成卡片")
  move("foc-a-done", "done", { evidence: ["做完"] })
  createActorFocus(db, {
    id: "foc-a-queued",
    title: "排队中卡片",
    goal: "排队卡片正文",
    cwd: workspace,
    sessionDir: path.join(workspace, "focus-queued"),
    actorState: "queued",
    now: NOW,
  })
}

function seedConversation(running: RunningServer, mediaPath: string): void {
  const session = openSession("main", { home: running.ctx.agentHome })
  for (let index = 1; index <= 24; index += 1) {
    session.append(makeUserMessage(`历史问题 ${index}`, undefined, "history"))
    session.append(makeAssistantMessage({ text: `历史回答 ${index}：${"时间线锚点内容 ".repeat(8)}` }))
  }
  session.append(makeFocusNotice({ focusId: "foc-a-done", kind: "done", title: "历史交付", summary: "保持消息位置稳定" }))
  session.append(makeUserMessage(`看这张图 [image:${mediaPath}] 手机截图`, undefined, "history"))
  session.append(makeAssistantMessage({ text: "这张图已经收到，下面是一段用于验证刷新稳定性的回答。" }))
}

async function buildFixture(): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-perf-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-perf-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-perf-chrome-"))
  const shots = mkdtempSync(path.join(tmpdir(), "ctrl-perf-shots-"))
  const builtRoot = path.join(root, "built")
  mkdirSync(builtRoot, { recursive: true })
  execFileSync(process.execPath, ["scripts/build-web.mjs"], {
    cwd: REPO,
    env: { ...process.env, CTRL_BUILD_OUTDIR: builtRoot },
    stdio: "pipe",
  })
  const running = await startServer({
    root,
    workspace,
    agent: "perf-regress",
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    publicDir: path.join(builtRoot, "web", "public"),
    requireAuth: false,
  })
  let chrome: ReturnType<typeof spawnChrome> | null = null
  let devtools: Devtools | null = null
  try {
    const mediaDir = path.join(running.ctx.agentHome, "media")
    mkdirSync(mediaDir, { recursive: true })
    const mediaPath = path.join(mediaDir, MEDIA_NAME)
    writeFileSync(mediaPath, solidPng(360, 1200))
    seedFocuses(running, workspace)
    seedConversation(running, mediaPath)
    const port = await freePort()
    chrome = spawnChrome(profile, port)
    devtools = await connect(await waitForSocket(port))
    const url = running.url
    const closedChrome = chrome
    const closedDevtools = devtools
    fixture = {
      running,
      devtools,
      url,
      shots,
      root,
      workspace,
      profile,
      close: async () => {
        closedDevtools.close()
        await closeChrome(closedChrome)
        await running.close()
        await rmTree(root)
        await rmTree(workspace)
        await rmTree(profile)
        fixture = null as unknown as Fixture
      },
    }
  } catch (error) {
    if (devtools) devtools.close()
    if (chrome) await closeChrome(chrome)
    await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
    throw error
  }
}

before(async () => {
  await buildFixture()
})

after(async () => {
  if (fixture) await fixture.close()
})

async function tapPoint(page: PageContext, x: number, y: number): Promise<void> {
  await page.devtools.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] }, page.sessionId)
  await sleep(30)
  await page.devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, page.sessionId)
  await sleep(140)
}

async function tapSelector(page: PageContext, selector: string): Promise<void> {
  const point = await page.evaluate<{ found: boolean; x: number; y: number }>(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) return { found: false, x: 0, y: 0 }
    node.scrollIntoView({ block: "center", inline: "nearest" })
    const rect = node.getBoundingClientRect()
    return { found: true, x: rect.left + rect.width / 2, y: rect.top + Math.min(rect.height / 2, 22) }
  })()`)
  assert.ok(point.found, `missing tap target ${selector}`)
  await tapPoint(page, point.x, point.y)
}

interface SheetFacts {
  hash: string
  view: string
  panelOpen: boolean
  asideTop: number
  asideBottom: number
  asideLeft: number
  asideRight: number
  visibleBlocks: number
  workParent: string
  workTop: number
  workBottom: number
  workInsideSheet: boolean
  panelHidden: boolean
  panelTop: number
  panelHeight: number
  panelInsideWork: boolean
  panelInSideBlock: boolean
  focusPanelHidden: boolean
  focusPanelChildren: number
  focusListChildren: number
  sideBlockCount: number
  overflow: number
}

function readSheetFacts(page: PageContext, panelId: string): Promise<SheetFacts> {
  return page.evaluate<SheetFacts>(`(() => {
    const aside = document.getElementById("aside")
    const work = document.getElementById("work")
    const panel = document.getElementById(${JSON.stringify(panelId)})
    const focusPanel = document.getElementById("focus-panel")
    const focusList = document.getElementById("focus-list")
    const asideRect = aside.getBoundingClientRect()
    const workRect = work.getBoundingClientRect()
    const panelRect = panel.getBoundingClientRect()
    const blocks = Array.from(document.querySelectorAll(".aside-scroll > .side-block"))
    const visibleBlocks = blocks.filter((node) => {
      const style = getComputedStyle(node)
      const rect = node.getBoundingClientRect()
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0
    }).length
    return {
      hash: location.hash,
      view: aside.dataset.view || "",
      panelOpen: document.body.classList.contains("panel-open"),
      asideTop: Math.round(asideRect.top * 100) / 100,
      asideBottom: Math.round(asideRect.bottom * 100) / 100,
      asideLeft: Math.round(asideRect.left * 100) / 100,
      asideRight: Math.round(asideRect.right * 100) / 100,
      visibleBlocks,
      workParent: work.parentElement ? work.parentElement.id || String(work.parentElement.className || "") : "",
      workTop: Math.round(workRect.top * 100) / 100,
      workBottom: Math.round(workRect.bottom * 100) / 100,
      workInsideSheet: aside.contains(work),
      panelHidden: panel.hidden,
      panelTop: Math.round(panelRect.top * 100) / 100,
      panelHeight: Math.round(panelRect.height * 100) / 100,
      panelInsideWork: work.contains(panel),
      panelInSideBlock: panel.closest(".side-block") !== null,
      focusPanelHidden: focusPanel.hidden,
      focusPanelChildren: focusPanel.children.length,
      focusListChildren: focusList.children.length,
      sideBlockCount: blocks.length,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  })()`)
}

async function openRailFocus(page: PageContext, label: string): Promise<void> {
  await page.waitFor(`document.querySelector("#panel-toggle") && !document.getElementById("timeline").classList.contains("is-booting")`, 20_000)
  const toggle = await page.evaluate<{ x: number; y: number }>(`(() => {
    const rect = document.getElementById("panel-toggle").getBoundingClientRect()
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
  })()`)
  await tapPoint(page, toggle.x, toggle.y)
  await page.waitFor(`document.body.classList.contains("panel-open") && document.getElementById("aside").getAttribute("role") === "dialog"`, 8_000)
  await sleep(180)
  await tapSelector(page, "#focus-entry")
  await page.waitFor(`location.hash === "#/focus" && document.getElementById("aside").dataset.view === "work" && document.querySelectorAll("#focus-panel .focus-item").length >= 3`, 12_000)
  await sleep(300)
  const facts = await readSheetFacts(page, "focus-panel")
  assert.equal(facts.view, "work", `${label} aside switches to work view`)
  assert.equal(facts.panelOpen, true, `${label} sheet stays open around focus`)
  assert.equal(facts.visibleBlocks, 0, `${label} rail side blocks are hidden under the task page`)
  assert.equal(facts.workParent, "aside-scroll", `${label} work column parks inside the sheet scroll`)
  assert.equal(facts.panelInsideWork, true, `${label} focus list belongs to the work column`)
  assert.equal(facts.panelHidden, false, `${label} focus list is shown`)
  assert.ok(facts.panelTop >= facts.asideTop - 2 && facts.panelTop < facts.asideTop + 160, `${label} focus list starts at the top of the sheet, got ${facts.panelTop} vs ${facts.asideTop}`)
  assert.ok(facts.panelHeight > 220, `${label} focus list has real height ${facts.panelHeight}`)
  assert.equal(facts.overflow, 0, `${label} no horizontal overflow`)
  await page.screenshot(path.join(fixture.shots, `${label}-list.png`))
}

async function openAndReturn(page: PageContext, label: string, cardSelector: string, trigger: string, hash: string, panelId: string): Promise<void> {
  const before = await readSheetFacts(page, "focus-panel")
  await tapSelector(page, trigger)
  await page.waitFor(`location.hash === ${JSON.stringify(hash)} && !document.getElementById(${JSON.stringify(panelId)}).hidden`, 10_000)
  await sleep(260)
  const facts = await readSheetFacts(page, panelId)
  assert.equal(facts.hash, hash, `${label} address names the focus target`)
  assert.equal(facts.view, "work", `${label} stays in work view`)
  assert.equal(facts.panelOpen, true, `${label} sheet remains the full page host`)
  assert.equal(facts.visibleBlocks, 0, `${label} rail menu is not shown under the detail`)
  assert.equal(facts.workParent, "aside-scroll", `${label} work column stays inside the sheet scroll`)
  assert.equal(facts.panelHidden, false, `${label} detail view is visible`)
  assert.equal(facts.panelInsideWork, true, `${label} detail mounts in the work page, not the menu list`)
  assert.equal(facts.panelInSideBlock, false, `${label} detail is not inside a rail side block`)
  assert.equal(facts.focusPanelHidden, true, `${label} focus list is hidden while detail shows`)
  assert.equal(facts.focusListChildren, before.focusListChildren, `${label} focus list DOM length is unchanged`)
  assert.equal(facts.sideBlockCount, before.sideBlockCount, `${label} rail DOM length is unchanged`)
  assert.ok(facts.panelHeight > 220, `${label} detail has real height ${facts.panelHeight}`)
  assert.ok(facts.panelTop >= facts.asideTop - 2 && facts.panelTop < facts.asideTop + 160, `${label} detail starts inside the sheet top, got ${facts.panelTop} vs ${facts.asideTop}`)
  assert.ok(facts.panelTop < facts.asideBottom - 120, `${label} detail visible content starts well inside the sheet`)
  assert.equal(facts.overflow, 0, `${label} no horizontal overflow on detail`)
  await page.screenshot(path.join(fixture.shots, `${label}.png`))
  await page.evaluate(`history.back(); true`)
  await page.waitFor(`location.hash === "#/focus" && document.getElementById("focus-panel").hidden === false && document.getElementById(${JSON.stringify(panelId)}).hidden === true`, 10_000)
  await sleep(160)
  const back = await readSheetFacts(page, "focus-panel")
  assert.equal(back.visibleBlocks, 0, `${label} back keeps rail menu hidden`)
  assert.equal(back.focusListChildren, before.focusListChildren, `${label} back keeps focus list nodes`)
  assert.equal(back.panelHidden, false, `${label} back shows focus list again`)
  assert.equal(back.panelOpen, true, `${label} back keeps the sheet open`)
}

async function verifyMobileFocusClicks(devtools: Devtools, url: string, theme: "light" | "dark"): Promise<void> {
  const from = devtools.events.length
  const label = `a-${theme}`
  const page = await openPage(devtools, `${url}`, MOBILE, theme)
  try {
    await openRailFocus(page, label)
    const firstCard = await page.evaluate<{ inside: boolean }>(`(() => {
      const row = document.querySelector('#focus-panel .focus-item[data-id="foc-a-open"]')
      const title = row.querySelector(".focus-title")
      title.scrollIntoView({ block: "center", inline: "nearest" })
      const rect = title.getBoundingClientRect()
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
      return { inside: row.contains(hit) || hit === title }
    })()`)
    assert.equal(firstCard.inside, true, `${label} card center is hittable inside the sheet`)
    await openAndReturn(page, `${label}-body`, '#focus-panel .focus-item[data-id="foc-a-open"]', '#focus-panel .focus-item[data-id="foc-a-open"] .focus-title', "#/focus/foc-a-open", "focus-detail")
    await openAndReturn(page, `${label}-agent`, '#focus-panel .focus-item[data-id="foc-a-queued"]', '#focus-panel .focus-item[data-id="foc-a-queued"] .focus-agent-link', "#/focus/foc-a-queued/agent", "focus-agent")
    await openAndReturn(page, `${label}-detail`, '#focus-panel .focus-item[data-id="foc-a-doing"]', '#focus-panel .focus-item[data-id="foc-a-doing"] .focus-detail-open', "#/focus/foc-a-doing", "focus-detail")
    await openAndReturn(page, `${label}-unread`, '.focus-unread-row[data-id="foc-a-unread"]', '.focus-unread-row[data-id="foc-a-unread"] .focus-title', "#/focus/foc-a-unread", "focus-detail")
    await tapSelector(page, "#focus-done-toggle")
    await page.waitFor(`!document.querySelector('#focus-done-list').hidden && document.querySelector('.focus-done-row[data-id="foc-a-done"]')`, 8_000)
    await openAndReturn(page, `${label}-done`, '.focus-done-row[data-id="foc-a-done"]', '.focus-done-row[data-id="foc-a-done"] .focus-detail-open', "#/focus/foc-a-done", "focus-detail")
    const liveId = `foc-a-live-${theme}`
    const fresh = createActorFocus(fixture.running.ctx.memory.handle()!, {
      id: liveId,
      title: "实时新卡片",
      goal: "实时刷新后仍能点开",
      cwd: fixture.workspace,
      sessionDir: path.join(fixture.workspace, `focus-live-${theme}`),
      actorState: "queued",
      now: NOW,
    })
    assert.ok(fresh.id)
    await page.evaluate(`(async () => {
      const src = document.querySelector('script[type="module"][src*="app.js"]')?.getAttribute("src") || "/app.js"
      const query = src.includes("?") ? src.slice(src.indexOf("?")) : ""
      const mod = await import("/focus.js" + query)
      await mod.refreshFocus()
      return true
    })()`)
    await page.waitFor(`document.querySelector('#focus-panel .focus-item[data-id="${liveId}"]')`, 8_000)
    await openAndReturn(page, `${label}-live`, `#focus-panel .focus-item[data-id="${liveId}"]`, `#focus-panel .focus-item[data-id="${liveId}"] .focus-title`, `#/focus/${liveId}`, "focus-detail")
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${label} console has no errors`)
  } finally {
    await page.close()
  }
}

async function verifyDesktopFocusClick(devtools: Devtools, url: string): Promise<void> {
  const from = devtools.events.length
  const page = await openPage(devtools, `${url}`, DESKTOP, "dark")
  try {
    await page.waitFor(`document.querySelector('#focus-panel .focus-item[data-id="foc-a-open"]')`, 20_000)
    await page.evaluate(`document.querySelector('#focus-panel .focus-item[data-id="foc-a-open"] .focus-title').click(); true`)
    await page.waitFor(`location.hash === "#/focus/foc-a-open" && !document.getElementById("focus-detail").hidden`, 10_000)
    await sleep(200)
    const facts = await page.evaluate<{ panelOpen: boolean; detailParent: string; detailTop: number; detailHeight: number; listHidden: boolean }>(`(() => {
      const detail = document.getElementById("focus-detail")
      const rect = detail.getBoundingClientRect()
      return {
        panelOpen: document.body.classList.contains("panel-open"),
        detailParent: detail.closest(".work-page")?.id || "",
        detailTop: Math.round(rect.top * 100) / 100,
        detailHeight: Math.round(rect.height * 100) / 100,
        listHidden: document.getElementById("focus-panel").hidden,
      }
    })()`)
    assert.equal(facts.panelOpen, false, "desktop detail does not open the phone sheet")
    assert.equal(facts.detailParent, "work-focus", "desktop detail mounts inside the focus work page")
    assert.equal(facts.listHidden, true, "desktop list hides behind detail")
    assert.ok(facts.detailHeight > 200, `desktop detail has real height ${facts.detailHeight}`)
    assert.deepEqual(consoleErrors(devtools.events, from), [], "desktop console has no errors")
  } finally {
    await page.close()
  }
}

test("built phone sheet opens focus cards, detail and agent without appending below the rail menu", { timeout: 180_000 }, async () => {
  assert.ok(fixture, "fixture built")
  for (const theme of ["light", "dark"] as const) await verifyMobileFocusClicks(fixture.devtools, fixture.url, theme)
  await verifyDesktopFocusClick(fixture.devtools, fixture.url)
})

const INSTRUMENT = (theme: string) => `(() => {
  try { localStorage.setItem("ctrl-theme", ${JSON.stringify(theme)}) } catch {}
  const perf = { frames: [], shifts: [] }
  window.__perf = perf
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.hadRecentInput) continue
        const sources = (entry.sources || []).map((source) => {
          const node = source.node
          const name = node ? node.tagName + (node.className ? "." + String(node.className).trim().split(/\\s+/).join(".") : "") : ""
          return { node: name, prevTop: source.previousRect ? Math.round(source.previousRect.top * 100) / 100 : null, curTop: source.currentRect ? Math.round(source.currentRect.top * 100) / 100 : null }
        })
        perf.shifts.push({ t: Math.round(entry.startTime), v: entry.value, sources })
      }
    }).observe({ type: "layout-shift", buffered: true })
  } catch {}
  const snap = (t) => {
    const timeline = document.getElementById("timeline")
    const rows = document.getElementById("rows")
    const anchor = document.querySelector(".user-image")
    const imageRow = anchor ? anchor.closest(".row") : null
    const img = anchor ? anchor.querySelector("img") : null
    const sep = document.querySelector(".timeline .sep")
    const prose = document.querySelector(".row-agent .prose")
    const notice = document.querySelector(".row-notice")
    const bar = document.querySelector(".bar")
    const barRect = bar ? bar.getBoundingClientRect() : null
    const visible = Boolean(timeline && !timeline.classList.contains("is-booting"))
    const rowRect = imageRow ? imageRow.getBoundingClientRect() : null
    const anchorRect = anchor ? anchor.getBoundingClientRect() : null
    const deferred = performance.getEntriesByType("resource").some((entry) => /deferred\\.css/.test(entry.name) && entry.responseEnd > 0)
    const frame = {
      t: Math.round(t),
      visible,
      deferred,
      count: rows ? rows.children.length : 0,
      scrollTop: timeline ? Math.round(timeline.scrollTop * 100) / 100 : 0,
      scrollHeight: timeline ? timeline.scrollHeight : 0,
      rowTop: rowRect ? Math.round(rowRect.top * 100) / 100 : null,
      rowH: rowRect ? Math.round(rowRect.height * 100) / 100 : null,
      anchorH: anchorRect ? Math.round(anchorRect.height * 100) / 100 : null,
      imgLoaded: Boolean(img && img.complete && img.naturalWidth > 0),
      sepDisplay: sep ? getComputedStyle(sep).display : null,
      proseLh: prose ? getComputedStyle(prose).lineHeight : null,
      noticeAnim: notice ? getComputedStyle(notice).animationName : null,
      barHeight: barRect ? Math.round(barRect.height * 100) / 100 : null,
    }
    perf.frames.push(frame)
    requestAnimationFrame(snap)
  }
  requestAnimationFrame(snap)
  return true
})()`

interface FrameFacts {
  t: number
  visible: boolean
  deferred: boolean
  count: number
  scrollTop: number
  scrollHeight: number
  rowTop: number | null
  rowH: number | null
  anchorH: number | null
  imgLoaded: boolean
  sepDisplay: string | null
  proseLh: string | null
  noticeAnim: string | null
  barHeight: number | null
}

interface PerfFacts {
  frames: FrameFacts[]
  shifts: Array<{ t: number; v: number; sources: Array<{ node: string; prevTop: number | null; curTop: number | null }> }>
}

function assertStableRefresh(label: string, perf: PerfFacts): void {
  const visible = perf.frames.filter((frame) => frame.visible && frame.count > 0)
  assert.ok(visible.length >= 6, `${label} captured visible frames`)
  const final = visible[visible.length - 1]
  assert.equal(final.imgLoaded, true, `${label} delayed image finished loading`)
  assert.equal(final.noticeAnim, "none", `${label} history focus notice never replays the rise animation`)
  const anchors = visible.map((frame) => frame.anchorH ?? 0)
  const rowHeights = visible.map((frame) => frame.rowH ?? 0)
  const scrollTops = visible.map((frame) => frame.scrollTop)
  const rowTops = visible.map((frame) => frame.rowTop ?? 0)
  const barHeights = visible.map((frame) => frame.barHeight ?? 0)
  const noticeAnims = new Set(visible.map((frame) => frame.noticeAnim))
  const proseLh = new Set(visible.map((frame) => frame.proseLh))
  const spread = (values: number[]): number => Math.max(...values) - Math.min(...values)
  assert.ok(spread(barHeights) <= 1, `${label} header bar keeps one height ${Math.min(...barHeights)}..${Math.max(...barHeights)}`)
  assert.deepEqual([...noticeAnims], ["none"], `${label} history notice never animates between frames: ${[...noticeAnims].join(",")}`)
  assert.ok(spread(anchors) <= 2, `${label} image box keeps one height ${Math.min(...anchors)}..${Math.max(...anchors)}`)
  assert.ok(spread(rowHeights) <= 2, `${label} message row keeps one height ${Math.min(...rowHeights)}..${Math.max(...rowHeights)}`)
  assert.ok(spread(scrollTops) <= 2, `${label} scroll position stays still ${Math.min(...scrollTops)}..${Math.max(...scrollTops)}`)
  assert.ok(spread(rowTops) <= 2, `${label} message stays at one viewport position ${Math.min(...rowTops)}..${Math.max(...rowTops)}`)
  assert.equal(proseLh.size, 1, `${label} prose line-height is stable from reveal to deferred css: ${[...proseLh].join(",")}`)
  const rowwise = perf.shifts.filter((shift) => shift.v >= 0.01 && shift.sources.some((source) => source.node.includes(".row")))
  assert.deepEqual(rowwise, [], `${label} no row layout-shift above 0.01: ${JSON.stringify(rowwise)}`)
  const cls = perf.shifts.reduce((sum, shift) => sum + shift.v, 0)
  assert.ok(cls < 0.02, `${label} accumulated layout shift stays tiny, got ${cls}`)
}

async function verifyRefreshStability(devtools: Devtools, url: string, theme: "light" | "dark"): Promise<void> {
  const from = devtools.events.length
  const label = `b-${theme}`
  const page = await openPage(devtools, `${url}`, MOBILE, theme)
  const held: Array<{ requestId: string; sessionId: string }> = []
  let pausedDeferred = 0
  const onPaused = (params: Record<string, unknown>, eventSession?: string): void => {
    const requestId = String(params.requestId ?? "")
    const request = params.request as { url?: string } | undefined
    const target = String(request?.url ?? "")
    const session = eventSession ?? page.sessionId
    if (/deferred\.css/.test(target)) {
      pausedDeferred += 1
      held.push({ requestId, sessionId: session })
      return
    }
    setTimeout(() => {
      void devtools.send("Fetch.continueRequest", { requestId }, session).catch(() => {})
    }, 650)
  }
  devtools.on("Fetch.requestPaused", onPaused)
  try {
    await devtools.send("Network.setCacheDisabled", { cacheDisabled: true }, page.sessionId)
    await devtools.send("Emulation.setCPUThrottlingRate", { rate: 4 }, page.sessionId)
    await devtools.send("Page.addScriptToEvaluateOnNewDocument", { source: INSTRUMENT(theme) }, page.sessionId)
    await devtools.send(
      "Fetch.enable",
      { patterns: [{ urlPattern: "*/deferred.css*", requestStage: "Request" }, { urlPattern: "*/media/*", requestStage: "Request" }] },
      page.sessionId,
    )
    await devtools.send("Page.reload", {}, page.sessionId)
    await page.waitFor(`window.__perf && window.__perf.frames.some((frame) => frame.visible)`, 25_000)
    const pre = await page.evaluate<PerfFacts>(`(() => {
      const perf = window.__perf
      return { frames: perf.frames.filter((frame) => frame.visible).slice(0, 1), shifts: perf.shifts.slice() }
    })()`)
    assert.ok(pausedDeferred >= 1, `${label} deferred css request was held during first paint`)
    assert.ok(pre.frames.length === 1, `${label} timeline became visible`)
    const first = pre.frames[0]
    assert.equal(first.deferred, false, `${label} timeline reveals before deferred css finishes`)
    assert.equal(first.sepDisplay, "flex", `${label} critical css already lays out day separators`)
    assert.ok(first.anchorH !== null && first.anchorH > 100, `${label} image placeholder reserves its height before load, got ${first.anchorH}`)
    await sleep(120)
    for (const entry of held.splice(0)) await devtools.send("Fetch.continueRequest", { requestId: entry.requestId }, entry.sessionId).catch(() => {})
    await page.waitFor(`document.querySelector(".user-image img")?.complete && document.querySelector(".user-image img")?.naturalWidth > 0`, 20_000)
    await sleep(700)
    const perf = await page.evaluate<PerfFacts>(`(() => { const perf = window.__perf; return { frames: perf.frames, shifts: perf.shifts } })()`)
    assertStableRefresh(label, perf)
    assert.equal(await noOverflow(page), true, `${label} no horizontal overflow`)
    await page.screenshot(path.join(fixture.shots, `${label}.png`))
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${label} console has no errors`)
  } finally {
    for (const entry of held.splice(0)) await devtools.send("Fetch.continueRequest", { requestId: entry.requestId }, entry.sessionId).catch(() => {})
    await devtools.send("Fetch.disable", {}, page.sessionId).catch(() => {})
    await devtools.send("Emulation.setCPUThrottlingRate", { rate: 1 }, page.sessionId).catch(() => {})
    await page.close()
  }
}

test("phone refresh keeps messages still while media and deferred css arrive late", { timeout: 180_000 }, async () => {
  assert.ok(fixture, "fixture built")
  for (const theme of ["light", "dark"] as const) await verifyRefreshStability(fixture.devtools, fixture.url, theme)
})
