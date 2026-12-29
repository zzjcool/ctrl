import assert from "node:assert/strict"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { test } from "node:test"
import { openSession } from "../../src/engine/durable.ts"
import { makeAssistantMessage, makeUserMessage } from "../../src/engine/log.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { closeChrome, consoleErrors, freePort, connect, sleep, spawnChrome, waitForSocket, type Devtools, type PageContext, type Viewport } from "../support/cdp-page.ts"
import { rmTree } from "../support/scratch.ts"
import { DESKTOP_DARK, DESKTOP_LIGHT, MOBILE_DARK, MOBILE_LIGHT, bootBrowser, getPosition, idleLlm, openTimeline, postAction, resetPosition, sendEndKey, visibleOf, wheelBy, appendUnread, hidePage, showPage, installProbe, probeOf, releaseIfOwner, tempDir, waitPosition, type Browser, type Config } from "../support/reading-unread.ts"

const SHOT_DIR = "/tmp/ctrl-scroll-fix-shots"
const PREVIEW_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0}body{padding:16px;font-family:sans-serif}.block{height:88px;border-bottom:1px solid #ccc;padding:8px 0}</style></head><body><h1>scroll fix preview</h1>${Array.from({ length: 60 }, (_, index) => `<section class="block">Section ${index + 1} line content for preview body.</section>`).join("")}</body></html>`

interface PreviewFixture {
  running: RunningServer
  scratch: string[]
  previewSeq: number
  close: () => Promise<void>
}

async function startPreviewFixture(): Promise<PreviewFixture> {
  const scratch: string[] = []
  const root = await tempDir(scratch, "ctrl-scrollfix-root-")
  const workspace = await tempDir(scratch, "ctrl-scrollfix-work-")
  await mkdir(path.join(workspace, ".previews"), { recursive: true })
  await writeFile(path.join(workspace, ".previews", "demo.html"), PREVIEW_HTML)
  const running = await startServer({ root, workspace, port: 0, host: "127.0.0.1", agent: "scrollfix", model: "fake-model", dream: false, closeTimeoutMs: 2_000, createLlm: () => idleLlm() })
  const session = openSession("main", { home: running.ctx.agentHome })
  let previewSeq = 0
  for (let index = 1; index <= 80; index += 1) {
    session.append(makeUserMessage(`历史问题 ${index}`, undefined, "history"))
    session.append(makeAssistantMessage({ text: `历史回答 ${index}：${"锚点位置内容 ".repeat(4)}` }))
    if (index === 38) {
      session.append(makeUserMessage("请看预览文件", undefined, "history"))
      previewSeq = session.append(makeAssistantMessage({ text: "预览文件如下：\n\n```preview\n/demo.html\n```\n\n" + "预览说明 ".repeat(12) })).seq
    }
  }
  session.append(makeUserMessage("请看底部预览文件", undefined, "history"))
  session.append(makeAssistantMessage({ text: "底部预览文件如下：\n\n```preview\n/demo.html\n```\n\n" + "底部预览说明 ".repeat(12) }))
  session.close()
  return {
    running,
    scratch,
    previewSeq,
    close: async () => {
      await running.close()
      for (const dir of scratch.splice(0)) await rmTree(dir)
    },
  }
}

async function shot(page: PageContext, name: string): Promise<void> {
  await mkdir(SHOT_DIR, { recursive: true })
  await page.screenshot(path.join(SHOT_DIR, name))
}

async function openFocusWork(page: PageContext): Promise<void> {
  const opened = await page.evaluate<boolean>(`(() => { const row = document.querySelector('[data-work-open="focus"]'); if (!row) return false; row.click(); return true })()`)
  assert.equal(opened, true, "focus work entry exists")
  await page.waitFor(`document.getElementById('page').classList.contains('has-work')`, 8_000)
  await sleep(240)
}

async function previewCardVisible(page: PageContext, last = false): Promise<boolean> {
  return await page.evaluate<boolean>(`(() => {
    const cards = Array.from(document.querySelectorAll('.preview-card[data-preview-path="/demo.html"]'))
    const card = ${last ? "cards[cards.length - 1]" : "cards[0]"}
    if (!card) return false
    const r = card.getBoundingClientRect()
    const t = document.getElementById('timeline').getBoundingClientRect()
    return r.width > 0 && r.height > 0 && r.top >= t.top + 1 && r.bottom <= t.bottom - 1
  })()`)
}

async function scrollToPreview(page: PageContext, previewSeq: number): Promise<Record<string, any>> {
  let last = await visibleOf(page)
  for (let step = 0; step < 40; step += 1) {
    if ((await previewCardVisible(page)) && last && Number(last.gap) > 300) return last
    await wheelBy(page, -360, 1)
    last = await visibleOf(page)
  }
  throw new Error(`could not scroll to preview card: ${JSON.stringify(last)}`)
}

async function clickPreviewCard(page: PageContext, last = false): Promise<void> {
  const rect = await page.evaluate<Record<string, any> | null>(`(() => {
    const cards = Array.from(document.querySelectorAll('.preview-card[data-preview-path="/demo.html"]'))
    const card = ${last ? "cards[cards.length - 1]" : "cards[0]"}
    if (!card) return null
    const r = card.getBoundingClientRect()
    const t = document.getElementById('timeline').getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, visible: r.width > 0 && r.height > 0 && r.top >= t.top && r.bottom <= t.bottom }
  })()`)
  assert.ok(rect, "preview card rendered")
  if (rect.visible) {
    await page.devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", buttons: 1, clickCount: 1 }, page.sessionId)
    await page.devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button: "left", buttons: 0, clickCount: 1 }, page.sessionId)
  } else {
    assert.fail("preview card is not visible for a real click")
  }
}

async function waitPreviewOpen(page: PageContext): Promise<void> {
  await page.waitFor(`(() => { const panel = document.getElementById('preview-panel'); return Boolean(panel && !panel.hidden && panel.classList.contains('is-open')) })()`, 8_000)
}

async function closePreviewPanel(page: PageContext): Promise<void> {
  await page.evaluate<boolean>(`(() => { const back = document.getElementById('preview-back'); if (back) back.click(); return true })()`)
  await page.waitFor(`(() => { const panel = document.getElementById('preview-panel'); const stage = document.querySelector('.stage'); return Boolean(panel && panel.hidden && !panel.classList.contains('is-open') && stage && !stage.classList.contains('has-preview')) })()`, 8_000)
  await sleep(220)
}

async function standaloneRoundTrip(devtools: Devtools, page: PageContext): Promise<void> {
  const before = await devtools.send("Target.getTargets")
  const existing = new Set((Array.isArray(before.targetInfos) ? before.targetInfos : []).map((entry: any) => String(entry.targetId)))
  await page.evaluate<boolean>(`(() => { const tab = document.getElementById('preview-open-tab'); if (!tab) return false; tab.click(); return true })()`)
  await sleep(360)
  const after = await devtools.send("Target.getTargets")
  const extra = (Array.isArray(after.targetInfos) ? after.targetInfos : []).filter((entry: any) => !existing.has(String(entry.targetId)))
  assert.ok(extra.length >= 1, "standalone preview opened a new tab")
  for (const entry of extra) await devtools.send("Target.closeTarget", { targetId: entry.targetId }).catch(() => {})
  await devtools.send("Target.activateTarget", { targetId: page.targetId })
  await sleep(260)
}

async function reloadAndWait(page: PageContext): Promise<void> {
  await page.devtools.send("Page.reload", {}, page.sessionId)
  await page.waitFor(`!document.getElementById('timeline').classList.contains('is-booting') && document.querySelectorAll('#rows .row[data-seq]').length >= 80`, 25_000)
  await sleep(700)
}

function anchorMatches(left: Record<string, any>, right: Record<string, any>, seqTol = 1, ratioTol = 0.06): boolean {
  if (!left || !right || !left.anchor || !right.anchor) return false
  const seqDelta = Math.abs(Number(left.anchor.seq) - Number(right.anchor.seq))
  const ratioDelta = Math.abs(Number(left.anchor.offsetRatio) - Number(right.anchor.offsetRatio))
  return seqDelta <= seqTol && ratioDelta <= ratioTol
}

async function readCachePosition(page: PageContext): Promise<Record<string, any> | null> {
  return await page.evaluate<Record<string, any> | null>(`(() => {
    try { return JSON.parse(localStorage.getItem('ctrl.readingPosition.v1') || 'null') } catch { return null }
  })()`)
}

async function quickPreviewCase(fixture: PreviewFixture, config: Config, options: { focus: boolean; standalone?: boolean; max?: boolean; label: string }): Promise<void> {
  await resetPosition(fixture.running)
  const browser = await bootBrowser(fixture.scratch, options.label)
  let page: PageContext | undefined
  try {
    const from = browser.devtools.events.length
    page = await openTimeline(browser.devtools, fixture.running, config)
    await page.waitFor(`document.body.dataset.conn === "live"`, 10_000)
    if (options.focus) await openFocusWork(page)
    const before = await scrollToPreview(page, fixture.previewSeq)
    assert.ok(before.anchor && Number(before.gap) > 200, `${options.label} starts away from bottom ${JSON.stringify(before)}`)
    await shot(page, `${options.label}-01-before.png`)
    await clickPreviewCard(page)
    await waitPreviewOpen(page)
    if (options.max) {
      await page.evaluate<boolean>(`(() => { const max = document.getElementById('preview-max'); if (!max) return false; max.click(); return true })()`)
      await sleep(80)
    }
    const afterOpen = await visibleOf(page).catch(() => null)
    if (!options.max && config.viewport.width >= 1024) {
      assert.ok(anchorMatches(before, afterOpen!, 1, 0.12), `${options.label} layout change keeps visible anchor ${JSON.stringify(before.anchor)} -> ${JSON.stringify(afterOpen?.anchor)}`)
    }
    await sleep(760)
    const saved = await getPosition(fixture.running)
    assert.equal(saved.atBottom, false, `${options.label} quick open saves atBottom false`)
    assert.ok(saved.anchor, `${options.label} quick open saves a concrete anchor`)
    assert.ok(longMatches(saved, before), `${options.label} saved anchor ${JSON.stringify(saved.anchor)} matches pre-open ${JSON.stringify(before.anchor)}`)
    const cached = await readCachePosition(page)
    assert.ok(cached && cached.anchor && longMatches(cached, before), `${options.label} cache anchor matches pre-open`)
    await shot(page, `${options.label}-02-open.png`)
    if (options.standalone) await standaloneRoundTrip(browser.devtools, page)
    if (options.max) {
      await page.evaluate<boolean>(`(() => { const max = document.getElementById('preview-max'); if (max) max.click(); return true })()`)
      await sleep(700)
      const afterMaxOff = await visibleOf(page)
      assert.ok(longMatches({ anchor: afterMaxOff.anchor }, before, 1, 0.1), `${options.label} exiting max keeps anchor ${JSON.stringify(afterMaxOff.anchor)}`)
    }
    await closePreviewPanel(page)
    const afterClose = await visibleOf(page)
    if (config.viewport.width >= 1024) {
      assert.ok(anchorMatches(before, afterClose, 1, 0.08), `${options.label} close keeps anchor ${JSON.stringify(before.anchor)} -> ${JSON.stringify(afterClose.anchor)}`)
    }
    await shot(page, `${options.label}-03-closed.png`)
    await reloadAndWait(page)
    const restored = await visibleOf(page)
    assert.ok(restored && restored.anchor, `${options.label} reload restored anchor ${JSON.stringify(restored)}`)
    assert.ok(longMatches(restored, before, 1, 0.1), `${options.label} reload restored ${JSON.stringify(restored.anchor)} expected near ${JSON.stringify(before.anchor)}`)
    const restoredWidth = await page.evaluate<number>(`document.getElementById('timeline').clientWidth`)
    const restoredWork = await page.evaluate<boolean>(`document.getElementById('page').classList.contains('has-work')`)
    if (config.viewport.width >= 1024 && !config.viewport.mobile && Math.abs(restoredWidth - Number(before.clientWidth)) <= 4) {
      const delta = Math.abs(Number(restored.scrollTop) - Number(before.scrollTop))
      assert.ok(delta <= 2, `${options.label} reload scrollTop delta ${delta}px ${before.scrollTop} -> ${restored.scrollTop} (width ${restoredWidth})`)
    }
    await shot(page, `${options.label}-04-reloaded.png`)
    assert.ok(await page.evaluate<boolean>(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`), `${options.label} no horizontal overflow`)
    assert.deepEqual(consoleErrors(browser.devtools.events, from), [], `${options.label} console clean`)
    console.log("SCROLLFIX_QUICK", JSON.stringify({ label: options.label, width: config.viewport.width, beforeSeq: before.anchor.seq, beforeRatio: Number(before.anchor.offsetRatio.toFixed(4)), beforeRowHeight: before.anchorRect?.height, beforeTop: before.scrollTop, restoredSeq: restored.anchor.seq, restoredRatio: Number(restored.anchor.offsetRatio.toFixed(4)), restoredRowHeight: restored.anchorRect?.height, restoredTop: restored.scrollTop, restoredClientWidth: restoredWidth, restoredWork, savedSeq: saved.anchor.seq, savedRatio: Number(saved.anchor.offsetRatio.toFixed(4)), savedTop: afterOpen?.scrollTop, atBottom: saved.atBottom }))
  } finally {
    if (page) await page.close().catch(() => {})
    await browser.close().catch(() => {})
  }
}

function longMatches(position: Record<string, any>, before: Record<string, any>, seqTol = 1, ratioTol = 0.08): boolean {
  const left = position && position.anchor ? position.anchor : position
  const right = before && before.anchor ? before.anchor : before
  if (!left || !right) return false
  return Math.abs(Number(left.seq) - Number(right.seq)) <= seqTol && Math.abs(Number(left.offsetRatio) - Number(right.offsetRatio)) <= ratioTol
}

test("preview open, standalone preview, fullscreen and reload preserve reading anchors across desktop and mobile layouts", { timeout: 300_000 }, async () => {
  const fixture = await startPreviewFixture()
  try {
    await quickPreviewCase(fixture, DESKTOP_LIGHT, { focus: true, standalone: true, label: "1280-focus-light" })
    await quickPreviewCase(fixture, DESKTOP_DARK, { focus: true, label: "1280-focus-dark" })
    await quickPreviewCase(fixture, { label: "1000-focus", viewport: { width: 1000, height: 900, mobile: false }, scheme: "light", dpr: 1 }, { focus: true, label: "1000-focus" })
    await quickPreviewCase(fixture, { label: "1000-plain", viewport: { width: 1000, height: 900, mobile: false }, scheme: "light", dpr: 1 }, { focus: false, label: "1000-plain" })
    await quickPreviewCase(fixture, { label: "1024-plain", viewport: { width: 1024, height: 900, mobile: false }, scheme: "dark", dpr: 1 }, { focus: false, label: "1024-plain" })
    await quickPreviewCase(fixture, DESKTOP_LIGHT, { focus: false, label: "1280-plain" })
    await quickPreviewCase(fixture, DESKTOP_LIGHT, { focus: false, max: true, label: "1280-max" })
    await quickPreviewCase(fixture, MOBILE_LIGHT, { focus: false, label: "390-mobile-light" })
    await quickPreviewCase(fixture, MOBILE_DARK, { focus: false, label: "390-mobile-dark" })
  } finally {
    await fixture.close()
  }
})

async function previewAtBottomCase(fixture: PreviewFixture): Promise<void> {
  await resetPosition(fixture.running)
  const browser = await bootBrowser(fixture.scratch, "atbottom-preview")
  let page: PageContext | undefined
  try {
    page = await openTimeline(browser.devtools, fixture.running, DESKTOP_LIGHT)
    await page.waitFor(`document.body.dataset.conn === "live"`, 10_000)
    await openFocusWork(page)
    await sendEndKey(page)
    const beforeSaved = await waitPosition(fixture.running, (position: Record<string, any>) => position.atBottom === true && position.anchor !== null && position.seenThroughSeq !== null, 8_000)
    const newestBefore = Number(beforeSaved.seenThroughSeq)
    await clickPreviewCard(page, true)
    await waitPreviewOpen(page)
    await sleep(180)
    const openVisible = await visibleOf(page)
    assert.ok(Number(openVisible.gap) <= 1, `preview open at bottom keeps gap=${openVisible.gap}`)
    await sleep(760)
    const openSaved = await waitPosition(fixture.running, (position: Record<string, any>) => position.atBottom === true && position.anchor !== null && position.revision > beforeSaved.revision, 6_000)
    assert.equal(openSaved.atBottom, true, "preview open keeps atBottom typed true")
    await closePreviewPanel(page)
    const appended = appendUnread(fixture.running, "atbottom-follow", 1)
    await page.waitFor(`Array.from(document.querySelectorAll('#rows .row')).some((row) => (row.textContent || '').includes('未读新消息标记 atbottom-follow'))`, 10_000)
    await sleep(700)
    const followed = await visibleOf(page, "未读新消息标记 atbottom-follow")
    assert.ok(Number(followed.gap) <= 1, `bottom/follow stayed stuck after append gap=${followed.gap}`)
    const afterAppend = await waitPosition(fixture.running, (position: Record<string, any>) => position.atBottom === true && Number(position.seenThroughSeq) >= appended, 6_000)
    assert.ok(Number(afterAppend.seenThroughSeq) > newestBefore)
    console.log("SCROLLFIX_ATBOTTOM", JSON.stringify({ beforeRevision: beforeSaved.revision, openRevision: openSaved.revision, openGap: openVisible.gap, appended, afterSeen: afterAppend.seenThroughSeq, followGap: followed.gap }))
    await shot(page, "preview-atbottom-follow.png")
    assert.deepEqual(consoleErrors(browser.devtools.events, 0), [], "atbottom console clean")
  } finally {
    if (page) await page.close().catch(() => {})
    await browser.close().catch(() => {})
  }
}

test("preview layout changes at bottom keep atBottom typed true and stick to appended messages", { timeout: 120_000 }, async () => {
  const fixture = await startPreviewFixture()
  try {
    await previewAtBottomCase(fixture)
  } finally {
    await fixture.close()
  }
})

async function seedStaleCursor(fixture: PreviewFixture): Promise<{ oldPosition: Record<string, any>; latestBefore: number }> {
  const seeded = openSession("main", { home: fixture.running.ctx.agentHome })
  const latestBefore = seeded.lastSeq()
  seeded.close()
  await resetPosition(fixture.running)
  const base = await getPosition(fixture.running)
  const response = await fetch(`${fixture.running.url}/api/v1/agent/reading-position`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ revision: base.revision, anchor: { seq: Math.max(1, latestBefore - 12), offsetRatio: 0.5 }, atBottom: true, scrollRatio: 0.9, seenThroughSeq: latestBefore, origin: { deviceId: "reader-device", tabId: "reader-tab" } }),
    signal: AbortSignal.timeout(5_000),
  })
  const text = await response.text()
  assert.equal(response.status, 200, text)
  const oldPosition = JSON.parse(text) as Record<string, any>
  await releaseIfOwner(fixture.running, oldPosition)
  assert.equal((await getPosition(fixture.running)).ownerActive, false, "old cursor starts unowned")
  return { oldPosition, latestBefore }
}

async function expectBottomAcrossStaleReplays(fixture: PreviewFixture, page: PageContext, oldPosition: Record<string, any>): Promise<{ newestInjected: number; putsBefore: number }> {
  const opened = await visibleOf(page, "未读新消息标记 stale-remote")
  assert.ok(Number(opened.gap) <= 1, `reader opens at bottom gap=${opened.gap}`)
  const newestInjected = appendUnread(fixture.running, "stale-remote", 2)
  await page.waitFor(`Array.from(document.querySelectorAll('#rows .row')).some((row) => (row.textContent || '').includes('未读新消息标记 stale-remote 回答 2'))`, 10_000)
  await sleep(650)
  const atBottom = await visibleOf(page, "未读新消息标记 stale-remote")
  assert.ok(Number(atBottom.gap) <= 1, `reader stayed at bottom after append gap=${atBottom.gap}`)
  assert.ok(Number(atBottom.maxSeq) >= newestInjected)
  assert.equal((await getPosition(fixture.running)).revision, oldPosition.revision, "reader append did not write server cursor")
  const putsBefore = (await probeOf(page)).puts.length
  await page.evaluate(`(() => { window.dispatchEvent(new Event('popstate')); return true })()`)
  await sleep(550)
  const afterPop = await visibleOf(page, "未读新消息标记 stale-remote")
  assert.ok(Number(afterPop.gap) <= 1, `old remote resync did not jump away from bottom gap=${afterPop.gap}`)
  await hidePage(page)
  await sleep(220)
  await showPage(page)
  await sleep(750)
  const afterVisible = await visibleOf(page, "未读新消息标记 stale-remote")
  assert.ok(Number(afterVisible.gap) <= 1, `visible resync kept bottom gap=${afterVisible.gap}`)
  assert.equal((await getPosition(fixture.running)).revision, oldPosition.revision, "stale visibility resync left old server cursor")
  await page.evaluate(`(() => {
    const position = { sessionId: 'main', revision: ${oldPosition.revision}, anchor: ${JSON.stringify(oldPosition.anchor)}, atBottom: true, scrollRatio: 1, seenThroughSeq: ${Number(oldPosition.seenThroughSeq)}, updatedAt: '2020-01-01T00:00:00.000Z', origin: { deviceId: 'other-device', tabId: 'other-tab' }, ownerId: '', ownerEpoch: ${Number(oldPosition.ownerEpoch || 0)}, ownerActive: false }
    const channel = new BroadcastChannel('ctrl.reading.position')
    channel.postMessage({ type: 'reading.position', position, broadcastAt: Date.now() })
    channel.close()
    return true
  })()`)
  await sleep(650)
  const afterBroadcast = await visibleOf(page, "未读新消息标记 stale-remote")
  assert.ok(Number(afterBroadcast.gap) <= 1, `old broadcast timestamp did not move reader gap=${afterBroadcast.gap}`)
  assert.equal((await probeOf(page)).puts.length, putsBefore, "reader wrote no cursor during stale replay")
  console.log("SCROLLFIX_STALE_IGNORED", JSON.stringify({ reopenGap: opened.gap, appendGap: atBottom.gap, popGap: afterPop.gap, visibleGap: afterVisible.gap, broadcastGap: afterBroadcast.gap, oldRevision: oldPosition.revision }))
  return { newestInjected, putsBefore }
}

async function expectNewerRemoteFollow(fixture: PreviewFixture, page: PageContext, oldPosition: Record<string, any>, newestInjected: number): Promise<void> {
  const targetRow = await page.evaluate<number>(`(() => {
    const rows = Array.from(document.querySelectorAll('#rows .row[data-seq]')).filter((row) => !row.classList.contains('row-pending') && row.getBoundingClientRect().height > 0.5)
    return Number(rows[Math.max(0, rows.length - 25)].dataset.seq)
  })()`)
  const response = await fetch(`${fixture.running.url}/api/v1/agent/reading-position`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ revision: oldPosition.revision, anchor: { seq: targetRow, offsetRatio: 0.4 }, atBottom: false, scrollRatio: 0.4, seenThroughSeq: newestInjected, origin: { deviceId: "other-device", tabId: "other-tab" } }),
    signal: AbortSignal.timeout(5_000),
  })
  assert.equal(response.status, 200, await response.text())
  const deadline = Date.now() + 5_000
  let followed: Record<string, any> = {}
  while (Date.now() < deadline) {
    followed = await visibleOf(page, "未读新消息标记 stale-remote")
    if (followed.anchor && Math.abs(Number(followed.anchor.seq) - targetRow) <= 2 && Number(followed.gap) > 60) break
    await sleep(80)
  }
  assert.ok(followed.anchor && Math.abs(Number(followed.anchor.seq) - targetRow) <= 2, `newer remote cursor still follows target=${targetRow} visible=${JSON.stringify(followed.anchor)}`)
  console.log("SCROLLFIX_STALE_FOLLOW", JSON.stringify({ oldRevision: oldPosition.revision, oldSeen: oldPosition.seenThroughSeq, newestInjected, followedSeq: followed.anchor?.seq, targetRow }))
}

test("stale remote cursor and resync never pull a reader away from the latest bottom", { timeout: 240_000 }, async () => {
  const fixture = await startPreviewFixture()
  let browser: Browser | undefined
  let page: PageContext | undefined
  try {
    const { oldPosition } = await seedStaleCursor(fixture)
    browser = await bootBrowser(fixture.scratch, "stale-remote")
    page = await openTimeline(browser.devtools, fixture.running, DESKTOP_LIGHT)
    await page.waitFor(`document.body.dataset.conn === "live"`, 10_000)
    await installProbe(page)
    const { newestInjected } = await expectBottomAcrossStaleReplays(fixture, page, oldPosition)
    await expectNewerRemoteFollow(fixture, page, oldPosition, newestInjected)
    await shot(page, "stale-remote-followed.png")
  } finally {
    if (page) await page.close().catch(() => {})
    if (browser) await browser.close().catch(() => {})
    await fixture.close()
  }
})
