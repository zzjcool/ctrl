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
const HISTORY_PAIRS = 8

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

async function chooseMenu(devtools: Devtools, page: PageContext): Promise<void> {
  const point = await menuPoint(page)
  assert.ok(point, "the quote menu is open")
  await leftClick(devtools, page, point)
  await sleep(450)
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
  await devtools.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key, code, windowsVirtualKeyCode: keyCode, modifiers }, page.sessionId)
  await devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode, modifiers }, page.sessionId)
  await sleep(120)
}

async function setTheme(page: PageContext, theme: "light" | "dark"): Promise<void> {
  await page.setColorScheme(theme)
  await page.evaluate(`(() => { document.documentElement.dataset.theme = ${JSON.stringify(theme)}; document.documentElement.dataset.themeMode = ${JSON.stringify(theme)}; return true })()`)
  await sleep(120)
}

function assertMenuInViewport(facts: Record<string, any>, label: string): void {
  assert.equal(facts.open, true, `${label} opens the quote menu`)
  assert.ok(facts.menu.left >= 0 && facts.menu.top >= 0, `${label} menu starts inside the viewport`)
  assert.ok(facts.menu.right <= facts.viewport.width + 0.5, `${label} menu stays inside the right edge`)
  assert.ok(facts.menu.bottom <= facts.viewport.height + 0.5, `${label} menu stays inside the bottom edge`)
}

async function desktopQuoteMessagesAndFocus(fixture: Fixture, page: PageContext, userRow: string, assistantRow: string): Promise<void> {
  await rightClick(fixture.devtools, page, await stablePoint(page, userRow))
  const messageMenu = await menuFacts(page)
  assertMenuInViewport(messageMenu, "desktop message")
  assert.equal(messageMenu.label, "引用消息")
  assert.equal(messageMenu.kind, "message")
  assert.equal(messageMenu.role, "menu")
  assert.equal(messageMenu.itemRole, "menuitem")
  assert.equal(messageMenu.itemHeight, 32, "desktop menu items are 32px")
  assert.equal(messageMenu.active, true, "the menu item takes focus for keyboard use")
  await chooseMenu(fixture.devtools, page)
  const one = await composerFacts(page)
  assert.match(one.value, /^@message 【帮我把登录页的按钮改成主色，并检查…】 $/u)
  assert.equal(one.spans.length, 1)
  assert.notEqual(one.chipBackground, "rgba(0, 0, 0, 0)", "the composer chip paints a visible background")
  assert.equal(one.expanded, true, "a chip unfolds the composer like text")

  await rightClick(fixture.devtools, page, await stablePoint(page, assistantRow))
  await chooseMenu(fixture.devtools, page)
  const two = await composerFacts(page)
  assert.equal(two.spans.length, 2, "a second quote adds a second chip")
  assert.match(two.value, /@message 【好的，我会先查登录页的按钮样式和主…】/u)

  await rightClick(fixture.devtools, page, await stablePoint(page, `.focus-item[data-focus-id="${FOCUS_ONE.id}"]`))
  const focusMenu = await menuFacts(page)
  assert.equal(focusMenu.label, "引用 Focus")
  assert.equal(focusMenu.kind, "focus")
  await chooseMenu(fixture.devtools, page)
  const three = await composerFacts(page)
  assert.match(three.value, new RegExp(`@focus 【${FOCUS_ONE.title}】`, "u"))
  assert.equal(three.spans.length, 3)
  await rightClick(fixture.devtools, page, await stablePoint(page, `.focus-item[data-focus-id="${FOCUS_ONE.id}"]`))
  await chooseMenu(fixture.devtools, page)
  assert.equal((await composerFacts(page)).spans.length, 3, "quoting the same focus again is deduped")
}

async function desktopKeyboardAndDelete(fixture: Fixture, page: PageContext): Promise<void> {
  await page.evaluate(`document.querySelector('.focus-item[data-focus-id="${FOCUS_TWO.id}"]').focus(); true`)
  await keyPress(fixture.devtools, page, "F10", "F10", 121, 8)
  assert.equal((await menuFacts(page)).open, true, "Shift+F10 opens the quote menu on a focused card")
  await keyPress(fixture.devtools, page, "Enter", "Enter", 13)
  const four = await composerFacts(page)
  assert.equal(four.spans.length, 4, "Enter on the menu inserts the quote")
  assert.match(four.value, new RegExp(`@focus 【${FOCUS_TWO.title}】`, "u"))
  const focusStart = four.value.indexOf(`@focus 【${FOCUS_ONE.title}】`)
  const focusEnd = focusStart + `@focus 【${FOCUS_ONE.title}】`.length
  await page.evaluate(`(() => { const input = document.getElementById('input'); input.focus(); input.setSelectionRange(${focusEnd}, ${focusEnd}); return true })()`)
  await keyPress(fixture.devtools, page, "Backspace", "Backspace", 8)
  const afterDelete = await composerFacts(page)
  assert.equal(afterDelete.value.includes(`@focus 【${FOCUS_ONE.title}】`), false, "Backspace removes the whole chip")
  assert.equal(afterDelete.spans.length, 3)
  assert.equal(afterDelete.value.includes("@message 【帮我把登录页的按钮改成主色，并检查…】"), true)
}

async function desktopMenuClosures(fixture: Fixture, page: PageContext, userRow: string): Promise<void> {
  await rightClick(fixture.devtools, page, await stablePoint(page, userRow))
  assert.equal((await menuFacts(page)).open, true)
  await keyPress(fixture.devtools, page, "Escape", "Escape", 27)
  assert.equal((await menuFacts(page)).open, false, "Escape closes the menu")
  await rightClick(fixture.devtools, page, await stablePoint(page, userRow))
  await leftClick(fixture.devtools, page, { x: 1180, y: 120 })
  assert.equal((await menuFacts(page)).open, false, "a click outside closes the menu")
  await rightClick(fixture.devtools, page, await stablePoint(page, userRow))
  await page.evaluate(`(() => { const timeline = document.getElementById('timeline'); timeline.scrollTop = Math.max(0, timeline.scrollTop - 60); return true })()`)
  await sleep(160)
  assert.equal((await menuFacts(page)).open, false, "scrolling closes the menu")
  await rightClick(fixture.devtools, page, await stablePoint(page, `.focus-item[data-focus-id="${FOCUS_TWO.id}"] .focus-detail-open`))
  assert.equal((await menuFacts(page)).open, false, "interactive controls keep their own context behaviour")
}

async function desktopSend(fixture: Fixture, page: PageContext, assistantRow: string): Promise<void> {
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
  assert.equal(await page.evaluate(`Boolean(document.querySelector('${assistantRow} .row-quote'))`), false, "old messages still render without quotes")
}

async function desktopTest(): Promise<void> {
  const { fixture, chrome } = await startFixture()
  const page = await openPage(fixture.devtools, fixture.url, { width: 1280, height: 900, mobile: false }, "light")
  try {
    await ready(page, fixture)
    await openFocusPanel(page)
    const userRow = `.row[data-type="user_message"][data-seq="${fixture.userSeq}"]`
    const assistantRow = `.row[data-type="assistant_message"][data-seq="${fixture.assistantSeq}"]`
    assert.equal((await composerFacts(page)).value, "", "the composer starts empty")
    assert.equal(await page.evaluate(`Boolean(document.querySelector('${assistantRow} .row-quote'))`), false, "old messages keep no quote block")
    await desktopQuoteMessagesAndFocus(fixture, page, userRow, assistantRow)
    await desktopKeyboardAndDelete(fixture, page)
    await desktopMenuClosures(fixture, page, userRow)
    await page.evaluate(`(() => {
      const row = document.querySelector('${userRow}')
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: window.innerWidth - 4, clientY: window.innerHeight - 4 }))
      return true
    })()`)
    await sleep(150)
    const edgeMenu = await menuFacts(page)
    assertMenuInViewport(edgeMenu, "desktop edge")
    assert.ok(edgeMenu.menu.left < 1276, "the menu flips left at the right edge")
    assert.ok(edgeMenu.menu.top < 896, "the menu flips up at the bottom edge")
    await keyPress(fixture.devtools, page, "Escape", "Escape", 27)
    assert.equal((await menuFacts(page)).open, false)
    await desktopSend(fixture, page, assistantRow)
    await page.evaluate(`document.querySelector('.focus-item[data-focus-id="${FOCUS_ONE.id}"] .focus-title').click(); true`)
    await page.waitFor(`!document.getElementById('focus-detail').hidden`)
    assert.equal(await page.evaluate(`document.getElementById('focus-panel').hidden`), true, "a short click still opens the focus detail")
    await setTheme(page, "dark")
    await rightClick(fixture.devtools, page, await stablePoint(page, userRow))
    assertMenuInViewport(await menuFacts(page), "desktop dark")
    assert.equal(await page.evaluate(`document.documentElement.scrollWidth - document.documentElement.clientWidth`), 0, "dark desktop has no horizontal overflow")
    assert.deepEqual(consoleErrors(fixture.devtools.events, 0), [], "desktop console stays clean")
  } finally {
    await page.close()
    await closeFixture(fixture, chrome)
  }
}

async function mobileLongPressMessage(fixture: Fixture, page: PageContext, userRow: string, rowPoint: { x: number; y: number }): Promise<void> {
  await touchStart(fixture.devtools, page, rowPoint, 1)
  await sleep(150)
  await fixture.devtools.send(
    "Input.dispatchTouchEvent",
    { type: "touchMove", touchPoints: [{ x: rowPoint.x + 30, y: rowPoint.y + 20, id: 1, radiusX: 4, radiusY: 4, force: 1 }] },
    page.sessionId,
  )
  await sleep(520)
  await touchEnd(fixture.devtools, page)
  assert.equal((await menuFacts(page)).open, false, "moving the finger cancels the long press")
  assert.equal(await page.evaluate(`document.querySelector('${userRow} .user-text').textContent`).then((text) => String(text).includes("帮我把登录页")), true)
  assert.equal(await page.evaluate(`String(window.getSelection())`), "", "moving leaves no stray selection")
  await touchStart(fixture.devtools, page, rowPoint, 2)
  await sleep(600)
  const messageMenu = await menuFacts(page)
  assertMenuInViewport(messageMenu, "mobile message")
  assert.equal(messageMenu.label, "引用消息")
  assert.equal(messageMenu.itemHeight, 44, "mobile menu items are 44px touch targets")
  assert.equal(messageMenu.selection, "", "long press opens the menu instead of selecting text")
  await touchEnd(fixture.devtools, page)
  assert.equal((await menuFacts(page)).open, true, "the menu stays open after lifting the finger")
  await tap(fixture.devtools, page, (await menuPoint(page))!, 3)
  const quoted = await composerFacts(page)
  assert.match(quoted.value, /^@message 【帮我把登录页的按钮改成主色，并检查…】 $/u)
  assert.equal(quoted.spans.length, 1)
  assert.equal(quoted.overflow, 0, "the phone composer does not overflow horizontally")
}

async function mobileFocusCard(fixture: Fixture, page: PageContext): Promise<void> {
  await page.evaluate(`document.querySelector('[data-work-open="focus"]').click(); true`)
  await page.waitFor(`document.body.classList.contains('panel-open') && document.querySelector('.focus-item[data-focus-id="${FOCUS_ONE.id}"]')`)
  await sleep(300)
  const cardPoint = (await pointOf(page, `.focus-item[data-focus-id="${FOCUS_ONE.id}"]`))!
  await touchStart(fixture.devtools, page, cardPoint, 5)
  await sleep(600)
  const cardMenu = await menuFacts(page)
  assertMenuInViewport(cardMenu, "mobile card")
  assert.equal(cardMenu.label, "引用 Focus")
  assert.equal(cardMenu.kind, "focus")
  await touchEnd(fixture.devtools, page)
  assert.equal(await page.evaluate(`document.getElementById('focus-detail').hidden`), true, "long press does not open the card detail")
  await tap(fixture.devtools, page, (await menuPoint(page))!, 6)
  const quotedCard = await composerFacts(page)
  assert.match(quotedCard.value, new RegExp(`@focus 【${FOCUS_ONE.title}】`, "u"))
  assert.equal(quotedCard.spans.length, 2)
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
  const llmUser = String(fixture.llm.bodies[fixture.llm.bodies.length - 1]?.messages?.at(-1)?.content ?? "")
  assert.match(llmUser, /\[引用\]/u)
  assert.match(llmUser, new RegExp(`focus:${FOCUS_ONE.id}`, "u"))
}

async function mobileDarkMenu(fixture: Fixture, page: PageContext, userRow: string): Promise<void> {
  await setTheme(page, "dark")
  await page.evaluate(`document.querySelector('${userRow}').scrollIntoView({ block: 'center', behavior: 'instant' }); true`)
  await sleep(150)
  const darkRow = (await pointOf(page, userRow))!
  await touchStart(fixture.devtools, page, darkRow, 8)
  await sleep(600)
  const darkMenu = await menuFacts(page)
  assertMenuInViewport(darkMenu, "mobile dark")
  assert.equal(darkMenu.itemHeight, 44)
  const menuBg = await page.evaluate(`getComputedStyle(document.getElementById('quote-menu')).backgroundColor`)
  assert.notEqual(menuBg, "rgba(0, 0, 0, 0)", "the dark menu paints a solid panel")
  await touchEnd(fixture.devtools, page)
  await sleep(100)
  await page.evaluate(`document.getElementById('input').focus(); true`)
  await keyPress(fixture.devtools, page, "Escape", "Escape", 27)
  assert.equal(await page.evaluate(`document.getElementById('quote-menu')?.hidden !== false`), true, "Escape closes the phone menu")
  await page.evaluate(`document.querySelector('${userRow}').scrollIntoView({ block: 'center', behavior: 'instant' }); true`)
  await sleep(150)
  await touchStart(fixture.devtools, page, (await pointOf(page, userRow))!, 9)
  await sleep(600)
  assert.equal((await menuFacts(page)).open, true, "the phone menu reopens for the outside tap check")
  await touchEnd(fixture.devtools, page)
  await tap(fixture.devtools, page, { x: 40, y: 200 }, 10)
  assert.equal((await menuFacts(page)).open, false, "tapping outside closes the phone menu")
  assert.equal(await page.evaluate(`document.documentElement.scrollWidth - document.documentElement.clientWidth`), 0, "dark mobile has no horizontal overflow")
  assert.deepEqual(consoleErrors(fixture.devtools.events, 0), [], "mobile console stays clean")
}

async function mobileTest(): Promise<void> {
  const { fixture, chrome } = await startFixture()
  const page = await openPage(fixture.devtools, fixture.url, { width: 390, height: 844, mobile: true }, "light")
  try {
    await ready(page, fixture)
    const userRow = `.row[data-type="user_message"][data-seq="${fixture.userSeq}"]`
    await page.evaluate(`document.querySelector('${userRow}').scrollIntoView({ block: 'center', behavior: 'instant' }); true`)
    await sleep(150)
    await mobileLongPressMessage(fixture, page, userRow, (await pointOf(page, userRow))!)
    await mobileFocusCard(fixture, page)
    await mobileShortTap(fixture, page)
    await mobileSendAndVerify(fixture, page)
    await mobileDarkMenu(fixture, page, userRow)
  } finally {
    await page.close()
    await closeFixture(fixture, chrome)
  }
}

test("desktop right click quotes messages and focus cards as chips and sends the quote context", { timeout: 120_000 }, async () => {
  await desktopTest()
})

test("mobile long press quotes messages and focus cards, keeps taps and closes cleanly", { timeout: 120_000 }, async () => {
  await mobileTest()
})
