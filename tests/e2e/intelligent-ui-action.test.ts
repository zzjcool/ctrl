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

const PANEL = [
  "## 配置确认",
  "{@body const [workers, setWorkers] = useState(24)}",
  "{@body const [cache, setCache] = useState(true)}",
  '{@body const [mode, setMode] = useState("吞吐优先")}',
  '{@body const [note, setNote] = useState("7333实测")}',
  '<metric label="并发" value={workers} unit="个"/>',
  '<card padding={4} gap={3}>',
  '  <slider label="并发" min={1} max={64} step={1} value={workers} onChange={setWorkers}/>',
  '  <toggle label="缓存" checked={cache} onChange={setCache}/>',
  '  <select label="模式" options={["均衡", "延迟优先", "吞吐优先"]} value={mode} onChange={setMode}/>',
  '  <input label="备注" placeholder="给 main 留言" value={note} onChange={setNote}/>',
  "</card>",
  '<row gap={2}>',
  '  <button variant="primary" onClick={() => GenUI.issueNewTurn("应用配置：" + JSON.stringify({ workers, cache, mode, note }))}>应用配置</button>',
  '  <button onClick={() => GenUI.issueNewTurn("记录 BMI：" + JSON.stringify({ height: 165, weight: 70, gender: "男", bmi: 25.7 }))}>记录 BMI</button>',
  "</row>",
].join("\n")

interface LlmBody {
  stream?: boolean
  messages: Array<{ role: string; content: unknown }>
}

interface ChunkLlm {
  url: string
  bodies: LlmBody[]
  drained: LlmBody[]
  push: (chunks: string[]) => void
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

interface CardSnapshot {
  tag: string
  action: string
  className: string
  open: boolean
  title: string
  peek: string
  rawOpen: boolean
  rawSummary: string
  rawText: string
  plainRows: number
  fields: number
  scripts: number
}

interface ExpandedSnapshot {
  open: boolean
  labels: string[]
  values: string[]
  kinds: string[]
  bools: Array<string | null>
  rawOpen: boolean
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

function startChunkLlm(): Promise<ChunkLlm> {
  const queue: string[][] = []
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
      const planned = queue.shift()
      if (planned === undefined) {
        drained.push({ stream: body?.stream, messages: body?.messages ?? [] })
        response.writeHead(500, { "content-type": "application/json" })
        response.end(JSON.stringify({ error: { message: "chunk llm queue drained", type: "fake_llm_drained" } }))
        return
      }
      const id = requests
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
      if (typeof response.flushHeaders === "function") response.flushHeaders()
      let index = 0
      const next = (): void => {
        if (response.destroyed || response.writableEnded) return
        if (index >= planned.length) {
          finishStream(response, id)
          return
        }
        const delta = index === 0 ? { role: "assistant", content: planned[index] } : { content: planned[index] }
        response.write(sseFrame(id, delta, null))
        index += 1
        if (index < planned.length) {
          const timer = setTimeout(() => {
            timers.delete(timer)
            next()
          }, 20)
          timers.add(timer)
          return
        }
        finishStream(response, id)
      }
      next()
    })
  })
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo
      resolve({
        url: `http://127.0.0.1:${address.port}/v1`,
        bodies,
        drained,
        push: (chunks) => {
          queue.push(chunks)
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
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-iui-action-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-iui-action-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-iui-action-chrome-"))
  const running = await startServer({
    root,
    agent: "iui-action-e2e",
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

async function cardLayoutOk(page: PageContext): Promise<boolean> {
  return await page.evaluate<boolean>(`(() => {
    const doc = document.documentElement
    if (doc.scrollWidth > doc.clientWidth) return false
    const cards = Array.from(document.querySelectorAll('.iui-action-message'))
    if (cards.length === 0) return false
    return cards.every((card) => {
      const rect = card.getBoundingClientRect()
      if (rect.left < -1 || rect.right > window.innerWidth + 1) return false
      const body = card.querySelector('.iui-action-body')
      if (!body) return true
      const bodyRect = body.getBoundingClientRect()
      if (bodyRect.width > 0 && (bodyRect.left < -1 || bodyRect.right > window.innerWidth + 1)) return false
      if (bodyRect.width > 0 && body.scrollWidth > body.clientWidth + 1) return false
      const rawText = card.querySelector('.iui-action-raw-text')
      if (rawText && rawText.getBoundingClientRect().width > 0 && rawText.scrollWidth > rawText.clientWidth + 1) return false
      return true
    })
  })()`)
}

async function actionColors(page: PageContext): Promise<{ value: string; label: string; body: string }> {
  return await page.evaluate<{ value: string; label: string; body: string }>(`(() => {
    const card = document.querySelector('.row-user .iui-action-message')
    return {
      value: getComputedStyle(card.querySelector('.iui-action-value')).color,
      label: getComputedStyle(card.querySelector('.iui-action-label')).color,
      body: getComputedStyle(card.querySelector('.iui-action-body')).backgroundColor,
    }
  })()`)
}

async function openCardAndRaw(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    document.querySelector('.row-user .iui-action-message .iui-action-summary').click()
    return true
  })()`)
  await page.waitFor(`(() => {
    const card = document.querySelector('.row-user .iui-action-message')
    const field = card && card.querySelector('.iui-action-field')
    return Boolean(card && card.hasAttribute('open') && field && field.getBoundingClientRect().height > 0)
  })()`, 10_000)
  await page.evaluate(`(() => {
    document.querySelector('.row-user .iui-action-message .iui-action-raw-summary').click()
    return true
  })()`)
  await page.waitFor(`(() => {
    const card = document.querySelector('.row-user .iui-action-message')
    const raw = card && card.querySelector('.iui-action-raw')
    const text = card && card.querySelector('.iui-action-raw-text')
    return Boolean(raw && raw.hasAttribute('open') && text && text.getBoundingClientRect().height > 0)
  })()`, 10_000)
}

async function runPanelAction(page: PageContext): Promise<string> {
  const expected = '应用配置：{"workers":24,"cache":true,"mode":"吞吐优先","note":"7333实测"}'
  fixture.llm.push([`配置面板：\n\n\`\`\`intelligent-ui\n${PANEL}\n\`\`\`\n`])
  await sendComposer(page, "给我一个配置确认面板")
  await page.waitFor(`Boolean(document.querySelector('.row-agent:not(.row-partial) .fence-iui[data-iui-state="ok"] .iui-button'))`, 20_000)
  await waitTurnIdle(page)
  fixture.llm.push(["已收到配置并处理。"])
  await page.evaluate(`(() => {
    const buttons = Array.from(document.querySelectorAll('.row-agent:not(.row-partial) .fence-iui .iui-button'))
    buttons.find((node) => node.textContent.includes('应用配置')).click()
    return true
  })()`)
  const expectedJson = JSON.stringify(expected)
  await page.waitFor(`Array.from(document.querySelectorAll('.row-user .iui-action-message')).some((node) => node.textContent.includes(${expectedJson}))`, 15_000)
  await page.waitFor(`Array.from(document.querySelectorAll('.row-agent:not(.row-partial) .row-body')).some((node) => node.textContent.includes('已收到配置并处理'))`, 15_000)
  await waitTurnIdle(page)
  return expected
}

async function initialCardSnapshot(page: PageContext): Promise<CardSnapshot> {
  return await page.evaluate<CardSnapshot>(`(() => {
    const card = Array.from(document.querySelectorAll('.row-user .iui-action-message')).find((node) => node.textContent.includes('"workers":24'))
    if (!card) return null
    const raw = card.querySelector('.iui-action-raw')
    return {
      tag: card.tagName,
      action: card.getAttribute('data-iui-action'),
      className: card.className,
      open: card.hasAttribute('open'),
      title: card.querySelector('.iui-action-title').textContent,
      peek: card.querySelector('.iui-action-peek').textContent,
      rawOpen: raw.hasAttribute('open'),
      rawSummary: raw.querySelector('summary').textContent,
      rawText: raw.querySelector('.iui-action-raw-text').textContent,
      plainRows: Array.from(document.querySelectorAll('.row-user p.user-text')).filter((node) => node.textContent.includes('"workers":24')).length,
      fields: card.querySelectorAll('.iui-action-field').length,
      scripts: card.querySelectorAll('script, img, b').length,
    }
  })()`)
}

async function assertFoldedCard(page: PageContext, expected: string): Promise<void> {
  const initial = await initialCardSnapshot(page)
  assert.ok(initial)
  assert.equal(initial.tag, "DETAILS")
  assert.equal(initial.action, "message")
  assert.match(initial.className, /iui-action-message/)
  assert.match(initial.className, /user-text/)
  assert.equal(initial.open, false)
  assert.equal(initial.title, "应用配置")
  assert.equal(initial.peek, "并发数 24 · 缓存 开启 · 模式 吞吐优先")
  assert.equal(initial.fields, 4)
  assert.equal(initial.rawOpen, false)
  assert.equal(initial.rawSummary, "原始回传")
  assert.equal(initial.rawText, expected)
  assert.equal(initial.plainRows, 0)
  assert.equal(initial.scripts, 0)
  const hiddenRaw = await page.evaluate<boolean>(`(() => {
    const node = document.querySelector('.row-user .iui-action-message .iui-action-raw-text')
    return typeof node.checkVisibility === 'function' ? !node.checkVisibility() : node.getBoundingClientRect().height === 0
  })()`)
  assert.equal(hiddenRaw, true)
}

async function expandedCardSnapshot(page: PageContext): Promise<ExpandedSnapshot> {
  return await page.evaluate<ExpandedSnapshot>(`(() => {
    const card = Array.from(document.querySelectorAll('.row-user .iui-action-message')).find((node) => node.textContent.includes('"workers":24'))
    const fields = Array.from(card.querySelectorAll('.iui-action-field'))
    return {
      open: card.hasAttribute('open'),
      labels: fields.map((row) => row.querySelector('.iui-action-label').textContent),
      values: fields.map((row) => row.querySelector('.iui-action-value').textContent),
      kinds: fields.map((row) => row.querySelector('.iui-action-value').getAttribute('data-kind')),
      bools: fields.map((row) => row.querySelector('.iui-action-value').getAttribute('data-bool')),
      rawOpen: card.querySelector('.iui-action-raw').hasAttribute('open'),
    }
  })()`)
}

async function openFieldsAndAssert(page: PageContext): Promise<void> {
  await page.evaluate(`(() => {
    const card = Array.from(document.querySelectorAll('.row-user .iui-action-message')).find((node) => node.textContent.includes('"workers":24'))
    card.querySelector('.iui-action-summary').click()
    return true
  })()`)
  await page.waitFor(`(() => {
    const card = Array.from(document.querySelectorAll('.row-user .iui-action-message')).find((node) => node.textContent.includes('"workers":24'))
    const field = card && card.querySelector('.iui-action-field')
    return Boolean(card && card.hasAttribute('open') && field && field.getBoundingClientRect().height > 0)
  })()`, 10_000)
  const expanded = await expandedCardSnapshot(page)
  assert.equal(expanded.open, true)
  assert.deepEqual(expanded.labels, ["并发数", "缓存", "模式", "备注"])
  assert.deepEqual(expanded.values, ["24", "开启", "吞吐优先", "7333实测"])
  assert.deepEqual(expanded.kinds, ["number", "boolean", "string", "string"])
  assert.deepEqual(expanded.bools, [null, "true", null, null])
  assert.equal(expanded.rawOpen, false)
}

async function openRawAndAssert(page: PageContext, expected: string): Promise<void> {
  await page.evaluate(`(() => {
    const card = Array.from(document.querySelectorAll('.row-user .iui-action-message')).find((node) => node.textContent.includes('"workers":24'))
    card.querySelector('.iui-action-raw-summary').click()
    return true
  })()`)
  await page.waitFor(`(() => {
    const card = Array.from(document.querySelectorAll('.row-user .iui-action-message')).find((node) => node.textContent.includes('"workers":24'))
    const raw = card && card.querySelector('.iui-action-raw')
    const text = card && card.querySelector('.iui-action-raw-text')
    return Boolean(raw && raw.hasAttribute('open') && text && text.getBoundingClientRect().height > 0)
  })()`, 10_000)
  const rawText = await page.evaluate<string>(`(() => {
    const card = Array.from(document.querySelectorAll('.row-user .iui-action-message')).find((node) => node.textContent.includes('"workers":24'))
    return card.querySelector('.iui-action-raw-text').textContent
  })()`)
  assert.equal(rawText, expected)
}

function receivedUserTexts(): unknown[] {
  return fixture.llm.bodies.flatMap((body) => body.messages.filter((message) => message.role === "user").map((message) => message.content))
}

async function sendOrdinaryMessage(page: PageContext, ordinaryText: string): Promise<void> {
  fixture.llm.push(["收到普通消息。"])
  await sendComposer(page, ordinaryText)
  const ordinaryJson = JSON.stringify(ordinaryText)
  await page.waitFor(`Array.from(document.querySelectorAll('.row-user p.user-text')).some((node) => node.textContent.includes(${ordinaryJson}))`, 15_000)
  await page.waitFor(`Array.from(document.querySelectorAll('.row-agent:not(.row-partial) .row-body')).some((node) => node.textContent.includes('收到普通消息'))`, 15_000)
  await waitTurnIdle(page)
}

async function assertOrdinaryMessage(page: PageContext, ordinaryText: string): Promise<void> {
  const ordinary = await page.evaluate<{ card: boolean; text: string }>(`(() => {
    const row = Array.from(document.querySelectorAll('.row-user')).find((node) => node.textContent.includes(${JSON.stringify(ordinaryText)}))
    if (!row) return null
    return { card: Boolean(row.querySelector('.iui-action-message')), text: row.querySelector('p.user-text')?.textContent ?? '' }
  })()`)
  assert.ok(ordinary)
  assert.equal(ordinary.card, false)
  assert.match(ordinary.text, /普通消息：今天 10 点开会/)
  assert.equal(receivedUserTexts().some((value) => typeof value === "string" && value.startsWith(ordinaryText)), true)
}

async function assertDesktopThemes(page: PageContext): Promise<void> {
  assert.equal(await noOverflow(page), true)
  assert.equal(await cardLayoutOk(page), true)
  const light = await actionColors(page)
  assert.ok(contrastRatio(light.value, light.body) >= 4.5)
  assert.ok(contrastRatio(light.label, light.body) >= 4.5)
  await page.setColorScheme("dark")
  assert.equal(await page.evaluate<boolean>(`matchMedia('(prefers-color-scheme: dark)').matches`), true)
  await sleep(80)
  assert.equal(await noOverflow(page), true)
  assert.equal(await cardLayoutOk(page), true)
  const dark = await actionColors(page)
  assert.notEqual(dark.body, light.body)
  assert.ok(contrastRatio(dark.value, dark.body) >= 4.5)
  assert.ok(contrastRatio(dark.label, dark.body) >= 4.5)
}

async function mobileScenario(devtools: Devtools, url: string, scheme: "light" | "dark"): Promise<void> {
  const from = devtools.events.length
  const page = await openPage(devtools, url, MOBILE, scheme)
  try {
    await page.waitFor(`Boolean(document.querySelector('.row-user .iui-action-message'))`, 20_000)
    await page.waitFor(`!document.getElementById('timeline').classList.contains('is-booting')`, 15_000)
    const folded = await page.evaluate<boolean>(`document.querySelector('.row-user .iui-action-message').hasAttribute('open') === false`)
    assert.equal(folded, true)
    await openCardAndRaw(page)
    assert.equal(await noOverflow(page), true)
    assert.equal(await cardLayoutOk(page), true)
    const colors = await actionColors(page)
    assert.ok(contrastRatio(colors.value, colors.body) >= 4.5)
    assert.ok(contrastRatio(colors.label, colors.body) >= 4.5)
  } finally {
    await page.close()
  }
  assert.deepEqual(consoleErrors(devtools.events, from), [])
}

test("intelligent-ui action returns render folded cards, expose raw text and keep main input unchanged", async () => {
  const from = fixture.devtools.events.length
  const page = await openPage(fixture.devtools, fixture.url, DESKTOP, "light")
  try {
    const expected = await runPanelAction(page)
    await assertFoldedCard(page, expected)
    await openFieldsAndAssert(page)
    await openRawAndAssert(page, expected)
    assert.equal(receivedUserTexts().some((value) => typeof value === "string" && value.startsWith(expected)), true)
    const ordinaryText = "普通消息：今天 10 点开会"
    await sendOrdinaryMessage(page, ordinaryText)
    await assertOrdinaryMessage(page, ordinaryText)
    await assertDesktopThemes(page)
  } finally {
    await page.close()
  }
  assert.deepEqual(consoleErrors(fixture.devtools.events, from), [])
  await mobileScenario(fixture.devtools, fixture.url, "dark")
  await mobileScenario(fixture.devtools, fixture.url, "light")
  assert.deepEqual(fixture.llm.drained, [])
  await sleep(50)
})
