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

const FOCUS_ONE = { id: "foc-quote-one", title: "修复登录页按钮主色", text: "检查亮暗主题变量并更新按钮样式" }
const FOCUS_TWO = { id: "foc-quote-two", title: "移动端抽屉引用卡片", text: "手机长按引用" }
const USER_TEXT = "帮我把登录页的按钮改成主色，并检查亮暗主题"
const ASSISTANT_TEXT = "好的，我会先查登录页的按钮样式和主题变量，然后给出修改方案。"
const LONG_TEXT = `长消息排版检查：${"亮暗主题、工具卡与时间行都不重叠不溢出。".repeat(18)}`
const HISTORY_PAIRS = 6
const MESSAGE_USER_CHIP = "@message 【帮我把登录页的按钮改成主色，并检查…】"
const MESSAGE_ASSISTANT_CHIP = "@message 【好的，我会先查登录页的按钮样式和主…】"

interface Fixture {
  root: string
  workspace: string
  profile: string
  running: RunningServer
  llm: FakeLlm
  devtools: Devtools
  url: string
  userSeq: number
  assistantSeq: number
  longUserSeq: number
  longAssistantSeq: number
}

async function closeFixture(fixture: Fixture, chrome: ReturnType<typeof spawnChrome>): Promise<void> {
  await closeChrome(chrome)
  await fixture.llm.close()
  await fixture.running.close()
  await rmTree(fixture.root)
  await rmTree(fixture.workspace)
  await rmTree(fixture.profile)
}

async function startFixture(): Promise<{ fixture: Fixture; chrome: ReturnType<typeof spawnChrome> }> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-quote-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-quote-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-quote-chrome-"))
  const llm = await startFakeLlm()
  for (let index = 0; index < 10; index += 1) llm.push({ content: `收到第 ${index + 1} 条，我会结合引用处理。` })
  const running = await startServer({
    root,
    agent: "quote-e2e",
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
  upsertFocus(db, { ...FOCUS_ONE, state: "review", why: "等待核实" })
  upsertFocus(db, { ...FOCUS_TWO, state: "open" })
  const session = openSession("main", { home: running.ctx.agentHome })
  for (let index = 0; index < HISTORY_PAIRS; index += 1) {
    session.appendUserMessage(`历史消息 ${index}：早先的对话内容只保留在时间线里`)
    session.appendAssistantMessage({ text: `历史回复 ${index}：早先的答复内容。` })
  }
  const longUser = session.appendUserMessage(LONG_TEXT)
  const longAssistant = session.appendAssistantMessage({ text: `长回复：${LONG_TEXT}`, thinking: "先检查亮暗主题，再整理长文本布局。" })
  session.appendToolCall({ callId: "quote-tool-1", name: "bash", args: { cmd: "echo quote" } })
  session.appendToolResult({ callId: "quote-tool-1", name: "bash", ok: true, output: "quote" })
  const user = session.appendUserMessage(USER_TEXT)
  const assistant = session.appendAssistantMessage({ text: ASSISTANT_TEXT })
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
    userSeq: user.seq,
    assistantSeq: assistant.seq,
    longUserSeq: longUser.seq,
    longAssistantSeq: longAssistant.seq,
  }
  return { fixture, chrome }
}

async function ready(page: PageContext, fixture: Fixture): Promise<void> {
  await page.waitFor(
    `document.querySelector('.row[data-type="user_message"][data-seq="${fixture.userSeq}"]') && document.querySelector('.row[data-type="assistant_message"][data-seq="${fixture.assistantSeq}"]') && document.querySelector('.row[data-seq="${fixture.longUserSeq}"]')`,
  )
  await page.evaluate(`document.getElementById('timeline').style.scrollBehavior = 'auto'; true`)
  await sleep(250)
}

async function openFocusPanel(page: PageContext): Promise<void> {
  await page.evaluate(`document.querySelector('[data-work-open="focus"]').click(); true`)
  await page.waitFor(`!document.getElementById('work').hidden && document.querySelectorAll('.focus-item[data-focus-id]').length >= 2`)
  await sleep(200)
}

function pointOf(page: PageContext, selector: string): Promise<{ x: number; y: number }> {
  return page.evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) return null
    const rect = node.getBoundingClientRect()
    return { x: Math.round(rect.left + Math.min(64, rect.width / 2)), y: Math.round(rect.top + Math.min(24, rect.height / 2)) }
  })()`)
}

async function stablePoint(page: PageContext, selector: string): Promise<{ x: number; y: number }> {
  await page.evaluate(`(() => { const node = document.querySelector(${JSON.stringify(selector)}); if (node) node.scrollIntoView({ block: 'center', behavior: 'instant' }); return true })()`)
  await sleep(120)
  return await pointOf(page, selector)
}

async function buttonPointOf(page: PageContext, rowSelector: string): Promise<{ x: number; y: number }> {
  const point = await page.evaluate<{ x: number; y: number } | null>(`(() => {
    const row = document.querySelector(${JSON.stringify(rowSelector)})
    const button = row && row.querySelector('.row-quote-btn')
    if (!button) return null
    const rect = button.getBoundingClientRect()
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) }
  })()`)
  assert.ok(point, `${rowSelector} has a quote button`)
  return point
}

async function waitLayoutQuiet(page: PageContext): Promise<void> {
  let lastTop = Number.NaN
  let lastBox = Number.NaN
  let quiet = 0
  for (let index = 0; index < 50; index += 1) {
    const now = await page.evaluate<{ top: number; box: number; moving: boolean }>(`(() => {
      const timeline = document.getElementById('timeline')
      const box = document.getElementById('composer-box')
      const moving = document.getAnimations().some((animation) => {
        const target = animation.effect && animation.effect.target
        return Boolean(target && target.id === 'composer-box') && (animation.playState === 'running' || animation.playState === 'pending')
      })
      return { top: timeline ? timeline.scrollTop : 0, box: box ? box.offsetHeight : 0, moving }
    })()`)
    if (!now.moving && now.top === lastTop && now.box === lastBox) quiet += 1
    else quiet = 0
    lastTop = now.top
    lastBox = now.box
    if (quiet >= 3) return
    await sleep(80)
  }
}

async function clearComposer(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    const input = document.getElementById('input')
    if (typeof document.activeElement?.blur === 'function') document.activeElement.blur()
    input.value = ''
    input.setSelectionRange(0, 0)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  await sleep(160)
  await waitLayoutQuiet(page)
}

function menuFacts(page: PageContext): Promise<Record<string, any>> {
  return page.evaluate(`(() => {
    const menu = document.getElementById('quote-menu')
    if (!menu || menu.hidden) return { open: false }
    const item = menu.querySelector('.quote-menu-item')
    const rect = menu.getBoundingClientRect()
    const itemRect = item.getBoundingClientRect()
    return {
      open: true,
      kind: menu.dataset.kind,
      label: item.textContent,
      role: menu.getAttribute('role'),
      itemRole: item.getAttribute('role'),
      active: document.activeElement === item,
      menu: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height },
      itemHeight: itemRect.height,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      selection: String(window.getSelection()),
    }
  })()`)
}

function composerFacts(page: PageContext): Promise<Record<string, any>> {
  return page.evaluate(`(() => {
    const input = document.getElementById('input')
    const spans = Array.from(document.querySelectorAll('#composer-mirror span'))
    const first = spans[0]
    return {
      value: input.value,
      start: input.selectionStart,
      end: input.selectionEnd,
      spans: spans.map((span) => span.textContent),
      chipBackground: first ? getComputedStyle(first).backgroundColor : '',
      chipRadius: first ? getComputedStyle(first).borderRadius : '',
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      expanded: document.getElementById('composer').classList.contains('is-expanded'),
      focused: document.activeElement === input,
    }
  })()`)
}

function messageRowFacts(page: PageContext, rowSelector: string): Promise<Record<string, any>> {
  return page.evaluate(`(() => {
    const row = document.querySelector(${JSON.stringify(rowSelector)})
    if (!row) return { missing: true }
    const time = row.querySelector('.row-time')
    const button = row.querySelector('.row-quote-btn')
    const meta = row.querySelector('.row-meta')
    const rowRect = row.getBoundingClientRect()
    const timeRect = time ? time.getBoundingClientRect() : null
    const buttonRect = button ? button.getBoundingClientRect() : null
    const metaRect = meta ? meta.getBoundingClientRect() : null
    return {
      timeText: time ? time.textContent : '',
      hasTime: Boolean(time),
      hasButton: Boolean(button),
      tag: button ? button.tagName : '',
      type: button ? button.type : '',
      text: button ? button.textContent : '',
      aria: button ? button.getAttribute('aria-label') : '',
      metaDisplay: meta ? getComputedStyle(meta).display : '',
      metaChildren: meta ? Array.from(meta.children).map((child) => child.className) : [],
      row: { left: rowRect.left, right: rowRect.right, top: rowRect.top, bottom: rowRect.bottom, width: rowRect.width },
      meta: metaRect ? { left: metaRect.left, right: metaRect.right, top: metaRect.top, bottom: metaRect.bottom } : null,
      time: timeRect ? { left: timeRect.left, right: timeRect.right, top: timeRect.top, bottom: timeRect.bottom, width: timeRect.width, height: timeRect.height } : null,
      button: buttonRect ? { left: buttonRect.left, right: buttonRect.right, top: buttonRect.top, bottom: buttonRect.bottom, width: buttonRect.width, height: buttonRect.height } : null,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  })()`)
}

function rowLayoutFacts(page: PageContext): Promise<Record<string, any>> {
  return page.evaluate(`(() => {
    const rows = Array.from(document.querySelectorAll('#rows .row'))
    const messages = rows.filter((row) => row.matches('.row-user, .row-agent'))
    const metas = Array.from(document.querySelectorAll('#rows .row-meta'))
    const badMeta = metas.filter((meta) => {
      const row = meta.closest('.row')
      if (!row) return true
      const rect = meta.getBoundingClientRect()
      const rowRect = row.getBoundingClientRect()
      return rect.left < rowRect.left - 0.5 || rect.right > rowRect.right + 0.5 || rect.right > window.innerWidth + 0.5
    })
    const badButtons = messages.filter((row) => {
      const button = row.querySelector('.row-quote-btn')
      const time = row.querySelector('.row-time')
      if (!button || !time) return true
      const buttonRect = button.getBoundingClientRect()
      const timeRect = time.getBoundingClientRect()
      const rowRect = row.getBoundingClientRect()
      return buttonRect.left < timeRect.right - 0.5 || buttonRect.right > rowRect.right + 0.5 || Math.abs((buttonRect.top + buttonRect.bottom) / 2 - (timeRect.top + timeRect.bottom) / 2) > 2
    })
    return {
      rows: rows.length,
      messages: messages.length,
      messageButtons: messages.filter((row) => row.querySelector('.row-quote-btn')).length,
      metas: metas.length,
      badMeta: badMeta.length,
      badButtons: badButtons.length,
      toolButtons: document.querySelectorAll('#rows .row-tool .row-quote-btn').length,
      timeCount: document.querySelectorAll('#rows .row .row-time').length,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  })()`)
}

function menuPoint(page: PageContext): Promise<{ x: number; y: number } | null> {
  return page.evaluate(`(() => {
    const menu = document.getElementById('quote-menu')
    if (!menu || menu.hidden) return null
    const rect = menu.querySelector('.quote-menu-item').getBoundingClientRect()
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) }
  })()`)
}

async function chooseMenu(devtools: Devtools, page: PageContext): Promise<void> {
  const point = await menuPoint(page)
  assert.ok(point, "the quote menu is open")
  await leftClick(devtools, page, point)
  await sleep(450)
}

async function rightClick(devtools: Devtools, page: PageContext, point: { x: number; y: number }): Promise<void> {
  await devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "right", clickCount: 1 }, page.sessionId)
  await devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "right", clickCount: 1 }, page.sessionId)
  await sleep(160)
}

async function leftClick(devtools: Devtools, page: PageContext, point: { x: number; y: number }): Promise<void> {
  await devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 }, page.sessionId)
  await devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 }, page.sessionId)
  await sleep(160)
}

async function touchStart(devtools: Devtools, page: PageContext, point: { x: number; y: number }, id: number): Promise<void> {
  await devtools.send(
    "Input.dispatchTouchEvent",
    { type: "touchStart", touchPoints: [{ x: point.x, y: point.y, id, radiusX: 4, radiusY: 4, force: 1 }] },
    page.sessionId,
  )
}

async function touchEnd(devtools: Devtools, page: PageContext): Promise<void> {
  await devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, page.sessionId)
  await sleep(120)
}

async function tap(devtools: Devtools, page: PageContext, point: { x: number; y: number }, id: number): Promise<void> {
  await touchStart(devtools, page, point, id)
  await sleep(70)
  await touchEnd(devtools, page)
}

async function keyPress(devtools: Devtools, page: PageContext, key: string, code: string, keyCode: number, modifiers = 0): Promise<void> {
  const text = key === "Enter" ? "\r" : undefined
  await devtools.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: keyCode, modifiers, ...(text === undefined ? {} : { text }) }, page.sessionId)
  await devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode, modifiers }, page.sessionId)
  await sleep(120)
}

async function setTheme(page: PageContext, theme: "light" | "dark"): Promise<void> {
  await page.setColorScheme(theme)
  await page.evaluate(`(() => { document.documentElement.dataset.theme = ${JSON.stringify(theme)}; document.documentElement.dataset.themeMode = ${JSON.stringify(theme)}; return true })()`)
  await sleep(120)
}

function assertMessageRow(facts: Record<string, any>, desktop: boolean, label: string): void {
  assert.equal(facts.hasTime, true, `${label} shows a clock`)
  assert.ok(String(facts.timeText).trim().length > 0, `${label} clock has text`)
  assert.equal(facts.hasButton, true, `${label} shows a quote button`)
  assert.equal(facts.tag, "BUTTON", `${label} quote control is a native button`)
  assert.equal(facts.type, "button", `${label} quote button is type button`)
  assert.equal(facts.text, "引用", `${label} quote button carries the visible label`)
  assert.equal(facts.aria, "引用这条消息", `${label} quote button carries the accessible name`)
  assert.equal(facts.metaDisplay, "flex", `${label} time and quote button sit on one flex line`)
  assert.deepEqual(facts.metaChildren, ["row-time", "row-quote-btn"], `${label} meta line orders clock then quote`)
  assert.ok(facts.time.left >= facts.meta.left - 0.5 && facts.meta.right <= facts.row.right + 0.5, `${label} meta line stays inside the row`)
  assert.ok(facts.button.left >= facts.time.right, `${label} quote button sits beside the clock`)
  assert.ok(facts.button.right <= facts.row.right + 0.5, `${label} quote button stays inside the row`)
  assert.ok(Math.abs((facts.button.top + facts.button.bottom) / 2 - (facts.time.top + facts.time.bottom) / 2) <= 2, `${label} time and quote share one baseline`)
  if (desktop) {
    assert.ok(facts.button.height >= 32, `${label} desktop quote target is at least 32px`)
    assert.ok(facts.button.height <= 40, `${label} desktop quote line stays compact`)
  } else {
    assert.ok(facts.button.height >= 44, `${label} touch quote target is at least 44px tall`)
    assert.ok(facts.button.width >= 44, `${label} touch quote target is at least 44px wide`)
  }
  assert.equal(facts.overflow, 0, `${label} keeps horizontal overflow at zero`)
}

function assertMenuInViewport(facts: Record<string, any>, label: string): void {
  assert.equal(facts.open, true, `${label} opens the quote menu`)
  assert.ok(facts.menu.left >= 0 && facts.menu.top >= 0, `${label} menu starts inside the viewport`)
  assert.ok(facts.menu.right <= facts.viewport.width + 0.5, `${label} menu stays inside the right edge`)
  assert.ok(facts.menu.bottom <= facts.viewport.height + 0.5, `${label} menu stays inside the bottom edge`)
}

async function desktopQuoteButtonsAndFocus(fixture: Fixture, page: PageContext, userRow: string, assistantRow: string): Promise<void> {
  assertMessageRow(await messageRowFacts(page, userRow), true, "desktop user row")
  assertMessageRow(await messageRowFacts(page, assistantRow), true, "desktop assistant row")
  const layout = await rowLayoutFacts(page)
  assert.equal(layout.badMeta, 0, "every meta line stays inside its row")
  assert.equal(layout.badButtons, 0, "every message quote button sits beside its clock inside its row")
  assert.equal(layout.messageButtons, layout.messages, "every user and assistant message carries the quote button")
  assert.equal(layout.toolButtons, 0, "tool rows keep the clock without a quote button")
  assert.equal(layout.timeCount, layout.rows, "every timeline row still carries a clock")
  await page.evaluate(`document.querySelector(${JSON.stringify(userRow)}).scrollIntoView({ block: 'center', behavior: 'instant' }); true`)
  await sleep(120)
  await leftClick(fixture.devtools, page, await buttonPointOf(page, userRow))
  const one = await composerFacts(page)
  assert.equal(one.value, `${MESSAGE_USER_CHIP} `)
  assert.equal(one.spans.length, 1)
  assert.notEqual(one.chipBackground, "rgba(0, 0, 0, 0)", "the composer chip paints a visible background")
  assert.equal(one.expanded, true, "a chip unfolds the composer like text")
  assert.equal(one.focused, true, "quoting focuses the composer input")
  await page.evaluate(`document.querySelector(${JSON.stringify(assistantRow)}).scrollIntoView({ block: 'center', behavior: 'instant' }); true`)
  await sleep(120)
  await leftClick(fixture.devtools, page, await buttonPointOf(page, assistantRow))
  const two = await composerFacts(page)
  assert.equal(two.spans.length, 2, "a second message quote adds a second chip")
  assert.match(two.value, /@message 【好的，我会先查登录页的按钮样式和主…】/u)
  await page.evaluate(`document.querySelector(${JSON.stringify(userRow)}).scrollIntoView({ block: 'center', behavior: 'instant' }); true`)
  await sleep(120)
  const textPoint = await pointOf(page, `${userRow} .user-text`)
  await rightClick(fixture.devtools, page, textPoint)
  assert.equal((await menuFacts(page)).open, false, "right click on a message no longer opens the quote menu")
  const prevented = await page.evaluate(`(() => {
    const row = document.querySelector(${JSON.stringify(userRow)})
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 200 })
    row.querySelector('.user-text').dispatchEvent(event)
    return event.defaultPrevented
  })()`)
  assert.equal(prevented, false, "a message contextmenu keeps the browser's native menu and text selection")
  await page.evaluate(`(() => { if (document.activeElement && typeof document.activeElement.blur === 'function') document.activeElement.blur(); return true })()`)
  await waitLayoutQuiet(page)
  await rightClick(fixture.devtools, page, await pointOf(page, `.focus-item[data-focus-id="${FOCUS_ONE.id}"]`))
  const focusMenu = await menuFacts(page)
  assertMenuInViewport(focusMenu, "desktop focus card")
  assert.equal(focusMenu.label, "引用 Focus")
  assert.equal(focusMenu.kind, "focus")
  assert.equal(focusMenu.itemRole, "menuitem")
  await chooseMenu(fixture.devtools, page)
  const three = await composerFacts(page)
  assert.match(three.value, new RegExp(`@focus 【${FOCUS_ONE.title}】`, "u"))
  assert.equal(three.spans.length, 3)
  await rightClick(fixture.devtools, page, await pointOf(page, `.focus-item[data-focus-id="${FOCUS_ONE.id}"]`))
  await chooseMenu(fixture.devtools, page)
  assert.equal((await composerFacts(page)).spans.length, 3, "quoting the same focus again is deduped")
}

async function desktopKeyboardAndDelete(fixture: Fixture, page: PageContext, userRow: string, assistantRow: string): Promise<void> {
  await clearComposer(page)
  await page.evaluate(`document.querySelector(${JSON.stringify(userRow)}).scrollIntoView({ block: 'center', behavior: 'instant' }); true`)
  await sleep(120)
  await page.evaluate(`(() => { const button = document.querySelector(${JSON.stringify(`${userRow} .row-quote-btn`)}); button.focus(); return true })()`)
  await keyPress(fixture.devtools, page, "Tab", "Tab", 9)
  const focused = await page.evaluate<Record<string, any>>(`(() => {
    const active = document.activeElement
    const row = active ? active.closest('.row') : null
    return { className: active ? active.className : '', seq: row ? row.dataset.seq : '', type: row ? row.dataset.type : '' }
  })()`)
  assert.equal(focused.className, "row-quote-btn", "Tab moves from one message quote button to the next")
  assert.equal(focused.seq, String(fixture.assistantSeq))
  await keyPress(fixture.devtools, page, "Enter", "Enter", 13)
  const one = await composerFacts(page)
  assert.equal(one.spans.length, 1, "Enter on a focused quote button inserts the chip")
  assert.equal(one.value, `${MESSAGE_ASSISTANT_CHIP} `)
  assert.equal(one.focused, true, "keyboard quoting returns focus to the composer")
  await page.evaluate(`document.querySelector('.focus-item[data-focus-id="${FOCUS_TWO.id}"]').focus(); true`)
  await waitLayoutQuiet(page)
  await keyPress(fixture.devtools, page, "F10", "F10", 121, 8)
  assert.equal((await menuFacts(page)).open, true, "Shift+F10 still opens the quote menu on a focused focus card")
  await keyPress(fixture.devtools, page, "Enter", "Enter", 13)
  const two = await composerFacts(page)
  assert.equal(two.spans.length, 2, "Enter on the focus menu inserts the quote")
  assert.match(two.value, new RegExp(`@focus 【${FOCUS_TWO.title}】`, "u"))
  const token = `@focus 【${FOCUS_TWO.title}】`
  const at = two.value.indexOf(token)
  await page.evaluate(`(() => { const input = document.getElementById('input'); input.focus(); input.setSelectionRange(${at + token.length}, ${at + token.length}); return true })()`)
  await keyPress(fixture.devtools, page, "Backspace", "Backspace", 8)
  const afterDelete = await composerFacts(page)
  assert.equal(afterDelete.value.includes(token), false, "Backspace removes the whole focused chip")
  assert.equal(afterDelete.spans.length, 1)
  assert.equal(afterDelete.value.includes(MESSAGE_ASSISTANT_CHIP), true)
  await clearComposer(page)
}

async function desktopMenuClosures(fixture: Fixture, page: PageContext): Promise<void> {
  const focusCard = `.focus-item[data-focus-id="${FOCUS_ONE.id}"]`
  await page.evaluate(`(() => { if (document.activeElement && typeof document.activeElement.blur === 'function') document.activeElement.blur(); return true })()`)
  await waitLayoutQuiet(page)
  await rightClick(fixture.devtools, page, await pointOf(page, focusCard))
  assert.equal((await menuFacts(page)).open, true, "right click on a focus card still opens the quote menu")
  await keyPress(fixture.devtools, page, "Escape", "Escape", 27)
  assert.equal((await menuFacts(page)).open, false, "Escape closes the focus quote menu")
  await rightClick(fixture.devtools, page, await pointOf(page, focusCard))
  await leftClick(fixture.devtools, page, { x: 1180, y: 120 })
  assert.equal((await menuFacts(page)).open, false, "a click outside closes the focus quote menu")
  await rightClick(fixture.devtools, page, await pointOf(page, focusCard))
  await page.evaluate(`(() => { const timeline = document.getElementById('timeline'); timeline.scrollTop = Math.max(0, timeline.scrollTop - 60); return true })()`)
  await sleep(160)
  assert.equal((await menuFacts(page)).open, false, "scrolling closes the focus quote menu")
  await rightClick(fixture.devtools, page, await pointOf(page, `${focusCard} .focus-detail-open`))
  assert.equal((await menuFacts(page)).open, false, "interactive controls on a focus card keep their own context behaviour")
  await page.evaluate(`(() => {
    const card = document.querySelector(${JSON.stringify(focusCard)})
    card.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: window.innerWidth - 4, clientY: window.innerHeight - 4 }))
    return true
  })()`)
  await sleep(150)
  const edgeMenu = await menuFacts(page)
  assertMenuInViewport(edgeMenu, "desktop edge")
  assert.ok(edgeMenu.menu.left < 1276, "the menu flips left at the right edge")
  assert.ok(edgeMenu.menu.top < 896, "the menu flips up at the bottom edge")
  await keyPress(fixture.devtools, page, "Escape", "Escape", 27)
  assert.equal((await menuFacts(page)).open, false)
}

async function desktopSend(fixture: Fixture, page: PageContext, userRow: string, assistantRow: string): Promise<void> {
  await clearComposer(page)
  await page.evaluate(`document.querySelector(${JSON.stringify(userRow)}).scrollIntoView({ block: 'center', behavior: 'instant' }); true`)
  await sleep(120)
  await leftClick(fixture.devtools, page, await buttonPointOf(page, userRow))
  await page.evaluate(`document.querySelector(${JSON.stringify(assistantRow)}).scrollIntoView({ block: 'center', behavior: 'instant' }); true`)
  await sleep(120)
  await leftClick(fixture.devtools, page, await buttonPointOf(page, assistantRow))
  await page.evaluate(`(() => { if (document.activeElement && typeof document.activeElement.blur === 'function') document.activeElement.blur(); return true })()`)
  await waitLayoutQuiet(page)
  await rightClick(fixture.devtools, page, await pointOf(page, `.focus-item[data-focus-id="${FOCUS_TWO.id}"]`))
  await chooseMenu(fixture.devtools, page)
  await page.evaluate(`(() => { const input = document.getElementById('input'); input.focus(); input.setSelectionRange(input.value.length, input.value.length); return true })()`)
  await fixture.devtools.send("Input.insertText", { text: "请一起处理" }, page.sessionId)
  await sleep(120)
  assert.match((await composerFacts(page)).value, /请一起处理$/u)
  await page.evaluate(`document.getElementById('send').click(); true`)
  await page.waitFor(`document.getElementById('input').value === "" && document.querySelectorAll('.row[data-type="user_message"] .mention-link').length >= 3`)
  await sleep(300)
  const sent = await page.evaluate<Record<string, any>>(`(() => {
    const rows = Array.from(document.querySelectorAll('.row[data-type="user_message"]'))
    const row = rows.reverse().find((entry) => entry.querySelector('.mention-link[data-message-seq]'))
    const links = Array.from(row.querySelectorAll('.mention-link')).map((node) => ({
      kind: node.dataset.mentionKind,
      id: node.dataset.focusId || '',
      seq: node.dataset.messageSeq || '',
      text: node.textContent,
    }))
    return {
      text: row.querySelector('.user-text')?.textContent ?? '',
      quoteCards: row.querySelectorAll('.row-quote').length,
      links,
      chips: document.querySelectorAll('#composer-mirror span').length,
    }
  })()`)
  assert.equal(sent.chips, 0, "sending clears the chip layer")
  assert.equal(sent.quoteCards, 0, "inline mentions replace the standalone quote card")
  assert.match(sent.text, /@message 【帮我把登录页的按钮改成主色，并检查…】/u)
  assert.match(sent.text, /@message 【好的，我会先查登录页的按钮样式和主…】/u)
  assert.match(sent.text, /@focus 【移动端抽屉引用卡片】/u)
  assert.equal(sent.text.includes("[引用]"), false)
  const focusLinks = sent.links.filter((link: Record<string, string>) => link.kind === "focus" && link.id === FOCUS_TWO.id)
  assert.equal(focusLinks.length, 1)
  const messageSeqs = new Set(sent.links.filter((link: Record<string, string>) => link.kind === "message").map((link: Record<string, string>) => link.seq))
  assert.equal(messageSeqs.has(String(fixture.userSeq)), true)
  assert.equal(messageSeqs.has(String(fixture.assistantSeq)), true)
  const stored = await page.evaluate<string>(`fetch('/api/v1/agent/events?tail=8&view=conversation').then((r) => r.json()).then((d) => {
    const events = Array.isArray(d.events) ? d.events : []
    const hit = events.filter((e) => e.type === 'user_message').at(-1)
    return String(hit?.data?.text ?? '')
  })`)
  assert.match(stored, /\[引用\]/u)
  assert.match(stored, new RegExp(`seq:${fixture.userSeq}`, "u"))
  assert.match(stored, new RegExp(`seq:${fixture.assistantSeq}`, "u"))
  assert.match(stored, new RegExp(`focus:${FOCUS_TWO.id}`, "u"))
  assert.match(stored, /帮我把登录页的按钮改成主色，并检查亮暗主题/u)
  const llmUser = String(fixture.llm.bodies[fixture.llm.bodies.length - 1]?.messages?.at(-1)?.content ?? "")
  assert.match(llmUser, /\[引用\]/u, "main receives the readable quote block")
  assert.match(llmUser, new RegExp(`seq:${fixture.userSeq} · role:user`, "u"))
  assert.match(llmUser, new RegExp(`seq:${fixture.assistantSeq} · role:assistant`, "u"))
  assert.match(llmUser, new RegExp(`focus:${FOCUS_TWO.id}`, "u"))
}

async function desktopTest(): Promise<void> {
  const { fixture, chrome } = await startFixture()
  const page = await openPage(fixture.devtools, fixture.url, { width: 1280, height: 900, mobile: false }, "light")
  try {
    await ready(page, fixture)
    await openFocusPanel(page)
    const userRow = `.row[data-type="user_message"][data-seq="${fixture.userSeq}"]`
    const assistantRow = `.row[data-type="assistant_message"][data-seq="${fixture.assistantSeq}"]`
    const longRow = `.row[data-seq="${fixture.longUserSeq}"]`
    const longAssistantRow = `.row[data-seq="${fixture.longAssistantSeq}"]`
    assert.equal((await composerFacts(page)).value, "", "the composer starts empty")
    await page.evaluate(`document.querySelector(${JSON.stringify(longRow)}).scrollIntoView({ block: 'center', behavior: 'instant' }); true`)
    await sleep(120)
    assertMessageRow(await messageRowFacts(page, longRow), true, "desktop long user row")
    assertMessageRow(await messageRowFacts(page, longAssistantRow), true, "desktop long assistant row")
    await desktopQuoteButtonsAndFocus(fixture, page, userRow, assistantRow)
    await desktopKeyboardAndDelete(fixture, page, userRow, assistantRow)
    await desktopMenuClosures(fixture, page)
    await desktopSend(fixture, page, userRow, assistantRow)
    await page.evaluate(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ONE.id}"] .focus-title').click(); true`)
    await page.waitFor(`!document.getElementById('focus-detail').hidden`)
    assert.equal(await page.evaluate(`document.getElementById('focus-panel').hidden`), true, "a short click still opens the focus detail")
    await setTheme(page, "dark")
    await page.evaluate(`document.querySelector(${JSON.stringify(userRow)}).scrollIntoView({ block: 'center', behavior: 'instant' }); true`)
    await sleep(120)
    assertMessageRow(await messageRowFacts(page, userRow), true, "desktop dark user row")
    await rightClick(fixture.devtools, page, await pointOf(page, `${userRow} .user-text`))
    assert.equal((await menuFacts(page)).open, false, "dark desktop right click on a message keeps the menu closed")
    assert.equal(await page.evaluate(`document.documentElement.scrollWidth - document.documentElement.clientWidth`), 0, "dark desktop has no horizontal overflow")
    assert.deepEqual(consoleErrors(fixture.devtools.events, 0), [], "desktop console stays clean")
  } finally {
    await page.close()
    await closeFixture(fixture, chrome)
  }
}

async function mobileMessageButtonAndSelection(fixture: Fixture, page: PageContext, userRow: string, assistantRow: string): Promise<void> {
  await page.evaluate(`document.querySelector(${JSON.stringify(userRow)}).scrollIntoView({ block: 'center', behavior: 'instant' }); true`)
  await sleep(150)
  assertMessageRow(await messageRowFacts(page, userRow), false, "mobile user row")
  assertMessageRow(await messageRowFacts(page, assistantRow), false, "mobile assistant row")
  const layout = await rowLayoutFacts(page)
  assert.equal(layout.badMeta, 0, "mobile meta lines stay inside their rows")
  assert.equal(layout.badButtons, 0, "mobile quote buttons stay beside clocks inside their rows")
  assert.equal(layout.messageButtons, layout.messages, "every mobile user and assistant message has a quote button")
  assert.equal(layout.timeCount, layout.rows, "every mobile timeline row still has a clock")
  const selection = await page.evaluate<{ text: string; x: number; y: number }>(`(() => {
    const node = document.querySelector(${JSON.stringify(`${userRow} .user-text`)})
    const range = document.createRange()
    range.selectNodeContents(node)
    const selection = window.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    const rect = node.getBoundingClientRect()
    return { text: String(selection), x: Math.round(rect.left + Math.min(80, rect.width / 2)), y: Math.round(rect.top + Math.min(24, rect.height / 2)) }
  })()`)
  assert.ok(selection.text.length > 0, "mobile text can be selected")
  await touchStart(fixture.devtools, page, selection, 1)
  await sleep(620)
  assert.equal((await menuFacts(page)).open, false, "long press on a message no longer opens a quote menu")
  await touchEnd(fixture.devtools, page)
  const keptSelection = await page.evaluate<string>(`String(window.getSelection())`)
  assert.ok(keptSelection.length > 0, "holding a message keeps the native text selection instead of clearing it")
  await tap(fixture.devtools, page, await buttonPointOf(page, assistantRow), 2)
  const one = await composerFacts(page)
  assert.equal(one.value, `${MESSAGE_ASSISTANT_CHIP} `)
  assert.equal(one.spans.length, 1)
  assert.equal(one.expanded, true, "tapping a message quote button unfolds the composer")
  assert.equal(one.focused, true, "tapping a message quote button focuses the composer")
  assert.equal(one.overflow, 0, "the phone composer does not overflow horizontally")
  await page.evaluate(`document.querySelector(${JSON.stringify(userRow)}).scrollIntoView({ block: 'center', behavior: 'instant' }); true`)
  await sleep(150)
  await tap(fixture.devtools, page, await buttonPointOf(page, userRow), 3)
  const two = await composerFacts(page)
  assert.equal(two.value, `${MESSAGE_ASSISTANT_CHIP} ${MESSAGE_USER_CHIP} `)
  assert.equal(two.spans.length, 2, "tapping a second message quote button adds its chip")
}

async function mobileFocusCard(fixture: Fixture, page: PageContext): Promise<void> {
  await page.evaluate(`document.querySelector('[data-work-open="focus"]').click(); true`)
  await page.waitFor(`document.body.classList.contains('panel-open') && document.querySelector('.focus-item[data-focus-id="${FOCUS_ONE.id}"]')`)
  await sleep(300)
  await waitLayoutQuiet(page)
  const cardPoint = (await pointOf(page, `.focus-item[data-focus-id="${FOCUS_ONE.id}"]`))!
  await touchStart(fixture.devtools, page, cardPoint, 5)
  await sleep(620)
  const cardMenu = await menuFacts(page)
  assertMenuInViewport(cardMenu, "mobile card")
  assert.equal(cardMenu.label, "引用 Focus")
  assert.equal(cardMenu.kind, "focus")
  assert.equal(cardMenu.itemHeight, 44, "mobile focus quote menu keeps its 44px target")
  await touchEnd(fixture.devtools, page)
  assert.equal(await page.evaluate(`document.getElementById('focus-detail').hidden`), true, "long press does not open the card detail")
  await tap(fixture.devtools, page, (await menuPoint(page))!, 6)
  const quotedCard = await composerFacts(page)
  assert.match(quotedCard.value, new RegExp(`@focus 【${FOCUS_ONE.title}】`, "u"))
  assert.equal(quotedCard.spans.length, 3)
  assert.equal(await page.evaluate(`document.body.classList.contains('panel-open')`), false, "quoting from the drawer closes it to show the composer")
  assert.equal(quotedCard.overflow, 0)
}

async function mobileShortTap(fixture: Fixture, page: PageContext): Promise<void> {
  await page.evaluate(`document.querySelector('[data-work-open="focus"]').click(); true`)
  await page.waitFor(`document.body.classList.contains('panel-open') && document.getElementById('focus-detail').hidden`)
  await sleep(300)
  await tap(fixture.devtools, page, (await pointOf(page, `.focus-item[data-focus-id="${FOCUS_TWO.id}"]`))!, 7)
  await page.waitFor(`!document.getElementById('focus-detail').hidden`)
  assert.equal(await page.evaluate(`document.getElementById('focus-panel').hidden`), true, "a short tap still opens the card detail")
  assert.equal((await menuFacts(page)).open, false)
  await page.evaluate(`document.getElementById('work-back').click(); true`)
  await page.waitFor(`document.getElementById('focus-detail').hidden && document.body.classList.contains('panel-open')`)
  await sleep(250)
  await page.evaluate(`document.getElementById('side-close').click(); true`)
  await sleep(250)
}

async function mobileSendAndVerify(fixture: Fixture, page: PageContext): Promise<void> {
  await page.evaluate(`(() => { const input = document.getElementById('input'); input.focus(); input.setSelectionRange(input.value.length, input.value.length); return true })()`)
  await fixture.devtools.send("Input.insertText", { text: "手机引用请处理" }, page.sessionId)
  await sleep(120)
  await page.evaluate(`document.getElementById('send').click(); true`)
  await page.waitFor(`document.getElementById('input').value === "" && document.querySelectorAll('.row[data-type="user_message"] .mention-link').length >= 2`)
  await sleep(250)
  const sent = await page.evaluate<Record<string, any>>(`(() => {
    const rows = Array.from(document.querySelectorAll('.row[data-type="user_message"]'))
    const row = rows.reverse().find((entry) => entry.querySelector('.mention-link'))
    const links = Array.from(row.querySelectorAll('.mention-link')).map((node) => ({ kind: node.dataset.mentionKind, id: node.dataset.focusId || '', seq: node.dataset.messageSeq || '' }))
    return {
      text: row.querySelector('.user-text')?.textContent ?? '',
      quoteCards: row.querySelectorAll('.row-quote').length,
      links,
      chips: document.querySelectorAll('#composer-mirror span').length,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  })()`)
  assert.equal(sent.chips, 0)
  assert.equal(sent.overflow, 0)
  assert.equal(sent.quoteCards, 0)
  assert.equal(sent.links.some((link: Record<string, string>) => link.kind === "focus" && link.id === FOCUS_ONE.id), true)
  assert.equal(sent.links.some((link: Record<string, string>) => link.kind === "message" && link.seq === String(fixture.userSeq)), true)
  assert.equal(sent.links.some((link: Record<string, string>) => link.kind === "message" && link.seq === String(fixture.assistantSeq)), true)
  const llmUser = String(fixture.llm.bodies[fixture.llm.bodies.length - 1]?.messages?.at(-1)?.content ?? "")
  assert.match(llmUser, /\[引用\]/u)
  assert.match(llmUser, new RegExp(`focus:${FOCUS_ONE.id}`, "u"))
  assert.match(llmUser, new RegExp(`seq:${fixture.userSeq}`, "u"))
  assert.match(llmUser, new RegExp(`seq:${fixture.assistantSeq}`, "u"))
}

async function mobileDark(fixture: Fixture, page: PageContext, userRow: string): Promise<void> {
  await setTheme(page, "dark")
  await clearComposer(page)
  await page.evaluate(`document.querySelector(${JSON.stringify(userRow)}).scrollIntoView({ block: 'center', behavior: 'instant' }); true`)
  await sleep(150)
  assertMessageRow(await messageRowFacts(page, userRow), false, "mobile dark user row")
  const darkFacts = await page.evaluate<Record<string, any>>(`(() => {
    const button = document.querySelector(${JSON.stringify(`${userRow} .row-quote-btn`)})
    const style = getComputedStyle(button)
    return { color: style.color, background: style.backgroundColor, visible: button.getBoundingClientRect().width > 0 }
  })()`)
  assert.notEqual(darkFacts.color, "rgba(0, 0, 0, 0)")
  assert.equal(darkFacts.visible, true, "the quote button stays visible in dark mode")
  await tap(fixture.devtools, page, await buttonPointOf(page, userRow), 8)
  const quoted = await composerFacts(page)
  assert.equal(quoted.spans.length, 1, "the dark quote button still quotes directly")
  assert.match(quoted.value, /@message 【帮我把登录页的按钮改成主色，并检查…】/u)
  await clearComposer(page)
  await page.evaluate(`document.querySelector('[data-work-open="focus"]').click(); true`)
  await page.waitFor(`document.body.classList.contains('panel-open') && document.querySelector('.focus-item[data-focus-id="${FOCUS_ONE.id}"]')`)
  await sleep(300)
  await waitLayoutQuiet(page)
  const cardPoint = (await pointOf(page, `.focus-item[data-focus-id="${FOCUS_ONE.id}"]`))!
  await touchStart(fixture.devtools, page, cardPoint, 9)
  await sleep(620)
  const darkMenu = await menuFacts(page)
  assertMenuInViewport(darkMenu, "mobile dark")
  assert.equal(darkMenu.itemHeight, 44)
  const menuBg = await page.evaluate(`getComputedStyle(document.getElementById('quote-menu')).backgroundColor`)
  assert.notEqual(menuBg, "rgba(0, 0, 0, 0)", "the dark menu paints a solid panel")
  await touchEnd(fixture.devtools, page)
  await sleep(100)
  await page.evaluate(`document.getElementById('input').focus(); true`)
  await keyPress(fixture.devtools, page, "Escape", "Escape", 27)
  assert.equal(await page.evaluate(`document.getElementById('quote-menu')?.hidden !== false`), true, "Escape closes the phone focus menu")
  await page.evaluate(`document.getElementById('side-close').click(); true`)
  await sleep(220)
  await page.evaluate(`document.querySelector(${JSON.stringify(userRow)}).scrollIntoView({ block: 'center', behavior: 'instant' }); true`)
  await sleep(150)
  assert.equal(await page.evaluate(`document.documentElement.scrollWidth - document.documentElement.clientWidth`), 0, "dark mobile has no horizontal overflow")
  assert.deepEqual(consoleErrors(fixture.devtools.events, 0), [], "mobile console stays clean")
}

async function mobileTest(): Promise<void> {
  const { fixture, chrome } = await startFixture()
  const page = await openPage(fixture.devtools, fixture.url, { width: 390, height: 844, mobile: true }, "light")
  try {
    await fixture.devtools.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 3, mobile: true }, page.sessionId)
    await ready(page, fixture)
    const userRow = `.row[data-type="user_message"][data-seq="${fixture.userSeq}"]`
    const assistantRow = `.row[data-type="assistant_message"][data-seq="${fixture.assistantSeq}"]`
    const longRow = `.row[data-seq="${fixture.longUserSeq}"]`
    await page.evaluate(`document.querySelector(${JSON.stringify(longRow)}).scrollIntoView({ block: 'center', behavior: 'instant' }); true`)
    await sleep(150)
    assertMessageRow(await messageRowFacts(page, longRow), false, "mobile long user row")
    await mobileMessageButtonAndSelection(fixture, page, userRow, assistantRow)
    await mobileFocusCard(fixture, page)
    await mobileShortTap(fixture, page)
    await mobileSendAndVerify(fixture, page)
    await mobileDark(fixture, page, userRow)
  } finally {
    await page.close()
    await closeFixture(fixture, chrome)
  }
}

test("desktop message quote buttons quote directly while focus cards keep their right-click menu", { timeout: 120_000 }, async () => {
  await desktopTest()
})

test("mobile message quote buttons stay 44px and long press keeps selection while focus cards keep long-press quote", { timeout: 120_000 }, async () => {
  await mobileTest()
})
