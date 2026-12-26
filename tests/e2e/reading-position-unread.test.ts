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
test("offline new messages restore the last read anchor instead of jumping to the newest bottom", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  let page: PageContext | undefined
  try {
    const left = await readAtBottomAndLeave(fixture, DESKTOP_LIGHT)
    const newest = injectUnread(fixture.running, 4)
    const serverBefore = await getPosition(fixture.running)
    page = await openTimeline(fixture.devtools, fixture.running, DESKTOP_LIGHT)
    await sleep(500)
    const restored = await visibleOf(page)
    await shot(page, "r2-01-offline-unread-restored.png")
    assert.ok(restored && restored.anchor, `restored visible anchor ${JSON.stringify(restored)}`)
    assert.ok(Number(restored.gap) > 60, `restored away from newest bottom gap=${restored.gap} scrollTop=${restored.scrollTop}`)
    assert.ok(Number(restored.visibleNew) === 0, `new messages stay below the fold unread ${JSON.stringify(restored)} left=${JSON.stringify(left.before)}`)
    assert.ok(Math.abs(Number(restored.anchor.seq) - Number(left.before.anchor.seq)) <= 2, `restored anchor seq ${restored.anchor.seq} matches left anchor ${left.before.anchor.seq}`)
    assert.equal(restored.jumpPillHidden, false, `unread jump pill is visible count=${restored.jumpPillCount}`)
    assert.match(restored.jumpPillCount, /\d+ 条新消息/)
    const serverAfter = await getPosition(fixture.running)
    assert.equal(serverAfter.revision, serverBefore.revision, "reopening does not write a new cursor")
    assert.equal(serverAfter.ownerId, "", "reopening does not auto claim ownership")
    assert.equal(serverAfter.seenThroughSeq, left.lastSeq, `saved seenThroughSeq stays at the last read message ${left.lastSeq}`)
    assert.ok(serverBefore.anchor !== null, "bottom position persists a concrete anchor")
    assert.ok(Number(serverBefore.seenThroughSeq) < newest, "offline new messages never advance seenThroughSeq")
    const liveNewest = appendUnread(fixture.running, "live", 1)
    await page.waitFor(`Array.from(document.querySelectorAll('#rows .row')).some((row) => (row.textContent || '').includes('未读新消息标记 live 回答 1'))`, 10_000)
    await sleep(420)
    const live = await visibleOf(page)
    assert.ok(Number(live.gap) > 60, `live append behind a restored old anchor does not pull bottom gap=${live.gap}`)
    assert.ok(Math.abs(Number(live.scrollTop) - Number(restored.scrollTop)) <= 2, `live append keeps viewport top ${restored.scrollTop} -> ${live.scrollTop}`)
    assert.ok(Number(live.visibleNew) === 0, `live unread stays below fold ${JSON.stringify(live)}`)
    const afterLive = await getPosition(fixture.running)
    assert.equal(afterLive.revision, serverBefore.revision, "live append behind detached view does not write")
    assert.equal(afterLive.seenThroughSeq, left.lastSeq, "live unread does not advance seenThroughSeq")
    assert.ok(liveNewest > newest)
    await shot(page, "r2-02-offline-unread-live-append.png")
    for (let round = 1; round <= 10; round += 1) {
      await page.devtools.send("Page.reload", {}, page.sessionId)
      await page.waitFor(`!document.getElementById('timeline').classList.contains('is-booting') && document.querySelectorAll('#rows .row[data-seq]').length >= 80`, 25_000)
      await sleep(260)
      const again = await visibleOf(page)
      assert.ok(Number(again.gap) > 60, `reload ${round} stays away from bottom gap=${again.gap}`)
      assert.ok(Number(again.visibleNew) === 0, `reload ${round} keeps new messages below fold`)
      assert.ok(Math.abs(Number(again.anchor.seq) - Number(left.before.anchor.seq)) <= 2, `reload ${round} anchor ${again.anchor.seq} near ${left.before.anchor.seq}`)
      assert.equal(again.jumpPillHidden, false, `reload ${round} shows unread pill`)
      const serverReload = await getPosition(fixture.running)
      assert.equal(serverReload.revision, serverBefore.revision, `reload ${round} does not write`)
      assert.equal(serverReload.ownerId, "", `reload ${round} does not auto claim`)
    }
    await shot(page, "r2-03-offline-unread-after-reloads.png")
  } finally {
    if (page) await page.close()
    await fixture.close()
  }
})

test("online owner bottom follow advances seenThroughSeq while hidden freezes it until manual resume", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  let page: PageContext | undefined
  try {
    const left = await readAtBottomAndLeave(fixture, DESKTOP_LIGHT)
    page = await openTimeline(fixture.devtools, fixture.running, DESKTOP_LIGHT)
    await page.waitFor(`document.body.dataset.conn === "live"`, 10_000)
    await sendEndKey(page)
    const claimed = await waitPosition(fixture.running, (position) => position.ownerId !== "" && position.ownerActive === true && position.atBottom === true && position.seenThroughSeq === left.lastSeq, 6_000)
    const onlineNewest = appendUnread(fixture.running, "online", 2)
    await page.waitFor(`Array.from(document.querySelectorAll('#rows .row')).some((row) => (row.textContent || '').includes('未读新消息标记 online 回答 2'))`, 10_000)
    const advanced = await waitPosition(fixture.running, (position) => position.revision > claimed.revision && position.atBottom === true && position.seenThroughSeq === onlineNewest && Boolean(position.anchor), 10_000)
    await page.waitFor(`document.getElementById('timeline').scrollHeight - document.getElementById('timeline').clientHeight - document.getElementById('timeline').scrollTop <= 1`, 6_000)
    assert.ok(Number(advanced.anchor.seq) > Number(left.before.anchor.seq), "online bottom follow persisted a newer concrete anchor")
    await shot(page, "r2-04-owner-online-bottom-follow.png")
    await hidePage(page)
    const hiddenNewest = appendUnread(fixture.running, "hidden", 2)
    await sleep(1_300)
    const frozen = await getPosition(fixture.running)
    assert.equal(frozen.revision, advanced.revision, "hidden owner never writes while new messages arrive")
    assert.equal(frozen.seenThroughSeq, onlineNewest, "hidden owner freezes seenThroughSeq")
    assert.ok(hiddenNewest > onlineNewest)
    const expired = await waitPosition(fixture.running, (position) => position.ownerActive === false, 16_000)
    assert.equal(expired.revision, advanced.revision, "lease expiry keeps the frozen cursor")
    await showPage(page)
    await page.waitFor(`Array.from(document.querySelectorAll('#rows .row')).some((row) => (row.textContent || '').includes('未读新消息标记 hidden 回答 2'))`, 10_000)
    await sleep(500)
    const returned = await visibleOf(page, "未读新消息标记 hidden")
    await shot(page, "r2-05-owner-hidden-return-unread.png")
    assert.ok(Number(returned.gap) > 60, `returning hidden owner stops at old anchor gap=${returned.gap}`)
    assert.ok(Number(returned.visibleNew) === 0, `hidden new messages stay unread below fold ${JSON.stringify(returned)}`)
    assert.ok(Math.abs(Number(returned.anchor.seq) - Number(advanced.anchor.seq)) <= 3, `returned anchor ${returned.anchor.seq} near saved ${advanced.anchor.seq}`)
    assert.equal(returned.jumpPillHidden, false, "returning hidden owner shows unread pill")
    const afterReturn = await getPosition(fixture.running)
    assert.equal(afterReturn.revision, advanced.revision, "returning from hidden does not write")
    assert.equal(afterReturn.seenThroughSeq, onlineNewest, "returning from hidden does not advance seenThroughSeq")
    assert.equal(afterReturn.ownerActive, false, "returning from hidden does not auto claim")
    await scrollDownToBottom(page, DESKTOP_LIGHT)
    const resumed = await waitPosition(fixture.running, (position) => position.revision > advanced.revision && position.atBottom === true && position.ownerActive === true && position.seenThroughSeq === hiddenNewest, 10_000)
    assert.ok(Boolean(resumed.anchor), "manual return to bottom persists anchor")
    await page.waitFor(`document.getElementById('timeline').scrollHeight - document.getElementById('timeline').clientHeight - document.getElementById('timeline').scrollTop <= 1`, 5_000)
    await shot(page, "r2-06-owner-manual-bottom-resumed.png")
  } finally {
    if (page) await page.close()
    await fixture.close()
  }
})

test("two offline returns stay on the shared read anchor until one manually scrolls to bottom and the other follows read-only", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  let browserA: Browser | undefined
  let browserB: Browser | undefined
  let pageA: PageContext | undefined
  let pageB: PageContext | undefined
  try {
    browserA = await bootBrowser(fixture.scratch, "a")
    browserB = await bootBrowser(fixture.scratch, "b")
    const left = await readAtBottomAndLeave(fixture, DESKTOP_LIGHT, browserA.devtools)
    const newest = injectUnread(fixture.running, 3)
    const serverBefore = await getPosition(fixture.running)
    pageA = await openTimeline(browserA.devtools, fixture.running, DESKTOP_LIGHT)
    pageB = await openTimeline(browserB.devtools, fixture.running, MOBILE_DARK)
    await installProbe(pageB)
    await sleep(500)
    const va = await visibleOf(pageA)
    const vb = await visibleOf(pageB)
    await shot(pageA, "r2-07-double-return-a.png")
    await shot(pageB, "r2-08-double-return-b.png")
    for (const [label, view] of [["A", va], ["B", vb]] as Array<[string, Record<string, any>]>) {
      assert.ok(view && view.anchor, `${label} restored anchor`)
      assert.ok(Number(view.gap) > 60, `${label} stays away from bottom gap=${view.gap}`)
      assert.ok(Number(view.visibleNew) === 0, `${label} keeps new messages below fold`)
      assert.ok(Math.abs(Number(view.anchor.seq) - Number(left.before.anchor.seq)) <= 3, `${label} anchor ${view.anchor.seq} near ${left.before.anchor.seq}`)
      assert.equal(view.jumpPillHidden, false, `${label} shows unread pill ${view.jumpPillCount}`)
    }
    await sleep(700)
    const still = await getPosition(fixture.running)
    assert.equal(still.revision, serverBefore.revision, "both returns leave cursor revision untouched")
    assert.equal(still.ownerId, "", "both returns leave ownership unclaimed")
    assert.equal(still.seenThroughSeq, left.lastSeq, "both returns keep seenThroughSeq frozen")
    const aId = await originOf(pageA)
    await scrollDownToBottom(pageA, DESKTOP_LIGHT)
    const advanced = await waitPosition(fixture.running, (position) => position.ownerId === aId && position.ownerActive === true && position.revision > serverBefore.revision && position.atBottom === true && position.seenThroughSeq === newest, 10_000)
    await pageB.waitFor(`document.getElementById('timeline').scrollHeight - document.getElementById('timeline').clientHeight - document.getElementById('timeline').scrollTop <= 1`, 8_000)
    const vbAfter = await visibleOf(pageB)
    assert.ok(Number(vbAfter.gap) <= 1, `reader B followed A to bottom gap=${vbAfter.gap}`)
    assert.equal(vbAfter.jumpPillHidden, true, "reader B hides unread pill after follow")
    await sleep(450)
    const probeB = await probeOf(pageB)
    assert.equal(probeB.puts.length, 0, "reader B performed zero PUT writes")
    assert.equal(probeB.posts.length, 0, "reader B did not auto claim ownership")
    assert.ok(Math.abs(Number(advanced.anchor.seq)) > 0)
    await shot(pageA, "r2-09-double-a-owner-bottom.png")
    await shot(pageB, "r2-10-double-b-follower-bottom.png")
  } finally {
    if (pageA) await pageA.close()
    if (pageB) await pageB.close()
    if (browserA) await browserA.close()
    if (browserB) await browserB.close()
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

