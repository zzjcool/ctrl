import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { openSession } from "../../src/engine/durable.ts"
import { makeAssistantMessage, makeUserMessage } from "../../src/engine/log.ts"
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
  type Viewport,
} from "../support/cdp-page.ts"

interface StylePlan {
  content: string[]
  delayMs: number
  gates?: Record<number, string>
}

interface PlanHandle {
  reached: (name: string) => Promise<void>
  release: (name: string) => void
}

interface PlanLlm {
  url: string
  origin: string
  push: (plan: StylePlan) => PlanHandle
  close: () => Promise<void>
}

interface Fixture {
  running: RunningServer
  llm: PlanLlm
  scratch: string[]
  close: () => Promise<void>
}

const MOBILE: Viewport = { width: 390, height: 844, mobile: true, dpr: 3 }
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false, dpr: 1 }
const END = "STYLE-MATRIX-END"
const PIXEL_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60" viewBox="0 0 120 60"><rect width="120" height="60" rx="8" fill="#3b82f6"/><text x="60" y="36" text-anchor="middle" font-family="sans-serif" font-size="16" fill="#ffffff">IMG</text></svg>`

function frame(id: number, delta: Record<string, unknown>, finish: string | null = null): string {
  return `data: ${JSON.stringify({ id: `chatcmpl-style-${id}`, object: "chat.completion.chunk", created: 1_700_000_000, model: "fake-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
}

function makeMatrixPlan(imageUrl: string): StylePlan {
  const content: string[] = []
  const gates: Record<number, string> = {}
  const add = (text: string, gate?: string): void => {
    content.push(text)
    if (gate) gates[content.length - 1] = gate
  }
  add("# 一级标题\n", "heading")
  add("> 引用第一行\n")
  add("> 引用第二行\n\n", "quote")
  add("---\n", "hr")
  add("```js\n", "fence-open")
  add("const answer = 42\n", "fence-code")
  add("```\n\n")
  add("3. 有序三\n4. 有序四\n\n", "ol")
  add("- 内联：**粗体** *斜体* _下划线_ ~~删", "unclosed-del")
  add("除线~~、`行内代码` 与 [链接](https://example.com/link)。\n")
  add("- 自动链接 <https://example.com/au", "unclosed-auto")
  add("to>、裸链接 https://example.com/bare 与 www.example.com 。\n")
  add("- [ ] 待办任务\n")
  add("- [x] 已完成任务\n")
  add(`- 图片 ![示例图](${imageUrl}) 后续锚点\n`, "list")
  add("\n")
  add("| 左 | 中 | 右 |\n")
  add("| :--- | :---: | ---: |\n")
  add("| A1 | B1 | C1 |\n")
  add("| **A2** | B2 | C2 |\n", "table")
  add("\n")
  add("尾声 " + END)
  return { content, gates, delayMs: 80 }
}

function createGateHub(): {
  markReached: (id: number, name: string) => void
  waitRelease: (id: number, name: string) => Promise<void>
  handle: (id: number) => PlanHandle
  close: () => void
} {
  const reached = new Set<string>()
  const reachedWaiters = new Map<string, Array<() => void>>()
  const releaseWaiters = new Map<string, () => void>()
  const preReleased = new Set<string>()
  const keyOf = (id: number, name: string): string => `${id}:${name}`
  const markReached = (id: number, name: string): void => {
    const key = keyOf(id, name)
    reached.add(key)
    const list = reachedWaiters.get(key) ?? []
    reachedWaiters.delete(key)
    for (const resolve of list) resolve()
  }
  const waitRelease = (id: number, name: string): Promise<void> => {
    const key = keyOf(id, name)
    if (preReleased.has(key)) {
      preReleased.delete(key)
      return Promise.resolve()
    }
    return new Promise((resolve) => releaseWaiters.set(key, resolve))
  }
  const release = (id: number, name: string): void => {
    const key = keyOf(id, name)
    const resolve = releaseWaiters.get(key)
    if (resolve) {
      releaseWaiters.delete(key)
      resolve()
      return
    }
    preReleased.add(key)
  }
  const reachedGate = (id: number, name: string): Promise<void> => {
    const key = keyOf(id, name)
    if (reached.has(key)) return Promise.resolve()
    return new Promise((resolve) => {
      const list = reachedWaiters.get(key) ?? []
      list.push(resolve)
      reachedWaiters.set(key, list)
    })
  }
  return {
    markReached,
    waitRelease,
    handle: (id) => ({ reached: (name) => reachedGate(id, name), release: (name) => release(id, name) }),
    close: () => {
      for (const list of reachedWaiters.values()) for (const resolve of list) resolve()
      reachedWaiters.clear()
      for (const resolve of releaseWaiters.values()) resolve()
      releaseWaiters.clear()
    },
  }
}

function writePlanStream(response: ServerResponse, plan: StylePlan, id: number, planId: number, timers: Set<ReturnType<typeof setTimeout>>, gates: ReturnType<typeof createGateHub>): void {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
  response.flushHeaders?.()
  let index = 0
  const next = (): void => {
    if (response.destroyed || response.writableEnded) return
    if (index >= plan.content.length) {
      response.write(frame(id, {}, "stop"))
      response.write("data: [DONE]\n\n")
      response.end()
      return
    }
    const text = plan.content[index]!
    const delta = index === 0 ? { role: "assistant", content: text } : { content: text }
    response.write(frame(id, delta))
    const gate = plan.gates?.[index]
    index += 1
    const proceed = (): void => {
      if (response.destroyed || response.writableEnded) return
      const timer = setTimeout(() => {
        timers.delete(timer)
        next()
      }, plan.delayMs)
      timers.add(timer)
    }
    if (gate) {
      gates.markReached(planId, gate)
      void gates.waitRelease(planId, gate).then(proceed)
      return
    }
    proceed()
  }
  next()
}

function startPlanLlm(): Promise<PlanLlm> {
  const queue: Array<{ plan: StylePlan; id: number }> = []
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const gates = createGateHub()
  let planSeq = 0
  let requests = 0
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    if (request.method === "GET" && request.url === "/pixel.svg") {
      response.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "no-store" })
      response.end(PIXEL_SVG)
      return
    }
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end()
      return
    }
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
    request.on("end", () => {
      requests += 1
      const item = queue.shift()
      if (!item) {
        response.writeHead(500, { "content-type": "application/json" })
        response.end(JSON.stringify({ error: { message: "style matrix plan queue drained" } }))
        return
      }
      writePlanStream(response, item.plan, requests, item.id, timers, gates)
    })
  })
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo
      const origin = `http://127.0.0.1:${address.port}`
      resolve({
        url: `${origin}/v1`,
        origin,
        push: (plan) => {
          const id = ++planSeq
          queue.push({ plan, id })
          return gates.handle(id)
        },
        close: async () => {
          for (const timer of timers) clearTimeout(timer)
          timers.clear()
          gates.close()
          server.closeAllConnections()
          await new Promise<void>((done) => server.close(() => done()))
        },
      })
    })
  })
}

async function tempDir(scratch: string[], prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

async function startFixture(): Promise<Fixture> {
  const scratch: string[] = []
  const root = await tempDir(scratch, "ctrl-style-root-")
  const workspace = await tempDir(scratch, "ctrl-style-work-")
  const llm = await startPlanLlm()
  const running = await startServer({
    root,
    workspace,
    port: 0,
    host: "127.0.0.1",
    agent: "stylematrix",
    dream: false,
    scheduler: { enabled: false },
    env: { ...process.env, PI_DURABLE_API_KEY: "test-key", PI_DURABLE_BASE_URL: llm.url, PI_DURABLE_MODEL: "fake-model" },
  })
  seedFakePiAuth(running.ctx.root, llm.url)
  const session = openSession("main", { home: running.ctx.agentHome })
  for (let index = 1; index <= 24; index += 1) {
    session.append(makeUserMessage(`历史问题 ${index}`, undefined, "history"))
    session.append(makeAssistantMessage({ text: `历史回答 ${index}：${"样式矩阵锚点 ".repeat(7)}` }))
  }
  return {
    running,
    llm,
    scratch,
    close: async () => {
      await llm.close()
      await running.close()
      for (const dir of scratch.splice(0)) await rmTree(dir)
    },
  }
}

async function bootBrowser(scratch: string[]): Promise<{ devtools: Devtools; close: () => Promise<void> }> {
  const profile = await tempDir(scratch, "ctrl-style-profile-")
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  const devtools = await connect(await waitForSocket(port))
  return {
    devtools,
    close: async () => {
      devtools.close()
      await closeChrome(chrome)
    },
  }
}

async function openTimeline(devtools: Devtools, running: RunningServer, viewport: Viewport, scheme: "light" | "dark"): Promise<PageContext> {
  const page = await openPage(devtools, running.url, viewport, scheme)
  await page.waitFor(`!document.getElementById('timeline').classList.contains('is-booting') && document.querySelectorAll('#rows .row[data-seq]').length >= 40 && document.getElementById('timeline').clientHeight > 200`, 25_000)
  await sleep(260)
  await page.waitFor(`document.body.dataset.conn === "live"`, 10_000)
  return page
}

async function sendFromUi(page: PageContext, text: string): Promise<void> {
  await page.evaluate(`(() => {
    const input = document.getElementById('input')
    input.focus()
    input.value = ${JSON.stringify(text)}
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  await sleep(70)
  const point = await page.evaluate<{ x: number; y: number }>(`(() => {
    const rect = document.getElementById('send').getBoundingClientRect()
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) }
  })()`)
  await page.devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", buttons: 1, clickCount: 1 }, page.sessionId)
  await page.devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", buttons: 0, clickCount: 1 }, page.sessionId)
}

const STYLE_SNAPSHOT_JS = `(() => {
  const marker = ${JSON.stringify(END)}
  const partial = document.querySelector('.row-partial')
  const row = partial || Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).find((item) => (item.textContent || '').includes(marker))
  if (!row) return { found: false }
  const clone = row.cloneNode(true)
  for (const node of Array.from(clone.querySelectorAll('code, pre'))) node.remove()
  const plain = clone.textContent || ''
  const range = document.createRange()
  range.selectNodeContents(row)
  const selection = window.getSelection()
  selection.removeAllRanges()
  selection.addRange(range)
  const selected = String(selection)
  selection.removeAllRanges()
  const size = (node) => {
    const box = node.getBoundingClientRect()
    return { w: Math.round(box.width * 10) / 10, h: Math.round(box.height * 10) / 10 }
  }
  const headings = Array.from(row.querySelectorAll('h1,h2,h3,h4,h5,h6')).map((node) => {
    const style = getComputedStyle(node)
    return { tag: node.tagName.toLowerCase(), text: node.textContent || '', fontSize: style.fontSize, fontWeight: style.fontWeight, lineHeight: style.lineHeight, ...size(node) }
  })
  const quotes = Array.from(row.querySelectorAll('blockquote')).map((node) => {
    const style = getComputedStyle(node)
    return { text: node.textContent || '', borderLeft: style.borderLeftWidth, paddingLeft: style.paddingLeft, paragraphs: node.querySelectorAll(':scope > p').length, ...size(node) }
  })
  const hrs = Array.from(row.querySelectorAll('hr')).map((node) => ({ ...size(node), borderTop: getComputedStyle(node).borderTopWidth }))
  const strongs = Array.from(row.querySelectorAll('strong')).map((node) => ({ text: node.textContent || '', weight: getComputedStyle(node).fontWeight }))
  const ems = Array.from(row.querySelectorAll('em')).map((node) => ({ text: node.textContent || '', fontStyle: getComputedStyle(node).fontStyle }))
  const dels = Array.from(row.querySelectorAll('del')).map((node) => ({ text: node.textContent || '', decoration: getComputedStyle(node).textDecorationLine }))
  const codeInline = Array.from(row.querySelectorAll('code')).filter((node) => !node.closest('pre')).map((node) => ({ text: node.textContent || '', font: getComputedStyle(node).fontFamily, background: getComputedStyle(node).backgroundColor }))
  const links = Array.from(row.querySelectorAll('a')).map((node) => ({ text: node.textContent || '', href: node.getAttribute('href'), color: getComputedStyle(node).color, decoration: getComputedStyle(node).textDecorationLine }))
  const tasks = Array.from(row.querySelectorAll('li input[type="checkbox"]')).map((node) => ({ checked: node.checked, disabled: node.disabled, ...size(node) }))
  const imgs = Array.from(row.querySelectorAll('img')).map((node) => ({ src: node.getAttribute('src'), alt: node.getAttribute('alt'), loading: node.getAttribute('loading'), decoding: node.getAttribute('decoding'), complete: node.complete, naturalWidth: node.naturalWidth, naturalHeight: node.naturalHeight, ...size(node) }))
  const lists = Array.from(row.querySelectorAll('ul,ol')).map((node) => ({
    tag: node.tagName.toLowerCase(),
    start: node.getAttribute('start'),
    listStyle: getComputedStyle(node).listStyleType,
    items: Array.from(node.children).map((item) => ({ text: item.textContent || '', checkboxes: item.querySelectorAll('input[type="checkbox"]').length, hasImage: Boolean(item.querySelector('img')) })),
    ...size(node),
  }))
  const fences = Array.from(row.querySelectorAll('.fence')).map((node) => {
    const pre = node.querySelector('pre')
    const code = node.querySelector('.fence-code')
    const lang = node.querySelector('.fence-lang')
    return {
      lang: lang ? lang.textContent || '' : '',
      code: code ? code.textContent || '' : '',
      hasCopy: Boolean(node.querySelector('.prose-copy')),
      preWhite: pre ? getComputedStyle(pre).whiteSpace : null,
      codeFont: code ? getComputedStyle(code).fontFamily : null,
      ...size(node),
    }
  })
  const tables = Array.from(row.querySelectorAll('table')).map((node) => ({
    rows: node.querySelectorAll('tbody tr').length,
    headers: Array.from(node.querySelectorAll('thead th')).map((cell) => ({ text: cell.textContent || '', align: getComputedStyle(cell).textAlign })),
    cells: Array.from(node.querySelectorAll('tbody td')).map((cell) => ({ text: cell.textContent || '', align: getComputedStyle(cell).textAlign, label: cell.getAttribute('data-label') })),
    ...size(node),
  }))
  return {
    found: true,
    mode: partial ? 'partial' : 'settled',
    text: row.textContent || '',
    plain,
    selected,
    raw: {
      strong: /\\*\\*|__/.test(plain),
      del: /~~/.test(plain),
      tick: /\\x60/.test(plain),
      link: /\\]\\(/.test(plain),
      image: /!\\[/.test(plain),
      angle: /<https?:\\/\\//.test(plain),
      task: /\\[[ xX]\\]/.test(plain),
      heading: /^\\s*#{1,6}\\s/m.test(plain),
      quote: /^\\s*>\\s/m.test(plain),
      hr: /^\\s*(?:---+|\\*\\*\\*+|___+)\\s*$/m.test(plain),
      fence: /\\x60\\x60\\x60/.test(plain),
    },
    headings,
    quotes,
    hrs,
    strongs,
    ems,
    dels,
    codeInline,
    links,
    tasks,
    imgs,
    lists,
    fences,
    tables,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    row: size(row),
  }
})()`

interface RawFlags {
  strong: boolean
  del: boolean
  tick: boolean
  link: boolean
  image: boolean
  angle: boolean
  task: boolean
  heading: boolean
  quote: boolean
  hr: boolean
  fence: boolean
}

interface StyleSnapshot {
  found: boolean
  mode?: string
  text?: string
  plain?: string
  selected?: string
  raw?: RawFlags
  headings?: Array<{ tag: string; text: string; fontSize: string; fontWeight: string; lineHeight: string; w: number; h: number }>
  quotes?: Array<{ text: string; borderLeft: string; paddingLeft: string; paragraphs: number; w: number; h: number }>
  hrs?: Array<{ w: number; h: number; borderTop: string }>
  strongs?: Array<{ text: string; weight: string }>
  ems?: Array<{ text: string; fontStyle: string }>
  dels?: Array<{ text: string; decoration: string }>
  codeInline?: Array<{ text: string; font: string; background: string }>
  links?: Array<{ text: string; href: string | null; color: string; decoration: string }>
  tasks?: Array<{ checked: boolean; disabled: boolean; w: number; h: number }>
  imgs?: Array<{ src: string | null; alt: string | null; loading: string | null; decoding: string | null; complete: boolean; naturalWidth: number; naturalHeight: number; w: number; h: number }>
  lists?: Array<{ tag: string; start: string | null; listStyle: string; items: Array<{ text: string; checkboxes: number; hasImage: boolean }>; w: number; h: number }>
  fences?: Array<{ lang: string; code: string; hasCopy: boolean; preWhite: string | null; codeFont: string | null; w: number; h: number }>
  tables?: Array<{ rows: number; headers: Array<{ text: string; align: string }>; cells: Array<{ text: string; align: string; label: string | null }>; w: number; h: number }>
  overflow?: number
  row?: { w: number; h: number }
}

async function styleSnapshot(page: PageContext): Promise<StyleSnapshot> {
  return await page.evaluate<StyleSnapshot>(STYLE_SNAPSHOT_JS)
}

interface GateSpec {
  name: string
  wait: string
  shot: string
}

const GATES: GateSpec[] = [
  { name: "heading", wait: `(() => { const p = document.querySelector('.row-partial'); return Boolean(p && (p.textContent || '').includes('一级标题')) })()`, shot: "01-heading" },
  { name: "quote", wait: `(() => { const p = document.querySelector('.row-partial'); return Boolean(p && (p.textContent || '').includes('引用第二行')) })()`, shot: "02-quote" },
  { name: "hr", wait: `(() => { const p = document.querySelector('.row-partial'); return Boolean(p && (p.querySelector('hr') || (p.textContent || '').includes('---'))) })()`, shot: "03-hr" },
  { name: "fence-open", wait: `(() => { const p = document.querySelector('.row-partial'); const lang = p ? p.querySelector('.fence-lang') : null; return Boolean(lang && (lang.textContent || '') === 'js') })()`, shot: "04-fence-open" },
  { name: "fence-code", wait: `(() => { const p = document.querySelector('.row-partial'); return Boolean(p && (p.textContent || '').includes('const answer = 42')) })()`, shot: "05-fence-code" },
  { name: "ol", wait: `(() => { const p = document.querySelector('.row-partial'); return Boolean(p && (p.textContent || '').includes('有序四')) })()`, shot: "06-ordered" },
  { name: "unclosed-del", wait: `(() => { const p = document.querySelector('.row-partial'); return Boolean(p && (p.textContent || '').includes('删')) })()`, shot: "07-unclosed-del" },
  { name: "unclosed-auto", wait: `(() => { const p = document.querySelector('.row-partial'); return Boolean(p && (p.textContent || '').includes('example.com/au')) })()`, shot: "08-unclosed-auto" },
  { name: "list", wait: `(() => { const p = document.querySelector('.row-partial'); if (!p || !(p.textContent || '').includes('后续锚点')) return false; const img = p.querySelector('img'); return !img || img.complete })()`, shot: "09-list" },
  { name: "table", wait: `(() => { const p = document.querySelector('.row-partial'); return Boolean(p && (p.textContent || '').includes('C2')) })()`, shot: "10-table" },
]

function fail(failures: string[], condition: unknown, message: string): void {
  if (!condition) failures.push(message)
}

function checkRawClean(snapshot: StyleSnapshot, failures: string[], label: string, ignore: string[] = []): void {
  const raw = snapshot.raw || ({} as RawFlags)
  for (const key of Object.keys(raw) as Array<keyof RawFlags>) {
    if (ignore.includes(key)) continue
    fail(failures, raw[key] === false, `${label}: raw ${key} syntax leaked`)
  }
}

function checkHeadingAndBlocks(snapshot: StyleSnapshot, failures: string[], name: string): void {
  if (name === "heading") {
    const heading = snapshot.headings?.[0]
    fail(failures, heading?.tag === "h1" && heading?.text === "一级标题", `heading: expected h1 一级标题, got ${JSON.stringify(snapshot.headings)}`)
    fail(failures, Number.parseFloat(heading?.fontWeight || "0") >= 600, `heading: not bold ${heading?.fontWeight}`)
    checkRawClean(snapshot, failures, name, ["del", "tick", "link", "image", "angle", "task", "quote", "hr", "fence"])
  }
  if (name === "quote") {
    const quote = snapshot.quotes?.[0]
    fail(failures, quote?.text === "引用第一行引用第二行", `quote: streaming text differs ${JSON.stringify(quote?.text)}`)
    fail(failures, Boolean(quote && quote.borderLeft !== "0px" && quote.paddingLeft !== "0px"), `quote: no quote styling ${JSON.stringify(quote)}`)
    checkRawClean(snapshot, failures, name, ["del", "tick", "link", "image", "angle", "task", "hr", "fence"])
  }
  if (name === "hr") {
    fail(failures, (snapshot.hrs || []).length === 1, `hr: expected hr element, raw=${snapshot.raw?.hr}`)
    fail(failures, !(snapshot.plain || "").includes("---"), "hr: raw --- text leaked")
    checkRawClean(snapshot, failures, name, ["del", "tick", "link", "image", "angle", "task", "fence"])
  }
}

function checkFenceAndOrdered(snapshot: StyleSnapshot, failures: string[], name: string): void {
  const fence = snapshot.fences?.[0]
  if (name === "fence-open") {
    fail(failures, Boolean(fence && fence.lang === "js"), `fence-open: missing js fence ${JSON.stringify(snapshot.fences)}`)
    fail(failures, Boolean(fence && (fence.preWhite === "pre" || fence.preWhite === "pre-wrap")), `fence-open: pre semantics ${fence?.preWhite}`)
    checkRawClean(snapshot, failures, name, ["del", "tick", "link", "image", "angle", "task", "quote", "hr"])
  }
  if (name === "fence-code") {
    fail(failures, Boolean(fence && fence.code.includes("const answer = 42")), `fence-code: missing streamed code ${JSON.stringify(snapshot.fences)}`)
    fail(failures, Boolean(fence && fence.codeFont && /mono|Menlo|Consolas/i.test(fence.codeFont)), `fence-code: code font ${fence?.codeFont}`)
    checkRawClean(snapshot, failures, name, ["del", "tick", "link", "image", "angle", "task", "quote", "hr"])
  }
  if (name === "ol") {
    const ordered = (snapshot.lists || []).find((entry) => entry.tag === "ol")
    fail(failures, Boolean(ordered && ordered.start === "3"), `ol: streaming ordered list start=${ordered?.start}`)
    fail(failures, Boolean(ordered && ordered.items.length === 2 && ordered.items[1]?.text.includes("有序四")), `ol: items ${JSON.stringify(ordered?.items)}`)
    checkRawClean(snapshot, failures, name, ["del", "tick", "link", "image", "angle", "task", "hr", "fence"])
  }
}

function checkUnclosed(snapshot: StyleSnapshot, failures: string[], name: string): void {
  if (name === "unclosed-del") {
    fail(failures, (snapshot.plain || "").includes("删"), "unclosed-del: content disappeared")
    fail(failures, snapshot.raw?.del === false, "unclosed-del: raw ~~ marker leaked")
    fail(failures, (snapshot.dels || []).length === 0, "unclosed-del: del rendered before closing marker")
  }
  if (name === "unclosed-auto") {
    fail(failures, (snapshot.plain || "").includes("example.com/au"), `unclosed-auto: URL content missing ${snapshot.plain}`)
    fail(failures, snapshot.raw?.angle === false, "unclosed-auto: raw <https marker leaked")
  }
}

function findLink(snapshot: StyleSnapshot, href: string): StyleSnapshot["links"] extends Array<infer T> | undefined ? T | undefined : never {
  return (snapshot.links || []).find((entry) => entry.href === href)
}

function checkInlineList(snapshot: StyleSnapshot, failures: string[], expectedImage: string): void {
  fail(failures, Boolean((snapshot.strongs || []).find((entry) => entry.text === "粗体" && Number.parseFloat(entry.weight) >= 600)), "list: strong missing")
  fail(failures, Boolean((snapshot.ems || []).find((entry) => entry.text === "斜体" && entry.fontStyle === "italic")), `list: italic missing ${JSON.stringify(snapshot.ems)}`)
  fail(failures, Boolean((snapshot.dels || []).find((entry) => entry.text === "删除线" && entry.decoration.includes("line-through"))), `list: del missing ${JSON.stringify(snapshot.dels)}`)
  fail(failures, Boolean((snapshot.codeInline || []).find((entry) => entry.text === "行内代码")), `list: inline code missing ${JSON.stringify(snapshot.codeInline)}`)
  fail(failures, Boolean(findLink(snapshot, "https://example.com/link")?.text === "链接"), "list: explicit link missing")
  fail(failures, Boolean(findLink(snapshot, "https://example.com/auto")?.text === "https://example.com/auto"), `list: angle autolink missing ${JSON.stringify(snapshot.links)}`)
  fail(failures, Boolean(findLink(snapshot, "https://example.com/bare")?.text === "https://example.com/bare"), "list: bare autolink missing")
  fail(failures, Boolean(findLink(snapshot, "http://www.example.com")?.text === "www.example.com"), "list: www autolink missing")
  const tasks = snapshot.tasks || []
  fail(failures, tasks.length === 2, `list: expected 2 task checkboxes, got ${tasks.length}`)
  fail(failures, Boolean(tasks[0] && tasks[0].checked === false && tasks[0].disabled === true && tasks[0].w > 0 && tasks[1]?.checked === true && tasks[1]?.disabled === true), `list: task checkbox state ${JSON.stringify(tasks)}`)
  const image = (snapshot.imgs || [])[0]
  fail(failures, Boolean(image && image.src === expectedImage && image.alt === "示例图" && image.loading === "lazy" && image.decoding === "async" && image.w > 0), `list: streaming image missing ${JSON.stringify(snapshot.imgs)}`)
  fail(failures, (snapshot.lists || []).some((entry) => entry.tag === "ul"), "list: ul missing")
  fail(failures, (snapshot.plain || "").includes("后续锚点"), "list: tail anchor text missing")
  fail(failures, !/\*\*|~~|__|!\[|\]\(|<https?:|\[[ xX]\]/.test(snapshot.selected || ""), "list: copied selection leaked markdown syntax")
  checkRawClean(snapshot, failures, "list", ["heading", "quote", "hr", "fence"])
}

function checkTable(snapshot: StyleSnapshot, failures: string[]): void {
  const table = snapshot.tables?.[0]
  fail(failures, Boolean(table && table.rows === 2), `table: rows ${table?.rows}`)
  const headers = table?.headers || []
  fail(failures, headers.map((item) => item.text.trim()).join("|") === "左|中|右", `table: headers ${JSON.stringify(headers)}`)
  fail(failures, headers.map((item) => item.align).join("|") === "left|center|right", `table: header align ${JSON.stringify(headers)}`)
  const cells = table?.cells || []
  fail(failures, cells.length === 6, `table: cells ${cells.length}`)
  fail(failures, cells.map((item) => item.text.trim()).join("|") === "A1|B1|C1|A2|B2|C2", `table: cell text ${JSON.stringify(cells)}`)
  fail(failures, cells.map((item) => item.align).join("|") === "left|center|right|left|center|right", `table: cell align ${JSON.stringify(cells)}`)
  fail(failures, Boolean((snapshot.strongs || []).find((entry) => entry.text === "A2" && Number.parseFloat(entry.weight) >= 600)), "table: bold cell missing")
  checkRawClean(snapshot, failures, "table", ["heading", "quote", "hr", "fence"])
}

function checkAllDone(snapshot: StyleSnapshot, failures: string[], imageUrl: string): void {
  checkHeadingAndBlocks(snapshot, failures, "heading")
  checkHeadingAndBlocks(snapshot, failures, "quote")
  checkHeadingAndBlocks(snapshot, failures, "hr")
  checkFenceAndOrdered(snapshot, failures, "ol")
  const fence = (snapshot.fences || [])[0]
  fail(failures, Boolean(fence && fence.hasCopy), "done: fence copy control missing")
  checkInlineList({ ...snapshot, raw: snapshot.raw }, failures, imageUrl)
  checkTable(snapshot, failures)
  checkRawClean(snapshot, failures, "done")
  fail(failures, snapshot.overflow === 0, `done: overflow ${snapshot.overflow}`)
  fail(failures, !/\*\*|~~|__|!\[|\]\(|<https?:|\[[ xX]\]|^---$/m.test(snapshot.selected || ""), "done: selection leaked markdown syntax")
}

async function writeStyleArtifacts(page: PageContext, label: string, name: string, snapshot: StyleSnapshot): Promise<void> {
  const dir = process.env.STREAM_STYLE_SHOTS
  if (!dir) return
  mkdirSync(dir, { recursive: true })
  const prefix = process.env.STREAM_STYLE_PREFIX || "after"
  await page.screenshot(path.join(dir, `${prefix}-${label}-${name}.png`))
  writeFileSync(path.join(dir, `${prefix}-${label}-${name}.json`), JSON.stringify(snapshot, null, 2))
}

async function runMatrixScenario(devtools: Devtools, fixture: Fixture, scenario: { label: string; viewport: Viewport; scheme: "light" | "dark" }): Promise<string[]> {
  const page = await openTimeline(devtools, fixture.running, scenario.viewport, scenario.scheme)
  const failures: string[] = []
  const captureOnly = process.env.STREAM_STYLE_CAPTURE_ONLY === "1"
  const imageUrl = `${fixture.llm.origin}/pixel.svg`
  try {
    const handle = fixture.llm.push(makeMatrixPlan(imageUrl))
    await sendFromUi(page, "请流式输出完整 Markdown 样式矩阵")
    for (const gate of GATES) {
      await handle.reached(gate.name)
      await page.waitFor(gate.wait, 12_000)
      await sleep(140)
      const snapshot = await styleSnapshot(page)
      await writeStyleArtifacts(page, scenario.label, gate.shot, snapshot)
      if (!captureOnly) {
        checkHeadingAndBlocks(snapshot, failures, gate.name)
        checkFenceAndOrdered(snapshot, failures, gate.name)
        checkUnclosed(snapshot, failures, gate.name)
        if (gate.name === "list") checkInlineList(snapshot, failures, imageUrl)
        if (gate.name === "table") checkTable(snapshot, failures)
      }
      handle.release(gate.name)
    }
    await page.waitFor(`document.getElementById('run-panel').hidden === true && !document.querySelector('.row-partial') && Array.from(document.querySelectorAll('.row-agent')).some((row) => (row.textContent || '').includes(${JSON.stringify(END)}))`, 25_000)
    await sleep(900)
    const done = await styleSnapshot(page)
    await writeStyleArtifacts(page, scenario.label, "11-done", done)
    if (!captureOnly) checkAllDone(done, failures, imageUrl)
    return failures
  } finally {
    await page.close()
  }
}

const STYLE_SCENARIOS: Array<{ label: string; viewport: Viewport; scheme: "light" | "dark" }> = [
  { label: "mobile-dpr3-light", viewport: MOBILE, scheme: "light" },
  { label: "mobile-dpr3-dark", viewport: MOBILE, scheme: "dark" },
  { label: "desktop-light", viewport: DESKTOP, scheme: "light" },
  { label: "desktop-dark", viewport: DESKTOP, scheme: "dark" },
]

test("streaming markdown style matrix renders every style before completion across viewports", { timeout: 180_000 }, async () => {
  const fixture = await startFixture()
  const browser = await bootBrowser(fixture.scratch)
  try {
    const from = browser.devtools.events.length
    const only = process.env.STYLE_SCENARIO
    const scenarios = only ? STYLE_SCENARIOS.filter((item) => item.label === only) : STYLE_SCENARIOS
    const failures: string[] = []
    for (const scenario of scenarios) {
      const local = await runMatrixScenario(browser.devtools, fixture, scenario)
      for (const line of local) failures.push(`${scenario.label} ${line}`)
    }
    assert.deepEqual(consoleErrors(browser.devtools.events, from), [], "no console errors during style matrix")
    if (process.env.STREAM_STYLE_CAPTURE_ONLY !== "1") assert.deepEqual(failures, [], `style matrix failures:\n${failures.join("\n")}`)
  } finally {
    await browser.close()
    await fixture.close()
  }
})
