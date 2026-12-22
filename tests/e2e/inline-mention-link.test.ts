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

const FOCUS_ONE = { id: "foc-inline-one", title: "修复登录页按钮主色", text: "检查亮暗主题变量并更新按钮样式" }
const FOCUS_TWO = { id: "foc-inline-two", title: "移动端抽屉引用卡片", text: "手机长按引用" }
const TARGET_TEXT = "被引用的原始消息"
const FOCUS_ONE_TOKEN = `@focus 【${FOCUS_ONE.title}】`
const FOCUS_TWO_TOKEN = `@focus 【${FOCUS_TWO.title}】`
const MESSAGE_TOKEN = `@message 【${TARGET_TEXT}】`
const HISTORY_PAIRS = 5

interface Fixture {
  root: string
  workspace: string
  profile: string
  running: RunningServer
  llm: FakeLlm
  devtools: Devtools
  url: string
  targetSeq: number
  newSeq: number
  legacySeq: number
  oldCardSeq: number
  manualSeq: number
}

async function closeFixture(fixture: Fixture, chrome: ReturnType<typeof spawnChrome>): Promise<void> {
  await closeChrome(chrome)
  await fixture.llm.close()
  await fixture.running.close()
  await rmTree(fixture.root)
  await rmTree(fixture.workspace)
  await rmTree(fixture.profile)
}

function quoteMessageText(refSeq: number): string {
  return [
    `${FOCUS_ONE_TOKEN} ${MESSAGE_TOKEN} 请一起处理`,
    "",
    "[引用]",
    `${FOCUS_ONE_TOKEN} · focus:${FOCUS_ONE.id}`,
    `${MESSAGE_TOKEN} · seq:${refSeq} · role:user`,
    `> ${TARGET_TEXT}`,
  ].join("\n")
}

async function startFixture(extraFlags: string[] = []): Promise<{ fixture: Fixture; chrome: ReturnType<typeof spawnChrome> }> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-inline-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-inline-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-inline-chrome-"))
  const llm = await startFakeLlm()
  const running = await startServer({
    root,
    agent: "inline-e2e",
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
  upsertFocus(db, { ...FOCUS_ONE, state: "open" })
  upsertFocus(db, { ...FOCUS_TWO, state: "review" })
  const session = openSession("main", { home: running.ctx.agentHome })
  session.appendUserMessage("开场白")
  session.appendAssistantMessage({ text: "开场回复" })
  const target = session.appendUserMessage(TARGET_TEXT)
  for (let index = 0; index < HISTORY_PAIRS; index += 1) {
    session.appendUserMessage(`中间消息 ${index}：用于拉开目标消息与引用消息的距离`)
    session.appendAssistantMessage({ text: `中间回复 ${index}` })
  }
  const quoted = session.appendUserMessage(quoteMessageText(target.seq))
  const legacy = session.appendUserMessage(`${FOCUS_TWO_TOKEN} 旧格式消息\n[引用]\n${FOCUS_TWO_TOKEN} · focus:${FOCUS_TWO.id}`)
  const oldCard = session.appendUserMessage(`旧的引用消息没有内联标记\n\n[引用]\n${FOCUS_TWO_TOKEN} · focus:${FOCUS_TWO.id}\n> 旧摘录`)
  const manual = session.appendUserMessage("手动 @focus 【不存在的 Focus】")
  session.appendAssistantMessage({ text: "收到" })
  const port = await freePort()
  const chrome = spawnChrome(profile, port, ["--hide-scrollbars", ...extraFlags])
  const devtools = await connect(await waitForSocket(port))
  const fixture: Fixture = {
    root,
    workspace,
    profile,
    running,
    llm,
    devtools,
    url: `http://127.0.0.1:${running.port}/`,
    targetSeq: target.seq,
    newSeq: quoted.seq,
    legacySeq: legacy.seq,
    oldCardSeq: oldCard.seq,
    manualSeq: manual.seq,
  }
  return { fixture, chrome }
}

async function ready(page: PageContext, fixture: Fixture): Promise<void> {
  await page.waitFor(
    `document.querySelector('.row[data-type="user_message"][data-seq="${fixture.newSeq}"] .mention-link[data-message-seq]') && document.querySelector('.row[data-seq="${fixture.targetSeq}"]')`,
  )
  await sleep(300)
}

function rowSelector(seq: number): string {
  return `.row[data-seq="${seq}"]`
}

async function bringRow(page: PageContext, seq: number): Promise<void> {
  await page.evaluate(`document.querySelector(${JSON.stringify(rowSelector(seq))}).scrollIntoView({ block: 'center', behavior: 'instant' }); true`)
  await sleep(200)
}

async function pointOf(page: PageContext, selector: string): Promise<{ x: number; y: number }> {
  const point = await page.evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) return null
    const rects = node.getClientRects()
    const rect = rects.length > 0 ? rects[0] : node.getBoundingClientRect()
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) }
  })()`)
  assert.ok(point, `missing ${selector}`)
  return point as { x: number; y: number }
}

async function clickPoint(devtools: Devtools, page: PageContext, point: { x: number; y: number }): Promise<void> {
  await devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 }, page.sessionId)
  await devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 }, page.sessionId)
  await sleep(180)
}

async function tapPoint(devtools: Devtools, page: PageContext, point: { x: number; y: number }, id: number): Promise<void> {
  await devtools.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: point.x, y: point.y, id, radiusX: 4, radiusY: 4, force: 1 }] }, page.sessionId)
  await sleep(70)
  await devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, page.sessionId)
  await sleep(220)
}

async function keyPress(devtools: Devtools, page: PageContext, key: string, code: string, keyCode: number): Promise<void> {
  await devtools.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key, code, windowsVirtualKeyCode: keyCode }, page.sessionId)
  await devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode }, page.sessionId)
  await sleep(180)
}

async function setTheme(page: PageContext, theme: "light" | "dark"): Promise<void> {
  await page.setColorScheme(theme)
  await page.evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}; document.documentElement.dataset.themeMode = ${JSON.stringify(theme)}; true`)
  await sleep(140)
}

function inspectQuotes(page: PageContext, fixture: Fixture): Promise<Record<string, any>> {
  return page.evaluate(`(() => {
    const rowOf = (seq) => document.querySelector('.row[data-seq="' + seq + '"]')
    const fresh = rowOf(${fixture.newSeq})
    const links = Array.from(fresh.querySelectorAll('.mention-link')).map((node) => ({
      kind: node.dataset.mentionKind,
      id: node.dataset.focusId || '',
      seq: node.dataset.messageSeq || '',
      text: node.textContent,
      tag: node.tagName,
      role: node.getAttribute('role') || '',
      tabIndex: node.tabIndex,
      color: getComputedStyle(node).color,
      decoration: getComputedStyle(node).textDecorationLine,
      display: getComputedStyle(node).display,
    }))
    const legacy = rowOf(${fixture.legacySeq})
    const oldCard = rowOf(${fixture.oldCardSeq})
    const manual = rowOf(${fixture.manualSeq})
    const userText = fresh.querySelector('.user-text')
    const range = document.createRange()
    range.selectNodeContents(userText)
    const selection = window.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    const copied = String(selection)
    selection.removeAllRanges()
    return {
      links,
      text: userText.textContent,
      copied,
      quoteCards: fresh.querySelectorAll('.row-quote').length,
      legacyLinks: legacy.querySelectorAll('.mention-link').length,
      legacyCards: legacy.querySelectorAll('.row-quote').length,
      oldCardCards: oldCard.querySelectorAll('.row-quote').length,
      oldCardText: oldCard.querySelector('.row-quote')?.textContent || '',
      manualLinks: manual.querySelectorAll('.mention-link').length,
      manualFocusId: manual.querySelector('.mention-link')?.dataset.focusId || '',
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      plainColor: getComputedStyle(userText).color,
    }
  })()`)
}

function assertInspect(facts: Record<string, any>, fixture: Fixture): void {
  assert.equal(facts.quoteCards, 0, "inline mentions replace the duplicate quote card")
  assert.equal(facts.text.includes("[引用]"), false, "the quote metadata block stays out of the visible text")
  assert.deepEqual(facts.links.map((link: Record<string, any>) => [link.kind, link.id, link.seq]), [
    ["focus", FOCUS_ONE.id, ""],
    ["message", "", String(fixture.targetSeq)],
  ])
  assert.equal(facts.links[0].text, FOCUS_ONE_TOKEN)
  assert.equal(facts.links[1].text, MESSAGE_TOKEN)
  assert.equal(facts.links[0].tag, "A")
  assert.equal(facts.links[0].role, "button")
  assert.equal(facts.links[0].tabIndex, 0)
  assert.match(facts.links[0].decoration, /underline/u)
  assert.equal(facts.links[0].display, "inline")
  assert.notEqual(facts.links[0].color, facts.plainColor)
  assert.ok(facts.copied.includes(FOCUS_ONE_TOKEN))
  assert.ok(facts.copied.includes(MESSAGE_TOKEN))
  assert.equal(facts.legacyLinks, 1, "legacy single-newline quote blocks become inline links")
  assert.equal(facts.legacyCards, 0)
  assert.equal(facts.oldCardCards, 1, "old messages without inline tokens keep the readable quote card")
  assert.match(facts.oldCardText, new RegExp(FOCUS_TWO.id, "u"))
  assert.equal(facts.manualLinks, 1, "manual @focus text is still rendered as a link")
  assert.equal(facts.manualFocusId, "")
  assert.equal(facts.overflow, 0)
}

async function verifyMessageClick(devtools: Devtools, page: PageContext, fixture: Fixture, touch: boolean): Promise<void> {
  await bringRow(page, fixture.newSeq)
  const point = await pointOf(page, `${rowSelector(fixture.newSeq)} .mention-link[data-mention-kind="message"]`)
  if (touch) await tapPoint(devtools, page, point, 11)
  else await clickPoint(devtools, page, point)
  await page.waitFor(`(() => {
    const row = document.querySelector(${JSON.stringify(rowSelector(fixture.targetSeq))})
    if (!row || !row.classList.contains('is-located')) return false
    const rect = row.getBoundingClientRect()
    return rect.top >= -2 && rect.bottom <= window.innerHeight + 2
  })()`)
  const located = await page.evaluate<Record<string, any>>(`(() => {
    const row = document.querySelector(${JSON.stringify(rowSelector(fixture.targetSeq))})
    const rect = row.getBoundingClientRect()
    return { top: rect.top, bottom: rect.bottom, height: window.innerHeight, panelOpen: document.body.classList.contains('panel-open') }
  })()`)
  assert.ok(located.top >= -2 && located.bottom <= located.height + 2, "the located message scrolls into view")
  if (!touch) assert.equal(located.panelOpen, false)
}

async function verifyFocusClick(devtools: Devtools, page: PageContext, fixture: Fixture, touch: boolean): Promise<void> {
  await bringRow(page, fixture.newSeq)
  const point = await pointOf(page, `${rowSelector(fixture.newSeq)} .mention-link[data-mention-kind="focus"]`)
  if (touch) await tapPoint(devtools, page, point, 21)
  else await clickPoint(devtools, page, point)
  await page.waitFor(`!document.getElementById('focus-detail').hidden`)
  const detail = await page.evaluate<Record<string, any>>(`(() => ({
    panelHidden: document.getElementById('focus-panel').hidden,
    workHidden: document.getElementById('work').hidden,
    title: document.getElementById('focus-detail-title')?.textContent || '',
    text: document.getElementById('focus-detail-text')?.textContent || '',
    hash: location.hash,
    inSheet: document.getElementById('aside').contains(document.getElementById('work')),
    panelOpen: document.body.classList.contains('panel-open'),
  }))()`)
  assert.equal(detail.panelHidden, true, "the focus detail replaces the focus list")
  assert.equal(detail.workHidden, false, "the focus work panel opens")
  assert.match(detail.title, new RegExp(FOCUS_ONE.title, "u"))
  assert.match(detail.text, new RegExp(FOCUS_ONE.text, "u"))
  assert.match(detail.hash, new RegExp(`#/focus/${FOCUS_ONE.id}`, "u"))
  if (touch) {
    assert.equal(detail.inSheet, true, "mobile opens focus detail inside the side sheet")
    assert.equal(detail.panelOpen, true)
  }
}

async function closeFocusSurface(devtools: Devtools, page: PageContext, touch: boolean): Promise<void> {
  await keyPress(devtools, page, "Escape", "Escape", 27)
  await page.waitFor(`document.getElementById('focus-detail').hidden`)
  if (touch) {
    await page.evaluate(`document.getElementById('side-close').click(); true`)
    await page.waitFor(`!document.body.classList.contains('panel-open')`)
  } else {
    await keyPress(devtools, page, "Escape", "Escape", 27)
    await sleep(160)
  }
}

async function verifyHoverAndKeyboard(devtools: Devtools, page: PageContext, fixture: Fixture): Promise<void> {
  await bringRow(page, fixture.newSeq)
  const selector = `${rowSelector(fixture.newSeq)} .mention-link[data-mention-kind="focus"]`
  const before = await pointOf(page, selector)
  const beforeRect = await page.evaluate<Record<string, any>>(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { left: r.left, top: r.top, bg: getComputedStyle(document.querySelector(${JSON.stringify(selector)})).backgroundColor } })()`)
  await devtools.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: before.x - 12, y: before.y }, page.sessionId)
  await sleep(80)
  await devtools.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: before.x, y: before.y }, page.sessionId)
  await sleep(220)
  const hover = await page.evaluate<Record<string, any>>(`(() => { const node = document.querySelector(${JSON.stringify(selector)}); const r = node.getBoundingClientRect(); const css = getComputedStyle(node); return { left: r.left, top: r.top, bg: css.backgroundColor, shadow: css.boxShadow, transform: css.transform } })()`)
  assert.equal(beforeRect.left, hover.left)
  assert.equal(beforeRect.top, hover.top)
  assert.notEqual(hover.bg, beforeRect.bg, "hover paints a clickable background")
  assert.equal(hover.shadow, "none")
  assert.equal(hover.transform, "none")
  await page.evaluate(`document.querySelector(${JSON.stringify(selector)}).focus(); true`)
  assert.equal(await page.evaluate(`document.activeElement === document.querySelector(${JSON.stringify(selector)})`), true)
  await keyPress(devtools, page, "Enter", "Enter", 13)
  await page.waitFor(`!document.getElementById('focus-detail').hidden`)
  assert.match(await page.evaluate(`location.hash`), new RegExp(`#/focus/${FOCUS_ONE.id}`, "u"))
  await closeFocusSurface(devtools, page, false)
}

async function verifyUnresolved(devtools: Devtools, page: PageContext, fixture: Fixture): Promise<void> {
  await bringRow(page, fixture.manualSeq)
  const point = await pointOf(page, `${rowSelector(fixture.manualSeq)} .mention-link`)
  await clickPoint(devtools, page, point)
  await page.waitFor(`Array.from(document.querySelectorAll('.toast-entry')).some((node) => node.textContent.includes('找不到这个 Focus'))`)
  const toasts = await page.evaluate<string[]>(`Array.from(document.querySelectorAll('.toast-entry')).map((node) => node.textContent)`)
  assert.equal(toasts.some((text: string) => text.includes("找不到这个 Focus")), true)
}

async function desktopFlow(): Promise<void> {
  const { fixture, chrome } = await startFixture(["--blink-settings=availableHoverTypes=2,primaryHoverType=2,availablePointerTypes=4,primaryPointerType=4"])
  const page = await openPage(fixture.devtools, fixture.url, { width: 1280, height: 900, mobile: false }, "light")
  try {
    await ready(page, fixture)
    assertInspect(await inspectQuotes(page, fixture), fixture)
    await verifyMessageClick(fixture.devtools, page, fixture, false)
    await verifyFocusClick(fixture.devtools, page, fixture, false)
    await closeFocusSurface(fixture.devtools, page, false)
    await verifyHoverAndKeyboard(fixture.devtools, page, fixture)
    await verifyUnresolved(fixture.devtools, page, fixture)
    await setTheme(page, "dark")
    const dark = await inspectQuotes(page, fixture)
    assertInspect(dark, fixture)
    assert.deepEqual(consoleErrors(fixture.devtools.events, 0), [], "desktop console stays clean")
  } finally {
    await page.close()
    await closeFixture(fixture, chrome)
  }
}

async function mobileFlow(): Promise<void> {
  const { fixture, chrome } = await startFixture()
  const page = await openPage(fixture.devtools, fixture.url, { width: 390, height: 844, mobile: true }, "light")
  try {
    await fixture.devtools.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 3, mobile: true }, page.sessionId)
    await sleep(150)
    await ready(page, fixture)
    assertInspect(await inspectQuotes(page, fixture), fixture)
    await verifyMessageClick(fixture.devtools, page, fixture, true)
    await verifyFocusClick(fixture.devtools, page, fixture, true)
    await closeFocusSurface(fixture.devtools, page, true)
    await setTheme(page, "dark")
    const dark = await inspectQuotes(page, fixture)
    assertInspect(dark, fixture)
    await verifyFocusClick(fixture.devtools, page, fixture, true)
    await closeFocusSurface(fixture.devtools, page, true)
    assert.deepEqual(consoleErrors(fixture.devtools.events, 0), [], "mobile console stays clean")
  } finally {
    await page.close()
    await closeFixture(fixture, chrome)
  }
}

test("desktop inline mentions link focus detail and locate quoted messages without duplicate cards", { timeout: 120_000 }, async () => {
  await desktopFlow()
})

test("mobile touch inline mentions link focus detail and locate messages in light and dark", { timeout: 120_000 }, async () => {
  await mobileFlow()
})
