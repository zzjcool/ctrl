import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { openSession } from "../../src/engine/log.ts"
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

const PREFIX = "前缀"
const SUFFIX = "文本"
const LONG_REAL =
  Array.from(
    { length: 60 },
    (_, index) => `第${index + 1}行：粘贴长文本折叠块 😀 <>&"' 中文 English tab\t 保留${index}`,
  ).join("\n") + "\n尾部THE-END"
const LONG_EXACT = `  开头保留空白\n${Array.from({ length: 59 }, (_, index) => `保留行 ${index + 1}：空格  与符号 <>&"' 😀`).join("\n")}\n结尾保留空白  `
const LONG_IME = "输入法组合测试：粘贴块等待组合结束后再落入\n" + "组合内容".repeat(180) + "\nIME-END"
const LONG_BEFORE = "beforeinput 路径：长文本折叠\n" + "折叠块内容".repeat(180) + "\nBEFORE-END"

interface Fixture {
  root: string
  workspace: string
  profile: string
  running: RunningServer
  llm: FakeLlm
  devtools: Devtools
  url: string
  origin: string
}

async function startFixture(): Promise<{ fixture: Fixture; chrome: ReturnType<typeof spawnChrome> }> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-paste-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-paste-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-paste-chrome-"))
  const llm = await startFakeLlm()
  for (let index = 0; index < 8; index += 1) llm.push({ content: `收到折叠文本 ${index + 1}` })
  const running = await startServer({
    root,
    agent: "paste-e2e",
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    env: { ...process.env, PI_DURABLE_API_KEY: "test-key", PI_DURABLE_BASE_URL: llm.url, PI_DURABLE_MODEL: "fake-model" },
  })
  seedFakePiAuth(running.ctx.root, llm.url)
  const session = openSession("main", { home: running.ctx.agentHome })
  session.appendUserMessage("暖场消息")
  session.appendAssistantMessage({ text: "好的，已就绪。" })
  const port = await freePort()
  const chrome = spawnChrome(profile, port, ["--hide-scrollbars"])
  const devtools = await connect(await waitForSocket(port))
  const url = `http://127.0.0.1:${running.port}/`
  return {
    fixture: { root, workspace, profile, running, llm, devtools, url, origin: new URL(url).origin },
    chrome,
  }
}

async function closeFixture(fixture: Fixture, chrome: ReturnType<typeof spawnChrome>): Promise<void> {
  await closeChrome(chrome)
  await fixture.llm.close()
  await fixture.running.close()
  await rmTree(fixture.root)
  await rmTree(fixture.workspace)
  await rmTree(fixture.profile)
}

async function ready(page: PageContext): Promise<void> {
  await page.waitFor(
    "document.getElementById('input') && !document.getElementById('timeline').classList.contains('is-booting')",
    25_000,
  )
  await page.evaluate(
    "(() => { document.getElementById('timeline').style.scrollBehavior = 'auto'; localStorage.clear(); return true })()",
  )
  await page.devtools.send("Page.reload", {}, page.sessionId)
  await page.waitFor(
    "document.getElementById('input') && !document.getElementById('timeline').classList.contains('is-booting')",
    25_000,
  )
  await sleep(320)
}

async function waitComposerQuiet(page: PageContext): Promise<void> {
  let last = ""
  let quiet = 0
  for (let index = 0; index < 80; index += 1) {
    const snap = await page.evaluate<string>(`(() => {
      const ids = ['composer', 'composer-box', 'composer-line']
      const moving = document.getAnimations().some((animation) => {
        const target = animation.effect && animation.effect.target
        return Boolean(target && (ids.includes(target.id) || target === document.getElementById('composer'))) && (animation.playState === 'running' || animation.playState === 'pending')
      })
      const box = document.getElementById('composer-box').getBoundingClientRect()
      const input = document.getElementById('input').getBoundingClientRect()
      return JSON.stringify({ moving, box: [box.top, box.height], input: [input.top, input.height] })
    })()`)
    if (snap === last) quiet += 1
    else quiet = 0
    last = snap
    if (quiet >= 3 && snap.includes('"moving":false')) return
    await sleep(60)
  }
}

async function grantClipboard(fixture: Fixture): Promise<void> {
  await fixture.devtools.send("Browser.grantPermissions", {
    origin: fixture.origin,
    permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
  })
}

async function realPaste(
  fixture: Fixture,
  page: PageContext,
  text: string,
): Promise<void> {
  await page.evaluate(`navigator.clipboard.writeText(${JSON.stringify(text)}).then(() => true)`)
  await fixture.devtools.send(
    "Input.dispatchKeyEvent",
    { type: "keyDown", key: "v", code: "KeyV", windowsVirtualKeyCode: 86, modifiers: 2 },
    page.sessionId,
  )
  await fixture.devtools.send(
    "Input.dispatchKeyEvent",
    { type: "keyUp", key: "v", code: "KeyV", windowsVirtualKeyCode: 86, modifiers: 2 },
    page.sessionId,
  )
}

async function syntheticPaste(page: PageContext, text: string): Promise<boolean> {
  return await page.evaluate<boolean>(`(() => {
    const input = document.getElementById('input')
    const data = new DataTransfer()
    data.setData('text/plain', ${JSON.stringify(text)})
    const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data })
    input.dispatchEvent(event)
    return event.defaultPrevented
  })()`)
}

async function pointOf(page: PageContext, selector: string): Promise<{ x: number; y: number }> {
  const point = await page.evaluate<{ x: number; y: number }>(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) return { x: 0, y: 0 }
    const rect = node.getBoundingClientRect()
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
  })()`)
  assert.ok(point.x > 0 && point.y > 0, `${selector} has a clickable box`)
  return point
}

async function clickPoint(devtools: Devtools, page: PageContext, point: { x: number; y: number }): Promise<void> {
  await devtools.send(
    "Input.dispatchMouseEvent",
    { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 },
    page.sessionId,
  )
  await devtools.send(
    "Input.dispatchMouseEvent",
    { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 },
    page.sessionId,
  )
  await sleep(160)
}

async function tapPoint(devtools: Devtools, page: PageContext, point: { x: number; y: number }): Promise<void> {
  await devtools.send(
    "Input.dispatchTouchEvent",
    { type: "touchStart", touchPoints: [{ x: point.x, y: point.y, id: 1, radiusX: 4, radiusY: 4, force: 1 }] },
    page.sessionId,
  )
  await sleep(60)
  await devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, page.sessionId)
  await sleep(160)
}

function rectFacts(page: PageContext): Promise<Record<string, any>> {
  return page.evaluate(`(() => {
    const rect = (selector) => {
      const node = document.querySelector(selector)
      if (!node) return null
      const box = node.getBoundingClientRect()
      return { top: box.top, bottom: box.bottom, left: box.left, right: box.right, width: box.width, height: box.height }
    }
    const input = document.getElementById('input')
    return {
      composer: rect('#composer'),
      box: rect('#composer-box'),
      line: rect('#composer-line'),
      input: rect('#input'),
      timeline: rect('#timeline'),
      tray: rect('#composer-paste'),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      active: document.activeElement === input,
      value: input.value,
      start: input.selectionStart,
      end: input.selectionEnd,
      blocks: document.querySelectorAll('.paste-block').length,
      trayHidden: document.getElementById('composer-paste').hidden,
      draft: localStorage.getItem('ctrl-composer-draft'),
    }
  })()`)
}

function assertSameRects(before: Record<string, any>, after: Record<string, any>, label: string): void {
  for (const key of ["composer", "box", "line", "input", "timeline"]) {
    for (const edge of ["top", "bottom", "left", "right", "width", "height"]) {
      assert.ok(
        Math.abs(after[key][edge] - before[key][edge]) < 0.05,
        `${label}: ${key}.${edge} stays ${before[key][edge]} (got ${after[key][edge]})`,
      )
    }
  }
}

function blockFacts(page: PageContext): Promise<Record<string, any>> {
  return page.evaluate(`(() => {
    const block = document.querySelector('.paste-block')
    const tray = document.getElementById('composer-paste')
    const body = block && block.querySelector('.paste-block-body')
    const toggle = block && block.querySelector('.paste-block-toggle')
    const preview = block && block.querySelector('.paste-block-preview')
    const meta = block && block.querySelector('.paste-block-meta')
    const remove = block && block.querySelector('.paste-block-x')
    const rect = (node) => {
      if (!node) return null
      const box = node.getBoundingClientRect()
      return { top: box.top, bottom: box.bottom, left: box.left, right: box.right, width: box.width, height: box.height }
    }
    return {
      blocks: document.querySelectorAll('.paste-block').length,
      trayHidden: tray.hidden,
      tray: rect(tray),
      block: rect(block),
      toggleRect: rect(toggle),
      removeRect: rect(remove),
      previewText: preview ? preview.textContent : '',
      metaText: meta ? meta.textContent : '',
      toggleText: toggle ? toggle.textContent : '',
      toggleAria: toggle ? toggle.getAttribute('aria-expanded') : '',
      bodyHidden: body ? body.hidden : null,
      bodyText: body ? body.textContent : '',
      bodyRect: rect(body),
      bodyScrollHeight: body ? body.scrollHeight : 0,
      bodyClientHeight: body ? body.clientHeight : 0,
      bodyOverflow: body ? getComputedStyle(body).overflowY : '',
      open: block ? block.classList.contains('is-open') : false,
      activeInput: document.activeElement === document.getElementById('input'),
    }
  })()`)
}

function startFrameRecorder(page: PageContext): Promise<void> {
  return page.evaluate(`(() => {
    window.__pasteFrames = []
    window.__pasteRec = true
    const sample = () => {
      if (!window.__pasteRec) return
      const input = document.getElementById('input')
      const box = document.getElementById('composer-box')
      const line = document.getElementById('composer-line')
      const composer = document.getElementById('composer')
      const timeline = document.getElementById('timeline')
      const ib = input.getBoundingClientRect()
      const bb = box.getBoundingClientRect()
      const lb = line.getBoundingClientRect()
      const cb = composer.getBoundingClientRect()
      const tb = timeline.getBoundingClientRect()
      window.__pasteFrames.push({
        ih: ib.height, it: ib.top,
        bh: bb.height, bt: bb.top,
        lh: lb.height, lt: lb.top,
        ch: cb.height, ct: cb.top,
        th: tb.height, tt: tb.top,
        active: document.activeElement === input,
        start: input.selectionStart,
        end: input.selectionEnd,
        len: input.value.length,
        blocks: document.querySelectorAll('.paste-block').length,
      })
      requestAnimationFrame(sample)
    }
    requestAnimationFrame(sample)
    return true
  })()`)
}

async function stopFrameRecorder(page: PageContext): Promise<Record<string, any>> {
  await sleep(300)
  return await page.evaluate(`(() => {
    window.__pasteRec = false
    const frames = window.__pasteFrames || []
    const maxDelta = (key) => {
      let max = 0
      for (let index = 1; index < frames.length; index += 1) {
        max = Math.max(max, Math.abs(frames[index][key] - frames[index - 1][key]))
      }
      return Math.round(max * 1000) / 1000
    }
    return {
      frames: frames.length,
      maxDelta: Object.fromEntries(['ih', 'it', 'bh', 'bt', 'lh', 'lt', 'ch', 'ct', 'th', 'tt'].map((key) => [key, maxDelta(key)])),
      activeAlways: frames.every((frame) => frame.active),
      starts: [...new Set(frames.map((frame) => frame.start))],
      ends: [...new Set(frames.map((frame) => frame.end))],
      lens: [...new Set(frames.map((frame) => frame.len))],
      maxBlocks: Math.max(...frames.map((frame) => frame.blocks)),
    }
  })()`)
}

async function clearComposer(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    const input = document.getElementById('input')
    input.value = ''
    input.setSelectionRange(0, 0)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  await sleep(150)
}

async function latestStoredUserText(page: PageContext): Promise<string> {
  return await page.evaluate<string>(`fetch('/api/v1/agent/events?tail=40&view=conversation').then((r) => r.json()).then((data) => {
    const events = Array.isArray(data.events) ? data.events : []
    const hit = events.filter((event) => event.type === 'user_message').at(-1)
    return String(hit?.data?.text ?? '')
  })`)
}

async function waitStoredUserText(page: PageContext, expected: string): Promise<void> {
  let last = ""
  for (let attempt = 0; attempt < 60; attempt += 1) {
    last = await latestStoredUserText(page)
    if (last === expected) return
    await sleep(100)
  }
  assert.equal(last, expected)
}

async function waitCleared(page: PageContext): Promise<void> {
  await page.waitFor(
    "document.getElementById('input').value === '' && document.querySelectorAll('.paste-block').length === 0 && document.getElementById('composer-paste').hidden",
    15_000,
  )
  await sleep(120)
}

async function expandAndCollapse(
  fixture: Fixture,
  page: PageContext,
  viewport: { mobile: boolean },
  label: string,
): Promise<void> {
  const before = await rectFacts(page)
  const toggleBefore = await pointOf(page, ".paste-block-toggle")
  if (viewport.mobile) await tapPoint(fixture.devtools, page, toggleBefore)
  else await clickPoint(fixture.devtools, page, toggleBefore)
  const opened = await blockFacts(page)
  const expandedRects = await rectFacts(page)
  assert.equal(opened.open, true, `${label}: toggle opens the block`)
  assert.equal(opened.bodyHidden, false, `${label}: body becomes visible`)
  assert.equal(opened.toggleAria, "true")
  assert.equal(opened.toggleText, "收起")
  assert.ok(opened.bodyRect.height > 120 && opened.bodyRect.height <= 260.5, `${label}: body is capped (${opened.bodyRect.height})`)
  assert.ok(opened.bodyScrollHeight > opened.bodyClientHeight, `${label}: long body scrolls inside itself`)
  assert.equal(opened.bodyOverflow, "auto")
  assert.equal(opened.activeInput, true, `${label}: expanding keeps input focused`)
  assert.equal(expandedRects.active, true)
  assert.equal(expandedRects.blocks, 1)
  assertSameRects(before, expandedRects, `${label} expanded`)
  assert.ok(expandedRects.tray.top < before.tray.top, `${label}: expansion grows upward over the transcript`)
  const toggleOpen = await pointOf(page, ".paste-block-toggle")
  if (viewport.mobile) await tapPoint(fixture.devtools, page, toggleOpen)
  else await clickPoint(fixture.devtools, page, toggleOpen)
  const closed = await blockFacts(page)
  const closedRects = await rectFacts(page)
  assert.equal(closed.open, false)
  assert.equal(closed.bodyHidden, true)
  assert.equal(closed.toggleAria, "false")
  assert.equal(closed.toggleText, "展开")
  assert.equal(closed.activeInput, true, `${label}: collapsing keeps input focused`)
  assertSameRects(before, closedRects, `${label} collapsed`)
}

function assertMotionStable(
  motion: Record<string, any>,
  label: string,
  expectedStart: number,
  expectedEnd: number,
  expectedLen: number,
): void {
  for (const [key, delta] of Object.entries(motion.maxDelta)) {
    assert.ok((delta as number) < 0.05, `${label}: ${key} never jumps (max delta ${delta})`)
  }
  assert.equal(motion.activeAlways, true, `${label}: input is active on every frame`)
  assert.deepEqual(motion.starts, [expectedStart], `${label}: selection start never moves`)
  assert.deepEqual(motion.ends, [expectedEnd], `${label}: selection end never moves`)
  assert.deepEqual(motion.lens, [expectedLen], `${label}: the field text never changes`)
  assert.equal(motion.maxBlocks, 1)
}

async function assertNoFocusChurn(page: PageContext, label: string): Promise<void> {
  const counts = await page.evaluate<{ focus: number; blur: number }>(
    `({ focus: window.__pasteFocus, blur: window.__pasteBlur })`,
  )
  assert.deepEqual(counts, { focus: 0, blur: 0 }, `${label} never re-focuses or blurs the field`)
}

function assertBlockFacts(
  facts: Record<string, any>,
  after: Record<string, any>,
  expectedBody: string,
  lineCount: number,
  label: string,
): void {
  assert.equal(facts.blocks, 1, `${label}: one block`)
  assert.equal(facts.toggleAria, "false", `${label}: block starts collapsed`)
  assert.equal(facts.bodyHidden, true)
  assert.equal(facts.bodyText, expectedBody, `${label}: exact source is kept in the body`)
  assert.ok(facts.metaText.endsWith(`字 · ${lineCount} 行`), `${label}: meta names chars and lines (${facts.metaText})`)
  assert.ok([...facts.previewText].length <= 56, `${label}: preview stays compact`)
  assert.equal(facts.previewText.includes("\n"), false)
  assert.ok(Math.abs(facts.block.height - 50) <= 2, `${label}: block height stays fixed (${facts.block.height})`)
  assert.ok(facts.toggleRect.width >= 44 && facts.toggleRect.height >= 44, `${label}: toggle is a 44px target`)
  assert.ok(facts.removeRect.width >= 44 && facts.removeRect.height >= 44, `${label}: delete is a 44px target`)
  assert.ok(facts.tray.bottom <= after.box.top + 1, `${label}: the floating tray sits above the composer box`)
  assert.ok(facts.tray.left >= after.box.left - 1 && facts.tray.right <= after.box.right + 1)
}

async function armFocusRecorder(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    window.__pasteFocus = 0
    window.__pasteBlur = 0
    const input = document.getElementById('input')
    input.addEventListener('focus', () => { window.__pasteFocus += 1 })
    input.addEventListener('blur', () => { window.__pasteBlur += 1 })
    return true
  })()`)
}

async function desktopShortPaste(fixture: Fixture, page: PageContext): Promise<void> {
  await page.evaluate(`document.getElementById('input').focus(); true`)
  await waitComposerQuiet(page)
  await fixture.devtools.send("Input.insertText", { text: "短文本粘贴" }, page.sessionId)
  await sleep(100)
  const before = await rectFacts(page)
  await realPaste(fixture, page, "短粘贴")
  await sleep(200)
  const after = await rectFacts(page)
  assert.equal(after.blocks, 0, "short real paste never creates a block")
  assert.equal(after.trayHidden, true)
  assert.equal(after.value, "短文本粘贴短粘贴")
  assert.equal(after.active, true)
  assertSameRects(before, after, "short paste")
  await clearComposer(page)
  await waitComposerQuiet(page)
}

async function desktopPasteStability(fixture: Fixture, page: PageContext): Promise<void> {
  await fixture.devtools.send("Input.insertText", { text: `${PREFIX}${SUFFIX}` }, page.sessionId)
  await sleep(120)
  await page.evaluate(
    `(() => { const input = document.getElementById('input'); input.setSelectionRange(${PREFIX.length}, ${PREFIX.length}); return true })()`,
  )
  await sleep(80)
  const before = await rectFacts(page)
  assert.equal(before.value, `${PREFIX}${SUFFIX}`)
  assert.equal(before.start, PREFIX.length)
  assert.equal(before.end, PREFIX.length)
  await armFocusRecorder(page)
  await startFrameRecorder(page)
  await realPaste(fixture, page, LONG_REAL)
  await page.waitFor("document.querySelectorAll('.paste-block').length === 1", 5_000)
  const motion = await stopFrameRecorder(page)
  const after = await rectFacts(page)
  assertMotionStable(motion, "desktop paste", PREFIX.length, PREFIX.length, `${PREFIX}${SUFFIX}`.length)
  assert.equal(after.value, `${PREFIX}${SUFFIX}`)
  assert.equal(after.start, PREFIX.length)
  assert.equal(after.end, PREFIX.length)
  assert.equal(after.active, true)
  assert.equal(after.blocks, 1)
  assert.equal(after.trayHidden, false)
  assert.equal(after.overflow, 0)
  assertSameRects(before, after, "desktop paste")
  await assertNoFocusChurn(page, "desktop paste")
  const facts = await blockFacts(page)
  assertBlockFacts(facts, after, LONG_REAL, 61, "desktop")
  const draft = JSON.parse(after.draft)
  assert.equal(draft.text, `${PREFIX}${SUFFIX}`)
  assert.equal(draft.blocks.length, 1)
  assert.equal(draft.blocks[0].text, LONG_REAL)
  assert.equal(draft.blocks[0].at, PREFIX.length)
}

async function desktopRestoreSend(fixture: Fixture, page: PageContext): Promise<void> {
  await fixture.devtools.send("Page.reload", {}, page.sessionId)
  await page.waitFor(
    "document.getElementById('input') && !document.getElementById('timeline').classList.contains('is-booting')",
    25_000,
  )
  await sleep(320)
  const restored = await rectFacts(page)
  assert.equal(restored.value, `${PREFIX}${SUFFIX}`)
  assert.equal(restored.blocks, 1)
  assert.equal(restored.trayHidden, false)
  assert.ok(restored.draft && JSON.parse(restored.draft).blocks[0].text === LONG_REAL)
  assert.equal((await blockFacts(page)).bodyText, LONG_REAL)
  await page.evaluate(`document.getElementById('send').click(); true`)
  await waitCleared(page)
  await waitStoredUserText(page, `${PREFIX}${LONG_REAL}${SUFFIX}`)
  const cleared = await rectFacts(page)
  assert.equal(cleared.draft, null, "sending removes the stored draft")
  assert.equal(cleared.trayHidden, true)
}

async function desktopCompositionStep(fixture: Fixture, page: PageContext): Promise<void> {
  await page.evaluate(`document.getElementById('input').focus(); true`)
  await waitComposerQuiet(page)
  const ime = await page.evaluate<Record<string, any>>(`(() => {
    const input = document.getElementById('input')
    input.setSelectionRange(0, 0)
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))
    input.value = 'ni'
    input.setSelectionRange(2, 2)
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertCompositionText', data: 'ni', isComposing: true }))
    const data = new DataTransfer()
    data.setData('text/plain', ${JSON.stringify(LONG_IME)})
    const paste = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data })
    input.dispatchEvent(paste)
    return {
      value: input.value,
      start: input.selectionStart,
      end: input.selectionEnd,
      active: document.activeElement === input,
      blocks: document.querySelectorAll('.paste-block').length,
      trayHidden: document.getElementById('composer-paste').hidden,
      prevented: paste.defaultPrevented,
    }
  })()`)
  assert.equal(ime.prevented, true)
  assert.equal(ime.value, "ni", "IME pinyin is untouched by the paste")
  assert.equal(ime.start, 2)
  assert.equal(ime.end, 2)
  assert.equal(ime.active, true)
  assert.equal(ime.blocks, 0, "no block lands while composition is active")
  assert.equal(ime.trayHidden, true)
  const composed = await page.evaluate<Record<string, any>>(`(() => {
    const input = document.getElementById('input')
    input.value = '你好'
    input.setSelectionRange(2, 2)
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertCompositionText', data: '你好', isComposing: true }))
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }))
    return { value: input.value, start: input.selectionStart, end: input.selectionEnd, active: document.activeElement === input, blocks: document.querySelectorAll('.paste-block').length }
  })()`)
  await sleep(160)
  assert.equal(composed.value, "你好")
  assert.equal(composed.start, 2)
  assert.equal(composed.end, 2)
  assert.equal(composed.active, true)
  assert.equal(composed.blocks, 1, "the queued block lands after compositionend")
  const imeRects = await rectFacts(page)
  assert.equal(imeRects.value, "你好")
  assert.equal(imeRects.active, true)
  const deletePoint = await pointOf(page, ".paste-block-x")
  await clickPoint(fixture.devtools, page, deletePoint)
  const imeAfter = await rectFacts(page)
  assert.equal(imeAfter.blocks, 0)
  assert.equal(imeAfter.value, "你好")
  assert.equal(imeAfter.active, true, "deleting a block keeps the input focused")
  await clearComposer(page)
}

async function desktopBeforeInputStep(fixture: Fixture, page: PageContext): Promise<void> {
  await page.evaluate(`document.getElementById('input').focus(); true`)
  await fixture.devtools.send("Input.insertText", { text: "AB" }, page.sessionId)
  await sleep(100)
  await page.evaluate(
    `(() => { const input = document.getElementById('input'); input.setSelectionRange(1, 1); return true })()`,
  )
  const beforeInput = await page.evaluate<Record<string, any>>(`(() => {
    const input = document.getElementById('input')
    const event = new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertFromPaste', data: ${JSON.stringify(LONG_BEFORE)} })
    const accepted = input.dispatchEvent(event)
    return { accepted, value: input.value, start: input.selectionStart, active: document.activeElement === input, blocks: document.querySelectorAll('.paste-block').length }
  })()`)
  await sleep(140)
  assert.equal(beforeInput.accepted, false, "beforeinput paste is cancelled")
  assert.equal(beforeInput.value, "AB")
  assert.equal(beforeInput.start, 1)
  assert.equal(beforeInput.active, true)
  assert.equal(beforeInput.blocks, 1)
  assert.equal((await blockFacts(page)).bodyText, LONG_BEFORE)
  await clickPoint(fixture.devtools, page, await pointOf(page, ".paste-block-x"))
  await sleep(120)
  assert.equal((await rectFacts(page)).value, "AB")
  await clearComposer(page)
}

async function desktopFallbackStep(fixture: Fixture, page: PageContext): Promise<void> {
  await page.evaluate(`document.getElementById('input').focus(); true`)
  await fixture.devtools.send("Input.insertText", { text: "AB" }, page.sessionId)
  await sleep(360)
  const fallback = await page.evaluate<Record<string, any>>(`(() => {
    const input = document.getElementById('input')
    input.setSelectionRange(1, 1)
    input.value = 'A' + ${JSON.stringify(LONG_BEFORE)} + 'B'
    input.setSelectionRange(1 + ${JSON.stringify(LONG_BEFORE)}.length, 1 + ${JSON.stringify(LONG_BEFORE)}.length)
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: ${JSON.stringify(LONG_BEFORE)} }))
    return { value: input.value, start: input.selectionStart, end: input.selectionEnd, active: document.activeElement === input, blocks: document.querySelectorAll('.paste-block').length }
  })()`)
  await sleep(120)
  assert.equal(fallback.value, "AB", "a slipped insertFromPaste is collapsed back to the typed text")
  assert.equal(fallback.start, 1)
  assert.equal(fallback.end, 1)
  assert.equal(fallback.active, true)
  assert.equal(fallback.blocks, 1)
  assert.equal((await blockFacts(page)).bodyText, LONG_BEFORE)
}

async function desktopScenario(fixture: Fixture): Promise<void> {
  const mark = fixture.devtools.events.length
  await grantClipboard(fixture)
  const page = await openPage(fixture.devtools, fixture.url, { width: 1280, height: 900, mobile: false }, "light")
  try {
    await ready(page)
    await desktopShortPaste(fixture, page)
    await desktopPasteStability(fixture, page)
    await expandAndCollapse(fixture, page, { mobile: false }, "desktop")
    await desktopRestoreSend(fixture, page)
    await desktopCompositionStep(fixture, page)
    await desktopBeforeInputStep(fixture, page)
    await desktopFallbackStep(fixture, page)
    assert.deepEqual(consoleErrors(fixture.devtools.events, mark), [])
  } finally {
    await page.close()
  }
}

async function mobilePasteStability(fixture: Fixture, page: PageContext): Promise<void> {
  await page.evaluate(`document.getElementById('input').focus(); true`)
  await waitComposerQuiet(page)
  const before = await rectFacts(page)
  assert.equal(before.value, "")
  await armFocusRecorder(page)
  await startFrameRecorder(page)
  const prevented = await syntheticPaste(page, LONG_EXACT)
  await page.waitFor("document.querySelectorAll('.paste-block').length === 1", 5_000)
  const motion = await stopFrameRecorder(page)
  const after = await rectFacts(page)
  assert.equal(prevented, true)
  assertMotionStable(motion, "mobile paste", 0, 0, 0)
  assert.equal(after.value, "")
  assert.equal(after.active, true)
  assert.equal(after.blocks, 1)
  assert.equal(after.trayHidden, false)
  assert.equal(after.overflow, 0)
  assertSameRects(before, after, "mobile paste")
  await assertNoFocusChurn(page, "mobile paste")
  const facts = await blockFacts(page)
  assertBlockFacts(facts, after, LONG_EXACT, 61, "mobile")
  const draft = JSON.parse(after.draft)
  assert.equal(draft.text, "")
  assert.equal(draft.blocks[0].text, LONG_EXACT)
  assert.equal(draft.blocks[0].at, 0)
}

async function mobileRestoreSend(fixture: Fixture, page: PageContext): Promise<void> {
  await fixture.devtools.send("Page.reload", {}, page.sessionId)
  await page.waitFor(
    "document.getElementById('input') && !document.getElementById('timeline').classList.contains('is-booting')",
    25_000,
  )
  await sleep(320)
  const restored = await rectFacts(page)
  assert.equal(restored.value, "")
  assert.equal(restored.blocks, 1)
  assert.equal(restored.trayHidden, false)
  assert.ok(restored.draft && JSON.parse(restored.draft).blocks[0].text === LONG_EXACT)
  await page.evaluate(`(() => {
    window.__pasteSent = []
    const original = window.fetch
    window.fetch = (...args) => {
      const init = args[1]
      if (typeof args[0] === 'string' && args[0].endsWith('/messages') && init && typeof init.body === 'string') window.__pasteSent.push(init.body)
      return original(...args)
    }
    return true
  })()`)
  await page.evaluate(`document.getElementById('send').click(); true`)
  await waitCleared(page)
  await waitStoredUserText(page, LONG_EXACT.trim())
  const sentBody = await page.evaluate<string>(`JSON.parse(window.__pasteSent[0] || '{}').text || ''`)
  assert.equal(sentBody, LONG_EXACT, "the client sends the restored block byte for byte")
  const cleared = await rectFacts(page)
  assert.equal(cleared.draft, null)
  assert.equal(cleared.trayHidden, true)
  assert.equal(cleared.overflow, 0)
}

async function mobileScenario(fixture: Fixture): Promise<void> {
  const mark = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, { width: 390, height: 844, mobile: true }, "dark")
  try {
    await fixture.devtools.send(
      "Emulation.setDeviceMetricsOverride",
      { width: 390, height: 844, deviceScaleFactor: 3, mobile: true, screenWidth: 390, screenHeight: 844 },
      page.sessionId,
    )
    await fixture.devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, page.sessionId)
    await page.setColorScheme("dark")
    await ready(page)
    await mobilePasteStability(fixture, page)
    await expandAndCollapse(fixture, page, { mobile: true }, "mobile")
    await mobileRestoreSend(fixture, page)
    assert.deepEqual(consoleErrors(fixture.devtools.events, mark), [])
  } finally {
    await page.close()
  }
}

test("pasted long text collapses, stays stable through IME and sends the exact source on desktop and mobile", async () => {
  const { fixture, chrome } = await startFixture()
  try {
    await desktopScenario(fixture)
    await mobileScenario(fixture)
  } finally {
    await closeFixture(fixture, chrome)
  }
})
