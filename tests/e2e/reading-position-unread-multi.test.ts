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
      assert.equal((await visibleOf(page, "混合未读标记"))?.jumpPillCount, `${expected + 1} 条新消息 · `, "partial is excluded while the optimistic pending row counts once")
      await page.evaluate(`(() => {
        const rows = document.getElementById('rows')
        const unread = Array.from(rows.querySelectorAll('.row[data-seq]')).filter((row) => Number(row.dataset.seq) > ${bottom.saved.seenThroughSeq})
        if (unread.length >= 2) rows.insertBefore(unread[1], unread[0])
        document.getElementById('mixed-partial').classList.remove('row-partial')
        return true
      })()`)
      await waitPillCount(page, expected + 2)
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

test("unread decrement works across all four viewport and theme configs without overflow or errors", { timeout: 240_000 }, async () => {
  const fixture = await startFixture()
  let page: PageContext | undefined
  try {
    const errorsFrom = fixture.devtools.events.length
    for (const config of [DESKTOP_LIGHT, DESKTOP_DARK, MOBILE_LIGHT, MOBILE_DARK]) {
      const bottom = await readAtBottomAndLeave(fixture, config)
      const newest = appendUnread(fixture.running, `matrix-${config.label}`, 3)
      page = await openTimeline(fixture.devtools, fixture.running, config, 80)
      try {
        await waitSeqRow(page, newest, 15_000)
        await sleep(650)
        assert.equal((await visibleOf(page))?.jumpPillCount, "6 条新消息 · ", `${config.label} starts at 6`)
        const seqs = await page.evaluate<number[]>(`Array.from(document.querySelectorAll('#rows .row[data-seq]')).map((row) => Number(row.dataset.seq)).filter((seq) => seq > ${bottom.saved.seenThroughSeq}).sort((a, b) => a - b)`)
        const firstSeq = seqs[0]!
        await bringRowReadableNearBottom(page, firstSeq)
        const before = await rowMetricsOf(page, firstSeq)
        await waitPillCount(page, 5)
        const after = await rowMetricsOf(page, firstSeq)
        assert.ok(Math.abs(Number(after.scrollTop) - Number(before.scrollTop)) <= 1, `${config.label} count update leaves scrollTop stable`)
        await waitPosition(fixture.running, (position) => position.seenThroughSeq === firstSeq && position.ownerActive === true, 8_000)
        const view = await visibleOf(page, "未读新消息标记")
        assert.ok(Number(view?.gap) > 40, `${config.label} reads without hitting bottom gap=${view?.gap}`)
        assert.equal(await page.evaluate<boolean>(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`), true, `${config.label} has no overflow`)
        await progressShot(page, `matrix-${config.label}-read5.png`)
      } finally {
        await page.close()
        page = undefined
        await sleep(200)
        await releaseIfOwner(fixture.running, await getPosition(fixture.running))
      }
    }
    assert.deepEqual(consoleErrors(fixture.devtools.events, errorsFrom), [], "all four configs stay console-clean")
  } finally {
    if (page) await page.close()
    await fixture.close()
  }
})
