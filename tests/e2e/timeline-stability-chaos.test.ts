import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { openSession, makeUserMessage, makeAssistantMessage } from "../../src/engine/log.ts"
import { createActorFocus, updateActorFocusStage, updateActorFocusStatus } from "../../src/memory/focus-actor-ledger.ts"
import { startFakeLlm, type FakeLlm } from "../support/fake-gateway.ts"
import { seedFakePiAuth } from "../support/fake-pi-auth.ts"
import { rmTree } from "../support/scratch.ts"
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

interface Config {
  label: string
  viewport: Viewport
  scheme: "light" | "dark"
  dpr: number
}

const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false }
const MOBILE: Viewport = { width: 390, height: 844, mobile: true }
const CONFIGS: Config[] = [
  { label: "1280-light", viewport: DESKTOP, scheme: "light", dpr: 1 },
  { label: "1280-dark", viewport: DESKTOP, scheme: "dark", dpr: 1 },
  { label: "390-light", viewport: MOBILE, scheme: "light", dpr: 3 },
  { label: "390-dark", viewport: MOBILE, scheme: "dark", dpr: 3 },
]

interface Fixture {
  running: RunningServer
  llm: FakeLlm
  devtools: Devtools
  root: string
  workspace: string
  profile: string
  close: () => Promise<void>
}

const STABILITY_PROBE = `(() => {
  const p = window.__stab = { active: false, frames: [], anchor: null, anchorTop0: 0, shifts: [] }
  try {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (!entry.hadRecentInput) p.shifts.push({ value: entry.value, sources: (entry.sources || []).map((source) => ({ cls: source.node && source.node.className ? String(source.node.className) : "", prev: source.previousRect ? { x: source.previousRect.x, y: source.previousRect.y, w: source.previousRect.width, h: source.previousRect.height } : null, next: source.currentRect ? { x: source.currentRect.x, y: source.currentRect.y, w: source.currentRect.width, h: source.currentRect.height } : null })) })
      }
    })
    observer.observe({ type: "layout-shift", buffered: true })
    p.observer = observer
  } catch {}
  p.shiftTotal = () => p.shifts.reduce((sum, entry) => sum + Number(entry.value || 0), 0)
  p.resetShifts = () => { p.shifts = [] }
  p.setAnchor = (node) => { window.__stabAnchor = node || null; return Boolean(node) }
  p.begin = () => {
    const timeline = document.getElementById("timeline")
    p.active = true
    p.frames = []
    p.t0 = performance.now()
    p.anchor = window.__stabAnchor && window.__stabAnchor.isConnected ? window.__stabAnchor : null
    p.anchorTop0 = p.anchor ? p.anchor.getBoundingClientRect().top : 0
    const tick = () => {
      if (!p.active) return
      setTimeout(() => {
        if (!p.active) return
        sample()
      }, 0)
    }
    const sample = () => {
      if (!p.active) return
      const box = timeline.getBoundingClientRect()
      const rows = document.getElementById("rows")
      const nodes = Array.from(document.querySelectorAll("#rows .row"))
      const last = nodes.length ? nodes[nodes.length - 1] : null
      const lastRect = last ? last.getBoundingClientRect() : null
      const anchorRect = p.anchor && p.anchor.isConnected ? p.anchor.getBoundingClientRect() : null
      p.frames.push({
        at: Math.round(performance.now() - p.t0),
        anchor: anchorRect ? Math.round((anchorRect.top - p.anchorTop0) * 100) / 100 : null,
        gap: Math.round((timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop) * 100) / 100,
        tTop: Math.round(box.top * 100) / 100,
        tH: Math.round(timeline.clientHeight * 100) / 100,
        tBottom: Math.round(box.bottom * 100) / 100,
        rows: document.querySelectorAll("#rows .row[data-seq]").length,
        thinking: document.querySelectorAll(".row-thinking").length,
        partial: document.querySelectorAll(".row-partial, .row-partial-frozen").length,
        stream: document.querySelectorAll(".row-tool-stream").length,
        rowsLeft: Math.round(rows.getBoundingClientRect().left * 100) / 100,
        rowsWidth: Math.round(rows.getBoundingClientRect().width * 100) / 100,
        boxH: Math.round(document.getElementById("composer-box").getBoundingClientRect().height * 100) / 100,
        runHidden: document.getElementById("run-panel").hidden,
        bannerHidden: document.getElementById("build-banner").hidden,
        last: last && lastRect ? { cls: String(last.className), h: Math.round(lastRect.height * 100) / 100, top: Math.round(lastRect.top * 100) / 100, bottom: Math.round(lastRect.bottom * 100) / 100 } : null,
      })
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
    return { top: p.anchorTop0, scrollTop: timeline.scrollTop, count: document.querySelectorAll("#rows .row").length }
  }
  p.end = () => { p.active = false; return p.frames }
  p.startNode = (selector) => {
    const node = document.querySelector(selector)
    p.setAnchor(node)
    return Boolean(node)
  }
  return true
})()`

async function startFixture(agent: string, seeded: boolean): Promise<Fixture> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-stability-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-stability-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-stability-chrome-"))
  const llm = await startFakeLlm()
  const running = await startServer({
    root,
    agent,
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    env: { ...process.env, PI_DURABLE_API_KEY: "test-key", PI_DURABLE_BASE_URL: llm.url, PI_DURABLE_MODEL: "fake-model" },
  })
  seedFakePiAuth(running.ctx.root, llm.url)
  if (seeded) {
    const session = openSession("main", { home: running.ctx.agentHome })
    for (let index = 0; index < 24; index += 1) {
      session.append(makeUserMessage(`历史消息 ${index}：用于时间流稳定性混沌测试的对话内容，保证时间线可以滚动。`, undefined, "history"))
      session.append(makeAssistantMessage({ text: `历史回复 ${index}：${"这是一段用于滚动与布局测量的历史回复。".repeat(3)}` }))
    }
  }
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  const devtools = await connect(await waitForSocket(port))
  const close = async () => {
    devtools.close()
    await closeChrome(chrome)
    await llm.close()
    await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
  return { running, llm, devtools, root, workspace, profile, close }
}

async function openConfig(fixture: Fixture, config: Config): Promise<PageContext> {
  const page = await openPage(fixture.devtools, fixture.running.url, config.viewport, config.scheme)
  if (config.dpr !== 1) {
    await fixture.devtools.send(
      "Emulation.setDeviceMetricsOverride",
      { width: config.viewport.width, height: config.viewport.height, deviceScaleFactor: config.dpr, mobile: config.viewport.mobile },
      page.sessionId,
    )
    await fixture.devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, page.sessionId)
  }
  await page.waitFor(`Boolean(document.getElementById("timeline") && !document.getElementById("timeline").classList.contains("is-booting") && document.getElementById("composer")) && document.getElementById("timeline").clientHeight > 200`, 25_000)
  await sleep(220)
  await page.evaluate(STABILITY_PROBE)
  return page
}

async function waitForStream(running: RunningServer, expected: number): Promise<void> {
  const deadline = Date.now() + 15_000
  while ((running.ctx.streams?.stats()?.active ?? 0) < expected) {
    if (Date.now() > deadline) throw new Error("page never opened the SSE stream")
    await sleep(50)
  }
}

function maxAbs(values: number[]): number {
  return values.reduce((max, value) => Math.max(max, Math.abs(Number(value) || 0)), 0)
}
async function verifyScrollbar(page: PageContext, config: Config) {
  const scrollbar = await page.evaluate<any>(`(async () => {
    const timeline = await import("/timeline.js")
    const t = document.getElementById("timeline")
    const rows = document.getElementById("rows")
    const before = { left: rows.getBoundingClientRect().left, width: rows.getBoundingClientRect().width, clientW: t.clientWidth, offsetW: t.offsetWidth }
    const base = Date.now() - 120000
    const events = []
    for (let index = 0; index < 30; index += 1) {
      const seq = index * 4 + 1
      events.push({ seq, ts: new Date(base + index * 1000).toISOString(), type: "user_message", data: { text: "滚动条混沌用户消息 " + index + " " + "内容".repeat(10) } })
      events.push({ seq: seq + 2, ts: new Date(base + index * 1000 + 500).toISOString(), type: "assistant_message", data: { text: "滚动条混沌回复 " + index + " " + "回复内容".repeat(16) } })
    }
    timeline.appendEvents(events)
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const after = { left: rows.getBoundingClientRect().left, width: rows.getBoundingClientRect().width, clientW: t.clientWidth, offsetW: t.offsetWidth, scrollable: t.scrollHeight > t.clientHeight }
    return { before, after, deltaLeft: after.left - before.left, deltaWidth: after.width - before.width }
  })()`)
  assert.ok(scrollbar.after.scrollable, `${config.label}: the synthetic history overflows the timeline`)
  assert.ok(Math.abs(scrollbar.deltaLeft) <= 0.5, `${config.label}: scrollbar appearance shifts rows left by ${scrollbar.deltaLeft}px`)
  assert.ok(Math.abs(scrollbar.deltaWidth) <= 0.5, `${config.label}: rows keep their width when overflow begins`)
  assert.equal(scrollbar.after.clientW, scrollbar.before.clientW, `${config.label}: stable gutter reserves the same timeline width before and after overflow`)
}


async function verifyToolStream(page: PageContext, config: Config) {
  const tool = await page.evaluate<any>(`(async () => {
    const timeline = await import("/timeline.js")
    const toolStream = await import("/tool-stream.js")
    const t = document.getElementById("timeline")
    t.style.scrollBehavior = "auto"
    t.scrollTop = t.scrollHeight
    t.dispatchEvent(new Event("scroll"))
    await new Promise((resolve) => setTimeout(resolve, 80))
    toolStream.applyToolStreamFrame({ sessionId: "main", text: "", kind: "tool", reset: false, tool: { callId: "call-stab-1", index: 0, name: "search_context", args: '{"query":"stable"', chars: 18 } })
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    await new Promise((resolve) => setTimeout(resolve, 260))
    const row = document.querySelector(".row-tool-stream")
    const card = row.querySelector(".tool")
    const meta = row.querySelector(".row-meta")
    const time = row.querySelector(".row-time")
    const button = row.querySelector(".row-quote-btn")
    const rect = (node) => { const r = node.getBoundingClientRect(); return { top: r.top, left: r.left, width: r.width, height: r.height } }
    const before = { row: rect(row), card: rect(card), meta: rect(meta), time: rect(time), button: rect(button), reserve: row.querySelectorAll(".row-time-reserve").length }
    const stamp = new Date().toISOString()
    timeline.appendEvents([{ seq: 90001, ts: stamp, type: "tool_call", data: { callId: "call-stab-1", name: "search_context", args: { query: "stable" } } }])
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    await new Promise((resolve) => setTimeout(resolve, 260))
    const same = { row: row === document.querySelector(".row-tool[data-seq=\\"90001\\"]"), card: card === row.querySelector(".tool"), meta: meta === row.querySelector(".row-meta"), time: time === row.querySelector(".row-time"), button: button === row.querySelector(".row-quote-btn") }
    const afterUpgrade = { row: rect(row), card: rect(card), meta: rect(meta), time: rect(time), button: rect(button), reserve: row.querySelectorAll(".row-time-reserve").length, times: row.querySelectorAll(".row-time").length, metas: row.querySelectorAll(".row-meta").length, timeHidden: row.querySelector(".row-time").getAttribute("aria-hidden") }
    timeline.appendEvents([{ seq: 90002, ts: new Date(Date.now() + 1200).toISOString(), type: "tool_result", data: { callId: "call-stab-1", name: "search_context", ok: true, output: "result ".repeat(40) } }])
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    await new Promise((resolve) => setTimeout(resolve, 260))
    const afterResult = { row: rect(row), card: rect(card), state: card.dataset.state, summary: row.querySelector(".tool-out-line").textContent.length }
    return { before, same, afterUpgrade, afterResult }
  })()`)
  assert.equal(tool.same.row, true, `${config.label}: the tool row keeps its node`)
  assert.equal(tool.same.card, true, `${config.label}: the tool card keeps its node`)
  assert.equal(tool.same.meta, true, `${config.label}: the tool meta keeps its node`)
  assert.equal(tool.same.time, true, `${config.label}: the tool clock keeps its node`)
  assert.equal(tool.same.button, true, `${config.label}: the quote button keeps its node`)
  assert.equal(tool.before.reserve, 1, `${config.label}: streaming row reserves the clock slot`)
  assert.equal(tool.afterUpgrade.reserve, 0, `${config.label}: the reserved clock upgrades in place`)
  assert.equal(tool.afterUpgrade.times, 1, `${config.label}: one real clock exists after upgrade`)
  assert.equal(tool.afterUpgrade.metas, 1, `${config.label}: one meta exists after upgrade`)
  assert.equal(tool.afterUpgrade.timeHidden, null, `${config.label}: the upgraded clock is exposed to assistive tech`)
  for (const key of ["row", "card", "meta", "time", "button"]) {
    assert.ok(Math.abs(tool.afterUpgrade[key].height - tool.before[key].height) <= 0.5, `${config.label}: tool ${key} height stays at ${tool.before[key].height}px, got ${tool.afterUpgrade[key].height}px`)
    assert.ok(Math.abs(tool.afterUpgrade[key].left - tool.before[key].left) <= 0.5, `${config.label}: tool ${key} left stays at ${tool.before[key].left}px, got ${tool.afterUpgrade[key].left}px`)
    assert.ok(Math.abs(tool.afterUpgrade[key].top - tool.before[key].top) <= 0.5, `${config.label}: tool ${key} top stays at ${tool.before[key].top}px, got ${tool.afterUpgrade[key].top}px`)
  }
  assert.ok(Math.abs(tool.afterResult.row.height - tool.before.row.height) <= 0.5, `${config.label}: the tool row keeps its height after the result`)
  assert.ok(Math.abs(tool.afterResult.card.height - tool.before.card.height) <= 0.5, `${config.label}: the tool card keeps its fixed height after the result`)
  assert.equal(tool.afterResult.state, "ok", `${config.label}: the tool result lands ok`)
}


async function verifyOutOfOrder(page: PageContext, config: Config) {
  const outProbe = await page.evaluate<any>(`(async () => {
    const timeline = await import("/timeline.js")
    const t = document.getElementById("timeline")
    t.style.scrollBehavior = "auto"
    t.scrollTop = Math.max(240, Math.floor((t.scrollHeight - t.clientHeight) * 0.45))
    t.dispatchEvent(new Event("scroll"))
    await new Promise((resolve) => setTimeout(resolve, 140))
    const box = t.getBoundingClientRect()
    const rows = Array.from(document.querySelectorAll("#rows .row[data-seq]")).filter((node) => !node.classList.contains("row-tool"))
    const anchor = rows.find((node) => { const r = node.getBoundingClientRect(); return r.top >= box.top + 0.5 && r.bottom <= box.bottom - 0.5 })
    const anchorSeq = Number(anchor.dataset.seq)
    const insertedSeq = anchorSeq - 1
    window.__stab.setAnchor(anchor)
    const before = { top: anchor.getBoundingClientRect().top, scrollTop: t.scrollTop, count: document.querySelectorAll("#rows .row[data-seq]").length }
    window.__stab.begin()
    timeline.appendEvents([{ seq: insertedSeq, ts: new Date().toISOString(), type: "assistant_message", data: { text: "乱序插入到视口上方的一条消息，检查阅读位置不被推动。" } }])
    await new Promise((resolve) => setTimeout(resolve, 280))
    const frames = window.__stab.end()
    const after = { top: anchor.getBoundingClientRect().top, scrollTop: t.scrollTop, count: document.querySelectorAll("#rows .row[data-seq]").length, connected: anchor.isConnected }
    timeline.appendEvents([{ seq: insertedSeq, ts: new Date().toISOString(), type: "assistant_message", data: { text: "乱序插入到视口上方的一条消息，检查阅读位置不被推动。" } }])
    await new Promise((resolve) => setTimeout(resolve, 140))
    return { before, after, frames, maxAnchor: Math.max(...frames.map((f) => Math.abs(f.anchor || 0))), duplicateCount: document.querySelectorAll("#rows .row[data-seq]").length, duplicateDelta: anchor.getBoundingClientRect().top - after.top, seqs: Array.from(document.querySelectorAll("#rows .row[data-seq]")).map((node) => Number(node.dataset.seq)) }
  })()`)
  assert.equal(outProbe.after.connected, true, `${config.label}: the anchor row keeps its node`)
  assert.ok(Math.abs(outProbe.after.top - outProbe.before.top) <= 0.5, `${config.label}: out-of-order insert above the viewport moves the anchor ${outProbe.after.top - outProbe.before.top}px`)
  assert.ok(outProbe.maxAnchor <= 0.5, `${config.label}: per-frame anchor drift is ${outProbe.maxAnchor}px`)
  assert.ok(outProbe.after.scrollTop > outProbe.before.scrollTop, `${config.label}: scrollTop compensates for the inserted height`)
  assert.equal(outProbe.after.count, outProbe.before.count + 1, `${config.label}: one out-of-order row was inserted`)
  assert.equal(outProbe.duplicateCount, outProbe.after.count, `${config.label}: duplicate event is ignored`)
  assert.ok(Math.abs(outProbe.duplicateDelta) <= 0.5, `${config.label}: duplicate event does not move content`)
  assert.equal(new Set(outProbe.seqs).size, outProbe.seqs.length, `${config.label}: no duplicate seq rows exist`)
}


async function verifyBanner(page: PageContext, config: Config) {
  const banner = await page.evaluate<any>(`(async () => {
    const t = document.getElementById("timeline")
    t.style.scrollBehavior = "auto"
    t.scrollTop = t.scrollHeight
    t.dispatchEvent(new Event("scroll"))
    await new Promise((resolve) => setTimeout(resolve, 180))
    const versionDeadline = performance.now() + 4000
    while (performance.now() < versionDeadline && !performance.getEntriesByType("resource").some((entry) => entry.name.includes("/api/v1/version"))) await new Promise((resolve) => setTimeout(resolve, 40))
    await new Promise((resolve) => setTimeout(resolve, 120))
    const notice = await import("/build-notice.js")
    notice.applyVersion({ build: "stability-seed" })
    await new Promise((resolve) => setTimeout(resolve, 180))
    const seedBanner = document.getElementById("build-banner")
    if (!seedBanner.hidden) document.getElementById("build-banner-later").click()
    await new Promise((resolve) => setTimeout(resolve, 180))
    t.scrollTop = t.scrollHeight
    t.dispatchEvent(new Event("scroll"))
    await new Promise((resolve) => setTimeout(resolve, 180))
    const rows = Array.from(document.querySelectorAll("#rows .row[data-seq]"))
    const anchor = rows[rows.length - 1]
    window.__stab.setAnchor(anchor)
    const before = { top: anchor.getBoundingClientRect().top, gap: t.scrollHeight - t.clientHeight - t.scrollTop, tTop: t.getBoundingClientRect().top }
    window.__stab.begin()
    notice.applyVersion({ build: "stability-b" })
    await new Promise((resolve) => setTimeout(resolve, 280))
    const shown = window.__stab.end()
    const afterShow = { top: anchor.getBoundingClientRect().top, gap: t.scrollHeight - t.clientHeight - t.scrollTop, hidden: document.getElementById("build-banner").hidden, tTop: t.getBoundingClientRect().top }
    window.__stab.begin()
    document.getElementById("build-banner-later").click()
    await new Promise((resolve) => setTimeout(resolve, 280))
    const dismissed = window.__stab.end()
    const afterDismiss = { top: anchor.getBoundingClientRect().top, gap: t.scrollHeight - t.clientHeight - t.scrollTop, hidden: document.getElementById("build-banner").hidden, tTop: t.getBoundingClientRect().top }
    return { before, afterShow, afterDismiss, maxShow: Math.max(...shown.map((f) => Math.abs(f.anchor || 0))), maxDismiss: Math.max(...dismissed.map((f) => Math.abs(f.anchor || 0))) }
  })()`)
  assert.equal(banner.afterShow.hidden, false, `${config.label}: the build banner is visible`)
  assert.ok(banner.afterShow.tTop > banner.before.tTop + 40, `${config.label}: banner occupies the top grid row`)
  assert.ok(Math.abs(banner.afterShow.top - banner.before.top) <= 0.5, `${config.label}: banner appearance keeps the bottom row at y=${banner.before.top}, got ${banner.afterShow.top}`)
  assert.ok(Math.abs(banner.afterShow.gap) <= 0.5, `${config.label}: banner appearance keeps the bottom pinned, gap ${banner.afterShow.gap}px`)
  assert.ok(banner.maxShow <= 0.5, `${config.label}: per-frame anchor drift during banner appearance is ${banner.maxShow}px`)
  assert.equal(banner.afterDismiss.hidden, true, `${config.label}: banner dismisses`)
  assert.ok(Math.abs(banner.afterDismiss.top - banner.before.top) <= 0.5, `${config.label}: banner dismissal keeps the bottom row at y=${banner.before.top}, got ${banner.afterDismiss.top}`)
  assert.ok(Math.abs(banner.afterDismiss.gap) <= 0.5, `${config.label}: banner dismissal keeps the bottom pinned, gap ${banner.afterDismiss.gap}px`)
  assert.ok(banner.maxDismiss <= 0.5, `${config.label}: per-frame anchor drift during banner dismissal is ${banner.maxDismiss}px`)
}


async function verifyQueue(page: PageContext, config: Config) {
  const queue = await page.evaluate<any>(`(async () => {
    const t = document.getElementById("timeline")
    const qb = document.getElementById("queue-bar")
    const qt = document.getElementById("queue-text")
    const box = document.getElementById("composer-box")
    qb.hidden = false
    qb.style.setProperty("display", "grid", "important")
    qt.replaceChildren()
    for (let index = 0; index < 24; index += 1) {
      const item = document.createElement("div")
      item.className = "queue-item"
      const text = document.createElement("span")
      text.className = "queue-item-text"
      text.textContent = "排队混沌消息 " + index
      const drop = document.createElement("button")
      drop.className = "queue-item-drop"
      drop.type = "button"
      item.append(text, drop)
      qt.append(item)
    }
    await new Promise((resolve) => setTimeout(resolve, 180))
    const style = getComputedStyle(qt)
    const during = { boxH: box.getBoundingClientRect().height, tH: t.clientHeight, gap: t.scrollHeight - t.clientHeight - t.scrollTop, qtH: qt.clientHeight, qtScrollH: qt.scrollHeight, overflowY: style.overflowY }
    qb.hidden = true
    qb.style.removeProperty("display")
    qt.replaceChildren()
    await new Promise((resolve) => setTimeout(resolve, 220))
    return { during, after: { gap: t.scrollHeight - t.clientHeight - t.scrollTop, tH: t.clientHeight } }
  })()`)
  assert.equal(queue.during.overflowY, "auto", `${config.label}: the queue list scrolls internally`)
  assert.ok(queue.during.qtScrollH > queue.during.qtH, `${config.label}: 24 queued items overflow the capped queue list, ${JSON.stringify(queue.during)}`)
  assert.ok(queue.during.boxH <= 320, `${config.label}: the queued list does not crush the composer, box ${queue.during.boxH}px`)
  assert.ok(queue.during.tH > 200, `${config.label}: the timeline remains usable with 24 queued items, height ${queue.during.tH}px`)
  assert.ok(Math.abs(queue.during.gap) <= 0.5, `${config.label}: queued list overflow keeps the timeline pinned, gap ${queue.during.gap}px`)
  assert.ok(Math.abs(queue.after.gap) <= 0.5, `${config.label}: clearing the queue keeps the timeline pinned, gap ${queue.after.gap}px`)
}


async function verifyComposerTyping(page: PageContext, config: Config) {
  const typed = await page.evaluate<any>(`(async () => {
    const t = document.getElementById("timeline")
    const input = document.getElementById("input")
    const box = document.getElementById("composer-box")
    const before = { gap: t.scrollHeight - t.clientHeight - t.scrollTop, boxH: box.getBoundingClientRect().height, tH: t.clientHeight }
    input.value = Array.from({ length: 8 }, (_, index) => "composer chaos line " + index).join("\\n")
    input.dispatchEvent(new Event("input", { bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 700))
    const after = { gap: t.scrollHeight - t.clientHeight - t.scrollTop, boxH: box.getBoundingClientRect().height, tH: t.clientHeight }
    input.value = ""
    input.dispatchEvent(new Event("input", { bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 800))
    const restored = { gap: t.scrollHeight - t.clientHeight - t.scrollTop, boxH: box.getBoundingClientRect().height, tH: t.clientHeight }
    t.scrollTop = t.scrollHeight
    t.dispatchEvent(new Event("scroll"))
    await new Promise((resolve) => setTimeout(resolve, 120))
    return { before, after, restored }
  })()`)
  assert.ok(typed.after.boxH > typed.before.boxH + 16, `${config.label}: the multiline composer grows`)
  assert.ok(Math.abs(typed.after.gap) <= 0.5, `${config.label}: composer growth keeps the timeline pinned, gap ${typed.after.gap}px`)
  assert.ok(Math.abs(typed.restored.gap) <= 0.5, `${config.label}: composer collapse keeps the timeline pinned, gap ${typed.restored.gap}px`)
}


async function verifyDelayedTurn(fixture: Fixture, page: PageContext, config: Config) {
  const delayedMarker = `delayed-${config.label}-omega`
  fixture.llm.push({ content: delayedMarker, delayMs: 1000, stream: false })
  await page.evaluate(`(() => { const input = document.getElementById("input"); input.value = "延迟回复混沌"; input.dispatchEvent(new Event("input", { bubbles: true })); document.getElementById("composer").requestSubmit(); return true })()`)
  await page.waitFor(`document.getElementById("run-panel").hidden === false`, 8_000)
  await sleep(120)
  const runningPanel = await page.evaluate<any>(`(() => {
    const t = document.getElementById("timeline")
    const panel = document.getElementById("run-panel")
    return { gap: t.scrollHeight - t.clientHeight - t.scrollTop, panelHidden: panel.hidden, panelH: panel.getBoundingClientRect().height, tH: t.clientHeight }
  })()`)
  assert.equal(runningPanel.panelHidden, false, `${config.label}: run panel is visible while the turn runs`)
  assert.ok(Math.abs(runningPanel.gap) <= 0.5, `${config.label}: run panel appearance keeps the timeline pinned, gap ${runningPanel.gap}px`)
  await page.waitFor(`document.getElementById("run-panel").hidden === true && Array.from(document.querySelectorAll(".row-agent:not(.row-partial)")).some((row) => row.textContent.includes(${JSON.stringify(delayedMarker)}))`, 15_000)
  await sleep(220)
  const delayedDone = await page.evaluate<any>(`(() => { const t = document.getElementById("timeline"); return { gap: t.scrollHeight - t.clientHeight - t.scrollTop } })()`)
  assert.ok(Math.abs(delayedDone.gap) <= 0.5, `${config.label}: delayed reply keeps the timeline pinned, gap ${delayedDone.gap}px`)
}


async function verifyThinkingSettle(fixture: Fixture, page: PageContext, config: Config) {
  const marker = `settle-${config.label}-omega`
  fixture.llm.push({
    reasoning: "think alpha beta gamma delta epsilon zeta eta theta",
    content: `alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi ${marker}`,
    stream: true,
  })
  await page.evaluate(`(() => { const t = document.getElementById("timeline"); t.scrollTop = t.scrollHeight; t.dispatchEvent(new Event("scroll")); const input = document.getElementById("input"); input.value = "思考与正文结算混沌"; input.dispatchEvent(new Event("input", { bubbles: true })); return true })()`)
  await page.evaluate(`(() => {
    const rows = Array.from(document.querySelectorAll("#rows .row[data-seq]"))
    window.__stab.setAnchor(rows[rows.length - 1])
    const t = document.getElementById("timeline")
    t.scrollTop = t.scrollHeight
    t.dispatchEvent(new Event("scroll"))
    return window.__stab.begin()
  })()`)
  await page.evaluate(`document.getElementById("composer").requestSubmit()`)
  await page.waitFor(`document.getElementById("run-panel").hidden === true && Array.from(document.querySelectorAll(".row-agent:not(.row-partial)")).some((row) => row.textContent.includes(${JSON.stringify(marker)}))`, 25_000)
  await sleep(420)
  const frames = await page.evaluate<any[]>(`window.__stab.end()`)
  assert.ok(frames.length > 10, `${config.label}: per-frame recorder captured the turn`)
  let settle = -1
  for (let index = 1; index < frames.length; index += 1) {
    const prev = frames[index - 1]!
    const current = frames[index]!
    if ((prev.thinking > 0 || prev.partial > 0) && current.thinking === 0 && current.partial === 0 && current.rows > 0) {
      settle = index
      break
    }
  }
  assert.ok(settle > 0, `${config.label}: the recorder saw live thinking/partial settle`)
  const beforeSettle = frames[settle - 1]!
  const afterSettle = frames[settle]!
  assert.ok(beforeSettle.anchor !== null && afterSettle.anchor !== null, `${config.label}: the anchor row stays connected through settlement`)
  assert.ok(Math.abs(afterSettle.anchor - beforeSettle.anchor) <= 0.5, `${config.label}: thinking/partial settlement moves the anchor ${afterSettle.anchor - beforeSettle.anchor}px`)
  const settled = await page.evaluate<any>(`(async () => {
    const rows = Array.from(document.querySelectorAll(".row-agent:not(.row-partial)"))
    const row = rows.find((node) => node.textContent.includes(${JSON.stringify(marker)}))
    const thinking = row ? row.querySelector(".thinking-text") : null
    const boxes = Array.from(document.querySelectorAll(".row-thinking, .row-partial, .row-partial-frozen"))
    return { thinkingRows: boxes.filter((node) => node.classList.contains("row-thinking")).length, partialRows: boxes.filter((node) => node.classList.contains("row-partial") || node.classList.contains("row-partial-frozen")).length, inlineThinking: thinking ? thinking.textContent : "", overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, gap: (() => { const t = document.getElementById("timeline"); return t.scrollHeight - t.clientHeight - t.scrollTop })() }
  })()`)
  assert.equal(settled.thinkingRows, 0, `${config.label}: no standalone thinking row survives settlement`)
  assert.equal(settled.partialRows, 0, `${config.label}: no partial row survives settlement`)
  assert.match(settled.inlineThinking, /think alpha beta gamma/u, `${config.label}: thinking text is retained inline`)
  assert.equal(settled.overflow, 0, `${config.label}: the page has no horizontal overflow`)
  assert.ok(Math.abs(settled.gap) <= 0.5, `${config.label}: the settled turn ends pinned to the bottom, gap ${settled.gap}px`)
}


async function verifyTrimUp(page: PageContext, config: Config) {
  const result = await page.evaluate<any>(`(async () => {
    const timeline = await import("/timeline.js")
    const t = document.getElementById("timeline")
    const base = Date.now() - 500000
    const events = []
    for (let index = 0; index < 230; index += 1) {
      const seq = index * 2 + 1
      events.push({ seq, ts: new Date(base + index * 1000).toISOString(), type: "user_message", data: { text: "长对话用户 " + index + " " + "内容".repeat(8) } })
      events.push({ seq: seq + 1, ts: new Date(base + index * 1000 + 500).toISOString(), type: "assistant_message", data: { text: "长对话回复 " + index + " " + "回复".repeat(20) } })
    }
    timeline.appendEvents(events)
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    t.style.scrollBehavior = "auto"
    t.scrollTop = t.scrollHeight
    t.dispatchEvent(new Event("scroll"))
    await new Promise((resolve) => setTimeout(resolve, 180))
    const beforeRows = document.querySelectorAll("#rows .row[data-seq]").length
    const anchor = Array.from(document.querySelectorAll("#rows .row[data-seq]")).pop()
    window.__stab.setAnchor(anchor)
    const before = { top: anchor.getBoundingClientRect().top, scrollTop: t.scrollTop, scrollHeight: t.scrollHeight, gap: t.scrollHeight - t.clientHeight - t.scrollTop }
    window.__stab.begin()
    timeline.trimTimeline(400)
    await new Promise((resolve) => setTimeout(resolve, 320))
    const trimFrames = window.__stab.end()
    const afterTrim = { top: anchor.getBoundingClientRect().top, scrollTop: t.scrollTop, rows: document.querySelectorAll("#rows .row[data-seq]").length, gap: t.scrollHeight - t.clientHeight - t.scrollTop, firstSep: Boolean(document.querySelector("#rows > .sep")) }
    const seqs = Array.from(document.querySelectorAll("#rows .row[data-seq]")).map((node) => Number(node.dataset.seq))
    const ordered = seqs.every((seq, index) => index === 0 || seq > seqs[index - 1])
    t.scrollTop = Math.max(240, Math.floor((t.scrollHeight - t.clientHeight) * 0.45))
    t.dispatchEvent(new Event("scroll"))
    await new Promise((resolve) => setTimeout(resolve, 160))
    const box = t.getBoundingClientRect()
    const rowsAll = Array.from(document.querySelectorAll("#rows .row[data-seq]"))
    const visibleAnchor = rowsAll.find((node) => { const r = node.getBoundingClientRect(); return r.top >= box.top + 0.5 && r.bottom <= box.bottom - 0.5 })
    window.__stab.setAnchor(visibleAnchor)
    const beforeUp = { top: visibleAnchor.getBoundingClientRect().top, scrollTop: t.scrollTop, count: rowsAll.length }
    window.__stab.begin()
    timeline.appendEvents([{ seq: 100001, ts: new Date().toISOString(), type: "assistant_message", data: { text: "向上阅读时到达的新消息不应推动阅读位置。" } }])
    await new Promise((resolve) => setTimeout(resolve, 260))
    const upFrames = window.__stab.end()
    const afterUp = { top: visibleAnchor.getBoundingClientRect().top, scrollTop: t.scrollTop, count: document.querySelectorAll("#rows .row[data-seq]").length }
    const guard = timeline.trimTimeline(400)
    await new Promise((resolve) => setTimeout(resolve, 140))
    const afterGuard = { rows: document.querySelectorAll("#rows .row[data-seq]").length }
    t.scrollTop = t.scrollHeight
    t.dispatchEvent(new Event("scroll"))
    await new Promise((resolve) => setTimeout(resolve, 180))
    return {
      beforeRows,
      before,
      afterTrim,
      trimDrift: Math.max(...trimFrames.map((f) => Math.abs(f.anchor || 0))),
      ordered,
      unique: new Set(seqs).size === seqs.length,
      firstSeq: seqs[0],
      beforeUp,
      afterUp,
      upDrift: Math.max(...upFrames.map((f) => Math.abs(f.anchor || 0))),
      upDelta: afterUp.top - beforeUp.top,
      guardRemoved: Array.isArray(guard.removed) ? guard.removed.length : -1,
      beforeGuardRows: afterUp.count,
      afterGuard,
      bottomGap: t.scrollHeight - t.clientHeight - t.scrollTop,
    }
  })()`)
  assert.equal(result.afterTrim.rows <= 401, true, `${config.label}: trim keeps the DOM window bounded, got ${result.afterTrim.rows}`)
  assert.ok(Math.abs(result.afterTrim.gap) <= 0.5, `${config.label}: trim keeps the bottom pinned, gap ${result.afterTrim.gap}px`)
  assert.ok(result.trimDrift <= 1, `${config.label}: trim moves the bottom row by ${result.trimDrift}px`)
  assert.ok(Math.abs(result.afterTrim.top - result.before.top) <= 0.5, `${config.label}: trim keeps the bottom row at y=${result.before.top}, got ${result.afterTrim.top}`)
  assert.equal(result.ordered, true, `${config.label}: rows stay ordered after trim`)
  assert.equal(result.unique, true, `${config.label}: rows stay unique after trim`)
  assert.equal(result.afterTrim.firstSep, true, `${config.label}: the oldest remaining day keeps its separator`)
  assert.ok(result.afterTrim.scrollTop < result.before.scrollTop, `${config.label}: trimming removes height above the bottom`)
  assert.ok(Math.abs(result.upDelta) <= 0.5, `${config.label}: a new row below while scrolled up keeps the anchor at y=${result.beforeUp.top}, got ${result.afterUp.top}`)
  assert.ok(result.upDrift <= 1, `${config.label}: per-frame drift while scrolled up is ${result.upDrift}px`)
  assert.equal(result.afterUp.count, result.beforeUp.count + 1, `${config.label}: the new row was appended`)
  assert.equal(result.guardRemoved, 0, `${config.label}: trim is skipped while the reader is scrolled up`)
  assert.equal(result.afterGuard.rows, result.afterUp.count, `${config.label}: no rows disappear while scrolled up`)
}


async function verifyResize(fixture: Fixture, page: PageContext, config: Config) {
  const height = config.viewport.height - 240
  const dpr = config.dpr
  await fixture.devtools.send("Emulation.setDeviceMetricsOverride", { width: config.viewport.width, height, deviceScaleFactor: dpr, mobile: config.viewport.mobile }, page.sessionId)
  await sleep(360)
  const resized = await page.evaluate<any>(`(() => { const t = document.getElementById("timeline"); const rows = Array.from(document.querySelectorAll("#rows .row[data-seq]")); const last = rows[rows.length - 1]; return { gap: t.scrollHeight - t.clientHeight - t.scrollTop, tH: t.clientHeight, lastVisible: last ? last.getBoundingClientRect().bottom <= t.getBoundingClientRect().bottom + 1 : false, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth } })()`)
  assert.ok(Math.abs(resized.gap) <= 0.5, `${config.label}: shrinking the viewport keeps the bottom pinned, gap ${resized.gap}px`)
  assert.equal(resized.lastVisible, true, `${config.label}: the newest row stays visible after viewport shrink`)
  assert.equal(resized.overflow, 0, `${config.label}: viewport shrink causes no horizontal overflow`)
  await fixture.devtools.send("Emulation.setDeviceMetricsOverride", { width: config.viewport.width, height: config.viewport.height, deviceScaleFactor: dpr, mobile: config.viewport.mobile }, page.sessionId)
  await sleep(360)
  const restored = await page.evaluate<any>(`(() => { const t = document.getElementById("timeline"); return { gap: t.scrollHeight - t.clientHeight - t.scrollTop } })()`)
  assert.ok(Math.abs(restored.gap) <= 0.5, `${config.label}: restoring the viewport keeps the bottom pinned, gap ${restored.gap}px`)
}

test("tool stream upgrade, out-of-order event, scrollbar and build banner keep rects at zero on four configs", { timeout: 240_000 }, async () => {
  const fixture = await startFixture("stability-synthetic", false)
  try {
    const from = fixture.devtools.events.length
    for (const config of CONFIGS) {
      const page = await openConfig(fixture, config)
      try {
        await verifyScrollbar(page, config)
        await verifyToolStream(page, config)
        await verifyOutOfOrder(page, config)
        await verifyBanner(page, config)
        await verifyQueue(page, config)
      } finally {
        await page.close()
      }
    }
    assert.deepEqual(consoleErrors(fixture.devtools.events, from), [], "no console errors across the synthetic chaos configs")
  } finally {
    await fixture.close()
  }
})

test("live thinking and partial settlement stays anchored while composer and run panel change", { timeout: 240_000 }, async () => {
  const fixture = await startFixture("stability-live", true)
  try {
    const from = fixture.devtools.events.length
    for (const config of [CONFIGS[0]!, CONFIGS[3]!]) {
      const page = await openConfig(fixture, config)
      try {
        await waitForStream(fixture.running, 1)
        await page.waitFor(`document.querySelectorAll("#rows .row[data-seq]").length >= 48`, 20_000)
        await page.evaluate(`(() => { const t = document.getElementById("timeline"); t.style.scrollBehavior = "auto"; t.scrollTop = t.scrollHeight; t.dispatchEvent(new Event("scroll")); return true })()`)
        await sleep(160)
        await verifyComposerTyping(page, config)
        await verifyDelayedTurn(fixture, page, config)
        await verifyThinkingSettle(fixture, page, config)
      } finally {
        await page.close()
      }
    }
    assert.deepEqual(consoleErrors(fixture.devtools.events, from), [], "no console errors across live stability configs")
  } finally {
    await fixture.close()
  }
})

test("long trim, manual scroll-up pending rows and viewport resize keep the reading anchor stable", { timeout: 240_000 }, async () => {
  const fixture = await startFixture("stability-trim", false)
  try {
    const from = fixture.devtools.events.length
    for (const config of [CONFIGS[0]!, CONFIGS[3]!]) {
      const page = await openConfig(fixture, config)
      try {
        await verifyTrimUp(page, config)
        await verifyResize(fixture, page, config)
      } finally {
        await page.close()
      }
    }
    assert.deepEqual(consoleErrors(fixture.devtools.events, from), [], "no console errors during trim and resize chaos")
  } finally {
    await fixture.close()
  }
})

test("focus card stage and progress updates keep outer geometry and preserve the panel scrollbar gutter", { timeout: 180_000 }, async () => {
  const fixture = await startFixture("stability-focus", false)
  try {
    const db = fixture.running.ctx.memory.handle()
    assert.ok(db)
    const focusId = "foc-stability-focus"
    createActorFocus(db, {
      id: focusId,
      title: "Focus 稳定性混沌",
      goal: "检查进度、阶段与时钟更新时卡片外框和面板滚动宽度保持稳定。",
      cwd: fixture.workspace,
      sessionDir: path.join(fixture.root, "focus", focusId),
      stages: ["调研", "实现", "验证", "上线"],
      stageCurrent: "调研",
      now: "2026-12-24T04:00:00.000Z",
    })
    updateActorFocusStatus(db, focusId, "running")
    updateActorFocusStage(db, focusId, { stageCurrent: "实现", now: "2026-12-24T04:05:00.000Z" })
    const from = fixture.devtools.events.length
    const page = await openConfig(fixture, CONFIGS[0]!)
    try {
      await page.evaluate(`(async () => { const mod = await import("/app.js"); mod.__testOnly.openWork("focus"); return true })()`)
      await page.waitFor(`Boolean(document.querySelector('.focus-item[data-focus-id="${focusId}"]'))`, 15_000)
      await sleep(250)
      const before = await page.evaluate<any>(`(() => {
        const body = document.getElementById("focus-panel")
        const card = document.querySelector('.focus-item[data-focus-id="${focusId}"]')
        const rect = card.getBoundingClientRect()
        const style = getComputedStyle(card)
        const time = card.querySelector(".focus-time")
        const stage = card.querySelector(".focus-stage-name")
        return { left: rect.left, top: rect.top, width: rect.width, height: rect.height, bg: style.backgroundColor, shadow: style.boxShadow, timeLeft: time ? time.getBoundingClientRect().left : null, timeTop: time ? time.getBoundingClientRect().top : null, stage: stage ? stage.textContent : "", clientW: body.clientWidth, offsetW: body.offsetWidth }
      })()`)
      updateActorFocusStage(db, focusId, { stageCurrent: "验证", now: "2026-12-24T04:10:00.000Z" })
      fixture.running.ctx.eventBus?.publish("focus.update", { id: focusId })
      await page.waitFor(`document.querySelector('.focus-item[data-focus-id="${focusId}"] .focus-stage-name')?.textContent === "验证"`, 10_000)
      await sleep(350)
      const updated = await page.evaluate<any>(`(() => {
        const body = document.getElementById("focus-panel")
        const card = document.querySelector('.focus-item[data-focus-id="${focusId}"]')
        const rect = card.getBoundingClientRect()
        const time = card.querySelector(".focus-time")
        return { left: rect.left, top: rect.top, width: rect.width, height: rect.height, timeLeft: time ? time.getBoundingClientRect().left : null, timeTop: time ? time.getBoundingClientRect().top : null, stage: card.querySelector(".focus-stage-name")?.textContent || "", clientW: body.clientWidth, offsetW: body.offsetWidth, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth }
      })()`)
      assert.equal(updated.stage, "验证", "the focus stage advanced")
      assert.ok(Math.abs(updated.height - before.height) <= 0.5, `stage progress keeps the focus card height at ${before.height}px, got ${updated.height}px`)
      assert.ok(Math.abs(updated.top - before.top) <= 0.5, `stage progress keeps the focus card top at ${before.top}px, got ${updated.top}px`)
      assert.ok(Math.abs(updated.width - before.width) <= 0.5, `stage progress keeps the focus card width at ${before.width}px, got ${updated.width}px`)
      assert.ok(Math.abs(updated.timeTop - before.timeTop) <= 0.5, "stage progress keeps the clock row y stable")
      assert.equal(updated.clientW, before.clientW, "the focus panel keeps a stable scrollbar gutter")
      assert.equal(updated.overflow, 0, "the focus panel update causes no horizontal overflow")
      assert.deepEqual(consoleErrors(fixture.devtools.events, from), [], "no console errors in the focus stability scenario")
    } finally {
      await page.close()
    }
  } finally {
    await fixture.close()
  }
})
