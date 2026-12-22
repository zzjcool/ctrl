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
const SHOTS = process.env.IUI_SHOTS_DIR ?? ""

const HEAD = [
  "## 产能配置面板",
  "",
  "{@body const [workers, setWorkers] = useState(12)}",
  "{@body const [cache, setCache] = useState(false)}",
  '{@body const [mode, setMode] = useState("均衡")}',
  '{@body const [note, setNote] = useState("")}',
  '{@body const [range, setRange] = useState("近 1 小时")}',
  "{@body const limit = workers * 1.4}",
  '{@body const rangeHours = range === "近 6 小时" ? 6 : range === "近 24 小时" ? 24 : 1}',
  '<metric label="预计吞吐" value={limit + 35} unit="单/秒" note={cache ? "缓存已开启" : "缓存关闭"}/>',
  '<metric label="窗口采样" value={rangeHours * 100} unit="点" note={range}/>',
  '<barchart title="节点负载" labels={["A", "B", "C"]} values={[workers * 2, workers * 3, workers * 4]}/>',
].join("\n")

const MIDDLE = [
  '<table columns={["节点", "负载"]} rows={[["A", workers * 2 * rangeHours], ["B", workers * 3]]}/>',
  '<card padding={4} gap={3}>',
  '  <text size="small">调参</text>',
  '  <slider label="并发" min={1} max={64} step={1} value={workers} onChange={setWorkers}/>',
  '  <row gap={3}>',
  '    <toggle label="缓存" checked={cache} onChange={setCache}/>',
  '    <select label="模式" options={["均衡", "延迟优先", "吞吐优先"]} value={mode} onChange={setMode}/>',
  '    <select label="时间范围" options={["近 1 小时", "近 6 小时", "近 24 小时"]} value={range} onChange={setRange}/>',
  '    <input label="备注" placeholder="给 main 留言" value={note} onChange={setNote}/>',
  "  </row>",
  "</card>",
].join("\n")

const TAIL = [
  '<row gap={2}>',
  '  <button variant="primary" onClick={() => GenUI.issueNewTurn("应用配置：" + JSON.stringify({ workers, cache, mode, note }))}>应用</button>',
  '  <button onClick={() => { setWorkers(12); setCache(false); setMode("均衡"); setNote("") }}>重置</button>',
  "</row>",
].join("\n")

const EXPANDED = [
  "## 全组件验证",
  "{@body const [done, setDone] = useState(40)}",
  '{@body const [tab, setTab] = useState("概览")}',
  '{@body const [span, setSpan] = useState("日")}',
  "{@body const [grade, setGrade] = useState(1)}",
  '{@body const [day, setDay] = useState("2026-12-22")}',
  '<row gap={3}>',
  '  <stat label="完成度" value={done} unit="%"/>',
  '  <badge tone={done >= 80 ? "success" : "warning"}>{done >= 80 ? "可发布" : "进行中"}</badge>',
  "</row>",
  '<progress label="发布进度" value={done} max={100} tone={done >= 80 ? "success" : "accent"}/>',
  '<linechart title="吞吐趋势" labels={["09", "10", "11", "12"]} values={[20, 30 + done / 2, 40, 52]} unit="单/秒"/>',
  '<areachart title="请求面积" labels={["A", "B", "C"]} values={[4, 8, 6]} unit="k"/>',
  '<scatterchart title="延迟散点" labels={["A", "B", "C"]} values={[12, 26, 18]} unit="ms"/>',
  '<piechart title="流量占比" labels={["API", "页面", "静态"]} values={[60, 25, 15]} unit="%"/>',
  '<linechart title="双序列" labels={["1", "2", "3"]} series={[{ name: "读", values: [4, 6, 8] }, { name: "写", values: [2, 3, 4] }]} unit="k"/>',
  '<tabs label="视图" tabs={[{ label: "概览", value: "概览" }, { label: "明细", value: "明细" }]} value={tab} onChange={setTab}/>',
  '<segmented options={["日", "周"]} value={span} onChange={setSpan}/>',
  '<text>视图={tab} 周期={span} 档位={grade} 日期={day} 完成={done}</text>',
  '<alert tone="warning" title="注意"><text>容量 {done}%</text></alert>',
  '<accordion title="详情"><text>折叠内容 {done}%</text></accordion>',
  '<keyvalue columns={2} items={[{ label: "并发", value: done, note: "峰值" }, { label: "缓存", value: true }]}/>',
  '<list items={["A", { label: "B", value: done, note: "备注" }]}/>',
  '<divider label="分隔"/>',
  '<link href="https://example.com/docs" label="文档"/>',
  '<codeblock language="text" text="hello"/>',
  '<asyncimage query="机房"/>',
  '<spinner label="加载中"/>',
  '<skeleton lines={3}/>',
  '<radiogroup label="档位" options={[{ label: "低", value: 1 }, { label: "高", value: 2 }]} value={grade} onChange={setGrade}/>',
  '<date label="日期" value={day} onChange={setDay}/>',
  '<button onClick={() => setDone(done + 40)}>推进</button>',
].join("\n")

interface LlmBody {
  stream?: boolean
  messages: Array<{ role: string; content: unknown }>
}

interface ReplyPlan {
  chunks: string[]
  holdAfterFirst?: boolean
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
  push: (plan: ReplyPlan) => { release: () => void }
  close: () => Promise<void>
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
  response.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`)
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
        drained.push({ stream: body?.stream, messages: body?.messages ?? [] })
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

async function startFixture(): Promise<Fixture> {
  const llm = await startChunkLlm()
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-iui-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-iui-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-iui-chrome-"))
  const running = await startServer({
    root,
    agent: "iui-e2e",
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
    env: { ...process.env, PI_DURABLE_API_KEY: "test-key", PI_DURABLE_BASE_URL: llm.url, PI_DURABLE_MODEL: "fake-model" },
  })
  seedFakePiAuth(running.ctx.root, llm.url)
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  const devtools = await connect(await waitForSocket(port))
  return { llm, running, devtools, chrome, url: `http://127.0.0.1:${running.port}/`, root, workspace, profile }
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

async function chartSnapshot(page: PageContext, scope = '.row-agent:not(.row-partial) .fence-iui[data-iui-state="ok"]'): Promise<{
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
    const svg = fence.querySelector('.iui-chart-svg')
    const rect = svg.getBoundingClientRect()
    const scale = svg.getScreenCTM().a
    const bars = Array.from(fence.querySelectorAll('.iui-bar'))
    const strong = fence.querySelector('.iui-bar.is-strong')
    return {
      viewBox: svg.getAttribute('viewBox'),
      scale: Math.round(scale * 100) / 100,
      svgWidth: Math.round(rect.width),
      svgHeight: Math.round(rect.height),
      barWidth: Math.round(bars[0].getBoundingClientRect().width * 10) / 10,
      barFill: getComputedStyle(bars[0]).fill,
      strongFill: strong ? getComputedStyle(strong).fill : '',
      valuePx: Math.round(parseFloat(getComputedStyle(fence.querySelector('.iui-chart-value')).fontSize) * scale * 10) / 10,
      titlePx: parseFloat(getComputedStyle(fence.querySelector('.iui-chart-title')).fontSize),
      grid: fence.querySelectorAll('.iui-chart-grid-line').length,
      textCount: fence.querySelectorAll('.iui-chart-svg text').length,
      rounded: (bars[0].getAttribute('d') || '').includes('Q'),
      tipHidden: fence.querySelector('.iui-chart-tip').hidden,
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
    const bars = fence.querySelectorAll('.iui-bar')
    bars[0].focus()
    const tip = fence.querySelector('.iui-chart-tip')
    return {
      hidden: tip.hidden,
      label: fence.querySelector('.iui-chart-tip-label').textContent,
      value: fence.querySelector('.iui-chart-tip-value').textContent,
      left: tip.getBoundingClientRect().left >= 0,
      activeClass: bars[0].getAttribute('class'),
    }
  })()`)
  assert.equal(active.hidden, false)
  assert.equal(active.label, "A")
  assert.equal(active.value, "24")
  assert.equal(active.left, true)
  assert.match(active.activeClass, /is-active/)
  const clicked = await page.evaluate<{ first: { hidden: boolean; label: string; value: string }; hidden: boolean }>(`(() => {
    const fence = document.querySelector(${JSON.stringify(scope)})
    const bars = fence.querySelectorAll('.iui-bar')
    bars[2].dispatchEvent(new MouseEvent('click', { bubbles: true }))
    const tip = fence.querySelector('.iui-chart-tip')
    const first = { hidden: tip.hidden, label: fence.querySelector('.iui-chart-tip-label').textContent, value: fence.querySelector('.iui-chart-tip-value').textContent }
    bars[2].dispatchEvent(new MouseEvent('click', { bubbles: true }))
    return { first, hidden: tip.hidden }
  })()`)
  assert.equal(clicked.first.hidden, false)
  assert.equal(clicked.first.label, "C")
  assert.equal(clicked.first.value, "48")
  assert.equal(clicked.hidden, true)
}

async function partialSnapshot(page: PageContext): Promise<{
  streamHidden: boolean | null
  streamText: string | null
  metric: string | null
  bars: number
  table: number
  buttons: number
  cards: number
  count: number
  fenceState: string | null
}> {
  return await page.evaluate(`(() => {
    const row = document.querySelector('.row-partial')
    const fence = row?.querySelector('.fence-iui') ?? null
    const note = row?.querySelector('.iui-stream') ?? null
    return {
      streamHidden: note ? note.hidden : null,
      streamText: note ? note.textContent : null,
      metric: row?.querySelector('.iui-metric-number')?.textContent ?? null,
      bars: row ? row.querySelectorAll('.iui-bar').length : 0,
      table: row ? row.querySelectorAll('.iui-table').length : 0,
      buttons: row ? row.querySelectorAll('.iui-button').length : 0,
      cards: row ? row.querySelectorAll('.iui-card').length : 0,
      count: row ? row.querySelectorAll('.fence-iui').length : 0,
      fenceState: fence ? fence.getAttribute('data-iui-state') : null,
    }
  })()`)
}

function assertPartial(partial: Awaited<ReturnType<typeof partialSnapshot>>): void {
  assert.equal(partial.count, 1, JSON.stringify(partial))
  assert.equal(partial.streamHidden, false, JSON.stringify(partial))
  assert.match(partial.streamText ?? "", /生成中/)
  assert.equal(partial.metric, "51.8", JSON.stringify(partial))
  assert.equal(partial.bars, 3, JSON.stringify(partial))
  assert.equal(partial.table, 0, JSON.stringify(partial))
  assert.equal(partial.buttons, 0, JSON.stringify(partial))
  assert.equal(partial.cards, 0, JSON.stringify(partial))
}

async function settledSnapshot(page: PageContext): Promise<{
  streamHidden: boolean
  streaming: string
  metric: string
  bars: number
  slider: string
  tableRows: number
  title: string
  cards: number
  buttons: number
  toggles: number
}> {
  return await page.evaluate(`(() => {
    const fence = document.querySelector('.row-agent:not(.row-partial) .fence-iui[data-iui-state="ok"]')
    return {
      streamHidden: fence.querySelector('.iui-stream').hidden,
      streaming: fence.getAttribute('data-iui-streaming'),
      metric: fence.querySelector('.iui-metric-number').textContent,
      bars: fence.querySelectorAll('.iui-bar').length,
      slider: fence.querySelector('.iui-slider').value,
      tableRows: fence.querySelectorAll('.iui-table tbody tr').length,
      title: fence.querySelector('.iui-title').textContent,
      cards: fence.querySelectorAll('.iui-card').length,
      buttons: fence.querySelectorAll('.iui-button').length,
      toggles: fence.querySelectorAll('.iui-toggle').length,
    }
  })()`)
}

function assertSettled(settled: Awaited<ReturnType<typeof settledSnapshot>>): void {
  assert.equal(settled.streamHidden, true)
  assert.equal(settled.streaming, "0")
  assert.equal(settled.metric, "51.8")
  assert.equal(settled.bars, 3)
  assert.equal(settled.slider, "12")
  assert.equal(settled.tableRows, 2)
  assert.equal(settled.title, "产能配置面板")
  assert.equal(settled.cards, 1)
  assert.equal(settled.buttons, 2)
  assert.equal(settled.toggles, 1)
}

async function desktopStreaming(page: PageContext, llm: ChunkLlm): Promise<void> {
  const reply = llm.push({
    chunks: [
      `先看这个配置面板：\n\n\`\`\`intelligent-ui\n${HEAD}\n`,
      `${MIDDLE}\n`,
      `${TAIL}\n`,
      "\n```\n\n这是流式补全后的说明。\n",
    ],
    holdAfterFirst: true,
  })
  await sendComposer(page, "给我一个产能配置面板")
  await page.waitFor(`Boolean(document.querySelector('.row-partial .fence-iui[data-iui-state="ok"][data-iui-streaming="1"] .iui-metric-number'))`, 20_000)
  await page.waitFor(`document.querySelectorAll('.row-partial .fence-iui .iui-bar').length === 3`, 10_000)
  try {
    assertPartial(await partialSnapshot(page))
  } finally {
    reply.release()
  }
  await page.waitFor(`Boolean(document.querySelector('.row-agent:not(.row-partial) .fence-iui[data-iui-state="ok"][data-iui-streaming="0"]'))`, 20_000)
  await page.waitFor(`document.querySelector('.row-agent:not(.row-partial) .fence-iui .iui-button') !== null`, 10_000)
  await waitTurnIdle(page)
  assertSettled(await settledSnapshot(page))
  const chart = await chartSnapshot(page)
  assertChartStyle(chart, 1280)
  await exerciseChartTip(page, '.row-agent:not(.row-partial) .fence-iui[data-iui-state="ok"]')
  if (SHOTS !== "") await page.screenshot(shotFile("desktop-light.png"))
  assert.equal(await noOverflow(page), true)
}

async function pressKey(page: PageContext, keyName: string, code: string, keyCode: number): Promise<void> {
  await page.devtools.send("Input.dispatchKeyEvent", { type: "keyDown", key: keyName, code, windowsVirtualKeyCode: keyCode }, page.sessionId)
  await page.devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key: keyName, code, windowsVirtualKeyCode: keyCode }, page.sessionId)
}

async function exerciseLocalControls(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    const slider = document.querySelector('.row-agent:not(.row-partial) .fence-iui[data-iui-state="ok"] .iui-slider')
    slider.focus()
    return true
  })()`)
  for (let index = 0; index < 12; index += 1) await pressKey(page, "ArrowRight", "ArrowRight", 39)
  const state = await page.evaluate<{
    metric: string
    barTitle: string
    sliderValue: string
    inputSelection: number
    inputFocused: boolean
    sameInput: boolean
    sameSlider: boolean
    sameMetric: boolean
    tableCell: string
    checked: string | null
    note: string
  }>(`(() => {
    const fence = document.querySelector('.row-agent:not(.row-partial) .fence-iui[data-iui-state="ok"]')
    const metricNode = fence.querySelector('.iui-metric')
    const slider = fence.querySelector('.iui-slider')
    const inputNode = fence.querySelector('.iui-input')
    fence.querySelector('.iui-toggle').click()
    const select = fence.querySelector('.iui-select')
    select.value = '吞吐优先'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    inputNode.focus()
    inputNode.value = '桌面测试'
    inputNode.setSelectionRange(2, 2)
    inputNode.dispatchEvent(new Event('input', { bubbles: true }))
    return {
      metric: fence.querySelector('.iui-metric-number').textContent,
      barTitle: fence.querySelector('.iui-bar title').textContent,
      sliderValue: fence.querySelector('.iui-slider-value').textContent,
      inputSelection: inputNode.selectionStart,
      inputFocused: document.activeElement === inputNode,
      sameInput: fence.querySelector('.iui-input') === inputNode,
      sameSlider: fence.querySelector('.iui-slider') === slider,
      sameMetric: fence.querySelector('.iui-metric') === metricNode,
      tableCell: fence.querySelector('.iui-table tbody tr td:nth-child(2)').textContent,
      checked: fence.querySelector('.iui-toggle').getAttribute('aria-checked'),
      note: fence.querySelector('.iui-metric-note').textContent,
    }
  })()`)
  assert.equal(state.metric, "68.6")
  assert.equal(state.barTitle, "A: 48")
  assert.equal(state.sliderValue, "24")
  assert.equal(state.inputSelection, 2)
  assert.equal(state.inputFocused, true)
  assert.equal(state.sameInput, true)
  assert.equal(state.sameSlider, true)
  assert.equal(state.sameMetric, true)
  assert.equal(state.tableCell, "48")
  assert.equal(state.checked, "true")
  assert.equal(state.note, "缓存已开启")
}

async function exerciseRangeSelect(page: PageContext): Promise<void> {
  const rect = await page.evaluate<{ x: number; y: number; scrollTop: number }>(`(() => {
    const fence = document.querySelector('.row-agent:not(.row-partial) .fence-iui[data-iui-state="ok"]')
    const select = Array.from(fence.querySelectorAll('.iui-select')).find((node) => node.getAttribute('aria-label') === '时间范围')
    const timeline = document.getElementById('timeline')
    if (timeline) timeline.style.scrollBehavior = 'auto'
    select.scrollIntoView({ block: 'center', behavior: 'instant' })
    const box = select.getBoundingClientRect()
    window.__iuiRange = { select, metric: fence.querySelectorAll('.iui-metric')[1], scrollTop: timeline ? timeline.scrollTop : 0 }
    return { x: box.left + box.width / 2, y: box.top + box.height / 2, scrollTop: window.__iuiRange.scrollTop }
  })()`)
  await page.devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", clickCount: 1 }, page.sessionId)
  await page.devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button: "left", clickCount: 1 }, page.sessionId)
  await sleep(300)
  await pressKey(page, "ArrowDown", "ArrowDown", 40)
  await sleep(80)
  await pressKey(page, "Enter", "Enter", 13)
  await sleep(350)
  const ranged = await page.evaluate<{
    value: string
    metric: string
    note: string
    tableCell: string
    sameSelect: boolean
    sameMetric: boolean
    inputValue: string
    inputSelection: number
    scrollTop: number
  }>(`(() => {
    const fence = document.querySelector('.row-agent:not(.row-partial) .fence-iui[data-iui-state="ok"]')
    const select = Array.from(fence.querySelectorAll('.iui-select')).find((node) => node.getAttribute('aria-label') === '时间范围')
    const input = fence.querySelector('.iui-input')
    const timeline = document.getElementById('timeline')
    return {
      value: select.value,
      metric: fence.querySelectorAll('.iui-metric-number')[1].textContent,
      note: fence.querySelectorAll('.iui-metric-note')[1].textContent,
      tableCell: fence.querySelector('.iui-table tbody tr td:nth-child(2)').textContent,
      sameSelect: select === window.__iuiRange.select,
      sameMetric: fence.querySelectorAll('.iui-metric')[1] === window.__iuiRange.metric,
      inputValue: input.value,
      inputSelection: input.selectionStart,
      scrollTop: timeline ? timeline.scrollTop : 0,
    }
  })()`)
  assert.equal(ranged.value, "近 6 小时")
  assert.equal(ranged.metric, "600")
  assert.equal(ranged.note, "近 6 小时")
  assert.equal(ranged.tableCell, "288")
  assert.equal(ranged.sameSelect, true)
  assert.equal(ranged.sameMetric, true)
  assert.equal(ranged.inputValue, "桌面测试")
  assert.equal(ranged.inputSelection, 2)
  assert.ok(Math.abs(ranged.scrollTop - rect.scrollTop) <= 4, `scroll jumped ${rect.scrollTop} -> ${ranged.scrollTop}`)
}

test("intelligent-ui fences stream incrementally, interact locally and return a normal turn", async () => {
  const from = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, DESKTOP, "light")
  try {
    await desktopStreaming(page, fixture.llm)
    await exerciseLocalControls(page)
    await exerciseRangeSelect(page)
    fixture.llm.push({ chunks: ["已收到桌面配置，稍后处理。"] })
    await page.evaluate(`(() => {
      document.querySelector('.row-agent:not(.row-partial) .fence-iui[data-iui-state="ok"] .iui-button').click()
      return true
    })()`)
    await page.waitFor(`document.querySelector('.row-agent:not(.row-partial) .fence-iui .iui-status').textContent === '已发送给 main'`, 10_000)
    await page.waitFor(`Array.from(document.querySelectorAll('.row-user .user-text')).some((node) => node.textContent.includes('桌面测试'))`, 15_000)
    await page.waitFor(`Array.from(document.querySelectorAll('.row-agent:not(.row-partial) .row-body')).some((node) => node.textContent.includes('已收到桌面配置'))`, 15_000)
    await waitTurnIdle(page)
    const userText = await page.evaluate<string>(`(() => {
      const rows = Array.from(document.querySelectorAll('.row-user .user-text'))
      return rows.find((node) => node.textContent.includes('桌面测试')).textContent
    })()`)
    assert.match(userText, /应用配置/)
    assert.match(userText, /"workers":24/)
    assert.match(userText, /"cache":true/)
    assert.match(userText, /"mode":"吞吐优先"/)
    assert.match(userText, /"note":"桌面测试"/)
    assert.equal(await page.evaluate<boolean>(`(() => {
      const card = document.querySelector('.row-user .iui-action-message')
      return Boolean(card) && card.tagName === 'DETAILS' && !card.open && !card.querySelector('.iui-action-raw').open && card.querySelectorAll('.iui-action-field').length === 4
    })()`), true)
    const bodyText = fixture.llm.bodies
      .map((body) => body.messages.filter((message) => message.role === "user").at(-1)?.content)
      .find((content) => typeof content === "string" && content.includes("桌面测试"))
    assert.equal(typeof bodyText, "string")
    assert.match(bodyText as string, /应用配置/)
    assert.match(bodyText as string, /"workers":24/)
    assert.equal(await page.evaluate<boolean>(`document.querySelector('.row-agent:not(.row-partial) .fence-iui .iui-button').disabled === false`), true)
  } finally {
    await page.close()
  }
  assert.deepEqual(consoleErrors(fixture.devtools.events, from), [])
})

async function fallbackSnapshot(page: PageContext): Promise<{
  note: string
  lang: string
  code: string
  hasBody: boolean
  legacyLang: string
  legacyCode: string
  legacyFenceIui: boolean
  legacyUi: boolean
}> {
  return await page.evaluate(`(() => {
    const fences = Array.from(document.querySelectorAll('.row-agent:not(.row-partial) .fence'))
    const invalid = fences.find((node) => node.classList.contains('fence-iui') && node.getAttribute('data-iui-state') === 'invalid')
    const legacy = fences.find((node) => node.querySelector('.fence-lang')?.textContent === 'openui')
    return {
      note: invalid?.querySelector('.fence-note')?.textContent ?? '',
      lang: invalid?.querySelector('.fence-lang')?.textContent ?? '',
      code: invalid?.querySelector('pre code')?.textContent ?? '',
      hasBody: Boolean(invalid?.querySelector('.iui-body')),
      legacyLang: legacy?.querySelector('.fence-lang')?.textContent ?? '',
      legacyCode: legacy?.querySelector('pre code')?.textContent ?? '',
      legacyFenceIui: legacy ? legacy.classList.contains('fence-iui') : false,
      legacyUi: Boolean(legacy?.querySelector('.iui-body')),
    }
  })()`)
}

function assertFallback(fallback: Awaited<ReturnType<typeof fallbackSnapshot>>): void {
  assert.match(fallback.note, /语法|按原文/)
  assert.equal(fallback.lang, "intelligent-ui")
  assert.match(fallback.code, /<box>/)
  assert.equal(fallback.hasBody, false)
  assert.equal(fallback.legacyLang, "openui")
  assert.match(fallback.legacyCode, /TextContent/)
  assert.equal(fallback.legacyFenceIui, false)
  assert.equal(fallback.legacyUi, false, JSON.stringify(fallback))
}

async function persistedSnapshot(page: PageContext): Promise<{ valid: number; invalid: number; metric: string; slider: string; bars: number; legacy: boolean }> {
  return await page.evaluate(`(() => {
    const valid = document.querySelector('.fence-iui[data-iui-state="ok"]')
    const legacy = Array.from(document.querySelectorAll('.fence-lang')).find((node) => node.textContent === 'openui')
    return {
      valid: document.querySelectorAll('.fence-iui[data-iui-state="ok"]').length,
      invalid: document.querySelectorAll('.fence-iui[data-iui-state="invalid"]').length,
      metric: valid.querySelector('.iui-metric-number').textContent,
      slider: valid.querySelector('.iui-slider').value,
      bars: valid.querySelectorAll('.iui-bar').length,
      legacy: Boolean(legacy && legacy.closest('.fence') && legacy.closest('.fence').querySelector('pre code').textContent.includes('TextContent')),
    }
  })()`)
}

function assertPersisted(persisted: Awaited<ReturnType<typeof persistedSnapshot>>): void {
  assert.equal(persisted.valid, 1)
  assert.equal(persisted.invalid, 1)
  assert.equal(persisted.metric, "51.8")
  assert.equal(persisted.slider, "12")
  assert.equal(persisted.bars, 3)
  assert.equal(persisted.legacy, true)
}

test("invalid fences and legacy openui fences degrade, persist through reload and honor dark theme", async () => {
  const from = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, DESKTOP, "light")
  try {
    fixture.llm.push({ chunks: ["旧动作已按纯文本显示。"] })
    await sendComposer(page, '旧动作（OpenUI action：{"title":"旧"}）')
    await waitTurnIdle(page)
    const legacyUser = await page.evaluate<string>(`(() => {
      const rows = Array.from(document.querySelectorAll('.row-user .user-text'))
      return rows.find((node) => node.textContent.includes('OpenUI action')).textContent
    })()`)
    assert.match(legacyUser, /OpenUI action/)
    assert.equal(await page.evaluate<boolean>(`document.querySelectorAll('.openui-action-message').length === 0`), true)
    const broken = [
      "这个界面写坏了：",
      "",
      "```intelligent-ui",
      "<box><title>坏",
      "```",
      "",
      "旧版历史界面：",
      "",
      "```openui",
      'root = Stack([TextContent("旧界面")])',
      "```",
      "",
    ].join("\n")
    fixture.llm.push({ chunks: [broken] })
    await sendComposer(page, "给我一个坏掉的界面")
    await page.waitFor(`Boolean(document.querySelector('.row-agent:not(.row-partial) .fence-iui[data-iui-state="invalid"]'))`, 15_000)
    await waitTurnIdle(page)
    assertFallback(await fallbackSnapshot(page))
    await page.devtools.send("Page.reload", {}, page.sessionId)
    await page.waitFor(`Boolean(document.querySelector('.fence-iui[data-iui-state="ok"]') && document.querySelector('.fence-iui[data-iui-state="invalid"]'))`, 20_000)
    await page.waitFor(`!document.getElementById('timeline').classList.contains('is-booting')`, 15_000)
    assertPersisted(await persistedSnapshot(page))
    const lightBg = await page.evaluate<string>(`getComputedStyle(document.querySelector('.fence-iui .iui-card')).backgroundColor`)
    await page.setColorScheme("dark")
    assert.equal(await page.evaluate<boolean>(`matchMedia('(prefers-color-scheme: dark)').matches`), true)
    const darkBg = await page.evaluate<string>(`getComputedStyle(document.querySelector('.fence-iui .iui-card')).backgroundColor`)
    assert.notEqual(darkBg, lightBg)
    const darkChart = await chartSnapshot(page)
    assertChartStyle(darkChart, 1280)
    await exerciseChartTip(page, '.row-agent:not(.row-partial) .fence-iui[data-iui-state="ok"]')
    if (SHOTS !== "") await page.screenshot(shotFile("desktop-dark.png"))
    assert.equal(await noOverflow(page), true)
    assert.equal(await page.evaluate<boolean>(`Array.from(document.querySelectorAll('.fence-iui')).every((node) => getComputedStyle(node).position !== 'fixed')`), true)
  } finally {
    await page.close()
  }
  assert.deepEqual(consoleErrors(fixture.devtools.events, from), [])
})

async function mobileDarkScenario(devtools: Devtools, url: string): Promise<void> {
  const from = devtools.events.length
  const page = await openPage(devtools, url, MOBILE, "dark")
  try {
    await page.waitFor(`Boolean(document.querySelector('.fence-iui[data-iui-state="ok"][data-iui-streaming="0"]'))`, 20_000)
    assert.equal(await page.evaluate<boolean>(`matchMedia('(prefers-color-scheme: dark)').matches`), true)
    if (SHOTS !== "") await page.screenshot(shotFile("mobile-dark.png"))
    const mobileChart = await chartSnapshot(page, '.fence-iui[data-iui-state="ok"]')
    assertChartStyle(mobileChart, 390)
    await exerciseChartTip(page, '.fence-iui[data-iui-state="ok"]')
    const moved = await page.evaluate<{ metric: string; barTitle: string }>(`(() => {
      const fence = document.querySelector('.fence-iui[data-iui-state="ok"]')
      const slider = fence.querySelector('.iui-slider')
      slider.value = '30'
      slider.dispatchEvent(new Event('input', { bubbles: true }))
      fence.querySelector('.iui-toggle').click()
      const input = fence.querySelector('.iui-input')
      input.value = '移动端测试'
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return {
        metric: fence.querySelector('.iui-metric-number').textContent,
        barTitle: fence.querySelector('.iui-bar title').textContent,
      }
    })()`)
    assert.equal(moved.metric, "77")
    assert.equal(moved.barTitle, "A: 60")
    assert.equal(await noOverflow(page), true)
    fixture.llm.push({ chunks: ["已收到移动端配置。"] })
    await page.evaluate(`(() => {
      document.querySelector('.fence-iui[data-iui-state="ok"] .iui-button').click()
      return true
    })()`)
    await page.waitFor(`document.querySelector('.fence-iui[data-iui-state="ok"] .iui-status').textContent === '已发送给 main'`, 10_000)
    await page.waitFor(`Array.from(document.querySelectorAll('.row-user .user-text')).some((node) => node.textContent.includes('移动端测试'))`, 15_000)
    await page.waitFor(`Array.from(document.querySelectorAll('.row-agent:not(.row-partial) .row-body')).some((node) => node.textContent.includes('已收到移动端配置'))`, 15_000)
    await waitTurnIdle(page)
    const userText = await page.evaluate<string>(`(() => {
      const rows = Array.from(document.querySelectorAll('.row-user .user-text'))
      return rows.find((node) => node.textContent.includes('移动端测试')).textContent
    })()`)
    assert.match(userText, /"workers":30/)
    assert.match(userText, /"cache":true/)
    assert.match(userText, /"note":"移动端测试"/)
    const bodyText = fixture.llm.bodies
      .map((body) => body.messages.filter((message) => message.role === "user").at(-1)?.content)
      .find((content) => typeof content === "string" && content.includes("移动端测试"))
    assert.equal(typeof bodyText, "string")
    if (SHOTS !== "") await page.screenshot(shotFile("mobile-dark-after.png"))
    assert.equal(await noOverflow(page), true)
    assert.deepEqual(consoleErrors(devtools.events, from), [])
  } finally {
    await page.close()
  }
}

async function mobileLightScenario(devtools: Devtools, url: string): Promise<void> {
  const from = devtools.events.length
  const page = await openPage(devtools, url, MOBILE, "light")
  try {
    await page.waitFor(`Boolean(document.querySelector('.fence-iui[data-iui-state="ok"][data-iui-streaming="0"]'))`, 20_000)
    assert.equal(await page.evaluate<boolean>(`matchMedia('(prefers-color-scheme: dark)').matches`), false)
    const chart = await chartSnapshot(page, '.fence-iui[data-iui-state="ok"]')
    assertChartStyle(chart, 390)
    await exerciseChartTip(page, '.fence-iui[data-iui-state="ok"]')
    if (SHOTS !== "") await page.screenshot(shotFile("mobile-light.png"))
    assert.equal(await noOverflow(page), true)
    assert.deepEqual(consoleErrors(devtools.events, from), [])
  } finally {
    await page.close()
  }
}

test("intelligent-ui adapts to mobile dark and light without overflow or console errors", async () => {
  await mobileDarkScenario(fixture.devtools, fixture.url)
  await mobileLightScenario(fixture.devtools, fixture.url)
  assert.deepEqual(fixture.llm.drained, [])
  await sleep(50)
})

const EXPANDED_FENCE = `Array.from(document.querySelectorAll('.fence-iui[data-iui-state="ok"]')).find((node) => node.textContent.includes('全组件验证'))`

async function expandedSnapshot(page: PageContext): Promise<Record<string, any>> {
  return await page.evaluate(`(() => {
    const fence = ${EXPANDED_FENCE}
    const hit = fence.querySelector('.iui-chart .iui-plot-hit')
    if (hit) hit.focus()
    const tip = fence.querySelector('.iui-chart .iui-chart-tip')
    return {
      title: fence.querySelector('.iui-title')?.textContent,
      lines: fence.querySelectorAll('.iui-plot-line').length,
      areas: fence.querySelectorAll('.iui-plot-area').length,
      scatter: fence.querySelectorAll('.iui-plot-point.is-scatter').length,
      slices: fence.querySelectorAll('.iui-pie-slice').length,
      legends: fence.querySelectorAll('.iui-chart-legend:not([hidden])').length,
      tip: { hidden: tip?.hidden, text: tip?.textContent },
      secondHit: fence.querySelectorAll('.iui-chart .iui-plot-hit')[1]?.getAttribute('aria-label'),
      stat: fence.querySelector('.iui-metric-number')?.textContent,
      badge: fence.querySelector('.iui-badge')?.textContent,
      progress: fence.querySelector('.iui-progress-track')?.getAttribute('aria-valuenow'),
      progressText: fence.querySelector('.iui-progress-value')?.textContent,
      tabs: Array.from(fence.querySelectorAll('.iui-tabs')).map((box) => Array.from(box.querySelectorAll('.iui-tab')).map((button) => [button.textContent, button.getAttribute('aria-selected')])),
      text: fence.querySelector('.iui-text')?.textContent,
      alert: fence.querySelector('.iui-alert-body')?.textContent,
      accordionOpen: fence.querySelector('.iui-accordion')?.open,
      kv: Array.from(fence.querySelectorAll('.iui-kv-row')).map((row) => row.textContent),
      list: fence.querySelector('.iui-items')?.textContent,
      divider: fence.querySelector('.iui-divider-label')?.textContent,
      link: fence.querySelector('.iui-link')?.getAttribute('href'),
      code: fence.querySelector('.iui-codeblock-block code')?.textContent,
      asyncImage: fence.querySelector('.iui-async-image-svg')?.getAttribute('aria-label'),
      spinner: fence.querySelector('.iui-spinner')?.getAttribute('role'),
      skeleton: fence.querySelectorAll('.iui-skeleton-line').length,
      radios: Array.from(fence.querySelectorAll('.iui-radio')).map((radio) => radio.checked),
      date: fence.querySelector('.iui-input')?.value,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    }
  })()`)
}

function assertExpandedInitial(snapshot: Record<string, any>): void {
  assert.equal(snapshot.title, "全组件验证")
  assert.equal(snapshot.lines, 4)
  assert.equal(snapshot.areas, 1)
  assert.equal(snapshot.scatter, 3)
  assert.equal(snapshot.slices, 3)
  assert.equal(snapshot.legends, 2)
  assert.equal(snapshot.tip.hidden, false)
  assert.match(snapshot.tip.text, /单\/秒/)
  assert.equal(snapshot.secondHit, "10: 50 单/秒")
  assert.equal(snapshot.stat, "40")
  assert.equal(snapshot.badge, "进行中")
  assert.equal(snapshot.progress, "40")
  assert.equal(snapshot.progressText, "40%")
  assert.deepEqual(snapshot.tabs[0], [["概览", "true"], ["明细", "false"]])
  assert.deepEqual(snapshot.tabs[1], [["日", "true"], ["周", "false"]])
  assert.match(snapshot.text, /视图=概览 周期=日 档位=1 日期=2026-12-22 完成=40/)
  assert.match(snapshot.alert, /容量 40%/)
  assert.equal(snapshot.accordionOpen, false)
  assert.deepEqual(snapshot.kv, ["并发40峰值", "缓存开启"])
  assert.match(snapshot.list, /B：40备注/)
  assert.equal(snapshot.divider, "分隔")
  assert.equal(snapshot.link, "https://example.com/docs")
  assert.equal(snapshot.code, "hello")
  assert.equal(snapshot.asyncImage, "图片占位：机房")
  assert.equal(snapshot.spinner, "status")
  assert.equal(snapshot.skeleton, 3)
  assert.deepEqual(snapshot.radios, [true, false])
  assert.equal(snapshot.date, "2026-12-22")
  assert.equal(snapshot.overflow, 0)
}

async function exerciseExpanded(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    const fence = ${EXPANDED_FENCE}
    fence.querySelectorAll('.iui-tab')[1].click()
    fence.querySelectorAll('.iui-tabs.is-segmented .iui-tab')[1].click()
    fence.querySelectorAll('.iui-radio')[1].click()
    const date = fence.querySelector('.iui-input')
    date.value = '2026-12-23'
    date.dispatchEvent(new Event('input', { bubbles: true }))
    fence.querySelector('.iui-accordion-summary').click()
    fence.querySelector('.iui-button').click()
    return true
  })()`)
  await sleep(200)
}

function assertExpandedUpdated(snapshot: Record<string, any>): void {
  assert.match(snapshot.text, /视图=明细 周期=周 档位=2 日期=2026-12-23 完成=80/)
  assert.equal(snapshot.secondHit, "10: 70 单/秒")
  assert.equal(snapshot.stat, "80")
  assert.equal(snapshot.badge, "可发布")
  assert.equal(snapshot.progress, "80")
  assert.equal(snapshot.progressText, "80%")
  assert.deepEqual(snapshot.tabs[0], [["概览", "false"], ["明细", "true"]])
  assert.deepEqual(snapshot.tabs[1], [["日", "false"], ["周", "true"]])
  assert.match(snapshot.alert, /容量 80%/)
  assert.equal(snapshot.accordionOpen, true)
  assert.deepEqual(snapshot.kv, ["并发80峰值", "缓存开启"])
  assert.match(snapshot.list, /B：80备注/)
  assert.deepEqual(snapshot.radios, [false, true])
  assert.equal(snapshot.date, "2026-12-23")
  assert.equal(snapshot.overflow, 0)
}

async function expandedMobileScenario(devtools: Devtools, url: string, scheme: "light" | "dark"): Promise<string> {
  const from = devtools.events.length
  const page = await openPage(devtools, url, MOBILE, scheme)
  try {
    await page.waitFor(`Boolean(${EXPANDED_FENCE})`, 20_000)
    const mobile = await page.evaluate<{ overflow: number; lines: number; progress: string; bg: string }>(`(() => {
      const fence = ${EXPANDED_FENCE}
      fence.scrollIntoView({ block: 'start', behavior: 'instant' })
      return {
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        lines: fence.querySelectorAll('.iui-plot-line').length,
        progress: fence.querySelector('.iui-progress-track')?.getAttribute('aria-valuenow'),
        bg: getComputedStyle(fence.querySelector('.iui-chart')).backgroundColor,
      }
    })()`)
    assert.equal(mobile.overflow, 0)
    assert.equal(mobile.lines, 4)
    assert.equal(mobile.progress, "40")
    assert.equal(await noOverflow(page), true)
    assert.deepEqual(consoleErrors(devtools.events, from), [])
    return mobile.bg
  } finally {
    await page.close()
  }
}

async function expandedDesktopScenario(): Promise<void> {
  const from = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, DESKTOP, "light")
  try {
    await page.waitFor(`Boolean(document.getElementById('composer') && document.getElementById('input'))`)
    const reply = ["全组件界面如下：", "", "```intelligent-ui", EXPANDED, "```", "", "可以逐项体验。"].join("\n")
    fixture.llm.push({ chunks: [reply] })
    await sendComposer(page, "给我一个展示全部新组件的界面")
    await page.waitFor(`Boolean(${EXPANDED_FENCE})`, 20_000)
    await waitTurnIdle(page)
    assertExpandedInitial(await expandedSnapshot(page))
    const keyed = await page.evaluate<{ selected: string; active: string }>(`(() => {
      const tabs = Array.from(${EXPANDED_FENCE}.querySelectorAll('.iui-tabs:not(.is-segmented) .iui-tab'))
      tabs[0].focus()
      tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
      return { selected: tabs[1].getAttribute('aria-selected'), active: document.activeElement?.textContent ?? '' }
    })()`)
    assert.equal(keyed.selected, "true")
    assert.equal(keyed.active, "明细")
    await exerciseExpanded(page)
    assertExpandedUpdated(await expandedSnapshot(page))
    assert.equal(await noOverflow(page), true)
    await page.setColorScheme("dark")
    await sleep(150)
    const darkBg = await page.evaluate<string>(`getComputedStyle(${EXPANDED_FENCE}.querySelector('.iui-chart')).backgroundColor`)
    assert.notEqual(darkBg, "rgb(255, 252, 247)")
  } finally {
    await page.close()
  }
  assert.deepEqual(consoleErrors(fixture.devtools.events, from), [])
}

test("intelligent-ui expanded components render, update and fit mobile", async () => {
  await expandedDesktopScenario()
  const lightBg = await expandedMobileScenario(fixture.devtools, fixture.url, "light")
  const darkBg = await expandedMobileScenario(fixture.devtools, fixture.url, "dark")
  assert.notEqual(lightBg, darkBg)
})

const STYLE_SCENE = [
  "## 组件样式回归",
  '{@body const [tab, setTab] = useState("概览")}',
  '<row gap={2}>',
  '  <badge label="运行中" tone="success"/>',
  '  <badge label="v0.4.0" tone="info"/>',
  '  <badge label="待处理 3" tone="warn"/>',
  "</row>",
  '<alert title="发布窗口" tone="info"><text>今晚 23:00 冻结发布，请提前完成变更。</text></alert>',
  '<progress label="发布进度" value={68} max={100} note="已灰度 68%"/>',
  '<keyvalue items={[["环境", "prod"], ["副本数", "12"], ["负责人", "值班组"], ["更新时间", "2026-12-22 09:00"]]}/>',
  '<tabs tabs={["概览", "指标", "配置"]} value={tab} onChange={setTab}/>',
  '<accordion items={[["什么是灰度发布", "先向小流量放量，观察指标正常后再全量。"], ["回滚方式", "一键切回上一个稳定版本。"]]}/>',
  '<list items={["检查数据库连接池", "确认缓存命中率", "核对发布单"]}/>',
  '<codeblock lang="bash" code="runnel --listen :7334"/>',
  '<button variant="primary" onClick={() => setTab("指标")}>切到指标</button>',
].join("\n")

const STYLE_SCENE_FENCE = `Array.from(document.querySelectorAll('.fence-iui[data-iui-state="ok"]')).find((node) => node.textContent.includes('组件样式回归'))`

interface SceneSnapshot {
  bodyDisplay: string
  bodyGap: string
  childGaps: number[]
  rowGap: string
  rowWidth: number
  badgeWidths: number[]
  badgeHeights: number[]
  badgeTones: string[]
  bodyWidth: number
  buttonWidth: number
  codeLanguage: string
  codeBorder: string
  alertBorderLeft: string
  alertBorderTop: string
  alertRadius: string
  alertPadding: string
  alertBackground: string
  progressNote: string
  progressNoteHidden: boolean
  kvRowGap: string
  accordionTitles: string[]
  emptyBodies: number
  accordionCount: number
  overflow: number
}

async function sceneSnapshot(page: PageContext): Promise<SceneSnapshot> {
  return await page.evaluate(`(() => {
    const fence = ${STYLE_SCENE_FENCE}
    const body = fence.querySelector('.iui-body')
    const bodyStyle = getComputedStyle(body)
    const children = Array.from(body.children)
    const childGaps = children.slice(1).map((el, i) => Math.round((el.getBoundingClientRect().top - children[i].getBoundingClientRect().bottom) * 10) / 10)
    const row = fence.querySelector('.iui-row')
    const rowRect = row.getBoundingClientRect()
    const badges = Array.from(row.querySelectorAll('.iui-badge'))
    const alert = fence.querySelector('.iui-alert')
    const alertStyle = getComputedStyle(alert)
    const accordions = Array.from(fence.querySelectorAll('.iui-accordion'))
    const note = fence.querySelector('.iui-progress-note')
    const kvRow = fence.querySelector('.iui-kv-row')
    return {
      bodyDisplay: bodyStyle.display,
      bodyGap: bodyStyle.rowGap,
      childGaps,
      rowGap: getComputedStyle(row).rowGap,
      rowWidth: Math.round(rowRect.width),
      badgeWidths: badges.map((b) => Math.round(b.getBoundingClientRect().width)),
      badgeHeights: badges.map((b) => Math.round(b.getBoundingClientRect().height)),
      badgeTones: badges.map((b) => b.className),
      bodyWidth: Math.round(body.getBoundingClientRect().width),
      buttonWidth: Math.round(fence.querySelector('.iui-button').getBoundingClientRect().width),
      codeLanguage: fence.querySelector('.iui-codeblock-block')?.getAttribute('data-language') ?? '',
      codeBorder: getComputedStyle(fence.querySelector('.iui-codeblock-block')).borderTopWidth,
      alertBorderLeft: alertStyle.borderLeftWidth,
      alertBorderTop: alertStyle.borderTopWidth,
      alertRadius: alertStyle.borderTopLeftRadius,
      alertPadding: alertStyle.paddingTop,
      alertBackground: alertStyle.backgroundColor,
      progressNote: note ? note.textContent : '',
      progressNoteHidden: note ? note.hidden : true,
      kvRowGap: kvRow ? getComputedStyle(kvRow).columnGap : '',
      accordionTitles: accordions.map((a) => a.querySelector('.iui-accordion-title')?.textContent ?? ''),
      emptyBodies: accordions.filter((a) => (a.querySelector('.iui-accordion-body')?.textContent ?? '').trim() === '').length,
      accordionCount: accordions.length,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    }
  })()`)
}

function assertSceneStyle(snapshot: SceneSnapshot): void {
  assert.equal(snapshot.bodyDisplay, "grid")
  assert.equal(snapshot.bodyGap, "16px")
  assert.ok(snapshot.childGaps.length >= 8)
  assert.ok(snapshot.childGaps.every((gap) => gap >= 15.5 && gap <= 16.5), `root block gaps ${JSON.stringify(snapshot.childGaps)}`)
  assert.equal(snapshot.rowGap, "8px")
  assert.ok(snapshot.badgeWidths.every((width) => width < snapshot.rowWidth / 2), `badges stay compact ${JSON.stringify(snapshot.badgeWidths)} in ${snapshot.rowWidth}`)
  assert.ok(snapshot.badgeHeights.every((height) => height >= 28 && height <= 36), `badge heights ${JSON.stringify(snapshot.badgeHeights)}`)
  assert.deepEqual(snapshot.badgeTones, ["iui-badge is-success", "iui-badge is-accent", "iui-badge is-warning"])
  assert.ok(snapshot.buttonWidth < snapshot.bodyWidth / 2, `root button stays content sized ${snapshot.buttonWidth}/${snapshot.bodyWidth}`)
  assert.equal(snapshot.codeLanguage, "bash")
  assert.equal(snapshot.codeBorder, "1px")
  assert.equal(snapshot.alertBorderLeft, "1px")
  assert.equal(snapshot.alertBorderTop, "1px")
  assert.equal(snapshot.alertRadius, "16px")
  assert.equal(snapshot.alertPadding, "16px")
  assert.equal(snapshot.progressNote, "已灰度 68%")
  assert.equal(snapshot.progressNoteHidden, false)
  assert.equal(snapshot.kvRowGap, "12px")
  assert.deepEqual(snapshot.accordionTitles, ["什么是灰度发布", "回滚方式"])
  assert.equal(snapshot.accordionCount, 2)
  assert.equal(snapshot.emptyBodies, 0)
  assert.equal(snapshot.overflow, 0)
}

test("intelligent-ui block rhythm, alert and accordion items hold on desktop and mobile", async () => {
  const from = fixture.devtools.events.length
  const desktop = await openPage(fixture.devtools, fixture.url, DESKTOP, "light")
  let lightAlertBackground = ""
  try {
    fixture.llm.push({ chunks: ["组件样式回归如下：\n\n```intelligent-ui\n", STYLE_SCENE, "\n```\n"] })
    await sendComposer(desktop, "给我一个组件样式回归演示")
    await desktop.waitFor(`Boolean(${STYLE_SCENE_FENCE})`, 20_000)
    await waitTurnIdle(desktop)
    const snapshot = await sceneSnapshot(desktop)
    assertSceneStyle(snapshot)
    lightAlertBackground = snapshot.alertBackground
    const opened = await desktop.evaluate(`(() => {
      const fence = ${STYLE_SCENE_FENCE}
      const accordions = Array.from(fence.querySelectorAll('.iui-accordion'))
      accordions[1].querySelector('.iui-accordion-summary').click()
      return true
    })()`)
    assert.equal(opened, true)
    await sleep(150)
    const detail = await desktop.evaluate(`(() => {
      const fence = ${STYLE_SCENE_FENCE}
      const opened = Array.from(fence.querySelectorAll('.iui-accordion')).filter((a) => a.open)
      return opened.map((a) => ({ title: a.querySelector('.iui-accordion-title').textContent, body: a.querySelector('.iui-accordion-body').textContent.trim() }))
    })()`)
    assert.deepEqual(detail, [{ title: "回滚方式", body: "一键切回上一个稳定版本。" }])
    assert.equal(await noOverflow(desktop), true)
    if (SHOTS !== "") await desktop.screenshot(shotFile("style-scene-desktop-light.png"))
  } finally {
    await desktop.close()
  }
  for (const scheme of ["light", "dark"] as const) {
    const mobile = await openPage(fixture.devtools, fixture.url, MOBILE, scheme)
    try {
      await mobile.waitFor(`Boolean(${STYLE_SCENE_FENCE})`, 20_000)
      const snapshot = await sceneSnapshot(mobile)
      assertSceneStyle(snapshot)
      if (scheme === "dark") assert.notEqual(snapshot.alertBackground, lightAlertBackground)
      assert.equal(await noOverflow(mobile), true)
      if (SHOTS !== "") await mobile.screenshot(shotFile(`style-scene-mobile-${scheme}.png`))
    } finally {
      await mobile.close()
    }
  }
  assert.deepEqual(consoleErrors(fixture.devtools.events, from), [])
  await sleep(50)
  assert.deepEqual(fixture.llm.drained, [])
})
