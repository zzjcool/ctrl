import assert from "node:assert/strict"
import { mkdir, mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { openSession } from "../../src/engine/durable.ts"
import { makeAssistantMessage, makeFocusNotice, makeToolCall, makeToolResult, makeUserMessage } from "../../src/engine/log.ts"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { __resetAgentSessionCacheForTests } from "../../src/server/agent-routes.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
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
import {
  DESKTOP_DARK,
  DESKTOP_LIGHT,
  MOBILE_DARK,
  MOBILE_LIGHT,
  PROGRESS_SHOT_DIR,
  SHOT_DIR,
  appendProgressUnread,
  appendUnread,
  bootBrowser,
  bringRowFraction,
  bringRowReadableNearBottom,
  getPosition,
  hidePage,
  idleLlm,
  injectUnread,
  installProbe,
  openTimeline,
  originOf,
  postAction,
  probeOf,
  progressShot,
  readAtBottomAndLeave,
  releaseIfOwner,
  resetPosition,
  rowMetricsOf,
  scrollDownToBottom,
  scrollUpTrusted,
  sendEndKey,
  sendHomeKey,
  showPage,
  shot,
  startFixture,
  tempDir,
  timelineRect,
  touchDrag,
  visibleOf,
  visibleScript,
  visibleUnreadCount,
  waitPillCount,
  waitPosition,
  waitSeqRow,
  wheelBy,
} from "../support/reading-unread.ts"
import type { Browser, Config, Fixture } from "../support/reading-unread.ts"
test("reading new messages down from the divider decrements the pill one by one without reaching bottom", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  try {
    const bottom = await readAtBottomAndLeave(fixture, DESKTOP_LIGHT)
    const { lastSeq, specs } = appendProgressUnread(fixture.running)
    const page = await openTimeline(fixture.devtools, fixture.running, DESKTOP_LIGHT, 80)
    try {
      await page.waitFor(`Array.from(document.querySelectorAll('#rows .row[data-seq]')).some((row) => row.dataset.seq === '${lastSeq}')`, 15_000)
      await sleep(650)
      const initial = await visibleOf(page, "未读进度标记")
      assert.ok(initial, "initial unread state")
      assert.equal(initial.jumpPillHidden, false, `initial unread pill ${JSON.stringify(initial)}`)
      assert.equal(initial.jumpPillCount, "12 条新消息 · ", "initial unread pill counts 12 messages")
      const initialPosition = await getPosition(fixture.running)
      assert.equal(initialPosition.seenThroughSeq, bottom.saved.seenThroughSeq, "opening does not advance seenThroughSeq")
      assert.equal(initialPosition.ownerId, "", "opening unread restore does not auto claim")
      await progressShot(page, "after-initial-12.png")
      const startedAt = Date.now()
      const observations: Array<Record<string, any>> = []
      for (let index = 0; index < specs.length - 1; index += 1) {
        const target = specs[index]!
        const expected = specs.length - 1 - index
        await bringRowReadableNearBottom(page, target.seq)
        const beforeWait = await rowMetricsOf(page, target.seq)
        let pillMatched = true
        try {
          await page.waitFor(`document.getElementById('jump-pill-count').textContent === '${expected} 条新消息 · '`, 1_250)
        } catch {
          pillMatched = false
        }
        await sleep(180)
        const after = await visibleOf(page, "未读进度标记")
        const row = await rowMetricsOf(page, target.seq)
        const server = await getPosition(fixture.running)
        observations.push({
          readSeq: target.seq,
          expected,
          pillMatched,
          pillHidden: after?.jumpPillHidden,
          pillCount: after?.jumpPillCount,
          scrollTopBefore: Math.round(beforeWait.scrollTop * 100) / 100,
          scrollTopAfter: Math.round(row.scrollTop * 100) / 100,
          rowTop: Math.round(row.top * 10) / 10,
          boxBottom: Math.round(row.boxBottom * 10) / 10,
          gap: Math.round(row.gap * 10) / 10,
          serverSeen: server.seenThroughSeq,
          serverAnchor: server.anchor,
          ownerActive: server.ownerActive,
          elapsedMs: Date.now() - startedAt,
        })
        if (index === specs.length - 3) await progressShot(page, "after-pill-near-one-left.png")
      }
      console.log("UNREAD_PROGRESS_STEPS", JSON.stringify(observations))
      await progressShot(page, "after-read-11-of-12.png")
      assert.deepEqual(
        observations.map((item) => item.pillCount),
        specs.slice(0, -1).map((_, index) => `${specs.length - 1 - index} 条新消息 · `),
        `pill count did not decrement per read message ${JSON.stringify(observations)}`,
      )
      for (const item of observations) {
        assert.ok(Math.abs(item.scrollTopAfter - item.scrollTopBefore) <= 1, `count update moved scroll at seq ${item.readSeq}: ${JSON.stringify(item)}`)
        assert.ok(item.gap > 40, `reading updates must not jump to bottom: ${JSON.stringify(item)}`)
      }
      const last = specs[specs.length - 1]!
      await bringRowReadableNearBottom(page, last.seq)
      await sleep(900)
      const final = await visibleOf(page, "未读进度标记")
      const finalPosition = await getPosition(fixture.running)
      assert.equal(final?.jumpPillHidden, true, `pill hides after last unread is read ${JSON.stringify(final)}`)
      assert.equal(finalPosition.seenThroughSeq, last.seq, "server seenThroughSeq advances through the last read row")
      assert.ok(Number(final?.gap) > 40, `last message was read without jumping to bottom gap=${final?.gap}`)
      await progressShot(page, "after-final-after-read-last.png")
    } finally {
      await page.close()
    }
  } finally {
    await fixture.close()
  }
})


test("unread count ignores slivers, tops and fast skips, then tracks reads and live arrivals", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  let page: PageContext | undefined
  try {
    const bottom = await readAtBottomAndLeave(fixture, DESKTOP_LIGHT)
    const { lastSeq, specs } = appendProgressUnread(fixture.running)
    page = await openTimeline(fixture.devtools, fixture.running, DESKTOP_LIGHT, 80)
    try {
      await page.waitFor(`Array.from(document.querySelectorAll('#rows .row[data-seq]')).some((row) => row.dataset.seq === '${lastSeq}')`, 15_000)
      await sleep(650)
      assert.equal((await visibleOf(page, "未读进度标记"))?.jumpPillCount, "12 条新消息 · ", "initial count starts at 12")
      await sendHomeKey(page)
      await sleep(750)
      const atTop = await visibleOf(page, "未读进度标记")
      assert.equal(atTop?.jumpPillCount, "12 条新消息 · ", "scrolling to the top does not decrement unread messages")
      assert.equal((await getPosition(fixture.running)).seenThroughSeq, bottom.saved.seenThroughSeq, "top scroll keeps seen frozen")
      const first = specs[0]!.seq
      await bringRowFraction(page, first, 0.18)
      const sliver = await rowMetricsOf(page, first)
      assert.ok(Number(sliver.top) < Number(sliver.boxBottom) && Number(sliver.top) > Number(sliver.boxBottom) - Number(sliver.height) * 0.35, `row is a sliver ${JSON.stringify(sliver)}`)
      await sleep(520)
      assert.equal((await visibleOf(page, "未读进度标记"))?.jumpPillCount, "12 条新消息 · ", "a <50% sliver never counts as read")
      assert.equal((await getPosition(fixture.running)).seenThroughSeq, bottom.saved.seenThroughSeq, "sliver does not advance seenThroughSeq")
      await bringRowReadableNearBottom(page, first)
      const beforeWait = await rowMetricsOf(page, first)
      await waitPillCount(page, 11)
      const afterWait = await rowMetricsOf(page, first)
      assert.ok(Math.abs(Number(afterWait.scrollTop) - Number(beforeWait.scrollTop)) <= 1, "count update never scrolls the reader")
      await waitPosition(fixture.running, (position) => position.seenThroughSeq === first, 6_000)
      for (let index = 0; index < 4; index += 1) {
        await wheelBy(page, 280)
        await sleep(24)
      }
      await sleep(450)
      const afterBurst = await visibleOf(page, "未读进度标记")
      const burstServer = await getPosition(fixture.running)
      assert.equal(afterBurst?.jumpPillCount, "11 条新消息 · ", `fast skip does not drain skipped messages ${JSON.stringify(afterBurst)}`)
      assert.equal(burstServer.seenThroughSeq, first, "fast skip keeps the contiguous read boundary")
      assert.ok(Number(afterBurst?.gap) > 40, "fast skip did not hit bottom")
      const extraSession = openSession("main", { home: fixture.running.ctx.agentHome })
      const extraEvent = extraSession.append(makeAssistantMessage({ text: "未读进度标记 新增单条消息" }))
      const extra = extraEvent.seq
      extraSession.close()
      __resetAgentSessionCacheForTests()
      fixture.running.ctx.eventBus?.publish("events.append", { seq: extra })
      await page.waitFor(`Array.from(document.querySelectorAll('#rows .row[data-seq]')).some((row) => row.dataset.seq === '${extra}')`, 10_000)
      await waitPillCount(page, 12)
      assert.equal((await getPosition(fixture.running)).seenThroughSeq, first, "live arrival does not advance seenThroughSeq")
      const next = specs[1]!.seq
      await bringRowReadableNearBottom(page, next)
      await waitPillCount(page, 11)
      await waitPosition(fixture.running, (position) => position.seenThroughSeq === next, 6_000)
      const readSecond = await rowMetricsOf(page, next)
      assert.ok(Number(readSecond.gap) > 40, `reading second row stays off bottom gap=${readSecond.gap}`)
      await progressShot(page, "after-threshold-read.png")
      await releaseIfOwner(fixture.running, await getPosition(fixture.running))
      await page.close()
      page = await openTimeline(fixture.devtools, fixture.running, DESKTOP_LIGHT, 80)
      await page.waitFor(`Array.from(document.querySelectorAll('#rows .row[data-seq]')).some((row) => row.dataset.seq === '${extra}')`, 15_000)
      await sleep(650)
      const refreshed = await visibleOf(page, "未读进度标记")
      assert.equal(refreshed?.jumpPillCount, "11 条新消息 · ", "reload shows actual unread rows beyond seenThroughSeq")
      assert.equal(refreshed?.jumpPillHidden, false, "reload keeps unread pill")
      assert.equal((await getPosition(fixture.running)).seenThroughSeq, next, "reload does not advance seenThroughSeq")
      await progressShot(page, "after-reload-count.png")
    } finally {
      if (page) await page.close()
    }
  } finally {
    await fixture.close()
  }
})

test("hidden and offline views freeze unread count and resume decrementing only after active online reading", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  let page: PageContext | undefined
  try {
    const bottom = await readAtBottomAndLeave(fixture, DESKTOP_LIGHT)
    const { lastSeq, specs } = appendProgressUnread(fixture.running)
    page = await openTimeline(fixture.devtools, fixture.running, DESKTOP_LIGHT, 80)
    try {
      await page.waitFor(`Array.from(document.querySelectorAll('#rows .row[data-seq]')).some((row) => row.dataset.seq === '${lastSeq}')`, 15_000)
      await sleep(650)
      const first = specs[0]!.seq
      await hidePage(page)
      await bringRowReadableNearBottom(page, first)
      await sleep(650)
      const hiddenView = await visibleOf(page, "未读进度标记")
      assert.equal(hiddenView?.jumpPillCount, "12 条新消息 · ", "hidden reading never decrements unread")
      assert.equal((await getPosition(fixture.running)).seenThroughSeq, bottom.saved.seenThroughSeq, "hidden view keeps seen frozen")
      await showPage(page)
      await sleep(800)
      const returned = await visibleOf(page, "未读进度标记")
      assert.ok(Number(returned?.gap) > 60, `return restores last seen anchor gap=${returned?.gap}`)
      assert.equal(returned?.visibleNew, 0, "return keeps unread rows below fold")
      assert.equal(returned?.jumpPillCount, "12 条新消息 · ", "return restores full unread count")
      const afterReturn = await getPosition(fixture.running)
      assert.equal(afterReturn.revision, bottom.saved.revision, "return does not write")
      assert.equal(afterReturn.ownerActive, false, "return does not auto claim")
      await page.devtools.send("Network.enable", {}, page.sessionId)
      await page.devtools.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 }, page.sessionId)
      await sleep(180)
      assert.equal(await page.evaluate<boolean>(`navigator.onLine`), false, "browser is offline")
      await bringRowReadableNearBottom(page, first)
      await sleep(650)
      const offlineView = await visibleOf(page, "未读进度标记")
      assert.equal(offlineView?.jumpPillCount, "12 条新消息 · ", "offline reading never decrements unread")
      assert.equal((await getPosition(fixture.running)).seenThroughSeq, bottom.saved.seenThroughSeq, "offline view keeps seen frozen")
      await progressShot(page, "after-offline-frozen.png")
      await page.devtools.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, page.sessionId)
      await page.waitFor(`navigator.onLine === true`, 4_000)
      await sleep(800)
      await bringRowReadableNearBottom(page, first)
      await waitPillCount(page, 11, 6_000)
      await waitPosition(fixture.running, (position) => position.seenThroughSeq === first && position.ownerActive === true, 8_000)
      const read = await rowMetricsOf(page, first)
      assert.ok(Number(read.gap) > 40, `online reading after offline stays off bottom gap=${read.gap}`)
      await progressShot(page, "after-online-read-first.png")
    } finally {
      if (page) await page.close()
    }
  } finally {
    await fixture.close()
  }
})

test("owner reads sync count to a read-only follower and hand over ownership without overwriting", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  let browserA: Browser | undefined
  let browserB: Browser | undefined
  let pageA: PageContext | undefined
  let pageB: PageContext | undefined
  try {
    browserA = await bootBrowser(fixture.scratch, "sync-a")
    browserB = await bootBrowser(fixture.scratch, "sync-b")
    const bottom = await readAtBottomAndLeave(fixture, DESKTOP_LIGHT, browserA.devtools)
    const six = appendUnread(fixture.running, "multi", 3)
    pageA = await openTimeline(browserA.devtools, fixture.running, DESKTOP_LIGHT)
    pageB = await openTimeline(browserB.devtools, fixture.running, MOBILE_DARK)
    await installProbe(pageB)
    await waitSeqRow(pageA, six, 15_000)
    await waitSeqRow(pageB, six, 15_000)
    await sleep(650)
    assert.equal((await visibleOf(pageA))?.jumpPillCount, "6 条新消息 · ", "A starts with 6 unread")
    assert.equal((await visibleOf(pageB, "未读新消息标记"))?.jumpPillCount, "6 条新消息 · ", "B starts with 6 unread")
    const extra = appendUnread(fixture.running, "multi-extra", 1)
    await waitSeqRow(pageA, extra)
    await waitSeqRow(pageB, extra)
    await waitPillCount(pageA, 8)
    await waitPillCount(pageB, 8)
    assert.equal((await getPosition(fixture.running)).seenThroughSeq, bottom.saved.seenThroughSeq, "rendering arrivals never advances seen")
    const probeBefore = await probeOf(pageB)
    assert.equal(probeBefore.puts.length + probeBefore.posts.length, 0, "follower renders without claiming or writing")
    const unreadSeqs = await pageA.evaluate<number[]>(`Array.from(document.querySelectorAll('#rows .row[data-seq]')).map((row) => Number(row.dataset.seq)).filter((seq) => seq > ${bottom.saved.seenThroughSeq}).sort((a, b) => a - b)`)
    assert.ok(unreadSeqs.length >= 8, `unread sequence list ${JSON.stringify(unreadSeqs)}`)
    const firstSeq = unreadSeqs[0]!
    await bringRowReadableNearBottom(pageA, firstSeq)
    await waitPillCount(pageA, 7)
    await waitPosition(fixture.running, (position) => position.seenThroughSeq === firstSeq && position.ownerActive === true, 8_000)
    await waitPillCount(pageB, 7, 6_000)
    const viewB = await visibleOf(pageB, "未读新消息标记")
    assert.ok(Number(viewB?.gap) > 60, `follower count sync keeps its anchor gap=${viewB?.gap}`)
    assert.equal(viewB?.visibleNew, 0, "follower never shows unread rows prematurely")
    const probeAfterA = await probeOf(pageB)
    assert.equal(probeAfterA.puts.length + probeAfterA.posts.length, 0, "follower performs zero writes while following owner reads")
    await installProbe(pageA)
    const bOrigin = await originOf(pageB)
    const secondSeq = unreadSeqs[1]!
    await bringRowReadableNearBottom(pageB, secondSeq)
    await waitPillCount(pageB, 6)
    await waitPosition(fixture.running, (position) => position.seenThroughSeq === secondSeq && position.ownerId === bOrigin && position.ownerActive === true, 10_000)
    await waitPillCount(pageA, 6, 6_000)
    const probeA = await probeOf(pageA)
    assert.equal(probeA.puts.length + probeA.posts.length, 0, "demoted reader A writes nothing while B owns the scroll")
    const viewA = await visibleOf(pageA)
    assert.ok(Number(viewA?.gap) > 60, `A follows the shared count without jumping to bottom gap=${viewA?.gap}`)
    assert.equal(await visibleUnreadCount(pageA, secondSeq), 0, "A keeps remaining unread rows below fold")
    await progressShot(pageA, "after-multidevice-b-owner.png")
    await pageA.close()
    pageA = undefined
    const revision = (await getPosition(fixture.running)).revision
    pageA = await openTimeline(browserA.devtools, fixture.running, DESKTOP_DARK)
    await waitSeqRow(pageA, extra, 15_000)
    await sleep(700)
    const fresh = await visibleOf(pageA)
    assert.equal(fresh?.jumpPillCount, "6 条新消息 · ", "fresh reader tab restores the shared unread count")
    const afterFresh = await getPosition(fixture.running)
    assert.equal(afterFresh.revision, revision, "fresh reader tab does not write")
    assert.equal(afterFresh.seenThroughSeq, secondSeq, "fresh reader tab keeps shared seenThroughSeq")
    assert.equal(afterFresh.ownerId, bOrigin, "fresh reader tab does not steal ownership")
    await progressShot(pageA, "after-multidevice-fresh-reader.png")
  } finally {
    if (pageA) await pageA.close()
    if (pageB) await pageB.close()
    if (browserA) await browserA.close()
    if (browserB) await browserB.close()
    await fixture.close()
  }
})

test("mixed tool, focus, pending and partial rows count actual unread cards without drift", { timeout: 200_000 }, async () => {
  const fixture = await startFixture()
  let page: PageContext | undefined
  try {
    const bottom = await readAtBottomAndLeave(fixture, DESKTOP_LIGHT)
    const session = openSession("main", { home: fixture.running.ctx.agentHome })
    let last = 0
    try {
      last = session.append(makeUserMessage("混合未读标记 1 用户消息", undefined, "history")).seq
      last = session.append(makeToolCall({ callId: "mix-call-1", name: "read_file", args: { path: "/tmp/mixed.ts" } })).seq
      last = session.append(makeUserMessage("混合未读标记 hidden job", undefined, "job")).seq
      last = session.append(makeToolResult({ callId: "mix-call-1", name: "read_file", ok: true, output: "混合未读标记 工具输出" })).seq
      last = session.append(makeAssistantMessage({ text: "混合未读标记 3 普通回答" })).seq
      last = session.append(makeFocusNotice({ focusId: "foc-mix-1", kind: "done", title: "混合未读标记 4 Focus 更新", summary: "混合批处理摘要" })).seq
      last = session.append(makeUserMessage("混合未读标记 5 用户消息", undefined, "history")).seq
      last = session.append(makeAssistantMessage({ text: "混合未读标记 6 收尾回答" })).seq
    } finally {
      session.close()
    }
    fixture.running.ctx.eventBus?.publish("events.append", { seq: last })
    __resetAgentSessionCacheForTests()
    page = await openTimeline(fixture.devtools, fixture.running, DESKTOP_LIGHT, 80)
    try {
      await page.waitFor(`Array.from(document.querySelectorAll('#rows .row[data-seq]')).some((row) => row.dataset.seq === '${last}')`, 15_000)
      await sleep(650)
      const rowsInfo = await page.evaluate<Array<{ seq: number; type: string; text: string }>>(`Array.from(document.querySelectorAll('#rows .row[data-seq]')).map((row) => ({ seq: Number(row.dataset.seq), type: row.dataset.type || '', text: (row.textContent || '').slice(0, 120) })).filter((row) => row.seq > ${bottom.saved.seenThroughSeq}).sort((a, b) => a.seq - b.seq)`)
      const expected = rowsInfo.length
      assert.ok(expected >= 5, `mixed batch renders actual unread rows ${JSON.stringify(rowsInfo)}`)
      assert.ok(rowsInfo.some((row) => row.text.includes("工具输出")), "tool card is rendered")
      assert.ok(rowsInfo.some((row) => row.text.includes("Focus 更新")), "focus notice is rendered")
      const initial = await visibleOf(page, "混合未读标记")
      assert.equal(initial?.jumpPillCount, `${expected} 条新消息 · `, `mixed pill matches actual rendered unread rows ${JSON.stringify(rowsInfo)}`)
      assert.equal((await getPosition(fixture.running)).seenThroughSeq, bottom.saved.seenThroughSeq, "mixed batch does not advance seen")
      await page.evaluate(`(() => {
        const rows = document.getElementById('rows')
        const partial = document.createElement('div')
        partial.className = 'row row-agent row-partial'
        partial.dataset.seq = '900001'
        partial.textContent = '混合未读标记 partial 未落定'
        partial.id = 'mixed-partial'
        rows.appendChild(partial)
        const optimistic = document.createElement('div')
        optimistic.className = 'row row-user row-optimistic'
        optimistic.textContent = '混合未读标记 optimistic 待确认'
        optimistic.id = 'mixed-optimistic'
        rows.appendChild(optimistic)
        window.__ctrlReadingClampUnread()
        return true
      })()`)
      await sleep(160)
      assert.equal((await visibleOf(page, "混合未读标记"))?.jumpPillCount, `${expected + 1} 条新消息 · `, "the live reply counts once while the local optimistic row adds nothing")
      await page.evaluate(`(() => {
        const rows = document.getElementById('rows')
        const unread = Array.from(rows.querySelectorAll('.row[data-seq]')).filter((row) => Number(row.dataset.seq) > ${bottom.saved.seenThroughSeq})
        if (unread.length >= 2) rows.insertBefore(unread[1], unread[0])
        document.getElementById('mixed-partial').classList.remove('row-partial')
        return true
      })()`)
      await waitPillCount(page, expected + 1)
      await page.evaluate(`(() => {
        document.getElementById('mixed-partial')?.remove()
        document.getElementById('mixed-optimistic')?.remove()
        window.__ctrlReadingClampUnread()
        return true
      })()`)
      await waitPillCount(page, expected)
      assert.equal((await getPosition(fixture.running)).seenThroughSeq, bottom.saved.seenThroughSeq, "reorder, settle and removal never advance seen")
      const firstSeq = rowsInfo[0]!.seq
      await bringRowReadableNearBottom(page, firstSeq)
      await waitPillCount(page, expected - 1)
      await waitPosition(fixture.running, (position) => position.seenThroughSeq >= firstSeq, 6_000)
      assert.ok(Number((await rowMetricsOf(page, firstSeq)).gap) > 40, "mixed reading stays off bottom")
      await progressShot(page, "after-mixed-tool-focus-count.png")
    } finally {
      if (page) await page.close()
    }
  } finally {
    await fixture.close()
  }
})


test("legacy anchorless bottom cursor restores above newest messages with an unread pill and no write", { timeout: 180_000 }, async () => {
  const fixture = await startFixture()
  let page: PageContext | undefined
  try {
    const current = await getPosition(fixture.running)
    const response = await fetch(`${fixture.running.url}/api/v1/agent/reading-position`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ revision: current.revision, anchor: null, atBottom: true, scrollRatio: null, origin: { deviceId: "legacy-device", tabId: "legacy-tab" } }),
      signal: AbortSignal.timeout(5_000),
    })
    const legacyText = await response.text()
    assert.equal(response.status, 200, legacyText)
    const legacy = JSON.parse(legacyText) as Record<string, any>
    await postAction(fixture.running, { action: "release", ownerId: legacy.ownerId, ownerEpoch: legacy.ownerEpoch })
    await sleep(40)
    const newest = injectUnread(fixture.running, 3)
    const beforeOpen = await getPosition(fixture.running)
    assert.equal(beforeOpen.anchor, null)
    assert.equal(beforeOpen.seenThroughSeq, null)
    assert.equal(beforeOpen.atBottom, true)
    assert.equal(beforeOpen.latestSeq, newest)
    page = await openTimeline(fixture.devtools, fixture.running, DESKTOP_LIGHT)
    await sleep(500)
    const restored = await visibleOf(page)
    await shot(page, "r2-13-legacy-anchorless-unread.png")
    assert.ok(Number(restored.gap) > 60, `legacy row does not jump newest bottom gap=${restored.gap}`)
    assert.ok(Number(restored.visibleNew) === 0, `legacy restore keeps new messages below fold ${JSON.stringify(restored)}`)
    assert.equal(restored.jumpPillHidden, false, `legacy restore shows unread pill ${restored.jumpPillCount}`)
    assert.match(restored.jumpPillCount, /\d+ 条新消息/)
    const afterOpen = await getPosition(fixture.running)
    assert.equal(afterOpen.revision, beforeOpen.revision, "legacy reopen does not write")
    assert.equal(afterOpen.ownerId, "", "legacy reopen does not auto claim")
    assert.equal(afterOpen.seenThroughSeq, null, "legacy reopen never advances seenThroughSeq")
  } finally {
    if (page) await page.close()
    await fixture.close()
  }
})

test("mid-thread mobile position restores its exact read anchor with newer messages unread below", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  let page: PageContext | undefined
  try {
    await resetPosition(fixture.running)
    page = await openTimeline(fixture.devtools, fixture.running, MOBILE_DARK)
    await sendEndKey(page)
    const bottom = await waitPosition(fixture.running, (position) => position.atBottom === true && position.seenThroughSeq !== null, 6_000)
    await scrollUpTrusted(page, MOBILE_DARK)
    const mid = await waitPosition(fixture.running, (position) => position.revision > bottom.revision && position.atBottom === false && Boolean(position.anchor), 8_000)
    assert.equal(mid.seenThroughSeq, bottom.seenThroughSeq, "scrolling up keeps the seen-through high-water mark")
    const before = await visibleOf(page)
    assert.ok(Number(before.gap) > 60)
    await shot(page, "r2-11-mid-mobile-before-leave.png")
    await page.close()
    page = undefined
    await releaseIfOwner(fixture.running, await getPosition(fixture.running))
    const newest = injectUnread(fixture.running, 3)
    const beforeOpen = await getPosition(fixture.running)
    page = await openTimeline(fixture.devtools, fixture.running, MOBILE_DARK)
    await sleep(500)
    const restored = await visibleOf(page)
    await shot(page, "r2-12-mid-mobile-offline-unread.png")
    assert.ok(Number(restored.gap) > 60, `mid restore stays away from newest bottom gap=${restored.gap}`)
    assert.ok(Number(restored.visibleNew) === 0, "mid restore keeps new messages below fold")
    assert.ok(Math.abs(Number(restored.anchor.seq) - Number(mid.anchor.seq)) <= 2, `mid restore anchor ${restored.anchor.seq} near ${mid.anchor.seq}`)
    assert.ok(Math.abs(Number(restored.anchor.offsetRatio) - Number(mid.anchor.offsetRatio)) <= 0.2, "mid restore keeps inline ratio")
    assert.equal(restored.jumpPillHidden, false, `mid restore shows unread pill ${restored.jumpPillCount}`)
    assert.match(restored.jumpPillCount, /\d+ 条新消息/)
    const afterOpen = await getPosition(fixture.running)
    assert.equal(afterOpen.revision, beforeOpen.revision, "mid restore does not write")
    assert.equal(afterOpen.ownerId, "", "mid restore does not auto claim")
    assert.equal(afterOpen.seenThroughSeq, bottom.seenThroughSeq, "mid restore keeps frozen seenThroughSeq")
    assert.ok(newest > bottom.seenThroughSeq)
  } finally {
    if (page) await page.close()
    await fixture.close()
  }
})
