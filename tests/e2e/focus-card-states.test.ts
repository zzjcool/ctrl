import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { CHROME_PATH } from "../../src/web/experience.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { createActorFocus } from "../../src/memory/focus-actor-ledger.ts"
import { transitionFocus, upsertFocus } from "../../src/memory/focus.ts"
import { createQuestion } from "../../src/memory/questions.ts"
import { rmTree } from "../support/scratch.ts"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const NOW = "2026-12-21T04:00:00.000Z"
const STATE_LABELS: Record<string, string> = {
  open: "待做",
  waiting: "等待中",
  queued: "排队中",
  doing: "在跑",
  blocked: "等你处理",
  review: "待复核",
  done: "已完成",
  dropped: "已放弃",
  failed: "已失败",
}
const STATE_TONES: Record<string, string> = {
  open: "busy",
  waiting: "warn",
  queued: "busy",
  doing: "busy",
  blocked: "warn",
  review: "warn",
  done: "ok",
  dropped: "fail",
  failed: "fail",
}
const STATES = Object.keys(STATE_LABELS)
const STATE_ID: Record<string, string> = Object.fromEntries(STATES.map((state) => [state, `foc-card-${state}`]))
const STATE_TITLE: Record<string, string> = Object.fromEntries(STATES.map((state) => [state, `${STATE_LABELS[state]} 卡片`]))
const STATE_BODY: Record<string, string> = Object.fromEntries(STATES.map((state) => [state, `${STATE_LABELS[state]} 正文，用来验证卡片摘要与不溢出。`]))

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

interface Devtools {
  send: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<Record<string, unknown>>
  events: Array<{ method: string; params: Record<string, unknown> }>
}

function connect(socketUrl: string): Promise<Devtools> {
  return new Promise((resolve, reject) => {
    const events: Array<{ method: string; params: Record<string, unknown> }> = []
    let nextId = 0
    const pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>()
    const socket = new WebSocket(socketUrl)
    socket.addEventListener("error", () => reject(new Error("devtools socket failed")), { once: true })
    socket.addEventListener("message", (event: MessageEvent) => {
      const raw = typeof event.data === "string" ? event.data : Buffer.from(event.data as ArrayBuffer).toString("utf8")
      const message = JSON.parse(raw) as { id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { message?: string } }
      if (message.id === undefined) {
        if (message.method !== undefined) events.push({ method: message.method, params: message.params ?? {} })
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
      resolve({ send, events })
    })
  })
}

interface PageContext {
  devtools: Devtools
  sessionId: string
  evaluate: <T>(expression: string) => Promise<T>
  waitFor: (expression: string, timeoutMs?: number) => Promise<void>
}

function pageContext(devtools: Devtools, sessionId: string): PageContext {
  const evaluate = async <T>(expression: string): Promise<T> => {
    const reply = await devtools.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId)
    if (reply.exceptionDetails !== undefined) throw new Error(`page evaluation failed: ${JSON.stringify(reply.exceptionDetails).slice(0, 600)}`)
    return (reply.result as { value?: T } | undefined)?.value as T
  }
  const waitFor = async (expression: string, timeoutMs = 15_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (await evaluate<boolean>(`Boolean(${expression})`)) return
      await sleep(100)
    }
    throw new Error(`page never satisfied ${expression}`)
  }
  return { devtools, sessionId, evaluate, waitFor }
}

function consoleErrors(events: Array<{ method: string; params: Record<string, unknown> }>, from: number): string[] {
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

async function openPage(devtools: Devtools, url: string, width: number, height: number, mobile: boolean): Promise<{ sessionId: string; targetId: string; context: PageContext }> {
  const created = await devtools.send("Target.createTarget", { url: "about:blank" })
  const targetId = String(created.targetId ?? "")
  const attached = await devtools.send("Target.attachToTarget", { targetId, flatten: true })
  const sessionId = String(attached.sessionId ?? "")
  await devtools.send("Runtime.enable", {}, sessionId)
  await devtools.send("Page.enable", {}, sessionId)
  await devtools.send("Log.enable", {}, sessionId)
  await devtools.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile }, sessionId)
  if (mobile) await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, sessionId)
  const features = mobile
    ? [{ name: "hover", value: "none" }, { name: "pointer", value: "coarse" }]
    : [{ name: "hover", value: "hover" }, { name: "pointer", value: "fine" }]
  await devtools.send("Emulation.setEmulatedMedia", { media: "", features }, sessionId)
  const context = pageContext(devtools, sessionId)
  await devtools.send("Page.navigate", { url }, sessionId)
  await context.waitFor(`!document.getElementById('timeline')?.classList.contains('is-booting')`)
  return { sessionId, targetId, context }
}

function applyTheme(context: PageContext, theme: string): Promise<boolean> {
  return context.evaluate<boolean>(`(() => {
    document.documentElement.dataset.theme = ${JSON.stringify(theme)}
    document.documentElement.dataset.themeMode = ${JSON.stringify(theme)}
    return true
  })()`)
}

function seedFixtures(db: Parameters<typeof upsertFocus>[0], root: string, workspace: string): void {
  const now = new Date(NOW)
  const legacy = (state: string) => upsertFocus(db, { id: STATE_ID[state], title: STATE_TITLE[state], text: STATE_BODY[state], state: "open", accept: "验收", now })
  const move = (state: string, extra: Record<string, unknown>) => transitionFocus(db, {
    id: STATE_ID[state],
    state,
    system: true,
    systemKind: "internal-migration",
    systemReason: "e2e card state seed",
    now,
    ...extra,
  } as Parameters<typeof transitionFocus>[1])
  legacy("open")
  legacy("waiting")
  legacy("doing")
  move("doing", {})
  legacy("blocked")
  const blockedQuestion = createQuestion(db, { text: "等确认", focusId: STATE_ID.blocked, options: ["确认", "稍后"], now })
  move("blocked", { why: "等确认", blockedBy: [{ kind: "user", id: blockedQuestion.id, note: blockedQuestion.text }] })
  legacy("review")
  move("review", {})
  legacy("done")
  move("done", { evidence: ["做完"] })
  legacy("dropped")
  move("dropped", { reason: "不做了" })
  createActorFocus(db, { id: STATE_ID.queued, title: STATE_TITLE.queued, goal: STATE_BODY.queued, cwd: workspace, sessionDir: path.join(root, "focus", STATE_ID.queued), actorState: "queued", now: NOW })
}

function ensureFrontendStates(context: PageContext): Promise<boolean> {
  return context.evaluate<boolean>(`(async () => {
    const store = await import('/store.js')
    const focus = await import('/focus.js')
    const read = await import('/focus-read.js')
    const state = store.state
    const waiting = (Array.isArray(state.focus) ? state.focus : []).find((item) => item.id === ${JSON.stringify(STATE_ID.waiting)})
    if (waiting && waiting.state !== "waiting") waiting.state = "waiting"
    const parsed = read.readFocus({ items: [{ id: ${JSON.stringify(STATE_ID.failed)}, title: ${JSON.stringify(STATE_TITLE.failed)}, text: ${JSON.stringify(STATE_BODY.failed)}, state: "failed", updatedAt: ${JSON.stringify(NOW)}, unread: false }] })
    const failed = Array.isArray(parsed) ? parsed[0] : null
    const kept = (Array.isArray(state.focusDoneItems) ? state.focusDoneItems : []).filter((item) => item.id !== ${JSON.stringify(STATE_ID.failed)})
    state.focusDoneItems = failed === null ? kept : [...kept, failed]
    state.focusDoneOpen = true
    state.focusDoneLoaded = true
    state.focusDoneTotal = state.focusDoneItems.length
    focus.renderFocus()
    return true
  })()`)
}

interface CardFact {
  card: string
  state: string
  chip: string
  tone: string
  hasHead: boolean
  hasTitle: boolean
  hasBand: boolean
  hasActions: boolean
  hasLegacyBody: boolean
  hasLegacyDot: boolean
  background: string
  radius: string
  cardOverflow: number
  headOverflow: number
  bandOverflow: number
  docOverflow: number
  bodyOverflow: number
  right: number
  left: number
  viewport: number
}

function cardFacts(context: PageContext): Promise<Record<string, CardFact>> {
  return context.evaluate<Record<string, CardFact>>(`(() => {
    const cases = ${JSON.stringify(STATES.map((state) => [state, STATE_ID[state]]))}
    const out = {}
    for (const [state, id] of cases) {
      const card = document.querySelector('.focus-item[data-focus-id="' + id + '"]')
      if (!card) throw new Error('missing card for ' + state)
      const style = getComputedStyle(card)
      const head = card.querySelector('.focus-head')
      const band = card.querySelector('.focus-band')
      const chip = card.querySelector('.focus-state')
      const rect = card.getBoundingClientRect()
      out[state] = {
        card: card.dataset.card || '',
        state: card.dataset.state || '',
        chip: chip ? chip.textContent.trim() : '',
        tone: chip ? chip.getAttribute('data-chip') || '' : '',
        hasHead: Boolean(head),
        hasTitle: Boolean(card.querySelector('.focus-title')),
        hasBand: Boolean(band),
        hasActions: Boolean(card.querySelector('.focus-detail-open')) && Boolean(card.querySelector('.focus-agent-link')),
        hasLegacyBody: Boolean(card.querySelector('.focus-body')),
        hasLegacyDot: Boolean(card.querySelector('.focus-dot')),
        background: style.backgroundColor,
        radius: style.borderTopLeftRadius,
        cardOverflow: card.scrollWidth - card.clientWidth,
        headOverflow: head ? head.scrollWidth - head.clientWidth : 0,
        bandOverflow: band ? band.scrollWidth - band.clientWidth : 0,
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
        right: rect.right,
        left: rect.left,
        viewport: window.innerWidth,
      }
    }
    return out
  })()`)
}

interface SpacingFacts {
  listGaps: Record<string, string>
  listInnerGaps: Record<string, number[]>
  gaps: Array<{ from: string; to: string; gap: number }>
  headGaps: Array<{ head: string; gap: number }>
}

function spacingFacts(context: PageContext): Promise<SpacingFacts> {
  return context.evaluate<SpacingFacts>(`(() => {
    const cases = ${JSON.stringify(STATES.map((state) => [state, STATE_ID[state]]))}
    const cards = cases.map(([state, id]) => {
      const card = document.querySelector('.focus-item[data-focus-id="' + id + '"]')
      if (!card) throw new Error('missing spacing card for ' + state)
      const rect = card.getBoundingClientRect()
      return { state, top: rect.top, bottom: rect.bottom }
    }).sort((left, right) => left.top - right.top)
    const gaps = cards.slice(1).map((card, index) => ({
      from: cards[index].state,
      to: card.state,
      gap: Math.round((card.top - cards[index].bottom) * 10) / 10,
    }))
    const listIds = ['focus-wait', 'focus-run', 'focus-queued', 'focus-review', 'focus-list', 'focus-done-list']
    const listGaps = Object.fromEntries(listIds.map((id) => {
      const list = document.getElementById(id)
      if (!list) throw new Error('missing spacing list ' + id)
      return [id, getComputedStyle(list).gap]
    }))
    const listInnerGaps = Object.fromEntries(listIds.map((id) => {
      const rects = Array.from(document.getElementById(id)?.children ?? []).map((card) => card.getBoundingClientRect())
      return [id, rects.slice(1).map((rect, index) => Math.round((rect.top - rects[index].bottom) * 10) / 10)]
    }))
    const heads = [['focus-wait-head', 'focus-wait'], ['focus-run-head', 'focus-run'], ['focus-queued-head', 'focus-queued'], ['focus-review-head', 'focus-review'], ['focus-done-head', 'focus-done-list']]
    const headGaps = heads.flatMap(([headId, listId]) => {
      const head = document.getElementById(headId)
      const card = document.getElementById(listId)?.children[0]
      if (!head || head.hidden || !card) return []
      return [{ head: headId, gap: Math.round((card.getBoundingClientRect().top - head.getBoundingClientRect().bottom) * 10) / 10 }]
    })
    return { listGaps, listInnerGaps, gaps, headGaps }
  })()`)
}

async function verifyViewport(devtools: Devtools, url: string, width: number, height: number, mobile: boolean, theme: string): Promise<void> {
  const from = devtools.events.length
  const session = await openPage(devtools, `${url}#/focus`, width, height, mobile)
  const context = session.context
  try {
    await applyTheme(context, theme)
    await context.waitFor(`document.querySelector('.focus-item[data-focus-id="${STATE_ID.open}"]')`)
    await context.waitFor(`document.querySelector('.focus-item[data-focus-id="${STATE_ID.queued}"]')`)
    await context.waitFor(`document.querySelector('.focus-item[data-focus-id="${STATE_ID.doing}"]')`)
    await context.waitFor(`document.querySelector('.focus-item[data-focus-id="${STATE_ID.review}"]')`)
    await context.evaluate(`document.getElementById('focus-done-toggle').click()`)
    await context.waitFor(`document.querySelector('.focus-item[data-focus-id="${STATE_ID.done}"]')`)
    await context.waitFor(`document.querySelector('.focus-item[data-focus-id="${STATE_ID.dropped}"]')`)
    await ensureFrontendStates(context)
    await context.waitFor(`document.querySelector('.focus-item[data-focus-id="${STATE_ID.failed}"]')`)
    await context.waitFor(`document.querySelector('.focus-item[data-focus-id="${STATE_ID.waiting}"]')`)
    await sleep(200)
    const facts = await cardFacts(context)
    const spacing = await spacingFacts(context)
    const reference = facts.doing
    assert.ok(reference.background !== "" && reference.background !== "rgba(0, 0, 0, 0)", `${width}px ${theme} large card paints a background`)
    assert.notEqual(reference.radius, "0px", `${width}px ${theme} large card paints its radius`)
    for (const state of STATES) {
      const fact = facts[state]
      const label = STATE_LABELS[state]
      assert.equal(fact.card, "large", `${width}px ${theme} ${state} uses data-card=large`)
      assert.equal(fact.state, state, `${width}px ${theme} ${state} keeps its state`)
      assert.equal(fact.chip, label, `${width}px ${theme} ${state} names ${label}`)
      assert.equal(fact.tone, STATE_TONES[state], `${width}px ${theme} ${state} keeps its chip tone`)
      assert.equal(fact.hasHead, true, `${width}px ${theme} ${state} has a head`)
      assert.equal(fact.hasTitle, true, `${width}px ${theme} ${state} has a title`)
      assert.equal(fact.hasBand, true, `${width}px ${theme} ${state} has a band`)
      assert.equal(fact.hasActions, true, `${width}px ${theme} ${state} keeps 对话 and 详情`)
      assert.equal(fact.hasLegacyBody, false, `${width}px ${theme} ${state} has no bare row body`)
      assert.equal(fact.hasLegacyDot, false, `${width}px ${theme} ${state} has no bare row dot`)
      assert.equal(fact.background, reference.background, `${width}px ${theme} ${state} shares the large card background`)
      assert.equal(fact.radius, reference.radius, `${width}px ${theme} ${state} shares the large card radius`)
      assert.ok(fact.cardOverflow <= 0, `${width}px ${theme} ${state} card overflows by ${fact.cardOverflow}px`)
      assert.ok(fact.headOverflow <= 0, `${width}px ${theme} ${state} head overflows by ${fact.headOverflow}px`)
      assert.ok(fact.bandOverflow <= 0, `${width}px ${theme} ${state} band overflows by ${fact.bandOverflow}px`)
      assert.equal(fact.docOverflow, 0, `${width}px ${theme} ${state} document overflows`)
      assert.equal(fact.bodyOverflow, 0, `${width}px ${theme} ${state} body overflows`)
      assert.ok(fact.left >= -0.5 && fact.right <= fact.viewport + 0.5, `${width}px ${theme} ${state} card stays in the viewport`)
    }
    for (const [list, gap] of Object.entries(spacing.listGaps)) assert.equal(gap, "12px", `${width}px ${theme} ${list} uses the 12px card track`)
    for (const [list, gaps] of Object.entries(spacing.listInnerGaps)) {
      for (const gap of gaps) assert.equal(gap, 12, `${width}px ${theme} ${list} cards share the 12px track, got ${gap}px`)
    }
    for (const pair of spacing.gaps) assert.ok(pair.gap >= 12, `${width}px ${theme} ${pair.from}->${pair.to} has only ${pair.gap}px between cards`)
    assert.equal(spacing.gaps.find((pair) => pair.from === "review")?.gap, 12, `${width}px ${theme} review->next keeps the 12px group gap`)
    assert.equal(spacing.gaps.find((pair) => pair.from === "open" && pair.to === "waiting")?.gap, 12, `${width}px ${theme} open->waiting keeps the 12px track`)
    for (const head of spacing.headGaps) assert.equal(head.gap, 8, `${width}px ${theme} ${head.head} clears its cards by 8px`)
    assert.ok(spacing.headGaps.length >= 3, `${width}px ${theme} checks the visible group headings`)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${width}px ${theme} console has errors`)
  } finally {
    await devtools.send("Target.closeTarget", { targetId: session.targetId })
  }
}

test("every focus state renders the large card at 1280 and 390 in light and dark with no overflow", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-focus-card-states-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-focus-card-states-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-focus-card-states-chrome-"))
  let running: RunningServer | null = null
  const port = await freePort()
  const chrome = spawn(
    CHROME_PATH,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--hide-scrollbars",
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
  try {
    running = await startServer({
      root,
      agent: "focus-card-states-e2e",
      workspace,
      port: 0,
      host: "127.0.0.1",
      dream: false,
      scheduler: { enabled: false },
    })
    const db = running.ctx.memory.handle()
    assert.ok(db)
    seedFixtures(db, root, workspace)
    const devtools = await connect(await waitForSocket(port))
    const url = `http://127.0.0.1:${running.port}/`
    for (const [width, height, mobile] of [[1280, 900, false], [390, 844, true]] as const) {
      for (const theme of ["light", "dark"]) {
        await verifyViewport(devtools, url, width, height, mobile, theme)
      }
    }
  } finally {
    chrome.kill("SIGTERM")
    await Promise.race([new Promise((resolve) => chrome.once("exit", () => resolve(true))), sleep(5_000)])
    if (chrome.exitCode === null) chrome.kill("SIGKILL")
    if (running !== null) await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
})
