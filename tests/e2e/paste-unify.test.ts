import assert from "node:assert/strict"
import path from "node:path"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { test } from "node:test"
import { openSession } from "../../src/engine/log.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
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

const NOTES_TEXT = "统一附件条预览文本\n<b>not markup</b>\n第三行 😀\n"
const LONG_IME = "输入法组合测试：待组合结束后落入统一附件条\n" + "组合内容".repeat(200) + "\nIME-END"
const LONG_BEFORE = "beforeinput 路径：长文本统一附件条\n" + "折叠块内容".repeat(160) + "\nBEFORE-END"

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

interface ScenarioConfig {
  label: string
  device: "desktop" | "mobile"
  scheme: "light" | "dark"
  input: string
  caret: number
  pastes: string[]
  prose: string
  keyboardPreview: boolean
  copyCheck: boolean
  maxCheck: boolean
  extraDesktop: boolean
}

interface Point {
  x: number
  y: number
}

async function startFixture(): Promise<{ fixture: Fixture; chrome: ReturnType<typeof spawnChrome> }> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-unify-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-unify-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-unify-chrome-"))
  const llm = await startFakeLlm()
  for (let index = 0; index < 8; index += 1) llm.push({ content: `收到统一附件条消息 ${index + 1}` })
  const running = await startServer({
    root,
    agent: "paste-unify-e2e",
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

function makeLong(tag: string, lines = 80): string {
  const body = Array.from(
    { length: lines },
    (_, index) => `第${index + 1}行 ${tag} 统一附件条长文本 😀 <>&"' tab\t 保留${index} ${"内容".repeat(8)}`,
  ).join("\n")
  return `  ${body}\n尾行 ${tag} THE-END  `
}

function makeSecond(tag: string): string {
  return `  ${tag} 第二块\n` + Array.from({ length: 11 }, (_, index) => `B${index + 1} 保留空白\t😀 <>&"'`).join("\n") + `\n${tag}-END  `
}

function charCount(text: string): number {
  return [...text].length
}

function lineCount(text: string): number {
  return text.split(/\r\n|\r|\n/u).length
}

function metaOf(text: string): string {
  return `${charCount(text)} 字 · ${lineCount(text)} 行`
}

async function ready(page: PageContext): Promise<void> {
  await page.waitFor(
    "document.getElementById('input') && !document.getElementById('timeline').classList.contains('is-booting')",
    25_000,
  )
  await page.evaluate("(() => { localStorage.clear(); return true })()")
  await page.devtools.send("Page.reload", {}, page.sessionId)
  await page.waitFor(
    "document.getElementById('input') && !document.getElementById('timeline').classList.contains('is-booting')",
    25_000,
  )
  await sleep(300)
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

async function realPaste(fixture: Fixture, page: PageContext, text: string): Promise<void> {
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

async function pasteAction(fixture: Fixture, page: PageContext, config: ScenarioConfig, text: string): Promise<void> {
  if (config.device === "desktop") await realPaste(fixture, page, text)
  else assert.equal(await syntheticPaste(page, text), true, `${config.label}: synthetic paste is folded`)
}

async function pointOf(page: PageContext, selector: string): Promise<Point> {
  const point = await page.evaluate<Point>(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) return { x: 0, y: 0 }
    const rect = node.getBoundingClientRect()
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
  })()`)
  assert.ok(point.x > 0 && point.y > 0, `${selector} has a clickable box`)
  return point
}

async function clickPoint(devtools: Devtools, page: PageContext, point: Point): Promise<void> {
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
  await sleep(180)
}

async function tapPoint(devtools: Devtools, page: PageContext, point: Point): Promise<void> {
  await devtools.send(
    "Input.dispatchTouchEvent",
    { type: "touchStart", touchPoints: [{ x: point.x, y: point.y, id: 1, radiusX: 4, radiusY: 4, force: 1 }] },
    page.sessionId,
  )
  await sleep(60)
  await devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, page.sessionId)
  await sleep(180)
}

async function pressKey(fixture: Fixture, page: PageContext, key: string, code: string, vk: number): Promise<void> {
  const text = key === "Enter" ? "\r" : undefined
  const down: Record<string, unknown> = {
    type: "keyDown",
    key,
    code,
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
    ...(text === undefined ? {} : { text, unmodifiedText: text }),
  }
  await fixture.devtools.send("Input.dispatchKeyEvent", down, page.sessionId)
  await fixture.devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }, page.sessionId)
  await sleep(140)
}

async function tapOrClick(fixture: Fixture, page: PageContext, config: ScenarioConfig, point: Point): Promise<void> {
  if (config.device === "mobile") await tapPoint(fixture.devtools, page, point)
  else await clickPoint(fixture.devtools, page, point)
}

function stageFacts(page: PageContext): Promise<Record<string, any>> {
  return page.evaluate(`(() => {
    const rect = (node) => {
      if (!node) return null
      const box = node.getBoundingClientRect()
      return { top: box.top, bottom: box.bottom, left: box.left, right: box.right, width: box.width, height: box.height }
    }
    const input = document.getElementById('input')
    const attach = document.getElementById('composer-attach')
    const cards = [...document.querySelectorAll('#composer-attach .composer-chip')].map((card) => {
      const main = card.querySelector('.composer-chip-main')
      const name = card.querySelector('.composer-chip-text')
      const size = card.querySelector('.composer-chip-size')
      const remove = card.querySelector('.composer-chip-x')
      const media = card.querySelector('.composer-chip-media')
      const thumb = card.querySelector('.composer-chip-thumb')
      const icon = card.querySelector('.composer-chip-icon')
      const style = getComputedStyle(card)
      return {
        kind: card.dataset.kind || '',
        previewKind: card.dataset.previewKind || '',
        path: card.dataset.path || '',
        preview: card.dataset.preview || '',
        text: name ? name.textContent : '',
        textTitle: name ? name.title : '',
        size: size ? size.textContent : '',
        mainLabel: main ? main.getAttribute('aria-label') : '', mainTag: main ? main.tagName : '',
        previewKindAttr: main ? main.getAttribute('data-preview-kind') : '',
        previewText: main ? main.getAttribute('data-preview-text') : null, previewMeta: main ? main.getAttribute('data-preview-meta') : null, previewTitle: main ? main.getAttribute('data-preview-title') : null,
        removeLabel: remove ? remove.getAttribute('aria-label') : '',
        rect: rect(card), mainRect: rect(main), removeRect: rect(remove), mediaRect: rect(media),
        hasThumb: Boolean(thumb), hasIcon: Boolean(icon),
        thumbLoaded: Boolean(thumb && thumb.complete && thumb.naturalWidth > 0),
        style: { background: style.backgroundColor, radius: style.borderRadius, borderWidth: style.borderTopWidth, borderColor: style.borderTopColor, font: style.fontFamily },
      }
    })
    const trayStyle = getComputedStyle(attach)
    return {
      composer: rect(document.getElementById('composer')),
      box: rect(document.getElementById('composer-box')),
      line: rect(document.getElementById('composer-line')),
      input: rect(document.getElementById('input')),
      timeline: rect(document.getElementById('timeline')),
      attach: rect(attach),
      attachHidden: attach.hidden,
      attachParent: attach.parentElement ? attach.parentElement.id : "",
      attachNext: attach.nextElementSibling ? attach.nextElementSibling.id : "",
      attachOverflowX: trayStyle.overflowX, attachOverflowY: trayStyle.overflowY,
      attachScrollWidth: attach.scrollWidth, attachClientWidth: attach.clientWidth,
      attachScrollHeight: attach.scrollHeight, attachClientHeight: attach.clientHeight,
      attachStyle: { position: trayStyle.position, zIndex: trayStyle.zIndex, background: trayStyle.backgroundColor,
        borderWidth: trayStyle.borderTopWidth, radius: trayStyle.borderRadius, shadow: trayStyle.boxShadow,
        marginBottom: trayStyle.marginBottom, maxHeight: trayStyle.maxHeight, pointerEvents: trayStyle.pointerEvents },
      cards,
      legacy: Boolean(document.querySelector('#composer-paste') || document.querySelector('.paste-block')),
      rootOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      narrow: window.matchMedia('(max-width: 620px)').matches,
      value: input.value,
      start: input.selectionStart,
      end: input.selectionEnd,
      active: document.activeElement === input,
      draft: localStorage.getItem('ctrl-composer-draft'),
    }
  })()`)
}

function assertFieldRects(before: Record<string, any>, after: Record<string, any>, label: string): void {
  for (const key of ["box", "line", "input"]) {
    for (const edge of ["top", "bottom", "left", "right", "width", "height"]) {
      assert.ok(
        Math.abs(after[key][edge] - before[key][edge]) < 0.05,
        `${label}: ${key}.${edge} stays ${before[key][edge]} (got ${after[key][edge]})`,
      )
    }
  }
}

function assertNoOverlap(facts: Record<string, any>, label: string): void {
  const cards = facts.cards as Array<Record<string, any>>
  for (let i = 0; i < cards.length; i += 1) {
    for (let j = i + 1; j < cards.length; j += 1) {
      const a = cards[i].rect
      const b = cards[j].rect
      const w = Math.min(a.right, b.right) - Math.max(a.left, b.left)
      const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
      assert.equal(w > 0.5 && h > 0.5, false, `${label}: cards ${i} and ${j} never overlap`)
    }
  }
}

function assertUnifiedLayout(facts: Record<string, any>, kinds: string[], label: string): void {
  const attach = facts.attach
  const box = facts.box
  const cards = facts.cards as Array<Record<string, any>>
  assert.equal(facts.legacy, false, `${label}: old long-text DOM is gone`)
  assert.equal(facts.attachHidden, false, `${label}: one attachment strip is visible`)
  assert.equal(facts.rootOverflow, 0, `${label}: no page horizontal overflow`)
  assert.deepEqual(cards.map((card) => card.kind), kinds, `${label}: unified strip order`)
  assert.equal(cards.every((card) => card.previewKind === "paste" || card.previewKind === "text" || card.previewKind === "image"), true)
  assert.equal(cards.every((card) => card.mainTag === "BUTTON" && card.text !== "" && card.size !== "" && card.removeLabel !== ""), true)
  const style = facts.attachStyle
  assert.equal(style.position, "static", `${label}: attachment strip stays in normal composer flow`)
  assert.equal(style.zIndex, "auto", `${label}: attachment strip never floats above the page`)
  assert.equal(style.background, "rgba(0, 0, 0, 0)", `${label}: no outer floating tray card`)
  assert.equal(style.borderWidth, "0px", `${label}: no outer tray border`)
  assert.equal(style.radius, "0px", `${label}: no outer tray radius`)
  assert.equal(style.shadow, "none", `${label}: no outer tray shadow`)
  assert.equal(style.maxHeight, "none", `${label}: old flow strip is not capped`)
  assert.equal(facts.attachParent, "composer", `${label}: strip is a child of the composer form`)
  assert.equal(facts.attachNext, "composer-box", `${label}: strip sits directly before the composer box in DOM order`)
  assert.ok(attach.bottom <= box.top + 0.5, `${label}: strip sits above the box (${attach.bottom} <= ${box.top})`)
  assert.ok(box.top - attach.bottom >= 4, `${label}: strip keeps its old margin above the box`)
  assert.ok(attach.top >= facts.timeline.bottom - 0.5, `${label}: strip never overlaps the timeline (${attach.top} >= ${facts.timeline.bottom})`)
  assert.ok(attach.left >= box.left - 1 && attach.right <= box.right + 1, `${label}: strip stays inside the composer width`)
  assert.equal(cards.every((card) => card.rect.top >= attach.top - 1 && card.rect.bottom <= attach.bottom + 1), true, `${label}: cards stay inside the strip`)
  assert.equal(cards.every((card) => Math.abs(card.rect.height - 50) <= 2), true, `${label}: every card shares one row height`)
  assert.equal(cards.every((card) => Math.abs(card.rect.width - 240) <= 1), true, `${label}: every card keeps the old 240px width`)
  assert.equal(cards.every((card) => card.rect.height >= 44 && card.removeRect.height >= 44 && card.removeRect.width >= 40), true)
  assert.equal(cards.every((card) => card.mediaRect && Math.abs(card.mediaRect.width - 40) <= 1 && Math.abs(card.mediaRect.height - 40) <= 1), true, `${label}: media squares stay 40px`)
  assert.equal(cards.every((card) => (card.kind === "image" ? card.hasThumb && card.thumbLoaded : card.hasIcon)), true, `${label}: image keeps its loaded thumbnail, files and paste keep the icon`)
  assertNoOverlap(facts, label)
  const base = cards[0].style
  assert.equal(cards.every((card) => JSON.stringify(card.style) === JSON.stringify(base)), true, `${label}: every card shares one visual style`)
  if (facts.narrow) {
    if (cards.length * 248 > facts.attachClientWidth) assert.ok(facts.attachScrollWidth > facts.attachClientWidth, `${label}: phone strip scrolls horizontally`)
    assert.equal(facts.attachOverflowX, "auto")
    assert.equal(facts.attachOverflowY, "hidden")
  } else {
    assert.equal(facts.attachOverflowX, "visible")
    assert.equal(facts.attachOverflowY, "visible")
  }
}

function startFrameRecorder(page: PageContext): Promise<void> {
  return page.evaluate(`(() => {
    window.__pasteFrames = []
    window.__pasteRec = true
    const sample = () => {
      if (!window.__pasteRec) return
      const progress = document.getElementById('composer-progress')
      if (progress && !progress.hidden) {
        requestAnimationFrame(sample)
        return
      }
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
        ih: ib.height, it: ib.top, bh: bb.height, bt: bb.top,
        lh: lb.height, lt: lb.top, ch: cb.height, ct: cb.top, th: tb.height, tt: tb.top,
        active: document.activeElement === input,
        start: input.selectionStart,
        end: input.selectionEnd,
        len: input.value.length,
      })
      requestAnimationFrame(sample)
    }
    requestAnimationFrame(sample)
    return true
  })()`)
}

async function stopFrameRecorder(page: PageContext): Promise<Record<string, any>> {
  await sleep(320)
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
    }
  })()`)
}

function assertMotionStable(
  motion: Record<string, any>,
  label: string,
  valueLength: number,
  caret: number,
): void {
  for (const key of ["ih", "it", "bh", "bt", "lh", "lt"]) {
    assert.ok((motion.maxDelta[key] as number) < 0.05, `${label}: ${key} never jumps (max delta ${motion.maxDelta[key]})`)
  }
  assert.equal(motion.activeAlways, true, `${label}: input stays active on every frame`)
  assert.deepEqual(motion.starts, [caret], `${label}: selection start never moves`)
  assert.deepEqual(motion.ends, [caret], `${label}: selection end never moves`)
  assert.deepEqual(motion.lens, [valueLength], `${label}: field text never changes`)
}

async function recordStable(
  page: PageContext,
  label: string,
  valueLength: number,
  caret: number,
  run: () => Promise<void>,
): Promise<void> {
  await startFrameRecorder(page)
  await run()
  const motion = await stopFrameRecorder(page)
  assertMotionStable(motion, label, valueLength, caret)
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

async function assertNoFocusChurn(page: PageContext, label: string): Promise<void> {
  const counts = await page.evaluate<{ focus: number; blur: number }>(
    `({ focus: window.__pasteFocus, blur: window.__pasteBlur })`,
  )
  assert.deepEqual(counts, { focus: 0, blur: 0 }, `${label} never re-focuses or blurs the field`)
}

async function uploadCanvas(page: PageContext, name: string, expected: number): Promise<void> {
  await page.evaluate(`(async () => {
    const canvas = document.createElement('canvas')
    canvas.width = 96
    canvas.height = 64
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#cc4929'
    ctx.fillRect(0, 0, 96, 64)
    ctx.fillStyle = '#fffcf7'
    ctx.fillRect(16, 16, 64, 32)
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'))
    const file = new File([blob], ${JSON.stringify(name)}, { type: 'image/png' })
    const dt = new DataTransfer()
    dt.items.add(file)
    const input = document.getElementById('file')
    input.files = dt.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })()`)
  await page.waitFor(`document.querySelectorAll('.composer-chip').length === ${expected} && !document.getElementById('composer').classList.contains('is-attaching')`)
}

async function uploadText(page: PageContext, name: string, expected: number): Promise<void> {
  const base64 = Buffer.from(NOTES_TEXT).toString("base64")
  await page.evaluate(`(() => {
    const bin = atob(${JSON.stringify(base64)})
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i)
    const file = new File([bytes], ${JSON.stringify(name)}, { type: 'text/plain' })
    const dt = new DataTransfer()
    dt.items.add(file)
    const input = document.getElementById('file')
    input.files = dt.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })()`)
  await page.waitFor(`document.querySelectorAll('.composer-chip').length === ${expected} && !document.getElementById('composer').classList.contains('is-attaching')`)
}

async function pasteImage(page: PageContext, name: string, expected: number): Promise<void> {
  await page.evaluate(`(async () => {
    const canvas = document.createElement('canvas')
    canvas.width = 80
    canvas.height = 80
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#2f6fdf'
    ctx.fillRect(0, 0, 80, 80)
    ctx.fillStyle = '#fffcf7'
    ctx.fillRect(24, 24, 32, 32)
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'))
    const file = new File([blob], ${JSON.stringify(name)}, { type: 'image/png' })
    const dt = new DataTransfer()
    dt.items.add(file)
    const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt })
    document.getElementById('input').dispatchEvent(event)
    return true
  })()`)
  await page.waitFor(`document.querySelectorAll('.composer-chip').length === ${expected} && !document.getElementById('composer').classList.contains('is-attaching')`, 10_000)
}

async function prepareScenario(fixture: Fixture, config: ScenarioConfig): Promise<PageContext> {
  const mobile = config.device === "mobile"
  const viewport = mobile ? { width: 390, height: 844, mobile: true } : { width: 1280, height: 900, mobile: false }
  const page = await openPage(fixture.devtools, fixture.url, viewport, config.scheme)
  if (mobile) {
    await fixture.devtools.send(
      "Emulation.setDeviceMetricsOverride",
      { width: 390, height: 844, deviceScaleFactor: 3, mobile: true, screenWidth: 390, screenHeight: 844 },
      page.sessionId,
    )
    await fixture.devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, page.sessionId)
    await page.setColorScheme(config.scheme)
  }
  await ready(page)
  await page.evaluate(`document.getElementById('input').focus(); true`)
  await waitComposerQuiet(page)
  if (config.input !== "") {
    await fixture.devtools.send("Input.insertText", { text: config.input }, page.sessionId)
    await sleep(100)
  }
  await page.evaluate(`(() => {
    const input = document.getElementById('input')
    input.setSelectionRange(${config.caret}, ${config.caret})
    return true
  })()`)
  await sleep(80)
  return page
}

async function pasteAndAttach(
  fixture: Fixture,
  page: PageContext,
  config: ScenarioConfig,
): Promise<Record<string, any>> {
  const before = await stageFacts(page)
  assert.equal(before.value, config.input)
  assert.equal(before.start, config.caret)
  await armFocusRecorder(page)
  await recordStable(page, `${config.label} paste`, config.input.length, config.caret, async () => {
    for (let index = 0; index < config.pastes.length; index += 1) {
      await pasteAction(fixture, page, config, config.pastes[index])
      await page.waitFor(`document.querySelectorAll('.composer-chip-paste').length === ${index + 1}`, 5_000)
    }
  })
  const afterPaste = await stageFacts(page)
  assertFieldRects(before, afterPaste, `${config.label} paste`)
  assertUnifiedLayout(afterPaste, config.pastes.map(() => "paste"), `${config.label} paste`)
  const baseCount = config.pastes.length
  await recordStable(page, `${config.label} attachments`, config.input.length, config.caret, async () => {
    await uploadCanvas(page, `shot-${config.label}.png`, baseCount + 1)
    await uploadText(page, `notes-${config.label}.txt`, baseCount + 2)
    await pasteImage(page, `clip-${config.label}.png`, baseCount + 3)
  })
  await page.waitFor("[...document.querySelectorAll('.composer-chip-thumb')].every((img) => img.complete && img.naturalWidth > 0)", 5_000)
  const after = await stageFacts(page)
  assertFieldRects(before, after, `${config.label} attachments`)
  assert.equal(after.value, config.input)
  assert.equal(after.start, config.caret)
  assert.equal(after.end, config.caret)
  assert.equal(after.active, true)
  assert.equal(after.rootOverflow, 0)
  await assertNoFocusChurn(page, config.label)
  const kinds = [...config.pastes.map(() => "paste"), "image", "file", "image"]
  assertUnifiedLayout(after, kinds, `${config.label} mobile`)
  const draft = JSON.parse(after.draft)
  assert.equal(draft.v, 2)
  assert.equal(draft.text, config.input)
  assert.deepEqual(draft.items.map((item: any) => item.kind), kinds)
  assert.equal(draft.items.filter((item: any) => item.kind === "paste").every((item: any, index: number) => item.text === config.pastes[index]), true)
  for (const card of after.cards.filter((item: any) => item.kind === "paste")) {
    const pasteText = config.pastes[after.cards.filter((item: any) => item.kind === "paste").indexOf(card)]
    assert.equal(card.text, pasteBubble(pasteText))
    assert.equal(card.size, metaOf(pasteText))
    assert.equal(card.previewKindAttr, "paste")
    assert.equal(card.previewText, pasteText)
    assert.equal(card.previewMeta, metaOf(pasteText))
    assert.equal(card.previewTitle, `粘贴文本 · ${metaOf(pasteText)}`)
    assert.match(card.mainLabel, /^预览 粘贴文本/u)
  }
  return after
}

function pasteBubble(text: string): string {
  const flat = text.replace(/\s+/gu, " ").trim()
  if (flat === "") return "空白文本"
  const chars = [...flat]
  return chars.length <= 56 ? chars.join("") : `${chars.slice(0, 55).join("")}…`
}

async function revealChip(page: PageContext, kind: string, index = 0, remove = false): Promise<Record<string, any>> {
  return await page.evaluate<Record<string, any>>(`(() => {
    const cards = [...document.querySelectorAll('#composer-attach .composer-chip')].filter((card) => card.dataset.kind === ${JSON.stringify(kind)})
    const card = cards[${index}]
    if (!card) return { path: '', point: { x: 0, y: 0 }, xPoint: { x: 0, y: 0 }, name: '', size: '' }
    card.scrollIntoView({ block: 'nearest', inline: 'center' })
    const main = card.querySelector('.composer-chip-main')
    const remove = card.querySelector('.composer-chip-x')
    const name = card.querySelector('.composer-chip-text')
    const size = card.querySelector('.composer-chip-size')
    const mr = main.getBoundingClientRect()
    const xr = remove.getBoundingClientRect()
    return {
      path: card.dataset.path || '',
      point: { x: mr.left + mr.width / 2, y: mr.top + mr.height / 2 },
      xPoint: { x: xr.left + xr.width / 2, y: xr.top + xr.height / 2 },
      name: name ? name.textContent : '',
      size: size ? size.textContent : '',
      removeMode: ${remove},
    }
  })()`)
}

async function openChip(
  fixture: Fixture,
  page: PageContext,
  config: ScenarioConfig,
  kind: string,
  index = 0,
  keyboard = false,
): Promise<Record<string, any>> {
  const target = await revealChip(page, kind, index)
  await sleep(120)
  const fresh = await revealChip(page, kind, index)
  assert.ok(fresh.point.x > 0 && fresh.point.y > 0, `${config.label}: ${kind} chip is visible`)
  if (keyboard) {
    await page.evaluate(`(() => {
      const cards = [...document.querySelectorAll('#composer-attach .composer-chip')].filter((card) => card.dataset.kind === ${JSON.stringify(kind)})
      const main = cards[${index}].querySelector('.composer-chip-main')
      main.focus()
      return document.activeElement === main
    })()`)
    await pressKey(fixture, page, "Enter", "Enter", 13)
  } else {
    await tapOrClick(fixture, page, config, fresh.point)
  }
  await page.waitFor("!document.getElementById('preview-panel').hidden", 5_000)
  await sleep(180)
  return fresh
}

function previewFacts(page: PageContext): Promise<Record<string, any>> {
  return page.evaluate(`(() => {
    const panel = document.getElementById('preview-panel')
    const body = document.getElementById('preview-panel-body')
    const pre = body.querySelector('.preview-text')
    const copy = body.querySelector('.preview-copy')
    const img = body.querySelector('.preview-image img')
    const tab = document.getElementById('preview-open-tab')
    const reload = document.getElementById('preview-reload')
    const rect = (node) => {
      if (!node) return null
      const box = node.getBoundingClientRect()
      return { width: box.width, height: box.height, top: box.top, bottom: box.bottom, left: box.left, right: box.right }
    }
    return {
      hidden: panel.hidden,
      open: panel.classList.contains('is-open'),
      name: document.getElementById('preview-panel-name').textContent,
      role: panel.getAttribute('role'),
      modal: panel.getAttribute('aria-modal'),
      hasPaste: Boolean(body.querySelector('.preview-paste')),
      text: pre ? pre.textContent : '',
      meta: body.querySelector('.preview-paste-meta') ? body.querySelector('.preview-paste-meta').textContent : '',
      copyText: copy ? copy.textContent : '',
      copyAria: copy ? copy.getAttribute('aria-label') : '',
      copyRect: rect(copy),
      bodyScrollHeight: body.scrollHeight,
      bodyClientHeight: body.clientHeight,
      bodyOverflowY: getComputedStyle(body).overflowY,
      preCount: body.querySelectorAll('.preview-text').length,
      img: img ? {
        complete: img.complete,
        naturalWidth: img.naturalWidth,
        naturalHeight: img.naturalHeight,
        src: img.getAttribute('src'),
        fit: getComputedStyle(img).objectFit,
      } : null,
      tabHidden: tab.hidden,
      tabHref: tab.getAttribute('href') || '',
      reloadHidden: reload.hidden,
      stageMax: document.querySelector('.stage').classList.contains('has-preview-max'),
      activeClass: document.activeElement && document.activeElement.className ? String(document.activeElement.className) : '',
      activeKind: document.activeElement ? document.activeElement.getAttribute('data-preview-kind') : null,
    }
  })()`)
}

async function closePreviewForScenario(fixture: Fixture, page: PageContext, config: ScenarioConfig): Promise<void> {
  if (config.device === "desktop") await pressKey(fixture, page, "Escape", "Escape", 27)
  else await tapOrClick(fixture, page, config, await pointOf(page, "#preview-back"))
  await page.waitFor("document.getElementById('preview-panel').hidden", 5_000)
  await sleep(320)
}

async function checkCopyButton(
  fixture: Fixture,
  page: PageContext,
  config: ScenarioConfig,
  expectedText: string,
): Promise<void> {
  await page.evaluate(`(() => {
    window.__copied = ''
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text) => { window.__copied = text } },
    })
    return true
  })()`)
  const copyPoint = await pointOf(page, "#preview-panel-body .preview-copy")
  await tapOrClick(fixture, page, config, copyPoint)
  await page.waitFor("document.querySelector('#preview-panel-body .preview-copy')?.textContent === '已复制'", 3_000)
  const copied = await page.evaluate<string>("window.__copied")
  assert.equal(copied, expectedText, `${config.label}: copy puts the full exact text on the clipboard`)
  await page.evaluate(`(() => { delete navigator.clipboard; return true })()`)
}

async function checkMaxToggle(fixture: Fixture, page: PageContext, config: ScenarioConfig): Promise<void> {
  const point = await pointOf(page, "#preview-max")
  await tapOrClick(fixture, page, config, point)
  await page.waitFor("document.querySelector('.stage').classList.contains('has-preview-max')", 5_000)
  await tapOrClick(fixture, page, config, await pointOf(page, "#preview-max"))
  await page.waitFor("!document.querySelector('.stage').classList.contains('has-preview-max')", 5_000)
  assert.equal((await previewFacts(page)).hidden, false, `${config.label}: closing fullscreen keeps the preview open`)
}

async function checkPastePreview(
  fixture: Fixture,
  page: PageContext,
  config: ScenarioConfig,
  pasteText: string,
  trigger: Record<string, any>,
): Promise<void> {
  const facts = await previewFacts(page)
  assert.equal(facts.hidden, false)
  assert.equal(facts.open, true)
  assert.equal(facts.role, "dialog")
  assert.equal(facts.name, `粘贴文本 · ${metaOf(pasteText)}`)
  assert.equal(facts.hasPaste, true)
  assert.equal(facts.preCount, 1)
  assert.equal(facts.text, pasteText, `${config.label}: preview keeps the exact source`)
  assert.equal(facts.meta, metaOf(pasteText))
  assert.equal(facts.copyText, "复制全文")
  assert.match(facts.copyAria, /复制粘贴文本全文/u)
  assert.ok(facts.copyRect.height >= 44 && facts.copyRect.width >= 44, `${config.label}: copy is a touch target`)
  assert.equal(facts.tabHidden, true, `${config.label}: paste preview hides open-in-tab`)
  assert.equal(facts.reloadHidden, true, `${config.label}: paste preview hides reload`)
  assert.equal(facts.bodyOverflowY, "auto")
  assert.ok(facts.bodyScrollHeight > facts.bodyClientHeight, `${config.label}: long preview scrolls in the panel`)
  if (config.copyCheck) await checkCopyButton(fixture, page, config, pasteText)
  if (config.maxCheck) await checkMaxToggle(fixture, page, config)
  await closePreviewForScenario(fixture, page, config)
  if (config.keyboardPreview) {
    const focus = await previewFacts(page)
    assert.equal(focus.activeKind, "paste", `${config.label}: Escape returns focus to the paste chip`)
    assert.match(focus.activeClass, /composer-chip-main/u)
  }
  assert.equal(trigger.path, "")
}

async function checkFilePreviews(
  fixture: Fixture,
  page: PageContext,
  config: ScenarioConfig,
  imageCard: Record<string, any>,
  fileCard: Record<string, any>,
): Promise<void> {
  await openChip(fixture, page, config, "image", 0)
  await page.waitFor("document.querySelector('#preview-panel-body .preview-image img')?.complete", 10_000)
  await sleep(160)
  const image = await previewFacts(page)
  assert.equal(image.hasPaste, false)
  assert.equal(image.name, imageCard.path.split("/").pop())
  assert.equal(image.tabHidden, false, `${config.label}: image preview keeps open-in-tab`)
  assert.ok(image.tabHref !== "", `${config.label}: image preview has a tab href`)
  assert.equal(image.img.complete, true)
  assert.ok(image.img.naturalWidth > 0 && image.img.naturalHeight > 0, `${config.label}: image preview shows the real image`)
  assert.equal(image.img.fit, "contain")
  await closePreviewForScenario(fixture, page, config)
  await openChip(fixture, page, config, "file", 0)
  await page.waitFor("Boolean(document.querySelector('#preview-panel-body .preview-text'))", 10_000)
  await sleep(160)
  const file = await previewFacts(page)
  assert.equal(file.name, fileCard.path.split("/").pop())
  assert.equal(file.text, NOTES_TEXT)
  assert.equal(file.tabHidden, false)
  assert.ok(file.tabHref !== "")
  assert.equal(file.hasPaste, false)
  await closePreviewForScenario(fixture, page, config)
}

async function deletePastedImage(
  fixture: Fixture,
  page: PageContext,
  config: ScenarioConfig,
  before: Record<string, any>,
): Promise<Record<string, any>> {
  await page.evaluate(`document.getElementById('input').focus(); true`)
  await sleep(80)
  const target = await revealChip(page, "image", 1, true)
  await sleep(120)
  const fresh = await revealChip(page, "image", 1, true)
  assert.ok(fresh.xPoint.x > 0 && fresh.xPoint.y > 0)
  await tapOrClick(fixture, page, config, fresh.xPoint)
  await page.waitFor(`document.querySelectorAll('#composer-attach .composer-chip').length === ${before.cards.length - 1}`, 5_000)
  const after = await stageFacts(page)
  assert.equal(after.value, config.input)
  assert.equal(after.start, config.caret)
  assert.equal(after.end, config.caret)
  assert.equal(after.active, true, `${config.label}: deleting one chip keeps input focused`)
  assert.equal(after.cards.some((card: any) => card.path === target.path), false)
  assertFieldRects(before, after, `${config.label} delete`)
  const expectedKinds = [...config.pastes.map(() => "paste"), "image", "file"]
  assertUnifiedLayout(after, expectedKinds, `${config.label} mobile`)
  return after
}

async function reloadAndSend(
  fixture: Fixture,
  page: PageContext,
  config: ScenarioConfig,
  before: Record<string, any>,
): Promise<void> {
  await fixture.devtools.send("Page.reload", {}, page.sessionId)
  await page.waitFor(
    "document.getElementById('input') && !document.getElementById('timeline').classList.contains('is-booting')",
    25_000,
  )
  const expectedKinds = before.cards.map((card: any) => card.kind)
  await page.waitFor(`document.querySelectorAll('#composer-attach .composer-chip').length === ${expectedKinds.length}`, 10_000)
  await sleep(320)
  await page.waitFor("!document.getElementById('composer-attach').hidden", 5_000)
  const restored = await stageFacts(page)
  assert.equal(restored.value, config.input)
  assert.equal(restored.legacy, false)
  assert.deepEqual(restored.cards.map((card: any) => card.kind), expectedKinds)
  assertUnifiedLayout(restored, expectedKinds, `${config.label} mobile`)
  const markers = restored.cards.filter((card: any) => card.kind === "image" || card.kind === "file")
  const markerText = markers.map((card: any) => `[${card.kind}:${card.path}]`).join(" ")
  const expectedClient = markerText === "" ? config.prose : `${markerText} ${config.prose}`
  const expectedStored = expectedClient.trim()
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
  await page.waitFor(
    "document.getElementById('input').value === '' && document.querySelectorAll('.composer-chip').length === 0 && document.getElementById('composer-attach').hidden && localStorage.getItem('ctrl-composer-draft') === null",
    15_000,
  )
  await waitStoredUserText(page, expectedStored)
  const sentBody = await page.evaluate<string>("JSON.parse(window.__pasteSent[0] || '{}').text || ''")
  assert.equal(sentBody, expectedClient, `${config.label}: client sends the exact expanded text with markers`)
  const cleared = await stageFacts(page)
  assert.equal(cleared.legacy, false)
  assert.equal(cleared.rootOverflow, 0)
  assert.equal(cleared.draft, null)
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

async function clearComposer(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    const input = document.getElementById('input')
    input.value = ''
    input.setSelectionRange(0, 0)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  await sleep(160)
}

async function runScenario(fixture: Fixture, config: ScenarioConfig): Promise<void> {
  const mark = fixture.devtools.events.length
  if (config.device === "desktop") await grantClipboard(fixture)
  const page = await prepareScenario(fixture, config)
  try {
    const attached = await pasteAndAttach(fixture, page, config)
    const pasteCard = attached.cards[0]
    const imageCard = attached.cards.find((card: any) => card.kind === "image")
    const fileCard = attached.cards.find((card: any) => card.kind === "file")
    await openChip(fixture, page, config, "paste", 0, config.keyboardPreview)
    await checkPastePreview(fixture, page, config, config.pastes[0], pasteCard)
    await checkFilePreviews(fixture, page, config, imageCard, fileCard)
    const afterDelete = await deletePastedImage(fixture, page, config, attached)
    await reloadAndSend(fixture, page, config, afterDelete)
    if (config.extraDesktop) await desktopExtras(fixture, page, config)
    assert.deepEqual(consoleErrors(fixture.devtools.events, mark), [], `${config.label}: no console errors`)
  } finally {
    await page.close()
  }
}

async function desktopShortPaste(fixture: Fixture, page: PageContext, config: ScenarioConfig): Promise<void> {
  await page.evaluate(`document.getElementById('input').focus(); true`)
  await waitComposerQuiet(page)
  await fixture.devtools.send("Input.insertText", { text: "短文本" }, page.sessionId)
  await sleep(120)
  const before = await stageFacts(page)
  await realPaste(fixture, page, "短粘贴")
  await sleep(200)
  const after = await stageFacts(page)
  assert.equal(after.value, "短文本短粘贴")
  assert.equal(after.cards.length, 0)
  assert.equal(after.attachHidden, true)
  assert.equal(after.active, true)
  assertFieldRects(before, after, `${config.label} short paste`)
  await clearComposer(page)
}

async function desktopImeStep(fixture: Fixture, page: PageContext, config: ScenarioConfig): Promise<void> {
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
      cards: document.querySelectorAll('.composer-chip').length,
      prevented: paste.defaultPrevented,
    }
  })()`)
  assert.equal(ime.prevented, true)
  assert.equal(ime.value, "ni")
  assert.equal(ime.start, 2)
  assert.equal(ime.end, 2)
  assert.equal(ime.active, true)
  assert.equal(ime.cards, 0)
  const composed = await page.evaluate<Record<string, any>>(`(() => {
    const input = document.getElementById('input')
    input.value = '你好'
    input.setSelectionRange(2, 2)
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertCompositionText', data: '你好', isComposing: true }))
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }))
    return {
      value: input.value,
      start: input.selectionStart,
      end: input.selectionEnd,
      active: document.activeElement === input,
      cards: document.querySelectorAll('.composer-chip-paste').length,
      size: document.querySelector('.composer-chip-paste .composer-chip-size')?.textContent || '',
    }
  })()`)
  await sleep(160)
  assert.equal(composed.value, "你好")
  assert.equal(composed.start, 2)
  assert.equal(composed.active, true)
  assert.equal(composed.cards, 1)
  assert.equal(composed.size, metaOf(LONG_IME))
  const target = await revealChip(page, "paste", 0, true)
  await sleep(100)
  await clickPoint(fixture.devtools, page, (await revealChip(page, "paste", 0, true)).xPoint)
  await page.waitFor("document.querySelectorAll('.composer-chip-paste').length === 0", 5_000)
  const after = await stageFacts(page)
  assert.equal(after.value, "你好")
  assert.equal(after.active, true)
  assert.equal(target.path, "")
  await clearComposer(page)
}

async function desktopBeforeInputStep(fixture: Fixture, page: PageContext, config: ScenarioConfig): Promise<void> {
  await page.evaluate(`document.getElementById('input').focus(); true`)
  await fixture.devtools.send("Input.insertText", { text: "AB" }, page.sessionId)
  await sleep(120)
  await page.evaluate(`document.getElementById('input').setSelectionRange(1, 1); true`)
  const result = await page.evaluate<Record<string, any>>(`(() => {
    const input = document.getElementById('input')
    const event = new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertFromPaste', data: ${JSON.stringify(LONG_BEFORE)} })
    const accepted = input.dispatchEvent(event)
    return {
      accepted,
      value: input.value,
      start: input.selectionStart,
      active: document.activeElement === input,
      cards: document.querySelectorAll('.composer-chip-paste').length,
      size: document.querySelector('.composer-chip-paste .composer-chip-size')?.textContent || '',
    }
  })()`)
  await sleep(160)
  assert.equal(result.accepted, false)
  assert.equal(result.value, "AB")
  assert.equal(result.start, 1)
  assert.equal(result.active, true)
  assert.equal(result.cards, 1)
  assert.equal(result.size, metaOf(LONG_BEFORE))
  await revealChip(page, "paste", 0, true)
  await clickPoint(fixture.devtools, page, (await revealChip(page, "paste", 0, true)).xPoint)
  await page.waitFor("document.querySelectorAll('.composer-chip-paste').length === 0", 5_000)
  assert.equal((await stageFacts(page)).value, "AB")
  await clearComposer(page)
  assert.equal(config.device, "desktop")
}

async function desktopFallbackStep(fixture: Fixture, page: PageContext, config: ScenarioConfig): Promise<void> {
  await page.evaluate(`document.getElementById('input').focus(); true`)
  await fixture.devtools.send("Input.insertText", { text: "AB" }, page.sessionId)
  await sleep(360)
  const result = await page.evaluate<Record<string, any>>(`(() => {
    const input = document.getElementById('input')
    input.setSelectionRange(1, 1)
    input.value = 'A' + ${JSON.stringify(LONG_BEFORE)} + 'B'
    input.setSelectionRange(1 + ${JSON.stringify(LONG_BEFORE)}.length, 1 + ${JSON.stringify(LONG_BEFORE)}.length)
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: ${JSON.stringify(LONG_BEFORE)} }))
    return {
      value: input.value,
      start: input.selectionStart,
      end: input.selectionEnd,
      active: document.activeElement === input,
      cards: document.querySelectorAll('.composer-chip-paste').length,
      size: document.querySelector('.composer-chip-paste .composer-chip-size')?.textContent || '',
    }
  })()`)
  await sleep(140)
  assert.equal(result.value, "AB")
  assert.equal(result.start, 1)
  assert.equal(result.end, 1)
  assert.equal(result.active, true)
  assert.equal(result.cards, 1)
  assert.equal(result.size, metaOf(LONG_BEFORE))
  await revealChip(page, "paste", 0, true)
  await clickPoint(fixture.devtools, page, (await revealChip(page, "paste", 0, true)).xPoint)
  await page.waitFor("document.querySelectorAll('.composer-chip-paste').length === 0", 5_000)
  await clearComposer(page)
  assert.equal(config.extraDesktop, true)
}

async function desktopExtras(fixture: Fixture, page: PageContext, config: ScenarioConfig): Promise<void> {
  await desktopShortPaste(fixture, page, config)
  await desktopImeStep(fixture, page, config)
  await desktopBeforeInputStep(fixture, page, config)
  await desktopFallbackStep(fixture, page, config)
}

test("unified paste and attachment strip stays stable, previews, restores and sends on four endpoints", { timeout: 240_000 }, async () => {
  const { fixture, chrome } = await startFixture()
  try {
    const longLightA = makeLong("desktop-light-a")
    const longLightB = makeSecond("desktop-light-b")
    const longDark = makeLong("desktop-dark")
    const longMobileLight = makeLong("mobile-light")
    const longMobileDark = makeLong("mobile-dark")
    assert.ok(charCount(longLightA) > 5000, "desktop-light block exceeds 5000 characters")
    assert.ok(lineCount(longLightA) > 8)
    const configs: ScenarioConfig[] = [
      {
        label: "desktop-light",
        device: "desktop",
        scheme: "light",
        input: "甲乙丙丁",
        caret: 2,
        pastes: [longLightA, longLightB],
        prose: `甲乙${longLightA}${longLightB}丙丁`,
        keyboardPreview: true,
        copyCheck: true,
        maxCheck: true,
        extraDesktop: true,
      },
      {
        label: "desktop-dark",
        device: "desktop",
        scheme: "dark",
        input: "前缀文本",
        caret: 2,
        pastes: [longDark],
        prose: `前缀${longDark}文本`,
        keyboardPreview: false,
        copyCheck: false,
        maxCheck: false,
        extraDesktop: false,
      },
      {
        label: "mobile-light",
        device: "mobile",
        scheme: "light",
        input: "",
        caret: 0,
        pastes: [longMobileLight],
        prose: longMobileLight,
        keyboardPreview: false,
        copyCheck: true,
        maxCheck: false,
        extraDesktop: false,
      },
      {
        label: "mobile-dark",
        device: "mobile",
        scheme: "dark",
        input: "前缀文本",
        caret: 2,
        pastes: [longMobileDark],
        prose: `前缀${longMobileDark}文本`,
        keyboardPreview: false,
        copyCheck: false,
        maxCheck: true,
        extraDesktop: false,
      },
    ]
    for (const config of configs) await runScenario(fixture, config)
  } finally {
    await closeFixture(fixture, chrome)
  }
})
