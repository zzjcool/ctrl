import assert from "node:assert/strict"
import { mkdir, mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { openSession } from "../../src/engine/durable.ts"
import { makeAssistantMessage, makeUserMessage } from "../../src/engine/log.ts"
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
      await progressShot(page, "before-initial-12.png")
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
        if (index === specs.length - 3) await progressShot(page, "before-pill-stuck-near-one-left.png")
      }
      console.log("UNREAD_PROGRESS_STEPS", JSON.stringify(observations))
      await progressShot(page, "before-read-11-of-12.png")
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
      await progressShot(page, "before-final-after-read-last.png")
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

