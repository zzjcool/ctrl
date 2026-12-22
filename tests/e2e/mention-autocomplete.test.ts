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

const FOCUS_ONE = { id: "foc-mention-one", title: "修复登录页按钮主色", text: "检查亮暗主题变量并更新按钮样式" }
const FOCUS_TWO = { id: "foc-mention-two", title: "移动端抽屉引用卡片", text: "手机长按引用" }
const USER_TEXT = "帮我把登录页的按钮改成主色，并检查亮暗主题"
const ASSISTANT_TEXT = "好的，我会先查登录页的按钮样式和主题变量，然后给出修改方案。"
const HISTORY_PAIRS = 6
const CHIP_ONE = `@focus 【${FOCUS_ONE.title}】`
const CHIP_TWO = `@focus 【${FOCUS_TWO.title}】`
const CHIP_USER = "@message 【帮我把登录页的按钮改成主色，并检查…】"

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
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-mention-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-mention-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-mention-chrome-"))
  const llm = await startFakeLlm()
  for (let index = 0; index < 10; index += 1) llm.push({ content: `收到第 ${index + 1} 条，我会结合引用处理。` })
  const running = await startServer({
    root,
    agent: "mention-e2e",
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
  }
  return { fixture, chrome }
}

async function ready(page: PageContext, fixture: Fixture): Promise<void> {
  await page.waitFor(
    `document.querySelector('.row[data-type="user_message"][data-seq="${fixture.userSeq}"]') && document.querySelector('.row[data-type="assistant_message"][data-seq="${fixture.assistantSeq}"]')`,
  )
  await sleep(250)
}

async function keyPress(devtools: Devtools, page: PageContext, key: string, code: string, keyCode: number, modifiers = 0): Promise<void> {
  await devtools.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: keyCode, modifiers }, page.sessionId)
  await devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode, modifiers }, page.sessionId)
  await sleep(140)
}

async function typeText(fixture: Fixture, page: PageContext, text: string): Promise<void> {
  await fixture.devtools.send("Input.insertText", { text }, page.sessionId)
  await sleep(160)
}

async function clearComposer(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    const input = document.getElementById('input')
    input.focus()
    input.value = ''
    input.setSelectionRange(0, 0)
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }))
    return true
  })()`)
  await sleep(80)
}

async function setTheme(page: PageContext, theme: "light" | "dark"): Promise<void> {
  await page.setColorScheme(theme)
  await page.evaluate(`(() => { document.documentElement.dataset.theme = ${JSON.stringify(theme)}; document.documentElement.dataset.themeMode = ${JSON.stringify(theme)}; return true })()`)
  await sleep(120)
}

async function panelFacts(page: PageContext): Promise<Record<string, any>> {
  return page.evaluate(`(() => {
    const panel = document.getElementById('mention-panel')
    const input = document.getElementById('input')
    if (!panel || panel.hidden) return { open: false, expanded: input.getAttribute('aria-expanded'), active: input.getAttribute('aria-activedescendant') }
    const rect = panel.getBoundingClientRect()
    const inputRect = input.getBoundingClientRect()
    const items = Array.from(panel.querySelectorAll('.mention-item'))
    return {
      open: true,
      role: panel.getAttribute('role'),
      ariaLabel: panel.getAttribute('aria-label'),
      groups: Array.from(panel.querySelectorAll('.mention-group')).map((group) => ({
        key: group.dataset.group,
        label: group.querySelector('.mention-group-label')?.textContent ?? '',
        count: group.querySelectorAll('.mention-item').length,
      })),
      items: items.map((item) => ({
        kind: item.dataset.kind,
        text: item.querySelector('.mention-item-title, .mention-item-text')?.textContent ?? '',
        role: item.querySelector('.mention-item-role')?.textContent ?? '',
        meta: item.querySelector('.mention-item-meta')?.textContent ?? '',
        active: item.classList.contains('is-active'),
        selected: item.getAttribute('aria-selected'),
        height: item.getBoundingClientRect().height,
        index: Number(item.dataset.index),
      })),
      empty: panel.querySelector('.mention-empty')?.textContent ?? '',
      more: panel.querySelector('.mention-more')?.textContent ?? '',
      active: items.findIndex((item) => item.classList.contains('is-active')),
      inputExpanded: input.getAttribute('aria-expanded'),
      inputActive: input.getAttribute('aria-activedescendant'),
      rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height },
      inputRect: { left: inputRect.left, top: inputRect.top, right: inputRect.right, bottom: inputRect.bottom },
      viewport: { width: window.innerWidth, height: window.innerHeight },
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      background: getComputedStyle(panel).backgroundColor,
    }
  })()`)
}

function assertPanelInViewport(facts: Record<string, any>, label: string): void {
  assert.equal(facts.open, true, `${label} opens the mention panel`)
  assert.ok(facts.rect.left >= 0 && facts.rect.top >= 0, `${label} panel starts inside the viewport`)
  assert.ok(facts.rect.right <= facts.viewport.width + 0.5, `${label} panel stays inside the right edge`)
  assert.ok(facts.rect.bottom <= facts.viewport.height + 0.5, `${label} panel stays inside the bottom edge`)
}

async function composerFacts(page: PageContext): Promise<Record<string, any>> {
  return page.evaluate(`(() => {
    const input = document.getElementById('input')
    const panel = document.getElementById('mention-panel')
    const spans = Array.from(document.querySelectorAll('#composer-mirror span'))
    return {
      value: input.value,
      start: input.selectionStart,
      end: input.selectionEnd,
      spans: spans.map((span) => span.textContent),
      chipBackground: spans[0] ? getComputedStyle(spans[0]).backgroundColor : '',
      panelOpen: Boolean(panel && !panel.hidden),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  })()`)
}

async function itemPoint(page: PageContext, index = 0): Promise<{ x: number; y: number }> {
  const point = await page.evaluate(`(() => {
    const item = document.querySelectorAll('#mention-panel .mention-item')[${index}]
    if (!item) return null
    const rect = item.getBoundingClientRect()
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + Math.min(22, rect.height / 2)) }
  })()`)
  assert.ok(point, `mention item ${index} exists`)
  return point as { x: number; y: number }
}

async function mouseClick(devtools: Devtools, page: PageContext, point: { x: number; y: number }): Promise<void> {
  await devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 }, page.sessionId)
  await devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 }, page.sessionId)
  await sleep(180)
}

async function touchTap(devtools: Devtools, page: PageContext, point: { x: number; y: number }, id: number): Promise<void> {
  await devtools.send(
    "Input.dispatchTouchEvent",
    { type: "touchStart", touchPoints: [{ x: point.x, y: point.y, id, radiusX: 4, radiusY: 4, force: 1 }] },
    page.sessionId,
  )
  await sleep(70)
  await devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, page.sessionId)
  await sleep(200)
}

async function waitForLlm(fixture: Fixture, before: number): Promise<void> {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (fixture.llm.bodies.length > before) return
    await sleep(60)
  }
  assert.fail("main never received the sent message")
}

async function assertPopupAndFilter(fixture: Fixture, page: PageContext): Promise<void> {
  await clearComposer(page)
  await typeText(fixture, page, "@")
  const opened = await panelFacts(page)
  assertPanelInViewport(opened, "desktop @")
  assert.equal(opened.role, "listbox")
  assert.equal(opened.inputExpanded, "true")
  assert.equal(opened.inputActive, "mention-option-0")
  assert.deepEqual(opened.groups.map((group: Record<string, any>) => group.key), ["focus", "message"])
  assert.deepEqual(opened.groups.map((group: Record<string, any>) => group.label), ["Focus", "消息"])
  assert.equal(opened.items.length, 8, "the picker caps at eight candidates")
  assert.equal(opened.items[0].kind, "focus")
  assert.equal(opened.items[0].active, true)
  assert.equal(opened.items[0].selected, "true")
  assert.equal(opened.items[0].height, 32, "desktop candidates are 32px")
  assert.match(opened.more, /^还有 \d+ 条$/u)
  assert.notEqual(opened.background, "rgba(0, 0, 0, 0)", "the panel paints a solid surface")
  await typeText(fixture, page, "登录")
  const filtered = await panelFacts(page)
  assertPanelInViewport(filtered, "desktop filter")
  assert.deepEqual(filtered.groups.map((group: Record<string, any>) => group.count), [1, 2])
  assert.match(filtered.items[0].text, /修复登录页按钮主色/u)
  assert.match(filtered.items[1].text, /登录页/u)
  assert.equal(filtered.items[1].role, "助手")
  assert.equal(filtered.items[2].role, "我")
  await typeText(fixture, page, "不存在")
  const empty = await panelFacts(page)
  assert.equal(empty.open, true)
  assert.equal(empty.empty, "无匹配结果")
  assert.equal(empty.items.length, 0)
  await keyPress(fixture.devtools, page, "Escape", "Escape", 27)
  const closed = await panelFacts(page)
  assert.equal(closed.open, false)
  assert.equal((await composerFacts(page)).value, "@登录不存在", "Escape keeps the draft text")
}

async function assertKeyboardAndFilterNavigation(fixture: Fixture, page: PageContext): Promise<void> {
  await clearComposer(page)
  await typeText(fixture, page, "@登录")
  const base = await panelFacts(page)
  assert.equal(base.active, 0)
  await keyPress(fixture.devtools, page, "ArrowDown", "ArrowDown", 40)
  const down = await panelFacts(page)
  assert.equal(down.active, 1)
  assert.equal(down.items[1].selected, "true")
  assert.equal(down.inputActive, "mention-option-1")
  await keyPress(fixture.devtools, page, "ArrowUp", "ArrowUp", 38)
  assert.equal((await panelFacts(page)).active, 0)
  await keyPress(fixture.devtools, page, "Backspace", "Backspace", 8)
  await keyPress(fixture.devtools, page, "Backspace", "Backspace", 8)
  const shrunk = await panelFacts(page)
  assert.equal(shrunk.open, true, "removing filter characters keeps the panel")
  assert.equal(shrunk.items.length, 8)
  await keyPress(fixture.devtools, page, "Backspace", "Backspace", 8)
  assert.equal((await panelFacts(page)).open, false, "removing @ closes the panel")
  assert.equal((await composerFacts(page)).value, "")
}

async function assertKeyboardSelection(fixture: Fixture, page: PageContext): Promise<void> {
  await clearComposer(page)
  await typeText(fixture, page, "@修复")
  const one = await panelFacts(page)
  assert.deepEqual(one.groups.map((group: Record<string, any>) => group.key), ["focus"])
  assert.equal(one.items.length, 1)
  await keyPress(fixture.devtools, page, "Enter", "Enter", 13)
  const entered = await composerFacts(page)
  assert.equal(entered.panelOpen, false)
  assert.equal(entered.value, `${CHIP_ONE} `)
  assert.equal(entered.start, entered.value.length)
  assert.deepEqual(entered.spans, [CHIP_ONE])
  assert.notEqual(entered.chipBackground, "rgba(0, 0, 0, 0)")
  assert.match(entered.value, /^@focus/u)
  assert.equal(entered.value.includes("@修复"), false)
  await typeText(fixture, page, "请处理")
  const typed = await composerFacts(page)
  assert.equal(typed.value, `${CHIP_ONE} 请处理`)
  assert.equal(typed.panelOpen, false, "typing after a chip never reopens the query already in the chip")
  await typeText(fixture, page, " @修复")
  assert.equal((await panelFacts(page)).open, true)
  await keyPress(fixture.devtools, page, "Enter", "Enter", 13)
  const deduped = await composerFacts(page)
  assert.equal(deduped.spans.length, 1, "selecting the same focus keeps one chip")
  assert.equal(deduped.value.includes("@修复"), false, "the typed query still disappears on dedupe")
  assert.match(deduped.value, /^@focus 【修复登录页按钮主色】 请处理 /u)
  await clearComposer(page)
  await typeText(fixture, page, "@移动")
  assert.equal((await panelFacts(page)).open, true)
  await keyPress(fixture.devtools, page, "Tab", "Tab", 9)
  assert.equal((await composerFacts(page)).value, `${CHIP_TWO} `, "Tab selects the highlighted candidate")
  await clearComposer(page)
}

async function assertNoResultsAndNoMisfire(fixture: Fixture, page: PageContext): Promise<void> {
  await clearComposer(page)
  await typeText(fixture, page, "@zzzz")
  const none = await panelFacts(page)
  assert.equal(none.open, true)
  assert.equal(none.empty, "无匹配结果")
  const beforeBodies = fixture.llm.bodies.length
  const beforeRows = await page.evaluate(`document.querySelectorAll('.row[data-type="user_message"]').length`)
  await keyPress(fixture.devtools, page, "Enter", "Enter", 13)
  await page.waitFor(`document.getElementById('input').value === '' && document.querySelectorAll('.row[data-type="user_message"]').length === ${Number(beforeRows) + 1}`)
  await waitForLlm(fixture, beforeBodies)
  const sent = await page.evaluate(`(() => {
    const rows = Array.from(document.querySelectorAll('.row[data-type="user_message"]'))
    return rows[rows.length - 1].querySelector('.user-text')?.textContent ?? ''
  })()`)
  assert.match(String(sent), /@zzzz/u, "Enter with no results keeps its normal send behavior")
  await clearComposer(page)
  await typeText(fixture, page, "foo@bar")
  assert.equal((await panelFacts(page)).open, false, "an email-looking string does not open the picker")
  await clearComposer(page)
  await page.evaluate(`(() => {
    const input = document.getElementById('input')
    const data = new DataTransfer()
    data.setData('text/plain', '@登录')
    input.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }))
    return true
  })()`)
  await sleep(120)
  assert.equal((await panelFacts(page)).open, false, "pasting an @ mention never auto-opens the picker")
  await clearComposer(page)
  await page.evaluate(`(() => {
    const input = document.getElementById('input')
    input.value = '@pa'
    input.setSelectionRange(3, 3)
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: '@pa' }))
    return true
  })()`)
  await sleep(120)
  assert.equal((await panelFacts(page)).open, false)
  await clearComposer(page)
}

async function assertComposition(fixture: Fixture, page: PageContext): Promise<void> {
  await clearComposer(page)
  await page.evaluate(`(() => {
    const input = document.getElementById('input')
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))
    input.value = '@ce'
    input.setSelectionRange(3, 3)
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertCompositionText', data: 'ce', isComposing: true }))
    return true
  })()`)
  await sleep(120)
  assert.equal((await panelFacts(page)).open, false, "composition never pops the picker")
  await page.evaluate(`(() => {
    const input = document.getElementById('input')
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: 'ce' }))
    return true
  })()`)
  await sleep(160)
  assert.equal((await panelFacts(page)).open, false, "ending a cold composition does not pop the picker")
  await clearComposer(page)
  await typeText(fixture, page, "@")
  assert.equal((await panelFacts(page)).open, true)
  await page.evaluate(`(() => {
    const input = document.getElementById('input')
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))
    input.value = '@修复'
    input.setSelectionRange(3, 3)
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertCompositionText', data: '修复', isComposing: true }))
    return true
  })()`)
  assert.equal((await panelFacts(page)).open, false, "the picker hides while an IME composes")
  await page.evaluate(`(() => {
    const input = document.getElementById('input')
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '修复' }))
    return true
  })()`)
  await sleep(220)
  const after = await panelFacts(page)
  assert.equal(after.open, true)
  assert.equal(after.items.length, 1)
  assert.match(after.items[0].text, /修复登录页按钮主色/u)
  await keyPress(fixture.devtools, page, "Escape", "Escape", 27)
  await clearComposer(page)
}

async function assertClickQuoteAndSend(fixture: Fixture, page: PageContext): Promise<void> {
  await clearComposer(page)
  await typeText(fixture, page, "@修复")
  await keyPress(fixture.devtools, page, "Enter", "Enter", 13)
  await typeText(fixture, page, "@message 帮我")
  const messagePanel = await panelFacts(page)
  assert.deepEqual(messagePanel.groups.map((group: Record<string, any>) => group.key), ["message"])
  assert.equal(messagePanel.items.length, 1)
  assert.match(messagePanel.items[0].text, /帮我把登录页/u)
  await mouseClick(fixture.devtools, page, await itemPoint(page, 0))
  const picked = await composerFacts(page)
  assert.equal(picked.panelOpen, false)
  assert.equal(picked.spans.length, 2)
  assert.equal(picked.value, `${CHIP_ONE} ${CHIP_USER} `)
  assert.equal(picked.value.includes("@message 帮我"), false)
  await typeText(fixture, page, "一起处理")
  const beforeBodies = fixture.llm.bodies.length
  await keyPress(fixture.devtools, page, "Enter", "Enter", 13)
  await page.waitFor(`document.getElementById('input').value === '' && document.querySelectorAll('.row[data-type="user_message"] .mention-link').length >= 2`)
  await waitForLlm(fixture, beforeBodies)
  await sleep(180)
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
  assert.match(sent.text, new RegExp(CHIP_ONE, "u"))
  assert.match(sent.text, /@message 【帮我把登录页的按钮改成主色，并检查…】/u)
  assert.match(sent.text, /一起处理/u)
  assert.equal(sent.text.includes("[引用]"), false)
  assert.equal(sent.links.some((link: Record<string, string>) => link.kind === "focus" && link.id === FOCUS_ONE.id), true)
  assert.equal(sent.links.some((link: Record<string, string>) => link.kind === "message" && link.seq === String(fixture.userSeq)), true)
  const llmUser = String(fixture.llm.bodies[fixture.llm.bodies.length - 1]?.messages?.at(-1)?.content ?? "")
  assert.match(llmUser, /\[引用\]/u)
  assert.match(llmUser, new RegExp(`focus:${FOCUS_ONE.id}`, "u"))
  assert.match(llmUser, new RegExp(`seq:${fixture.userSeq}`, "u"))
  assert.match(llmUser, /role:user/u)
}

async function assertQuoteMenuStaysAlone(fixture: Fixture, page: PageContext): Promise<void> {
  await clearComposer(page)
  await typeText(fixture, page, "@")
  assert.equal((await panelFacts(page)).open, true)
  const userRow = `.row[data-type="user_message"][data-seq="${fixture.userSeq}"]`
  await page.evaluate(`document.querySelector(${JSON.stringify(userRow)}).scrollIntoView({ block: 'center', behavior: 'instant' }); true`)
  await sleep(150)
  const point = await page.evaluate(`(() => {
    const row = document.querySelector(${JSON.stringify(userRow)})
    const rect = row.getBoundingClientRect()
    return { x: Math.round(rect.left + Math.min(64, rect.width / 2)), y: Math.round(rect.top + Math.min(24, rect.height / 2)) }
  })()`)
  await fixture.devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x: (point as any).x, y: (point as any).y, button: "right", clickCount: 1 }, page.sessionId)
  await fixture.devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: (point as any).x, y: (point as any).y, button: "right", clickCount: 1 }, page.sessionId)
  await sleep(180)
  assert.equal((await panelFacts(page)).open, false, "right click closes the mention picker")
  assert.equal(await page.evaluate(`document.getElementById('quote-menu')?.hidden === false`), true, "the quote menu still opens")
  await keyPress(fixture.devtools, page, "Escape", "Escape", 27)
  assert.equal(await page.evaluate(`document.getElementById('quote-menu')?.hidden !== false`), true)
  await clearComposer(page)
}

async function assertDesktopThemesAndRoutes(fixture: Fixture, page: PageContext): Promise<void> {
  await setTheme(page, "dark")
  await typeText(fixture, page, "@")
  const dark = await panelFacts(page)
  assertPanelInViewport(dark, "desktop dark")
  assert.notEqual(dark.background, "rgba(0, 0, 0, 0)")
  await keyPress(fixture.devtools, page, "Escape", "Escape", 27)
  await clearComposer(page)
  await fixture.devtools.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, page.sessionId)
  await sleep(200)
  await typeText(fixture, page, "@修复")
  const wide = await panelFacts(page)
  assertPanelInViewport(wide, "desktop 1440")
  assert.equal(wide.overflow, 0)
  await keyPress(fixture.devtools, page, "Escape", "Escape", 27)
  await clearComposer(page)
  await setTheme(page, "light")
}

async function desktopFlow(): Promise<void> {
  const { fixture, chrome } = await startFixture()
  const page = await openPage(fixture.devtools, fixture.url, { width: 1280, height: 900, mobile: false }, "light")
  try {
    await ready(page, fixture)
    await assertPopupAndFilter(fixture, page)
    await assertKeyboardAndFilterNavigation(fixture, page)
    await assertKeyboardSelection(fixture, page)
    await assertNoResultsAndNoMisfire(fixture, page)
    await assertComposition(fixture, page)
    await assertClickQuoteAndSend(fixture, page)
    await assertQuoteMenuStaysAlone(fixture, page)
    await assertDesktopThemesAndRoutes(fixture, page)
    await page.evaluate(`(() => { window.dispatchEvent(new Event('hashchange')); return true })()`)
    assert.equal(await page.evaluate(`document.documentElement.scrollWidth - document.documentElement.clientWidth`), 0)
    assert.deepEqual(consoleErrors(fixture.devtools.events, 0), [], "desktop console stays clean")
  } finally {
    await page.close()
    await closeFixture(fixture, chrome)
  }
}

test("desktop @ autocomplete filters, navigates, inserts chips and sends quotes", { timeout: 120_000 }, async () => {
  await desktopFlow()
})

async function assertMobilePopupAndTap(fixture: Fixture, page: PageContext): Promise<void> {
  await clearComposer(page)
  await typeText(fixture, page, "@")
  const opened = await panelFacts(page)
  assertPanelInViewport(opened, "mobile @")
  assert.ok(opened.rect.bottom <= opened.inputRect.top + 1, "the phone panel sits above the input")
  assert.equal(opened.items.length, 8)
  assert.ok(opened.items.every((item: Record<string, any>) => item.height >= 44), "phone candidates are at least 44px")
  assert.equal(opened.overflow, 0)
  assert.equal(opened.role, "listbox")
  await typeText(fixture, page, "移动")
  const filtered = await panelFacts(page)
  assert.deepEqual(filtered.groups.map((group: Record<string, any>) => group.key), ["focus"])
  assert.equal(filtered.items.length, 1)
  assert.match(filtered.items[0].text, /移动端抽屉引用卡片/u)
  await touchTap(fixture.devtools, page, await itemPoint(page, 0), 1)
  const picked = await composerFacts(page)
  assert.equal(picked.panelOpen, false)
  assert.equal(picked.value, `${CHIP_TWO} `)
  assert.deepEqual(picked.spans, [CHIP_TWO])
  assert.equal(picked.value.includes("@移动"), false)
  await typeText(fixture, page, "手机请处理")
  assert.equal((await composerFacts(page)).value, `${CHIP_TWO} 手机请处理`)
  const beforeBodies = fixture.llm.bodies.length
  await page.evaluate(`document.getElementById('send').click(); true`)
  await page.waitFor(`document.getElementById('input').value === '' && document.querySelectorAll('.row[data-type="user_message"] .mention-link').length >= 1`)
  await waitForLlm(fixture, beforeBodies)
  await sleep(200)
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
  assert.match(sent.text, new RegExp(CHIP_TWO, "u"))
  assert.equal(sent.text.includes("[引用]"), false)
  assert.equal(sent.links.some((link: Record<string, string>) => link.kind === "focus" && link.id === FOCUS_TWO.id), true)
  const llmUser = String(fixture.llm.bodies[fixture.llm.bodies.length - 1]?.messages?.at(-1)?.content ?? "")
  assert.match(llmUser, /\[引用\]/u)
  assert.match(llmUser, new RegExp(`focus:${FOCUS_TWO.id}`, "u"))
}

async function assertMobileMessageTapAndClosures(fixture: Fixture, page: PageContext): Promise<void> {
  await clearComposer(page)
  await typeText(fixture, page, "@message 帮我")
  assert.deepEqual((await panelFacts(page)).groups.map((group: Record<string, any>) => group.key), ["message"])
  await touchTap(fixture.devtools, page, await itemPoint(page, 0), 2)
  const picked = await composerFacts(page)
  assert.equal(picked.value, `${CHIP_USER} `)
  assert.deepEqual(picked.spans, [CHIP_USER])
  await clearComposer(page)
  await typeText(fixture, page, "@")
  await page.evaluate(`document.getElementById('input').blur(); true`)
  await sleep(160)
  assert.equal((await panelFacts(page)).open, false, "blur closes the phone picker")
  assert.equal((await composerFacts(page)).value, "@", "blur keeps the draft")
  await clearComposer(page)
  await typeText(fixture, page, "@")
  assert.equal((await panelFacts(page)).open, true)
  await touchTap(fixture.devtools, page, { x: 24, y: 180 }, 3)
  assert.equal((await panelFacts(page)).open, false, "tapping outside closes the phone picker")
  await clearComposer(page)
  await typeText(fixture, page, "@")
  await page.evaluate(`(() => {
    const timeline = document.getElementById('timeline')
    timeline.scrollTop = Math.max(0, timeline.scrollTop - 40)
    timeline.dispatchEvent(new Event('scroll'))
    window.dispatchEvent(new Event('hashchange'))
    return true
  })()`)
  await sleep(160)
  assert.equal((await panelFacts(page)).open, false, "scrolling or switching sessions closes the picker")
  await clearComposer(page)
}

async function assertMobileDark(fixture: Fixture, page: PageContext): Promise<void> {
  await setTheme(page, "dark")
  await typeText(fixture, page, "@登录")
  const dark = await panelFacts(page)
  assertPanelInViewport(dark, "mobile dark")
  assert.equal(dark.items.length, 3)
  assert.ok(dark.rect.bottom <= dark.inputRect.top + 1)
  assert.notEqual(dark.background, "rgba(0, 0, 0, 0)")
  assert.equal(dark.overflow, 0)
  await keyPress(fixture.devtools, page, "Escape", "Escape", 27)
  await clearComposer(page)
  await setTheme(page, "light")
}

async function mobileFlow(): Promise<void> {
  const { fixture, chrome } = await startFixture()
  const page = await openPage(fixture.devtools, fixture.url, { width: 390, height: 844, mobile: true }, "light")
  try {
    await page.devtools.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 3, mobile: true }, page.sessionId)
    await sleep(120)
    await ready(page, fixture)
    await assertMobilePopupAndTap(fixture, page)
    await assertMobileMessageTapAndClosures(fixture, page)
    await assertMobileDark(fixture, page)
    assert.deepEqual(consoleErrors(fixture.devtools.events, 0), [], "mobile console stays clean")
  } finally {
    await page.close()
    await closeFixture(fixture, chrome)
  }
}

test("mobile @ autocomplete taps chips, closes cleanly and sends quotes in light and dark", { timeout: 120_000 }, async () => {
  await mobileFlow()
})
