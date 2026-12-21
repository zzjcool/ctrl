import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { seedFakePiAuth } from "../support/fake-pi-auth.ts"
import { rmTree } from "../support/scratch.ts"
import {
  closeChrome,
  connect,
  consoleErrors,
  freePort,
  noOverflow,
  openPage,
  sleep,
  spawnChrome,
  waitForSocket,
  type Devtools,
  type PageContext,
  type Viewport,
} from "../support/cdp-page.ts"

const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false }
const MOBILE: Viewport = { width: 390, height: 844, mobile: true }
const SHOTS = process.env.OPENUI_SHOTS_DIR ?? ""

const E2E_SOURCE = [
  "$workers = 12",
  "$cache = false",
  '$mode = "均衡"',
  '$note = ""',
  "limit = $workers * 1.4",
  'title = TextContent("产能配置面板", "title")',
  'metric = Metric("预计吞吐", limit + 35, "单/秒", $cache ? "缓存已开启" : "缓存关闭")',
  'chart = BarChart("节点负载", ["A", "B", "C"], [$workers * 2, $workers * 3, $workers * 4])',
  'table = Table(["节点", "负载"], [["A", $workers * 2], ["B", $workers * 3]])',
  'controls = Card([TextContent("调参", "small"), Slider("并发", 1, 64, 1, $workers), Row([Toggle("缓存", $cache), Select("模式", ["均衡", "延迟优先", "吞吐优先"], $mode), Input("备注", "给 main 留言", $note)])])',
  'action = @ToAssistant("应用配置", {workers: $workers, cache: $cache, mode: $mode, note: $note})',
  'buttons = Row([Button("应用", action, "primary"), Button("重置", @Reset($workers, $cache, $mode, $note))])',
  "root = Stack([title, metric, chart, table, controls, buttons])",
].join("\n")

interface LlmBody {
  stream?: boolean
  messages: Array<{ role: string; content: unknown }>
}

interface ReplyPlan {
  chunks: string[]
  holdAfterFirst?: boolean
}

interface PushedReply {
  release: () => void
}

interface ReplyEntry {
  plan: ReplyPlan
  released: boolean
  resume: (() => void) | null
}

interface ChunkLlm {
  url: string
  bodies: LlmBody[]
  drained: LlmBody[]
  push: (plan: ReplyPlan) => PushedReply
  close: () => Promise<void>
}

function sseFrame(id: number, delta: Record<string, unknown>, finish: string | null): string {
  return `data: ${JSON.stringify({
    id: `chatcmpl-${id}`,
    object: "chat.completion.chunk",
    created: 1_700_000_000,
    model: "fake-model",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`
}

function finishStream(response: ServerResponse, id: number): void {
  response.write(sseFrame(id, {}, "stop"))
  response.write(
    `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`,
  )
  response.write("data: [DONE]\n\n")
  response.end()
}

function startStream(response: ServerResponse, entry: ReplyEntry, id: number, timers: Set<ReturnType<typeof setTimeout>>): void {
  const plan = entry.plan
  let index = 0
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
  if (typeof response.flushHeaders === "function") response.flushHeaders()
  const next = (): void => {
    if (response.destroyed || response.writableEnded) return
    if (index >= plan.chunks.length) {
      finishStream(response, id)
      return
    }
    const delta = index === 0 ? { role: "assistant", content: plan.chunks[index] } : { content: plan.chunks[index] }
    response.write(sseFrame(id, delta, null))
    index += 1
    if (index === 1 && plan.holdAfterFirst === true && plan.chunks.length > 1 && !entry.released) {
      entry.resume = next
      return
    }
    if (index < plan.chunks.length) {
      const timer = setTimeout(() => {
        timers.delete(timer)
        next()
      }, 30)
      timers.add(timer)
      return
    }
    finishStream(response, id)
  }
  next()
}

function startChunkLlm(): Promise<ChunkLlm> {
  const queue: ReplyEntry[] = []
  const bodies: LlmBody[] = []
  const drained: LlmBody[] = []
  const timers = new Set<ReturnType<typeof setTimeout>>()
  let requests = 0
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end()
      return
    }
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
    request.on("end", () => {
      requests += 1
      let body: LlmBody | undefined
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as LlmBody
      } catch {
        body = undefined
      }
      if (body !== undefined) bodies.push(body)
      const entry = queue.shift()
      if (entry === undefined) {
        const drainedBody = { stream: body?.stream, messages: body?.messages ?? [] }
        drained.push(drainedBody)
        response.writeHead(500, { "content-type": "application/json" })
        response.end(JSON.stringify({ error: { message: "chunk llm queue drained", type: "fake_llm_drained" } }))
        return
      }
      startStream(response, entry, requests, timers)
    })
  })
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo
      resolve({
        url: `http://127.0.0.1:${address.port}/v1`,
        bodies,
        drained,
        push: (plan) => {
          const entry: ReplyEntry = { plan, released: false, resume: null }
          queue.push(entry)
          return {
            release: () => {
              entry.released = true
              const resume = entry.resume
              entry.resume = null
              if (resume) resume()
            },
          }
        },
        close: async () => {
          for (const timer of timers) clearTimeout(timer)
          timers.clear()
          server.closeAllConnections()
          await new Promise<void>((done) => server.close(() => done()))
        },
      })
    })
  })
}

interface Fixture {
  llm: ChunkLlm
  running: RunningServer
  devtools: Devtools
  chrome: ReturnType<typeof spawnChrome>
  url: string
  root: string
  workspace: string
  profile: string
}

let fixture: Fixture

async function startFixture(): Promise<Fixture> {
  const llm = await startChunkLlm()
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-openui-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-openui-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-openui-chrome-"))
  const running = await startServer({
    root,
    agent: "openui-e2e",
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    env: {
      ...process.env,
      PI_DURABLE_API_KEY: "test-key",
      PI_DURABLE_BASE_URL: llm.url,
      PI_DURABLE_MODEL: "fake-model",
    },
  })
  seedFakePiAuth(running.ctx.root, llm.url)
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  const devtools = await connect(await waitForSocket(port))
  return {
    llm,
    running,
    devtools,
    chrome,
    url: `http://127.0.0.1:${running.port}/`,
    root,
    workspace,
    profile,
  }
}

before(async () => {
  fixture = await startFixture()
})

after(async () => {
  fixture.devtools.close()
  await closeChrome(fixture.chrome)
  await fixture.llm.close()
  await fixture.running.close()
  await rmTree(fixture.root)
  await rmTree(fixture.workspace)
  await rmTree(fixture.profile)
})

async function sendComposer(page: PageContext, text: string): Promise<void> {
  await page.waitFor(`Boolean(document.getElementById('composer') && document.getElementById('input'))`)
  await page.evaluate(`(() => {
    const input = document.getElementById('input')
    input.value = ${JSON.stringify(text)}
    input.dispatchEvent(new Event('input', { bubbles: true }))
    document.getElementById('composer').requestSubmit()
    return true
  })()`)
}

async function waitTurnIdle(page: PageContext): Promise<void> {
  await page.waitFor(`!document.querySelector('.row-partial') && document.getElementById('run-panel').hidden === true`, 15_000)
}

function shotFile(name: string): string {
  return SHOTS === "" ? "" : path.join(SHOTS, name)
}

function contrastRatio(foreground: string, background: string): number {
  const channel = (value: number): number => {
    const scaled = value / 255
    return scaled <= 0.03928 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4
  }
  const luminance = (color: string): number => {
    const parts = color.match(/[\d.]+/g)?.map(Number) ?? [0, 0, 0]
    return 0.2126 * channel(parts[0] ?? 0) + 0.7152 * channel(parts[1] ?? 0) + 0.0722 * channel(parts[2] ?? 0)
  }
  const left = luminance(foreground)
  const right = luminance(background)
  return (Math.max(left, right) + 0.05) / (Math.min(left, right) + 0.05)
}

async function actionCardSnapshot(page: PageContext, needle: string): Promise<{
  tag: string
  open: boolean
  title: string
  peek: string
  labels: string[]
  values: string[]
  kinds: string[]
  rawOpen: boolean | null
  rawVisible: boolean | null
  rawText: string
  scripts: number
  fixed: boolean
  colors: { value: string; label: string; body: string; bg: string }
} | null> {
  return await page.evaluate(`(() => {
    const card = Array.from(document.querySelectorAll('.row-user .openui-action-message')).find((node) => node.textContent.includes(${JSON.stringify(needle)}))
    if (!card) return null
    const raw = card.querySelector('.openui-action-raw')
    const fields = Array.from(card.querySelectorAll('.openui-action-field'))
    const value = card.querySelector('.openui-action-value')
    const label = card.querySelector('.openui-action-label')
    return {
      tag: card.tagName,
      open: card.hasAttribute('open'),
      title: card.querySelector('.openui-action-title')?.textContent ?? '',
      peek: card.querySelector('.openui-action-peek')?.textContent ?? '',
      labels: fields.map((row) => row.querySelector('.openui-action-label')?.textContent ?? ''),
      values: fields.map((row) => row.querySelector('.openui-action-value')?.textContent ?? ''),
      kinds: fields.map((row) => row.querySelector('.openui-action-value')?.getAttribute('data-kind') ?? ''),
      rawOpen: raw ? raw.hasAttribute('open') : null,
      rawVisible: raw ? (typeof raw.querySelector('.openui-action-raw-text').checkVisibility === 'function' ? raw.querySelector('.openui-action-raw-text').checkVisibility() : raw.querySelector('.openui-action-raw-text').getBoundingClientRect().height > 0) : null,
      rawText: raw ? raw.querySelector('.openui-action-raw-text').textContent : '',
      scripts: card.querySelectorAll('script').length,
      fixed: Array.from(card.querySelectorAll('*')).some((node) => getComputedStyle(node).position === 'fixed'),
      colors: {
        value: getComputedStyle(value).color,
        label: getComputedStyle(label).color,
        body: getComputedStyle(card.querySelector('.openui-action-body')).backgroundColor,
        bg: getComputedStyle(document.body).backgroundColor,
      },
    }
  })()`)
}


async function chartSnapshot(page: PageContext, scope = '.row-agent:not(.row-partial) .fence-openui[data-openui-state="ok"]'): Promise<{
  viewBox: string
  scale: number
  svgWidth: number
  svgHeight: number
  barWidth: number
  barFill: string
  strongFill: string
  valuePx: number
  titlePx: number
  grid: number
  textCount: number
  rounded: boolean
  tipHidden: boolean
  strongLabel: string
}> {
  return await page.evaluate(`(() => {
    const fence = document.querySelector(${JSON.stringify(scope)})
    const svg = fence.querySelector('.openui-chart-svg')
    const rect = svg.getBoundingClientRect()
    const scale = svg.getScreenCTM().a
    const bars = Array.from(fence.querySelectorAll('.openui-bar'))
    const strong = fence.querySelector('.openui-bar.is-strong')
    return {
      viewBox: svg.getAttribute('viewBox'),
      scale: Math.round(scale * 100) / 100,
      svgWidth: Math.round(rect.width),
      svgHeight: Math.round(rect.height),
      barWidth: Math.round(bars[0].getBoundingClientRect().width * 10) / 10,
      barFill: getComputedStyle(bars[0]).fill,
      strongFill: strong ? getComputedStyle(strong).fill : '',
      valuePx: Math.round(parseFloat(getComputedStyle(fence.querySelector('.openui-chart-value')).fontSize) * scale * 10) / 10,
      titlePx: parseFloat(getComputedStyle(fence.querySelector('.openui-chart-title')).fontSize),
      grid: fence.querySelectorAll('.openui-chart-grid-line').length,
      textCount: fence.querySelectorAll('.openui-chart-svg text').length,
      rounded: (bars[0].getAttribute('d') || '').includes('Q'),
      tipHidden: fence.querySelector('.openui-chart-tip').hidden,
      strongLabel: strong ? strong.querySelector('title').textContent : '',
    }
  })()`)
}

function assertChartStyle(snapshot: Awaited<ReturnType<typeof chartSnapshot>>, viewport: number): void {
  assert.ok(Math.abs(snapshot.scale - 1) < 0.05, `chart svg must not scale its type, got ${snapshot.scale}`)
  assert.ok(snapshot.svgHeight >= 200 && snapshot.svgHeight <= 240, `chart height ${snapshot.svgHeight}`)
  assert.ok(snapshot.svgWidth <= viewport, `chart width ${snapshot.svgWidth} fits ${viewport}`)
  assert.ok(snapshot.barWidth > 4 && snapshot.barWidth <= 30, `bar width ${snapshot.barWidth} stays slim`)
  assert.notEqual(snapshot.barFill, "rgb(0, 0, 0)", "bars wear the theme token, never literal black")
  assert.notEqual(snapshot.strongFill, snapshot.barFill, "the peak bar uses the strong token")
  assert.ok(snapshot.valuePx >= 11 && snapshot.valuePx <= 13, `value labels render at --text-micro, got ${snapshot.valuePx}`)
  assert.ok(snapshot.titlePx >= 13 && snapshot.titlePx <= 16, `chart title renders on the type scale, got ${snapshot.titlePx}`)
  assert.ok(snapshot.grid >= 3, `chart draws soft grid lines, got ${snapshot.grid}`)
  assert.equal(snapshot.rounded, true, "bars carry rounded tops")
  assert.equal(snapshot.tipHidden, true)
  assert.match(snapshot.viewBox, /^0 0 \d+ (220|120)$/)
}

async function exerciseChartTip(page: PageContext, scope: string): Promise<void> {
  const active = await page.evaluate<{ hidden: boolean; label: string; value: string; left: boolean; activeClass: string }>(`(() => {
    const fence = document.querySelector(${JSON.stringify(scope)})
    const bars = fence.querySelectorAll('.openui-bar')
    bars[0].focus()
    const tip = fence.querySelector('.openui-chart-tip')
    return {
      hidden: tip.hidden,
      label: fence.querySelector('.openui-chart-tip-label').textContent,
      value: fence.querySelector('.openui-chart-tip-value').textContent,
      left: tip.getBoundingClientRect().left >= 0,
      activeClass: bars[0].getAttribute('class'),
    }
  })()`)
  assert.equal(active.hidden, false)
  assert.equal(active.label, "A")
  assert.equal(active.value, "24")
  assert.equal(active.left, true)
  assert.match(active.activeClass, /is-active/)
  const dismissed = await page.evaluate(`(() => {
    const fence = document.querySelector(${JSON.stringify(scope)})
    const bar = fence.querySelector('.openui-bar')
    bar.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    if (document.activeElement && typeof document.activeElement.blur === 'function') document.activeElement.blur()
    return fence.querySelector('.openui-chart-tip').hidden
  })()`)
  assert.equal(dismissed, true)
  const clicked = await page.evaluate<{ first: { hidden: boolean; label: string; value: string }; hidden: boolean }>(`(() => {
    const fence = document.querySelector(${JSON.stringify(scope)})
    const bars = fence.querySelectorAll('.openui-bar')
    bars[2].dispatchEvent(new MouseEvent('click', { bubbles: true }))
    const tip = fence.querySelector('.openui-chart-tip')
    const first = { hidden: tip.hidden, label: fence.querySelector('.openui-chart-tip-label').textContent, value: fence.querySelector('.openui-chart-tip-value').textContent }
    bars[2].dispatchEvent(new MouseEvent('click', { bubbles: true }))
    return { first, hidden: tip.hidden }
  })()`)
  assert.equal(clicked.first.hidden, false)
  assert.equal(clicked.first.label, "C")
  assert.equal(clicked.first.value, "48")
  assert.equal(clicked.hidden, true)
}

async function desktopStreaming(page: PageContext, llm: ChunkLlm): Promise<void> {
  const reply = llm.push({
    chunks: [`先看这个配置面板：\n\n\`\`\`openui\n${E2E_SOURCE}`, "\n\`\`\`\n\n这是流式补全后的说明。\n"],
    holdAfterFirst: true,
  })
  await sendComposer(page, "给我一个产能配置面板")
  await page.waitFor(`Boolean(document.querySelector('.row-partial .fence-openui[data-openui-state="ok"][data-openui-streaming="1"] .openui-metric-number'))`, 20_000)
  let partial: any
  try {
    partial = await page.evaluate(`(() => {
      const row = document.querySelector('.row-partial')
      const fence = row?.querySelector('.fence-openui') ?? null
      const note = row?.querySelector('.openui-stream') ?? null
      return {
        streamHidden: note ? note.hidden : null,
        streamText: note ? note.textContent : null,
        metric: row?.querySelector('.openui-metric-number')?.textContent ?? null,
        bars: row ? row.querySelectorAll('.openui-bar').length : 0,
        cards: row ? row.querySelectorAll('.openui-card').length : 0,
        buttons: row ? row.querySelectorAll('.openui-button').length : 0,
        count: row ? row.querySelectorAll('.fence-openui').length : 0,
        fenceState: fence ? fence.getAttribute('data-openui-state') : null,
        rowHtml: row ? row.innerHTML.slice(0, 600) : null,
      }
    })()`)
    assert.equal(partial.count, 1, JSON.stringify(partial))
    assert.equal(partial.streamHidden, false, JSON.stringify(partial))
    assert.match(partial.streamText ?? "", /生成中/)
    assert.equal(partial.metric, "51.8", JSON.stringify(partial))
    assert.equal(partial.bars, 3, JSON.stringify(partial))
    assert.equal(partial.cards, 1, JSON.stringify(partial))
    assert.equal(partial.buttons, 2, JSON.stringify(partial))
  } finally {
    reply.release()
  }
  await page.waitFor(`Boolean(document.querySelector('.row-agent:not(.row-partial) .fence-openui[data-openui-state="ok"][data-openui-streaming="0"]'))`, 20_000)
  await waitTurnIdle(page)
  const settled = await page.evaluate<{
    streamHidden: boolean
    streaming: string
    metric: string
    bars: number
    slider: string
    tableRows: number
    title: string
  }>(`(() => {
    const fence = document.querySelector('.row-agent:not(.row-partial) .fence-openui[data-openui-state="ok"]')
    return {
      streamHidden: fence.querySelector('.openui-stream').hidden,
      streaming: fence.getAttribute('data-openui-streaming'),
      metric: fence.querySelector('.openui-metric-number').textContent,
      bars: fence.querySelectorAll('.openui-bar').length,
      slider: fence.querySelector('.openui-slider').value,
      tableRows: fence.querySelectorAll('.openui-table tbody tr').length,
      title: fence.querySelector('.openui-text.is-title').textContent,
    }
  })()`)
  assert.equal(settled.streamHidden, true)
  assert.equal(settled.streaming, "0")
  assert.equal(settled.metric, "51.8")
  assert.equal(settled.bars, 3)
  assert.equal(settled.slider, "12")
  assert.equal(settled.tableRows, 2)
  assert.equal(settled.title, "产能配置面板")
  const chart = await chartSnapshot(page)
  assertChartStyle(chart, 1280)
  await exerciseChartTip(page, '.row-agent:not(.row-partial) .fence-openui[data-openui-state="ok"]')
  if (SHOTS !== "") await page.screenshot(shotFile("desktop-light.png"))
  assert.equal(await noOverflow(page), true)
}

async function desktopInteractions(page: PageContext, llm: ChunkLlm): Promise<void> {
  const sliders = await page.evaluate<{ metric: string; barTitle: string; sliderValue: string }>(`(() => {
    const fence = document.querySelector('.row-agent:not(.row-partial) .fence-openui[data-openui-state="ok"]')
    const slider = fence.querySelector('.openui-slider')
    slider.value = '24'
    slider.dispatchEvent(new Event('input', { bubbles: true }))
    fence.querySelector('.openui-toggle').click()
    const select = fence.querySelector('.openui-select')
    select.value = '吞吐优先'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    const input = fence.querySelector('.openui-input')
    input.value = '桌面测试'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return {
      metric: fence.querySelector('.openui-metric-number').textContent,
      barTitle: fence.querySelector('.openui-bar title').textContent,
      sliderValue: fence.querySelector('.openui-slider-value').textContent,
    }
  })()`)
  assert.equal(sliders.metric, "68.6")
  assert.equal(sliders.barTitle, "A: 48")
  assert.equal(sliders.sliderValue, "24")
  const toggled = await page.evaluate<string>(
    `document.querySelector('.row-agent:not(.row-partial) .fence-openui[data-openui-state="ok"] .openui-toggle').getAttribute('aria-checked')`,
  )
  assert.equal(toggled, "true")
  llm.push({ chunks: ["已收到桌面配置，稍后处理。"] })
  await page.evaluate(`(() => {
    const fence = document.querySelector('.row-agent:not(.row-partial) .fence-openui[data-openui-state="ok"]')
    fence.querySelector('.openui-button').click()
    return true
  })()`)
  await page.waitFor(`document.querySelector('.row-agent:not(.row-partial) .fence-openui .openui-status').textContent === '已发送给 main'`, 10_000)
  await page.waitFor(`Array.from(document.querySelectorAll('.row-user .user-text')).some((node) => node.textContent.includes('桌面测试'))`, 15_000)
  await page.waitFor(`Array.from(document.querySelectorAll('.row-agent:not(.row-partial) .row-body')).some((node) => node.textContent.includes('已收到桌面配置'))`, 15_000)
  await waitTurnIdle(page)
  const userText = await page.evaluate<string>(`(() => {
    const rows = Array.from(document.querySelectorAll('.row-user .user-text'))
    return rows.find((node) => node.textContent.includes('桌面测试')).textContent
  })()`)
  assert.match(userText, /应用配置/)
  assert.match(userText, /OpenUI action/)
  assert.match(userText, /"workers":24/)
  assert.match(userText, /"cache":true/)
  assert.match(userText, /"mode":"吞吐优先"/)
  assert.match(userText, /"note":"桌面测试"/)
  const bodyText = fixture.llm.bodies
    .map((body) => body.messages.filter((message) => message.role === "user").at(-1)?.content)
    .find((content) => typeof content === "string" && content.includes("桌面测试"))
  assert.equal(typeof bodyText, "string")
  assert.match(bodyText as string, /OpenUI action/)
  await assertDesktopActionCard(page)
  assert.equal(
    await page.evaluate<boolean>(`document.querySelector('.row-agent:not(.row-partial) .fence-openui .openui-button').disabled === false`),
    true,
  )
}

async function assertDesktopActionCard(page: PageContext): Promise<void> {
  const card = await actionCardSnapshot(page, "桌面测试")
  assert.ok(card)
  assert.equal(card.tag, "DETAILS")
  assert.equal(card.open, true)
  assert.equal(card.title, "应用配置")
  assert.match(card.peek, /并发数 24 · 缓存 开启 · 模式 吞吐优先/)
  assert.deepEqual(card.labels, ["并发数", "缓存", "模式", "备注"])
  assert.deepEqual(card.values, ["24", "开启", "吞吐优先", "桌面测试"])
  assert.deepEqual(card.kinds, ["number", "boolean", "string", "string"])
  assert.equal(card.rawOpen, false)
  assert.equal(card.rawVisible, false)
  assert.match(card.rawText, /OpenUI action/)
  assert.equal(card.scripts, 0)
  assert.equal(card.fixed, false)
  assert.ok(contrastRatio(card.colors.value, card.colors.body) >= 4.5)
  assert.ok(contrastRatio(card.colors.label, card.colors.body) >= 4.5)
  await page.evaluate(`(() => {
    const card = Array.from(document.querySelectorAll('.row-user .openui-action-message')).find((node) => node.textContent.includes('桌面测试'))
    card.querySelector('.openui-action-summary').click()
    return true
  })()`)
  const collapsed = await actionCardSnapshot(page, "桌面测试")
  assert.ok(collapsed)
  assert.equal(collapsed.open, false)
  assert.equal(collapsed.rawOpen, false)
  await page.evaluate(`(() => {
    const card = Array.from(document.querySelectorAll('.row-user .openui-action-message')).find((node) => node.textContent.includes('桌面测试'))
    card.querySelector('.openui-action-summary').click()
    return true
  })()`)
  const expanded = await actionCardSnapshot(page, "桌面测试")
  assert.ok(expanded)
  assert.equal(expanded.open, true)
}

async function desktopFallbackAndReload(page: PageContext, llm: ChunkLlm): Promise<void> {
  llm.push({
    chunks: ['这个界面写坏了：\n\n```openui\nroot = Stack([TextContent("坏"\n```\n'],
  })
  await sendComposer(page, "给我一个坏掉的界面")
  await page.waitFor(`Boolean(document.querySelector('.row-agent:not(.row-partial) .fence-openui[data-openui-state="invalid"]'))`, 15_000)
  await waitTurnIdle(page)
  const fallback = await page.evaluate<{
    note: string
    lang: string
    code: string
    hasBody: boolean
    legacy: boolean
  }>(`(() => {
    const fence = document.querySelector('.fence-openui[data-openui-state="invalid"]')
    return {
      note: fence.querySelector('.fence-note').textContent,
      lang: fence.querySelector('.fence-lang').textContent,
      code: fence.querySelector('pre code').textContent,
      hasBody: Boolean(fence.querySelector('.openui-body')),
      legacy: Boolean(fence.closest('.row-agent')),
    }
  })()`)
  assert.match(fallback.note, /语法|按原文/)
  assert.equal(fallback.lang, "openui")
  assert.match(fallback.code, /TextContent/)
  assert.equal(fallback.hasBody, false)
  assert.equal(fallback.legacy, true)
  await page.devtools.send("Page.reload", {}, page.sessionId)
  await page.waitFor(`Boolean(document.querySelector('.fence-openui[data-openui-state="ok"]') && document.querySelector('.fence-openui[data-openui-state="invalid"]'))`, 20_000)
  await page.waitFor(`!document.getElementById('timeline').classList.contains('is-booting')`, 15_000)
  const persisted = await page.evaluate<{ valid: number; invalid: number; metric: string; slider: string; bars: number }>(`(() => {
    const valid = document.querySelector('.fence-openui[data-openui-state="ok"]')
    return {
      valid: document.querySelectorAll('.fence-openui[data-openui-state="ok"]').length,
      invalid: document.querySelectorAll('.fence-openui[data-openui-state="invalid"]').length,
      metric: valid.querySelector('.openui-metric-number').textContent,
      slider: valid.querySelector('.openui-slider').value,
      bars: valid.querySelectorAll('.openui-bar').length,
    }
  })()`)
  assert.equal(persisted.valid, 1)
  assert.equal(persisted.invalid, 1)
  assert.equal(persisted.metric, "51.8")
  assert.equal(persisted.slider, "12")
  assert.equal(persisted.bars, 3)
  const persistedCard = await actionCardSnapshot(page, "桌面测试")
  assert.ok(persistedCard)
  assert.equal(persistedCard.title, "应用配置")
  assert.deepEqual(persistedCard.values, ["24", "开启", "吞吐优先", "桌面测试"])
  assert.equal(persistedCard.rawOpen, false)
  const lightBg = await page.evaluate<string>(`getComputedStyle(document.querySelector('.openui-card')).backgroundColor`)
  await page.setColorScheme("dark")
  assert.equal(await page.evaluate<boolean>(`matchMedia('(prefers-color-scheme: dark)').matches`), true)
  const darkBg = await page.evaluate<string>(`getComputedStyle(document.querySelector('.openui-card')).backgroundColor`)
  assert.notEqual(darkBg, lightBg)
  const darkCard = await actionCardSnapshot(page, "桌面测试")
  assert.ok(darkCard)
  assert.ok(contrastRatio(darkCard.colors.value, darkCard.colors.body) >= 4.5)
  assert.ok(contrastRatio(darkCard.colors.label, darkCard.colors.body) >= 4.5)
  const darkChart = await chartSnapshot(page)
  assertChartStyle(darkChart, 1280)
  await exerciseChartTip(page, '.row-agent:not(.row-partial) .fence-openui[data-openui-state="ok"]')
  if (SHOTS !== "") await page.screenshot(shotFile("desktop-dark.png"))
  assert.equal(await noOverflow(page), true)
}

async function mobileDarkScenario(devtools: Devtools, url: string): Promise<void> {
  const from = devtools.events.length
  const page = await openPage(devtools, url, MOBILE, "dark")
  try {
    await page.waitFor(`Boolean(document.querySelector('.fence-openui[data-openui-state="ok"][data-openui-streaming="0"]'))`, 20_000)
    assert.equal(await page.evaluate<boolean>(`matchMedia('(prefers-color-scheme: dark)').matches`), true)
    if (SHOTS !== "") await page.screenshot(shotFile("mobile-dark.png"))
    const mobileChart = await chartSnapshot(page, '.fence-openui[data-openui-state="ok"]')
    assertChartStyle(mobileChart, 390)
    await exerciseChartTip(page, '.fence-openui[data-openui-state="ok"]')
    const moved = await page.evaluate<{ metric: string; barTitle: string }>(`(() => {
      const fence = document.querySelector('.fence-openui[data-openui-state="ok"]')
      const slider = fence.querySelector('.openui-slider')
      slider.value = '30'
      slider.dispatchEvent(new Event('input', { bubbles: true }))
      fence.querySelector('.openui-toggle').click()
      const input = fence.querySelector('.openui-input')
      input.value = '移动端测试'
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return {
        metric: fence.querySelector('.openui-metric-number').textContent,
        barTitle: fence.querySelector('.openui-bar title').textContent,
      }
    })()`)
    assert.equal(moved.metric, "77")
    assert.equal(moved.barTitle, "A: 60")
    assert.equal(await noOverflow(page), true)
    fixture.llm.push({ chunks: ["已收到移动端配置。"] })
    await page.evaluate(`(() => {
      const fence = document.querySelector('.fence-openui[data-openui-state="ok"]')
      fence.querySelector('.openui-button').click()
      return true
    })()`)
    await page.waitFor(`document.querySelector('.fence-openui[data-openui-state="ok"] .openui-status').textContent === '已发送给 main'`, 10_000)
    await page.waitFor(`Array.from(document.querySelectorAll('.row-user .user-text')).some((node) => node.textContent.includes('移动端测试'))`, 15_000)
    await page.waitFor(`Array.from(document.querySelectorAll('.row-agent:not(.row-partial) .row-body')).some((node) => node.textContent.includes('已收到移动端配置'))`, 15_000)
    await waitTurnIdle(page)
    const userText = await page.evaluate<string>(`(() => { const rows = Array.from(document.querySelectorAll('.row-user .user-text')); return rows.find((node) => node.textContent.includes('移动端测试')).textContent })()`)
    assert.match(userText, /"workers":30/)
    assert.match(userText, /"note":"移动端测试"/)
    const bodyText = fixture.llm.bodies.map((body) => body.messages.filter((message) => message.role === "user").at(-1)?.content).find((content) => typeof content === "string" && content.includes("移动端测试"))
    assert.equal(typeof bodyText, "string")
    assert.match(bodyText as string, /OpenUI action/)
    const mobileCard = await actionCardSnapshot(page, "移动端测试")
    assert.ok(mobileCard)
    assert.equal(mobileCard.tag, "DETAILS")
    assert.equal(mobileCard.open, true)
    assert.equal(mobileCard.title, "应用配置")
    assert.deepEqual(mobileCard.labels, ["并发数", "缓存", "模式", "备注"])
    assert.deepEqual(mobileCard.values, ["30", "开启", "均衡", "移动端测试"])
    assert.deepEqual(mobileCard.kinds, ["number", "boolean", "string", "string"])
    assert.equal(mobileCard.rawOpen, false)
    assert.equal(mobileCard.rawVisible, false)
    assert.equal(mobileCard.scripts, 0)
    assert.equal(mobileCard.fixed, false)
    assert.ok(contrastRatio(mobileCard.colors.value, mobileCard.colors.body) >= 4.5)
    assert.ok(contrastRatio(mobileCard.colors.label, mobileCard.colors.body) >= 4.5)
    await page.evaluate(`(() => {
      const card = Array.from(document.querySelectorAll('.row-user .openui-action-message')).find((node) => node.textContent.includes('移动端测试'))
      card.querySelector('.openui-action-summary').click()
      return true
    })()`)
    const collapsedMobile = await actionCardSnapshot(page, "移动端测试")
    assert.ok(collapsedMobile)
    assert.equal(collapsedMobile.open, false)
    if (SHOTS !== "") await page.screenshot(shotFile("mobile-dark-collapsed.png"))
    await page.evaluate(`(() => {
      const card = Array.from(document.querySelectorAll('.row-user .openui-action-message')).find((node) => node.textContent.includes('移动端测试'))
      card.querySelector('.openui-action-summary').click()
      return true
    })()`)
    if (SHOTS !== "") await page.screenshot(shotFile("mobile-dark-after.png"))
    assert.equal(await noOverflow(page), true)
    assert.deepEqual(consoleErrors(fixture.devtools.events, from), [])
  } finally {
    await page.close()
  }
}


async function mobileLightScenario(devtools: Devtools, url: string): Promise<void> {
  const from = devtools.events.length
  const page = await openPage(devtools, url, MOBILE, "light")
  try {
    await page.waitFor(`Boolean(document.querySelector('.fence-openui[data-openui-state="ok"][data-openui-streaming="0"]'))`, 20_000)
    assert.equal(await page.evaluate<boolean>(`matchMedia('(prefers-color-scheme: dark)').matches`), false)
    const chart = await chartSnapshot(page, '.fence-openui[data-openui-state="ok"]')
    assertChartStyle(chart, 390)
    await exerciseChartTip(page, '.fence-openui[data-openui-state="ok"]')
    if (SHOTS !== "") await page.screenshot(shotFile("mobile-light.png"))
    assert.equal(await noOverflow(page), true)
    assert.deepEqual(consoleErrors(devtools.events, from), [])
  } finally {
    await page.close()
  }
}

test("openui fences stream, render, interact, fallback, persist and adapt to mobile dark", async () => {
  const from = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, DESKTOP, "light")
  const desktopErrorsBefore = fixture.devtools.events.length
  try {
    await desktopStreaming(page, fixture.llm)
    await desktopInteractions(page, fixture.llm)
    await desktopFallbackAndReload(page, fixture.llm)
    assert.equal(await page.evaluate<boolean>(`matchMedia('(prefers-reduced-motion: no-preference)').matches`), true)
    assert.equal(await page.evaluate<boolean>(`Array.from(document.querySelectorAll('.fence-openui')).every((node) => getComputedStyle(node).position !== 'fixed')`), true)
    assert.deepEqual(consoleErrors(fixture.devtools.events, from), [])
    assert.ok(fixture.devtools.events.length >= desktopErrorsBefore)
  } finally {
    await page.close()
  }
  await mobileDarkScenario(fixture.devtools, fixture.url)
  await mobileLightScenario(fixture.devtools, fixture.url)
  assert.deepEqual(fixture.llm.drained, [])
  await sleep(50)
})
