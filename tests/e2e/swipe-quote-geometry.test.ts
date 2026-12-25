import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { openSession } from "../../src/engine/log.ts"
import { upsertFocus } from "../../src/memory/focus.ts"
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
} from "../support/cdp-page.ts"

const LONG_TEXT = `长消息排版检查：亮暗主题、工具卡与时间行都不重叠不溢出。`.repeat(14)
const SHORT_USER = "短消息：请检查左滑引用样式与高度"
const SHORT_ASSISTANT = "好的，这是一条单行回复。"

interface Fixture {
  root: string
  workspace: string
  profile: string
  running: RunningServer
  llm: FakeLlm
  devtools: Devtools
  url: string
  seqs: Record<string, number>
}

async function startFixture(): Promise<{ fixture: Fixture; chrome: ReturnType<typeof spawnChrome> }> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-swipe-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-swipe-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-swipe-chrome-"))
  const llm = await startFakeLlm()
  const running = await startServer({
    root,
    agent: "swipe-e2e",
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    env: { ...process.env, PI_DURABLE_API_KEY: "test-key", PI_DURABLE_BASE_URL: llm.url, PI_DURABLE_MODEL: "fake-model" },
  })
  seedFakePiAuth(running.ctx.root, llm.url)
  const db = running.ctx.memory.handle()
  assert.ok(db)
  upsertFocus(db, { id: "foc-swipe-one", title: "统一左滑引用几何", text: "检查引用操作区高度与圆角", state: "review", why: "等待核实" })
  const session = openSession("main", { home: running.ctx.agentHome })
  const user = session.appendUserMessage(SHORT_USER)
  const assistant = session.appendAssistantMessage({ text: SHORT_ASSISTANT })
  const longUser = session.appendUserMessage(LONG_TEXT)
  const longAssistant = session.appendAssistantMessage({ text: `长回复：${LONG_TEXT}`, thinking: "先检查亮暗主题，再整理长文本布局。" })
  const tool = session.appendToolCall({ callId: "swipe-tool-ok", name: "bash", args: { cmd: "echo quote" } })
  session.appendToolResult({ callId: "swipe-tool-ok", name: "bash", ok: true, output: "quote" })
  const toolFail = session.appendToolCall({ callId: "swipe-tool-fail", name: "bash", args: { cmd: "false" } })
  session.appendToolResult({ callId: "swipe-tool-fail", name: "bash", ok: false, output: "boom" })
  const error = session.appendError({ message: "执行失败", fatal: false })
  const note = session.appendCompaction({ summary: "压缩历史", firstKeptSeq: 1 })
  const notice = session.appendFocusNotice({ focusId: "foc-swipe-one", kind: "done", title: "统一左滑引用几何", summary: "已修复引用操作区高度和圆角" })
  const noticeLong = session.appendFocusNotice({ focusId: "foc-swipe-one", kind: "done", title: "长标题的 Focus 卡片高度变化", summary: LONG_TEXT.slice(0, 260) })
  const port = await freePort()
  const chrome = spawnChrome(profile, port, ["--hide-scrollbars"])
  const devtools = await connect(await waitForSocket(port))
  const fixture: Fixture = {
    root,
    workspace,
    profile,
    running,
    llm,
    devtools,
    url: `http://127.0.0.1:${running.port}/`,
    seqs: {
      user: user.seq,
      assistant: assistant.seq,
      longUser: longUser.seq,
      longAssistant: longAssistant.seq,
      tool: tool.seq,
      toolFail: toolFail.seq,
      error: error.seq,
      note: note.seq,
      notice: notice.seq,
      noticeLong: noticeLong.seq,
    },
  }
  return { fixture, chrome }
}

async function closeFixture(fixture: Fixture, chrome: ReturnType<typeof spawnChrome>): Promise<void> {
  await closeChrome(chrome)
  await fixture.llm.close()
  await fixture.running.close()
  await rmTree(fixture.root)
  await rmTree(fixture.workspace)
  await rmTree(fixture.profile)
}

async function touchStart(devtools: Devtools, page: PageContext, point: { x: number; y: number }, id: number): Promise<void> {
  await devtools.send(
    "Input.dispatchTouchEvent",
    { type: "touchStart", touchPoints: [{ x: point.x, y: point.y, id, radiusX: 4, radiusY: 4, force: 1 }] },
    page.sessionId,
  )
}

async function touchMove(devtools: Devtools, page: PageContext, point: { x: number; y: number }, id: number): Promise<void> {
  await devtools.send(
    "Input.dispatchTouchEvent",
    { type: "touchMove", touchPoints: [{ x: point.x, y: point.y, id, radiusX: 4, radiusY: 4, force: 1 }] },
    page.sessionId,
  )
}

async function touchEnd(devtools: Devtools, page: PageContext): Promise<void> {
  await devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, page.sessionId)
  await sleep(120)
}

async function tap(devtools: Devtools, page: PageContext, point: { x: number; y: number }, id: number): Promise<void> {
  await touchStart(devtools, page, point, id)
  await sleep(60)
  await touchEnd(devtools, page)
}

async function keyPress(devtools: Devtools, page: PageContext, key: string, code: string, keyCode: number): Promise<void> {
  const text = key === "Enter" ? "\r" : undefined
  await devtools.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: keyCode, ...(text === undefined ? {} : { text }) }, page.sessionId)
  await devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode }, page.sessionId)
  await sleep(160)
}

function pointOf(page: PageContext, selector: string): Promise<{ x: number; y: number }> {
  return page.evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) return null
    const rect = node.getBoundingClientRect()
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) }
  })()`)
}

function swipeFacts(page: PageContext, rowSelector: string): Promise<Record<string, any>> {
  return page.evaluate(`(() => {
    const row = document.querySelector(${JSON.stringify(rowSelector)})
    if (!row) return { missing: true }
    const action = row.querySelector('.row-quote-action')
    const body = row.querySelector(':scope > .row-body')
    const meta = row.querySelector(':scope > .row-meta')
    const card = body ? body.firstElementChild : null
    const inner = action ? action.querySelector('.row-quote-action-inner') : null
    const icon = action ? action.querySelector('.icon') : null
    const label = action ? action.querySelector('.row-quote-action-label') : null
    const rect = (el) => {
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
    }
    const actionStyle = action ? getComputedStyle(action) : null
    const innerStyle = inner ? getComputedStyle(inner) : null
    const cardStyle = card ? getComputedStyle(card) : null
    const rowStyle = getComputedStyle(row)
    const bodyStyle = body ? getComputedStyle(body) : null
    const actionRect = action ? action.getBoundingClientRect() : null
    const bodyRect = body ? body.getBoundingClientRect() : null
    const scaleMatch = actionStyle ? /^matrix\\(([^,]+),/u.exec(actionStyle.transform) : null
    return {
      open: row.classList.contains('is-swipe-open'),
      swiping: row.classList.contains('is-swiping'),
      armed: row.classList.contains('is-swipe-armed'),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      row: rect(row),
      body: rect(body),
      meta: rect(meta),
      card: card ? { ...rect(card), radius: cardStyle.borderRadius, state: card.dataset.state || '' } : null,
      bodyTransition: bodyStyle ? bodyStyle.transitionDuration : '',
      innerTransition: innerStyle ? innerStyle.transitionDuration : '',
      action: action ? {
        tag: action.tagName,
        tabIndex: action.tabIndex,
        text: action.textContent.trim(),
        icon: Boolean(action.querySelector('.icon')),
        ...rect(action),
        radius: actionStyle.borderRadius,
        radiusTopLeft: actionStyle.borderTopLeftRadius,
        radiusTopRight: actionStyle.borderTopRightRadius,
        radiusBottomLeft: actionStyle.borderBottomLeftRadius,
        radiusBottomRight: actionStyle.borderBottomRightRadius,
        scaleX: actionStyle.transform === "none" ? 1 : scaleMatch ? Number(scaleMatch[1]) : 0,
        gap: actionRect && bodyRect ? actionRect.left - bodyRect.right : null,
        opacity: Number(actionStyle.opacity),
        visibility: actionStyle.visibility,
        pointerEvents: actionStyle.pointerEvents,
        background: actionStyle.backgroundColor,
        color: actionStyle.color,
        inner: rect(inner),
        innerOpacity: innerStyle ? Number(innerStyle.opacity) : 0,
        iconRect: rect(icon),
        labelRect: rect(label),
      } : null,
    }
  })()`)
}

function assertSwipeGeometry(facts: Record<string, any>, label: string, full = true): void {
  assert.ok(facts.action, `${label} has a swipe action`)
  const action = facts.action
  const body = facts.body
  assert.equal(action.tag, "BUTTON", `${label} swipe action is a native button`)
  assert.ok(action.tabIndex >= 0, `${label} swipe action is keyboard focusable`)
  assert.ok(Math.abs(action.top - body.top) <= 0.5, `${label} action top matches the message/card top`)
  assert.ok(Math.abs(action.bottom - body.bottom) <= 0.5, `${label} action bottom matches the message/card bottom`)
  assert.ok(Math.abs(action.height - body.height) <= 0.5, `${label} action height matches the message/card height`)
  if (facts.card && facts.card.height >= 40) {
    assert.ok(Math.abs(action.top - facts.card.top) <= 0.5, `${label} action top matches the card top`)
    assert.ok(Math.abs(action.bottom - facts.card.bottom) <= 0.5, `${label} action bottom matches the card bottom`)
    assert.ok(Math.abs(action.height - facts.card.height) <= 0.5, `${label} action height matches the card height`)
  }
  const expectedRadius = facts.card && facts.card.radius && facts.card.radius !== "0px" ? facts.card.radius : "12px"
  assert.equal(action.radius, expectedRadius, `${label} action radius matches the card radius`)
  for (const corner of ["radiusTopLeft", "radiusTopRight", "radiusBottomLeft", "radiusBottomRight"]) {
    assert.equal(action[corner], expectedRadius, `${label} action ${corner} stays rounded like the card`)
  }
  assert.ok(action.gap >= 1.5 && action.gap <= 7, `${label} action keeps a soft gap from the card edge`)
  assert.ok(facts.meta.top >= action.bottom - 0.5, `${label} action never paints into the clock line`)
  assert.ok(action.left >= facts.row.left - 0.5 && action.right <= facts.row.right + 0.5, `${label} action stays inside the row`)
  assert.ok(facts.meta.left >= facts.row.left - 0.5 && facts.meta.right <= facts.row.right + 0.5, `${label} clock line stays visible inside the row`)
  assert.ok(action.inner, `${label} action has its content wrapper`)
  assert.ok(action.iconRect && action.labelRect, `${label} action renders icon and label`)
  assert.ok(action.inner.left >= action.left - 0.5 && action.inner.right <= action.right + 0.5, `${label} action content stays inside the rounded block width`)
  assert.ok(action.inner.top >= action.top - 0.5 && action.inner.bottom <= action.bottom + 0.5, `${label} action content stays inside the rounded block height`)
  if (full) {
    assert.ok(action.innerOpacity > 0.01, `${label} open action shows its icon and label`)
    assert.ok(Math.abs((action.inner.left + action.inner.right) / 2 - (action.left + action.right) / 2) <= 1, `${label} action content centers horizontally in the action`)
    assert.ok(Math.abs((action.inner.top + action.inner.bottom) / 2 - (action.top + action.bottom) / 2) <= 1, `${label} action content centers vertically in the action`)
    const icon = action.iconRect
    const text = action.labelRect
    assert.ok(icon.top >= action.top - 0.5 && icon.bottom <= action.bottom + 0.5, `${label} icon stays inside the action height`)
    assert.ok(text.top >= action.top - 0.5 && text.bottom <= action.bottom + 0.5, `${label} label stays inside the action height`)
    const sameRow = Math.abs((icon.top + icon.bottom) / 2 - (text.top + text.bottom) / 2) <= 1
    const sameColumn = Math.abs((icon.left + icon.right) / 2 - (text.left + text.right) / 2) <= 1
    assert.ok(sameRow || sameColumn, `${label} icon and label align on a shared center line`)
  }
  assert.notEqual(action.background, "rgba(0, 0, 0, 0)", `${label} action paints its accent ground`)
  assert.notEqual(action.color, "rgba(0, 0, 0, 0)", `${label} action ink uses the accent token`)
}

async function ready(page: PageContext, fixture: Fixture): Promise<void> {
  const selectors = Object.entries(fixture.seqs)
    .filter(([key]) => key !== "noticeLong")
    .map(([, seq]) => `.row[data-seq="${seq}"]`)
    .join(", ")
  await page.waitFor(`document.querySelectorAll(${JSON.stringify(selectors)}).length >= 9 && document.querySelector('.row-tool[data-seq="${fixture.seqs.toolFail}"] .tool[data-state="fail"]')`)
  await page.evaluate(`document.getElementById('timeline').style.scrollBehavior = 'auto'; true`)
  await page.waitFor(`document.querySelector('.row[data-seq="${fixture.seqs.noticeLong}"]')`)
  await sleep(250)
}

async function setTheme(page: PageContext, theme: "light" | "dark"): Promise<void> {
  await page.setColorScheme(theme)
  await page.evaluate(`(() => { document.documentElement.dataset.theme = ${JSON.stringify(theme)}; document.documentElement.dataset.themeMode = ${JSON.stringify(theme)}; return true })()`)
  await sleep(140)
}

async function clearComposer(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    const input = document.getElementById('input')
    if (document.activeElement && typeof document.activeElement.blur === 'function') document.activeElement.blur()
    input.value = ''
    input.setSelectionRange(0, 0)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  await sleep(160)
}

function composerSpans(page: PageContext): Promise<string[]> {
  return page.evaluate<string[]>(`Array.from(document.querySelectorAll('#composer-mirror span')).map((span) => span.textContent || '')`)
}

async function checkRowProgress(fixture: Fixture, page: PageContext, item: { key: string; selector: string }, id: number): Promise<void> {
  await page.evaluate(`(() => {
    window.getSelection()?.removeAllRanges()
    const row = document.querySelector(${JSON.stringify(item.selector)})
    row.scrollIntoView({ block: 'center', behavior: 'instant' })
    return true
  })()`)
  await sleep(120)
  const start = await page.evaluate<{ x: number; y: number }>(`(() => {
    const row = document.querySelector(${JSON.stringify(item.selector)})
    const rect = row.querySelector(':scope > .row-body').getBoundingClientRect()
    return { x: Math.round(rect.left + Math.min(rect.width * 0.72, rect.width - 40)), y: Math.round(rect.top + Math.min(40, Math.max(16, rect.height / 2))) }
  })()`)
  await touchStart(fixture.devtools, page, start, id)
  await touchMove(fixture.devtools, page, { x: start.x - 16, y: start.y }, id)
  await sleep(35)
  let firstBackground = ""
  const widths: number[] = []
  const scales: number[] = []
  const opacities: number[] = []
  for (const progress of [0.1, 0.25, 0.5, 0.75, 1]) {
    const distance = Math.round(64 * progress)
    await touchMove(fixture.devtools, page, { x: start.x - distance, y: start.y }, id)
    await sleep(55)
    const facts = await swipeFacts(page, item.selector)
    const label = `${item.key} ${Math.round(progress * 100)}%`
    assert.equal(facts.swiping, true, `${label} stays in the drag state while held`)
    assert.equal(facts.open, false, `${label} does not snap open before release`)
    assertSwipeGeometry(facts, label, false)
    assert.equal(facts.action.visibility, "visible", `${label} reveals the action immediately`)
    assert.equal(facts.action.pointerEvents, "none", `${label} mid-drag action never takes clicks`)
    assert.equal(facts.action.opacity, 1, `${label} action ground never fades with progress`)
    assert.ok(facts.action.width > 0.5, `${label} shows a rounded quote block`)
    assert.ok(facts.action.innerOpacity > 0.15, `${label} keeps the quote content visible while fading in`)
    if (progress === 0.1) firstBackground = facts.action.background
    if (progress >= 0.5) {
      assert.equal(facts.armed, true, `${label} past half arms the action`)
      assert.notEqual(facts.action.background, firstBackground, `${label} armed action deepens its ground`)
    } else {
      assert.equal(facts.armed, false, `${label} below half is not armed`)
      assert.equal(facts.action.background, firstBackground, `${label} below half keeps the resting accent ground`)
    }
    const icon = facts.action.iconRect
    const text = facts.action.labelRect
    for (const part of [facts.action.inner, icon, text]) {
      assert.ok(part.left >= facts.action.left - 0.5 && part.right <= facts.action.right + 0.5, `${label} quote content stays inside the rounded block width`)
    }
    assert.ok(Math.abs((facts.action.inner.left + facts.action.inner.right) / 2 - (facts.action.left + facts.action.right) / 2) <= 1, `${label} quote content centers in the rounded block`)
    assert.ok(icon.top >= facts.action.top - 0.5 && icon.bottom <= facts.action.bottom + 0.5, `${label} icon never overflows the card height`)
    assert.ok(text.top >= facts.action.top - 0.5 && text.bottom <= facts.action.bottom + 0.5, `${label} label never overflows the card height`)
    widths.push(facts.action.width)
    scales.push(facts.action.scaleX)
    opacities.push(facts.action.innerOpacity)
  }
  for (let index = 1; index < widths.length; index += 1) {
    assert.ok(widths[index] > widths[index - 1] + 0.5, `${item.key} visible quote block grows with drag progress`)
    assert.ok(scales[index] > scales[index - 1] + 0.005, `${item.key} quote block scale grows with drag progress`)
    assert.ok(opacities[index] >= opacities[index - 1] - 0.01, `${item.key} quote content fades in with drag progress`)
  }
  assert.ok(opacities[2] >= opacities[0] + 0.2, `${item.key} quote content becomes clearer by half-open`)
  await touchEnd(fixture.devtools, page)
  await sleep(260)
  const opened = await swipeFacts(page, item.selector)
  assert.equal(opened.open, true, `${item.key} past-half release snaps open`)
  assertSwipeGeometry(opened, `${item.key} open`)
  assert.ok(Math.abs(opened.action.width - 60) <= 0.5, `${item.key} open quote block settles at full width`)
  assert.ok(Math.abs(opened.action.gap - 4) <= 0.5, `${item.key} open quote block keeps the 4px gap`)
  assert.ok(opened.action.width > widths[widths.length - 1] - 0.5, `${item.key} open quote block is at least the 100% drag size`)
  assert.equal(opened.overflow, 0, `${item.key} open keeps zero horizontal overflow`)
}

async function closeSwipe(page: PageContext): Promise<void> {
  await page.evaluate(`window.getSelection()?.removeAllRanges(); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true`)
  await sleep(160)
}

async function runLightCases(fixture: Fixture, page: PageContext): Promise<void> {
  await page.evaluate(`(async () => {
    const mod = await import('/tool-stream.js')
    mod.applyToolStreamFrame({ tool: { index: 0, callId: 'swipe-stream-1', name: 'bash', args: '{"cmd":"echo stream', chars: 15 } })
    return true
  })()`)
  await page.waitFor(`document.querySelector('.row-tool-stream')`)
  await page.evaluate(`document.querySelector('.row-tool-stream').id = 'swipe-stream-row'; true`)
  await sleep(180)
  const seq = fixture.seqs
  const cases = [
    { key: "user", selector: `.row[data-seq="${seq.user}"]` },
    { key: "assistant", selector: `.row[data-seq="${seq.assistant}"]` },
    { key: "long user", selector: `.row[data-seq="${seq.longUser}"]` },
    { key: "long assistant", selector: `.row[data-seq="${seq.longAssistant}"]` },
    { key: "tool", selector: `.row-tool[data-seq="${seq.tool}"]` },
    { key: "failed tool", selector: `.row-tool[data-seq="${seq.toolFail}"]` },
    { key: "streaming tool", selector: "#swipe-stream-row" },
    { key: "focus notice", selector: `.row-notice[data-seq="${seq.notice}"]` },
    { key: "long focus notice", selector: `.row-notice[data-seq="${seq.noticeLong}"]` },
    { key: "error", selector: `.row-error[data-seq="${seq.error}"]` },
    { key: "compaction", selector: `.row-note[data-seq="${seq.note}"]` },
  ]
  for (const [index, item] of cases.entries()) {
    const base = await swipeFacts(page, item.selector)
    if (item.key.includes("tool")) assert.equal(base.body.height, 120, `${item.key} keeps the fixed 120px tool height`)
    if (item.key.includes("notice")) assert.equal(base.card.radius, "24px", `${item.key} keeps the focus card radius`)
    await checkRowProgress(fixture, page, item, 20 + index)
    await closeSwipe(page)
    assert.equal((await swipeFacts(page, item.selector)).open, false, `${item.key} Escape closes the opened action`)
  }
  const toolOpen = await swipeFacts(page, `.row-tool[data-seq="${seq.tool}"]`)
  assert.equal(toolOpen.open, false, "tool row rests closed before the click check")
}

async function runStreamingTransition(fixture: Fixture, page: PageContext): Promise<void> {
  const selector = "#swipe-stream-row"
  await page.evaluate(`document.querySelector('#swipe-stream-row').scrollIntoView({ block: 'center', behavior: 'instant' }); true`)
  await sleep(120)
  const start = await page.evaluate<{ x: number; y: number }>(`(() => {
    const rect = document.querySelector('#swipe-stream-row .row-body').getBoundingClientRect()
    return { x: Math.round(rect.left + rect.width * 0.7), y: Math.round(rect.top + 40) }
  })()`)
  await touchStart(fixture.devtools, page, start, 80)
  await touchMove(fixture.devtools, page, { x: start.x - 64, y: start.y }, 80)
  await sleep(60)
  await touchEnd(fixture.devtools, page)
  await sleep(260)
  const streaming = await swipeFacts(page, selector)
  assert.equal(streaming.open, true, "streaming tool row opens")
  assert.equal(streaming.action.height, 120, "streaming open action holds 120px")
  await page.evaluate(`(async () => {
    const mod = await import('/tool-stream.js')
    mod.applyToolStreamFrame({ tool: { index: 0, callId: 'swipe-stream-1', name: 'bash', args: '{"cmd":"echo stream"}', chars: 17, done: true } })
    return true
  })()`)
  await sleep(140)
  const done = await swipeFacts(page, selector)
  assert.ok(Math.abs(done.body.height - streaming.body.height) <= 0.5, "streaming to done keeps 0px card height change")
  assertSwipeGeometry(done, "streaming tool done")
  await closeSwipe(page)
  await page.evaluate(`(async () => {
    const mod = await import('/tool-stream.js')
    mod.clearToolStreams()
    return true
  })()`)
  await sleep(120)
}

async function runDarkAndReduced(fixture: Fixture, page: PageContext): Promise<void> {
  const seq = fixture.seqs
  await setTheme(page, "dark")
  for (const item of [
    { key: "dark tool", selector: `.row-tool[data-seq="${seq.tool}"]` },
    { key: "dark notice", selector: `.row-notice[data-seq="${seq.noticeLong}"]` },
  ]) {
    await page.evaluate(`document.querySelector(${JSON.stringify(item.selector)}).scrollIntoView({ block: 'center', behavior: 'instant' }); true`)
    await sleep(120)
    const startPoint = await page.evaluate<{ x: number; y: number }>(`(() => {
      const rect = document.querySelector(${JSON.stringify(item.selector)}).querySelector(':scope > .row-body').getBoundingClientRect()
      return { x: Math.round(rect.left + rect.width * 0.7), y: Math.round(rect.top + 40) }
    })()`)
    await touchStart(fixture.devtools, page, startPoint, 90)
    await touchMove(fixture.devtools, page, { x: startPoint.x - 32, y: startPoint.y }, 90)
    await sleep(60)
    const mid = await swipeFacts(page, item.selector)
    assertSwipeGeometry(mid, `${item.key} 50%`, false)
    assert.equal(mid.action.opacity, 1, `${item.key} mid-drag ground is opaque`)
    assert.equal(mid.action.radiusTopLeft, item.key === "dark notice" ? "24px" : "12px", `${item.key} keeps the rounded left edge in dark mode`)
    assert.equal(mid.action.radiusBottomLeft, item.key === "dark notice" ? "24px" : "12px", `${item.key} keeps the rounded bottom-left edge in dark mode`)
    assert.ok(mid.action.innerOpacity > 0.15, `${item.key} shows its quote content at half-open in dark mode`)
    await touchMove(fixture.devtools, page, { x: startPoint.x - 64, y: startPoint.y }, 90)
    await sleep(60)
    await touchEnd(fixture.devtools, page)
    await sleep(260)
    const opened = await swipeFacts(page, item.selector)
    assert.equal(opened.open, true, `${item.key} opens`)
    assertSwipeGeometry(opened, `${item.key} open`)
    await closeSwipe(page)
  }
  await page.setColorScheme("light")
  await page.evaluate(`(() => { document.documentElement.dataset.theme = 'light'; document.documentElement.dataset.themeMode = 'light'; return true })()`)
  await sleep(140)
  await fixture.devtools.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] }, page.sessionId)
  await page.evaluate(`document.querySelector('.row[data-seq="${seq.user}"]').scrollIntoView({ block: 'center', behavior: 'instant' }); true`)
  await sleep(120)
  const start = await page.evaluate<{ x: number; y: number }>(`(() => {
    const rect = document.querySelector('.row[data-seq="${seq.user}"]').querySelector(':scope > .row-body').getBoundingClientRect()
    return { x: Math.round(rect.left + rect.width * 0.7), y: Math.round(rect.top + 24) }
  })()`)
  await touchStart(fixture.devtools, page, start, 95)
  await touchMove(fixture.devtools, page, { x: start.x - 32, y: start.y }, 95)
  await sleep(60)
  const reducedMid = await swipeFacts(page, `.row[data-seq="${seq.user}"]`)
  assertSwipeGeometry(reducedMid, "reduced motion 50%", false)
  assert.equal(reducedMid.action.radiusTopLeft, "12px", "reduced motion keeps the rounded left edge")
  assert.equal(reducedMid.action.radiusBottomLeft, "12px", "reduced motion keeps the rounded bottom-left edge")
  assert.ok(reducedMid.action.gap >= 1.5 && reducedMid.action.gap <= 7, "reduced motion keeps the rounded block gap")
  assert.equal(reducedMid.bodyTransition, "0s", "reduced motion turns the row slide instant")
  assert.equal(reducedMid.innerTransition, "0s", "reduced motion turns the action content instant")
  await touchMove(fixture.devtools, page, { x: start.x - 64, y: start.y }, 95)
  await touchEnd(fixture.devtools, page)
  await sleep(160)
  assert.equal((await swipeFacts(page, `.row[data-seq="${seq.user}"]`)).open, true, "reduced motion still snaps the action open")
  await closeSwipe(page)
  await fixture.devtools.send("Emulation.setEmulatedMedia", { features: [] }, page.sessionId)
  await sleep(100)
}

async function runKeyboardAndClick(fixture: Fixture, page: PageContext): Promise<void> {
  const seq = fixture.seqs
  await clearComposer(page)
  await page.evaluate(`(() => {
    const button = document.querySelector('.row[data-seq="${seq.user}"] .row-quote-btn')
    button.scrollIntoView({ block: 'center', behavior: 'instant' })
    button.focus()
    return true
  })()`)
  await keyPress(fixture.devtools, page, "Enter", "Enter", 13)
  let spans = await composerSpans(page)
  assert.equal(spans.length, 1, "keyboard Enter on the clock quote control inserts a chip")
  await clearComposer(page)
  const toolSelector = `.row-tool[data-seq="${seq.tool}"]`
  await page.evaluate(`document.querySelector(${JSON.stringify(toolSelector)}).scrollIntoView({ block: 'center', behavior: 'instant' }); true`)
  await sleep(120)
  const start = await page.evaluate<{ x: number; y: number }>(`(() => {
    const rect = document.querySelector(${JSON.stringify(toolSelector)}).querySelector(':scope > .row-body').getBoundingClientRect()
    return { x: Math.round(rect.left + rect.width * 0.7), y: Math.round(rect.top + 40) }
  })()`)
  await touchStart(fixture.devtools, page, start, 110)
  await touchMove(fixture.devtools, page, { x: start.x - 64, y: start.y }, 110)
  await sleep(60)
  await touchEnd(fixture.devtools, page)
  await sleep(240)
  assert.equal((await swipeFacts(page, toolSelector)).open, true, "tool opens before the quote click")
  const point = await pointOf(page, `${toolSelector} .row-quote-action`)
  assert.ok(point, "tool swipe action center resolves")
  await tap(fixture.devtools, page, point, 111)
  spans = await composerSpans(page)
  assert.equal(spans.length, 1, "tapping the opened swipe action inserts one chip")
  assert.match(spans[0], /^@message 【tool bash /u, "tool swipe quote carries the tool summary")
  assert.equal((await swipeFacts(page, toolSelector)).open, false, "tapping the action closes the swipe row")
  await clearComposer(page)
}

test("swipe quote actions track every message and card height at every drag progress", { timeout: 120_000 }, async () => {
  const { fixture, chrome } = await startFixture()
  const page = await openPage(fixture.devtools, fixture.url, { width: 390, height: 844, mobile: true }, "light")
  try {
    await fixture.devtools.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 3, mobile: true }, page.sessionId)
    await ready(page, fixture)
    await runLightCases(fixture, page)
    await runStreamingTransition(fixture, page)
    await runKeyboardAndClick(fixture, page)
    await runDarkAndReduced(fixture, page)
    assert.equal(await page.evaluate(`document.documentElement.scrollWidth - document.documentElement.clientWidth`), 0, "the phone page keeps zero horizontal overflow")
    assert.deepEqual(consoleErrors(fixture.devtools.events, 0), [], "the swipe geometry run keeps the console clean")
  } finally {
    await page.close()
    await closeFixture(fixture, chrome)
  }
})
