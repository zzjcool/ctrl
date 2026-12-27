import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { CHROME_PATH } from "../../src/web/experience.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { rmTree } from "../support/scratch.ts"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const DESKTOP_VIEWPORT: Viewport = { width: 1280, height: 900, mobile: false }
const MOBILE_VIEWPORT: Viewport = { width: 390, height: 844, mobile: true }

interface Viewport {
  width: number
  height: number
  mobile: boolean
}

interface DevtoolsEvent {
  method: string
  params: Record<string, unknown>
  sessionId?: string
}

interface Devtools {
  send: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<Record<string, unknown>>
  close: () => void
  events: DevtoolsEvent[]
}

interface PageContext {
  devtools: Devtools
  sessionId: string
  targetId: string
  evaluate: <T>(expression: string) => Promise<T>
  waitFor: (expression: string, timeoutMs?: number) => Promise<void>
  close: () => Promise<void>
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address !== null ? address.port : 0
      server.close(() => (port > 0 ? resolve(port) : reject(new Error("no free devtools port"))))
    })
  })
}

async function waitForSocket(port: number): Promise<string> {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1_000) })
      if (response.ok) {
        const body = (await response.json()) as { webSocketDebuggerUrl?: string }
        if (typeof body.webSocketDebuggerUrl === "string" && body.webSocketDebuggerUrl !== "") return body.webSocketDebuggerUrl
      }
    } catch {}
    await sleep(150)
  }
  throw new Error("headless chrome devtools did not answer")
}

function connect(socketUrl: string): Promise<Devtools> {
  return new Promise((resolve, reject) => {
    const events: DevtoolsEvent[] = []
    let nextId = 0
    const pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>()
    const socket = new WebSocket(socketUrl)
    socket.addEventListener("error", () => reject(new Error("devtools socket failed")), { once: true })
    socket.addEventListener("message", (event: MessageEvent) => {
      const raw = typeof event.data === "string" ? event.data : Buffer.from(event.data as ArrayBuffer).toString("utf8")
      const message = JSON.parse(raw) as {
        id?: number
        method?: string
        params?: Record<string, unknown>
        sessionId?: string
        result?: Record<string, unknown>
        error?: { message?: string }
      }
      if (message.id === undefined) {
        if (message.method !== undefined) events.push({ method: message.method, params: message.params ?? {}, sessionId: message.sessionId })
        return
      }
      const entry = pending.get(message.id)
      if (entry === undefined) return
      pending.delete(message.id)
      if (message.error !== undefined) entry.reject(new Error(String(message.error.message ?? "devtools rejected")))
      else entry.resolve(message.result ?? {})
    })
    socket.addEventListener("open", () => {
      const send = async (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> => {
        const id = (nextId += 1)
        return await new Promise((resolveCommand, rejectCommand) => {
          pending.set(id, { resolve: resolveCommand, reject: rejectCommand })
          socket.send(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }))
          setTimeout(() => {
            if (!pending.has(id)) return
            pending.delete(id)
            rejectCommand(new Error(`devtools ${method} timed out`))
          }, 20_000).unref()
        })
      }
      resolve({ send, events, close: () => socket.close() })
    })
  })
}

function consoleErrors(events: DevtoolsEvent[], from: number): string[] {
  const errors: string[] = []
  for (const event of events.slice(from)) {
    if (event.method === "Runtime.exceptionThrown") errors.push(`exception: ${JSON.stringify(event.params.exceptionDetails)}`)
    if (event.method === "Runtime.consoleAPICalled" && event.params.type === "error") errors.push(`console: ${JSON.stringify(event.params.args)}`)
    if (event.method === "Log.entryAdded") {
      const entry = event.params.entry as { level?: string; text?: string } | undefined
      if (entry?.level === "error") errors.push(`log: ${entry.text}`)
    }
  }
  return errors
}

async function openPage(devtools: Devtools, url: string, viewport: Viewport): Promise<PageContext> {
  const created = await devtools.send("Target.createTarget", { url: "about:blank" })
  const targetId = String(created.targetId ?? "")
  const attached = await devtools.send("Target.attachToTarget", { targetId, flatten: true })
  const sessionId = String(attached.sessionId ?? "")
  await devtools.send("Runtime.enable", {}, sessionId)
  await devtools.send("Page.enable", {}, sessionId)
  await devtools.send("Log.enable", {}, sessionId)
  await devtools.send(
    "Emulation.setDeviceMetricsOverride",
    { width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: viewport.mobile },
    sessionId,
  )
  if (viewport.mobile) await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, sessionId)
  const features = viewport.mobile
    ? [{ name: "hover", value: "none" }, { name: "pointer", value: "coarse" }]
    : [{ name: "hover", value: "hover" }, { name: "pointer", value: "fine" }]
  await devtools.send("Emulation.setEmulatedMedia", { media: "", features }, sessionId)
  const evaluate = async <T>(expression: string): Promise<T> => {
    const reply = await devtools.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId)
    if (reply.exceptionDetails !== undefined) throw new Error(`page evaluation failed: ${expression}`)
    return (reply.result as { value?: T } | undefined)?.value as T
  }
  const waitFor = async (expression: string, timeoutMs = 15_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (await evaluate<boolean>(`Boolean(${expression})`)) return
      await sleep(60)
    }
    throw new Error(`page never satisfied ${expression}`)
  }
  const ready = `Boolean(document.getElementById('preview-panel') && document.getElementById('timeline') && !document.getElementById('timeline').classList.contains('is-booting'))`
  await devtools.send("Page.navigate", { url }, sessionId)
  await waitFor(ready)
  await evaluate(`(() => { localStorage.clear(); document.documentElement.setAttribute('data-theme', 'light'); return true })()`)
  await devtools.send("Page.reload", {}, sessionId)
  await waitFor(ready)
  return {
    devtools,
    sessionId,
    targetId,
    evaluate,
    waitFor,
    close: async () => {
      await devtools.send("Target.closeTarget", { targetId })
    },
  }
}

function makePdf(): string {
  const stream = "BT /F1 18 Tf 20 60 Td (Attachment PDF preview) Tj ET"
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 160] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ]
  let pdf = "%PDF-1.4\n"
  const offsets: number[] = []
  for (let index = 0; index < objects.length; index += 1) {
    offsets.push(Buffer.byteLength(pdf))
    pdf += `${index + 1} 0 obj\n${objects[index]}\nendobj\n`
  }
  const xref = Buffer.byteLength(pdf)
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(pdf).toString("base64")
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

async function uploadFile(page: PageContext, name: string, type: string, base64: string, expected: number): Promise<void> {
  await page.evaluate(`(() => {
    const bin = atob(${JSON.stringify(base64)})
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i)
    const file = new File([bytes], ${JSON.stringify(name)}, { type: ${JSON.stringify(type)} })
    const dt = new DataTransfer()
    dt.items.add(file)
    const input = document.getElementById('file')
    input.files = dt.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })()`)
  await page.waitFor(`document.querySelectorAll('.composer-chip').length === ${expected} && !document.getElementById('composer').classList.contains('is-attaching')`)
}

async function uploadScenario(page: PageContext): Promise<void> {
  await uploadCanvas(page, "photo.png", 1)
  await uploadFile(page, "notes.txt", "text/plain", Buffer.from("line one\n<b>not markup</b>\nline three\n").toString("base64"), 2)
  await uploadFile(
    page,
    "report.html",
    "text/html",
    Buffer.from("<!doctype html><html><body><h1>HTML Attachment</h1><p>sandboxed</p><script>try { parent.__attachmentLeak = 1 } catch {}</script></body></html>").toString("base64"),
    3,
  )
  await uploadFile(page, "paper.pdf", "application/pdf", makePdf(), 4)
  await uploadFile(page, "bundle.zip", "application/zip", Buffer.from("PK\x03\x04").toString("base64"), 5)
  await page.waitFor(`document.querySelectorAll('.composer-chip').length === 5 && !document.getElementById('composer').classList.contains('is-attaching')`)
}

async function cardFacts(page: PageContext): Promise<Record<string, any>> {
  return await page.evaluate<Record<string, any>>(`(() => {
    const strip = document.getElementById('composer-attach')
    const cards = [...strip.querySelectorAll('.composer-chip')]
    const rect = (node) => { const r = node.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right), bottom: Math.round(r.bottom) } }
    return {
      strip: { ...rect(strip), scrollWidth: strip.scrollWidth, clientWidth: strip.clientWidth },
      cards: cards.map((card) => {
        const main = card.querySelector('.composer-chip-main')
        const name = card.querySelector('.composer-chip-text')
        const size = card.querySelector('.composer-chip-size')
        const remove = card.querySelector('.composer-chip-x')
        const thumb = card.querySelector('.composer-chip-thumb')
        const cs = getComputedStyle(name)
        const bg = getComputedStyle(card).backgroundColor
        const contrast = (fg, bgValue) => {
          const parse = (value) => (value.match(/[\\d.]+/g) || []).slice(0, 3).map(Number)
          const lum = (rgb) => {
            const parts = rgb.map((value) => { const s = value / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4) })
            return 0.2126 * parts[0] + 0.7152 * parts[1] + 0.0722 * parts[2]
          }
          const a = lum(parse(fg))
          const b = lum(parse(bgValue))
          const light = Math.max(a, b)
          const dark = Math.min(a, b)
          return Math.round(((light + 0.05) / (dark + 0.05)) * 100) / 100
        }
        return {
          path: card.dataset.path,
          preview: card.dataset.preview,
          kind: card.dataset.previewKind || '',
          rect: rect(card),
          main: rect(main),
          remove: rect(remove),
          removeLabel: remove.getAttribute('aria-label'),
          name: name.textContent,
          nameTitle: name.title,
          nameEllipsis: cs.overflow === 'hidden' && cs.textOverflow === 'ellipsis' && cs.whiteSpace === 'nowrap',
          nameClipped: name.scrollWidth > name.clientWidth,
          size: size ? size.textContent : '',
          sizeColor: size ? getComputedStyle(size).color : '',
          nameColor: cs.color,
          background: bg,
          nameContrast: contrast(cs.color, bg),
          sizeContrast: size ? contrast(getComputedStyle(size).color, bg) : 0,
          thumb: thumb ? { src: thumb.getAttribute('src'), loaded: thumb.complete && thumb.naturalWidth > 0, fit: getComputedStyle(thumb).objectFit, w: Math.round(thumb.getBoundingClientRect().width), h: Math.round(thumb.getBoundingClientRect().height) } : null,
          icon: Boolean(card.querySelector('.composer-chip-icon')),
          previewKind: main.getAttribute('data-preview-kind'),
          previewUrl: main.getAttribute('data-preview-url'),
          imageUrl: main.getAttribute('data-preview-image-url')
        }
      }),
      rootScrollWidth: document.documentElement.scrollWidth,
      rootClientWidth: document.documentElement.clientWidth
    }
  })()`)
}

function cardByName(facts: Record<string, any>, extension: string): Record<string, any> {
  const card = (facts.cards as Array<Record<string, any>>).find((item) => String(item.path).endsWith(`.${extension}`))
  assert.ok(card, `a .${extension} card is on the strip`)
  return card
}

async function hoverPoint(page: PageContext, x: number, y: number): Promise<void> {
  await page.devtools.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1, button: "none" }, page.sessionId)
  await page.devtools.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" }, page.sessionId)
}

async function tapPoint(page: PageContext, x: number, y: number): Promise<void> {
  await page.devtools.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] }, page.sessionId)
  await sleep(60)
  await page.devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, page.sessionId)
}

async function revealCard(page: PageContext, extension: string): Promise<Record<string, any>> {
  await page.evaluate(`(() => {
    const card = [...document.querySelectorAll('.composer-chip')].find((item) => item.dataset.path.endsWith('.${extension}'))
    if (card) card.scrollIntoView({ inline: 'center', block: 'nearest' })
    return true
  })()`)
  await sleep(100)
  return cardByName(await cardFacts(page), extension)
}

async function tapCardUntilOpen(page: PageContext, extension: string): Promise<void> {
  let point = ""
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const card = await revealCard(page, extension)
    const x = card.main.x + card.main.w / 2
    const y = card.main.y + card.main.h / 2
    point = `${x},${y}`
    await tapPoint(page, x, y)
    await sleep(180)
    if (await page.evaluate<boolean>(`!document.getElementById('preview-panel').hidden`)) return
  }
  const diag = await page.evaluate<string>(`JSON.stringify((() => { const el = document.elementFromPoint(${point.split(",")[0]}, ${point.split(",")[1]}); return { tag: el && el.tagName, cls: el && el.className, hidden: document.getElementById('preview-panel').hidden } })())`)
  throw new Error(`tap ${extension} never opened the preview at ${point}: ${diag}`)
}

async function darkCardFacts(page: PageContext): Promise<Record<string, any>> {
  let dark = await cardFacts(page)
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const png = cardByName(dark, "png")
    if (png.nameContrast >= 4.5 && png.sizeContrast >= 4.5) return dark
    await sleep(120)
    dark = await cardFacts(page)
  }
  return dark
}

async function panelFacts(page: PageContext): Promise<Record<string, any>> {
  return await page.evaluate<Record<string, any>>(`(() => {
    const panel = document.getElementById('preview-panel')
    const body = document.getElementById('preview-panel-body')
    const stage = document.querySelector('.stage')
    const timeline = document.getElementById('timeline')
    const frame = body.querySelector('iframe.html-frame')
    const pdf = body.querySelector('iframe.preview-pdf-frame')
    const img = body.querySelector('.preview-image img')
    const text = body.querySelector('.preview-text')
    const r = panel.getBoundingClientRect()
    const t = timeline.getBoundingClientRect()
    return {
      hidden: panel.hidden,
      open: panel.classList.contains('is-open'),
      name: document.getElementById('preview-panel-name').textContent,
      tab: document.getElementById('preview-open-tab').getAttribute('href'),
      position: getComputedStyle(panel).position,
      width: Math.round(r.width),
      x: Math.round(r.x),
      timelineWidth: Math.round(t.width),
      timelineDisplay: getComputedStyle(timeline).display,
      stageClass: stage.className,
      bodyScrollWidth: body.scrollWidth,
      bodyClientWidth: body.clientWidth,
      text: text ? text.textContent : '',
      hasBold: Boolean(body.querySelector('b')),
      img: img ? { src: img.getAttribute('src'), loaded: img.complete && img.naturalWidth > 0, fit: getComputedStyle(img).objectFit } : null,
      html: frame ? { sandbox: frame.getAttribute('sandbox'), contains: String(frame.srcdoc || '').includes('HTML Attachment'), measured: frame.getAttribute('data-html-measured') } : null,
      pdf: pdf ? { src: pdf.getAttribute('src'), height: Math.round(pdf.getBoundingClientRect().height) } : null,
      leak: Boolean(window.__attachmentLeak),
      rootScrollWidth: document.documentElement.scrollWidth,
      rootClientWidth: document.documentElement.clientWidth
    }
  })()`)
}

async function waitPreviewRest(page: PageContext): Promise<void> {
  await page.waitFor(`(() => {
    const panel = document.getElementById('preview-panel')
    const stage = document.querySelector('.stage')
    if (!panel.hidden) return getComputedStyle(panel).transform === 'none'
    if (window.innerWidth < 920) return true
    const cols = getComputedStyle(stage).gridTemplateColumns.split(' ').map((value) => parseFloat(value))
    return cols.length >= 2 && Math.abs(cols[1]) < 1
  })()`)
}

async function closePreview(page: PageContext): Promise<void> {
  await page.evaluate(`(() => { document.getElementById('preview-back').click(); return true })()`)
  await page.waitFor(`document.getElementById('preview-panel').hidden && !document.querySelector('.stage').classList.contains('has-preview')`)
  await waitPreviewRest(page)
}

async function desktopCards(page: PageContext): Promise<Record<string, Record<string, any>>> {
  await uploadScenario(page)
  const facts = await cardFacts(page)
  const png = cardByName(facts, "png")
  const txt = cardByName(facts, "txt")
  const html = cardByName(facts, "html")
  const pdf = cardByName(facts, "pdf")
  const zip = cardByName(facts, "zip")
  assert.equal(facts.rootScrollWidth <= facts.rootClientWidth, true, "desktop cards cause no horizontal overflow")
  assert.equal(png.preview, "true")
  assert.equal(png.kind, "image")
  assert.equal(png.thumb.loaded, true, "an image attachment shows a real thumbnail")
  assert.equal(png.thumb.fit, "cover")
  assert.equal(png.thumb.w <= 40 && png.thumb.h <= 40, true)
  assert.equal(png.removeLabel, "移除附件")
  assert.equal(png.remove.h >= 44, true, `the remove target is finger sized, got ${png.remove.h}`)
  assert.equal(png.nameEllipsis, true, "a long stored name truncates with an ellipsis")
  assert.equal(png.nameTitle, png.name, "the full name stays in title")
  assert.equal(txt.preview, "true")
  assert.equal(txt.kind, "text")
  assert.equal(html.kind, "html")
  assert.equal(pdf.kind, "pdf")
  assert.equal(zip.preview, "false", "a zip offers no preview")
  assert.equal(zip.previewUrl, null)
  assert.equal(zip.icon, true, "a non-image file gets a type icon")
  assert.equal(png.nameContrast >= 4.5, true, `light name contrast ${png.nameContrast}`)
  assert.equal(png.sizeContrast >= 4.5, true, `light size contrast ${png.sizeContrast}`)
  return { png, txt, html, pdf, zip }
}

async function desktopChipPreviews(
  page: PageContext,
  png: Record<string, any>,
  txt: Record<string, any>,
  html: Record<string, any>,
  pdf: Record<string, any>,
): Promise<void> {
  const txtNow = cardByName(await cardFacts(page), "txt")
  await hoverPoint(page, txtNow.main.x + txtNow.main.w / 2, txtNow.main.y + txtNow.main.h / 2)
  await page.waitFor(`Boolean(document.querySelector('#preview-panel-body .preview-text'))`)
  const textPanel = await panelFacts(page)
  assert.equal(textPanel.name, path.basename(txt.path))
  assert.equal(textPanel.text, "line one\n<b>not markup</b>\nline three\n", "text preview keeps literal characters")
  assert.equal(textPanel.hasBold, false, "text preview never injects attachment markup into the page")
  assert.equal(textPanel.tab, txt.previewUrl)
  assert.deepEqual(await page.evaluate(`window.__previewFetches.slice()`), [txt.previewUrl], "text preview fetches through the shared preview route once")
  await page.devtools.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 2, button: "none" }, page.sessionId)
  await sleep(60)
  await hoverPoint(page, txtNow.main.x + txtNow.main.w / 2, txtNow.main.y + txtNow.main.h / 2)
  await sleep(260)
  assert.deepEqual(await page.evaluate(`window.__previewFetches.slice()`), [txt.previewUrl], "hovering the same attachment again does not repeat the request")
  const beforeRows = await page.evaluate<number>(`document.querySelectorAll('#timeline .row').length`)
  await page.evaluate(`(() => { document.querySelectorAll('.composer-chip').forEach((card) => { if (card.dataset.previewKind === 'text') card.querySelector('.composer-chip-main').click() }); return true })()`)
  await sleep(120)
  assert.equal(await page.evaluate<number>(`document.querySelectorAll('#timeline .row').length`), beforeRows, "clicking an attachment never sends a message")
  assert.equal(await page.evaluate<string>(`document.getElementById('input').value`), "草稿不发送")
  const htmlNow = cardByName(await cardFacts(page), "html")
  await hoverPoint(page, htmlNow.main.x + htmlNow.main.w / 2, htmlNow.main.y + htmlNow.main.h / 2)
  await page.waitFor(`Boolean(document.querySelector('#preview-panel-body iframe.html-frame'))`)
  await sleep(120)
  const htmlPanel = await panelFacts(page)
  assert.equal(htmlPanel.name, path.basename(html.path))
  assert.equal(htmlPanel.html.sandbox, "allow-scripts", "html attaches keep the existing sandbox")
  assert.equal(htmlPanel.html.contains, true)
  assert.equal(htmlPanel.leak, false, "script inside the html preview cannot reach the parent page")
  const pdfNow = cardByName(await cardFacts(page), "pdf")
  await hoverPoint(page, pdfNow.main.x + pdfNow.main.w / 2, pdfNow.main.y + pdfNow.main.h / 2)
  await page.waitFor(`Boolean(document.querySelector('#preview-panel-body iframe.preview-pdf-frame'))`)
  const pdfPanel = await panelFacts(page)
  assert.equal(pdfPanel.name, path.basename(pdf.path))
  assert.equal(pdfPanel.pdf.src, pdf.previewUrl)
  const pdfResponse = await page.evaluate<string>(`(async () => { const r = await fetch(${JSON.stringify(pdf.previewUrl)}); return r.status + ' ' + r.headers.get('content-type') })()`)
  assert.equal(pdfResponse, "200 application/pdf")
  void png
}

async function desktopUnsupported(page: PageContext, zip: Record<string, any>, devtools: Devtools, from: number): Promise<void> {
  await closePreview(page)
  const zipNow = cardByName(await cardFacts(page), "zip")
  await hoverPoint(page, zipNow.main.x + zipNow.main.w / 2, zipNow.main.y + zipNow.main.h / 2)
  await sleep(320)
  assert.equal((await panelFacts(page)).hidden, true, "an unsupported type never opens on hover")
  await page.evaluate(`(() => { document.querySelectorAll('.composer-chip').forEach((card) => { if (card.dataset.preview === 'false') card.querySelector('.composer-chip-main').click() }); return true })()`)
  await page.waitFor(`Boolean(document.querySelector('#toast .toast-entry'))`)
  const toastText = await page.evaluate<string>(`document.getElementById('toast').textContent`)
  assert.match(toastText, /该文件类型暂不支持预览/)
  assert.equal((await panelFacts(page)).hidden, true, "an unsupported type never opens on click either")
  await page.evaluate(`(() => { document.documentElement.setAttribute('data-theme', 'dark'); return true })()`)
  await sleep(120)
  const dark = await darkCardFacts(page)
  const darkPng = cardByName(dark, "png")
  assert.equal(darkPng.nameContrast >= 4.5, true, `dark name contrast ${darkPng.nameContrast}`)
  assert.equal(darkPng.sizeContrast >= 4.5, true, `dark size contrast ${darkPng.sizeContrast}`)
  assert.equal(dark.rootScrollWidth <= dark.rootClientWidth, true)
  assert.deepEqual(consoleErrors(devtools.events, from), [], "desktop attachment preview logs no console errors")
  void zip
}

async function runDesktop(devtools: Devtools, url: string): Promise<void> {
  const from = devtools.events.length
  const page = await openPage(devtools, url, DESKTOP_VIEWPORT)
  try {
    const { png, txt, html, pdf, zip } = await desktopCards(page)
    await page.evaluate(`(() => { window.__previewFetches = []; const original = window.fetch; window.fetch = (...args) => { const target = String(args[0]); if (target.includes('/api/v1/preview')) window.__previewFetches.push(target); return original(...args) }; document.getElementById('input').value = '草稿不发送'; return true })()`)
    const pngNow = cardByName(await cardFacts(page), "png")
    const startedAt = Date.now()
    await hoverPoint(page, pngNow.main.x + pngNow.main.w / 2, pngNow.main.y + pngNow.main.h / 2)
    await sleep(50)
    assert.equal((await panelFacts(page)).hidden, true, "the hover debounce skips the first instant")
    await page.waitFor(`!document.getElementById('preview-panel').hidden && document.querySelector('#preview-panel-body .preview-image img')?.complete`)
    await waitPreviewRest(page)
    const hoverMs = Date.now() - startedAt
    const imagePanel = await panelFacts(page)
    assert.equal(imagePanel.open, true)
    assert.equal(imagePanel.position, "static", "desktop preview is the docked right column, not an overlay")
    assert.equal(imagePanel.width >= 360, true, `right preview column width ${imagePanel.width}`)
    assert.equal(imagePanel.timelineWidth > 200, true, "the chat column stays visible beside the preview")
    assert.equal(imagePanel.stageClass.includes("has-preview-max"), false)
    assert.equal(imagePanel.name, path.basename(png.path))
    assert.equal(imagePanel.img.loaded, true)
    assert.equal(imagePanel.img.fit, "contain")
    assert.equal(imagePanel.tab, png.thumb.src)
    assert.equal(imagePanel.rootScrollWidth <= imagePanel.rootClientWidth, true, "no horizontal overflow with the docked preview")
    assert.equal(hoverMs >= 130 && hoverMs < 4000, true, `hover opened in ${hoverMs}ms`)
    await desktopChipPreviews(page, png, txt, html, pdf)
    await desktopUnsupported(page, zip, devtools, from)
  } finally {
    await page.close()
  }
}

async function runMobile(devtools: Devtools, url: string): Promise<void> {
  const from = devtools.events.length
  const page = await openPage(devtools, url, MOBILE_VIEWPORT)
  try {
    await uploadScenario(page)
    const facts = await cardFacts(page)
    const png = cardByName(facts, "png")
    const txt = cardByName(facts, "txt")
    const zip = cardByName(facts, "zip")
    assert.equal(facts.rootScrollWidth <= facts.rootClientWidth, true, "phone cards cause no horizontal overflow")
    assert.equal(facts.strip.w <= 390, true)
    assert.equal(facts.strip.scrollWidth > facts.strip.clientWidth, true, "phone attachments scroll inside one horizontal strip")
    assert.equal(png.thumb.loaded, true)
    assert.equal(png.nameContrast >= 4.5, true)
    await page.evaluate(`(() => { document.getElementById('input').value = '手机上还没发'; return true })()`)

    await tapCardUntilOpen(page, "png")
    await page.waitFor(`document.querySelector('#preview-panel-body .preview-image img')?.complete`)
    const imagePanel = await panelFacts(page)
    assert.equal(imagePanel.position, "fixed", "phone reuses the one preview sheet")
    assert.equal(imagePanel.width, 390)
    assert.equal(imagePanel.x, 0)
    assert.equal(imagePanel.name, path.basename(png.path))
    assert.equal(imagePanel.img.loaded, true)
    assert.equal(imagePanel.rootScrollWidth <= imagePanel.rootClientWidth, true, "phone preview has no horizontal overflow")
    assert.equal(await page.evaluate<boolean>(`document.getElementById('preview-back').getBoundingClientRect().height > 0`), true, "phone preview exposes the existing back control")

    await closePreview(page)
    assert.equal(await page.evaluate<string>(`document.getElementById('input').value`), "手机上还没发", "returning keeps the draft")
    assert.equal(await page.evaluate<number>(`document.querySelectorAll('.composer-chip').length`), 5, "returning keeps every attachment")

    await tapCardUntilOpen(page, "txt")
    await page.waitFor(`Boolean(document.querySelector('#preview-panel-body .preview-text'))`)
    const textPanel = await panelFacts(page)
    assert.equal(textPanel.name, path.basename(txt.path))
    assert.equal(textPanel.text.includes("<b>not markup</b>"), true)
    await closePreview(page)

    const zipNow = await revealCard(page, "zip")
    await tapPoint(page, zipNow.main.x + zipNow.main.w / 2, zipNow.main.y + zipNow.main.h / 2)
    await page.waitFor(`Boolean(document.querySelector('#toast .toast-entry'))`)
    assert.equal((await panelFacts(page)).hidden, true, "tapping an unsupported attachment keeps the preview closed")
    assert.equal(await page.evaluate<number>(`document.querySelectorAll('.composer-chip').length`), 5)

    await page.evaluate(`(() => { document.documentElement.setAttribute('data-theme', 'dark'); return true })()`)
    const dark = cardByName(await darkCardFacts(page), "png")
    assert.equal(dark.nameContrast >= 4.5, true, `mobile dark name contrast ${dark.nameContrast}`)
    assert.equal(dark.sizeContrast >= 4.5, true, `mobile dark size contrast ${dark.sizeContrast}`)
    assert.deepEqual(consoleErrors(devtools.events, from), [], "phone attachment preview logs no console errors")
  } finally {
    await page.close()
  }
}

interface Fixture {
  devtools: Devtools
  url: string
  close: () => Promise<void>
}

async function startFixture(): Promise<Fixture> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-attach-e2e-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-attach-e2e-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-attach-e2e-chrome-"))
  const port = await freePort()
  const chrome = spawn(
    CHROME_PATH,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--accept-lang=zh-CN",
      `--user-data-dir=${profile}`,
      `--remote-debugging-port=${port}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  )
  let running: RunningServer | null = await startServer({
    root,
    agent: "attachment-preview-e2e",
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
  })
  const devtools = await connect(await waitForSocket(port))
  const close = async (): Promise<void> => {
    devtools.close()
    chrome.kill("SIGTERM")
    await Promise.race([new Promise((resolve) => chrome.once("exit", () => resolve(true))), sleep(5_000)])
    if (chrome.exitCode === null) chrome.kill("SIGKILL")
    if (running !== null) await running.close()
    running = null
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
  return { devtools, url: `http://127.0.0.1:${running.port}/`, close }
}

test("PC hover and phone tap preview attachments inside the existing preview panel", { timeout: 180_000 }, async (t) => {
  const fixture = await startFixture()
  try {
    await t.test("PC 1280 悬浮附件卡片，复现有右栏预览，关闭与不可预览类型不误开", async () => {
      await runDesktop(fixture.devtools, fixture.url)
    })
    await t.test("手机 390 点击附件卡片，复现有预览页，返回保留草稿和附件", async () => {
      await runMobile(fixture.devtools, fixture.url)
    })
  } finally {
    await fixture.close()
  }
})
