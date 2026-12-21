import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { CHROME_PATH } from "../../src/web/experience.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { createActorFocus, updateActorFocusStatus } from "../../src/memory/focus-actor-ledger.ts"
import { rmTree } from "../support/scratch.ts"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const ROLE_ID = "foc-e2e-role"
const PLAIN_ID = "foc-e2e-plain"
const ROLE_NAME = "MQTT 专家"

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
    if (reply.exceptionDetails !== undefined) throw new Error(`page evaluation failed: ${expression}`)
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

interface CardFacts {
  docOverflow: number
  bodyOverflow: number
  cardOverflow: number
  headOverflow: number
  roleText: string
  roleInsideHead: boolean
  roleBeforeState: boolean
  roleHeight: number
  stateHeight: number
  cardHeight: number
  hiddenRoleHeight: number
  headHeight: number
  hiddenHeadHeight: number
  titleWidth: number
  roleInViewport: boolean
  contrast: number
  plainRoleCount: number
  plainHasState: boolean
  titleSize: string
  roleSize: string
  stateSize: string
  textSize: string
  bandSize: string
}

function cardFacts(context: PageContext): Promise<CardFacts> {
  return context.evaluate<CardFacts>(`(() => {
    const card = document.querySelector('.focus-item[data-focus-id="${ROLE_ID}"]')
    if (!card) throw new Error("role card missing")
    const head = card.querySelector('.focus-head')
    const role = card.querySelector('.focus-role')
    const state = card.querySelector('.focus-state')
    const title = card.querySelector('.focus-title')
    const plain = document.querySelector('.focus-item[data-focus-id="${PLAIN_ID}"]')
    const parse = (value) => {
      const parts = String(value).match(/[0-9.]+/g) || []
      return parts.slice(0, 3).map(Number)
    }
    const lum = (rgb) => {
      const values = rgb.map((v) => {
        const c = v / 255
        return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
      })
      return 0.2126 * values[0] + 0.7152 * values[1] + 0.0722 * values[2]
    }
    const background = (node) => {
      for (let current = node; current; current = current.parentElement) {
        const raw = getComputedStyle(current).backgroundColor
        const parts = String(raw).match(/[0-9.]+/g) || []
        if (parts.length >= 3 && (parts.length < 4 || Number(parts[3]) > 0.1)) return raw
      }
      return 'rgb(255, 255, 255)'
    }
    const cardBox = card.getBoundingClientRect()
    const headBox = head.getBoundingClientRect()
    const roleBox = role.getBoundingClientRect()
    const stateBox = state.getBoundingClientRect()
    const titleBox = title.getBoundingClientRect()
    const colors = getComputedStyle(role)
    const l1 = lum(parse(colors.color))
    const l2 = lum(parse(background(card)))
    const contrast = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
    const cardHeight = cardBox.height
    const headHeight = headBox.height
    const sizeOf = (node) => node ? getComputedStyle(node).fontSize : ''
    const titleSize = sizeOf(title)
    const roleSize = sizeOf(role)
    const stateSize = sizeOf(state)
    const textSize = sizeOf(card.querySelector('.focus-text'))
    const bandSize = sizeOf(card.querySelector('.focus-band'))
    role.style.display = 'none'
    const hiddenRoleHeight = card.getBoundingClientRect().height
    const hiddenHeadHeight = head.getBoundingClientRect().height
    role.style.display = ''
    return {
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      cardOverflow: card.scrollWidth - card.clientWidth,
      headOverflow: head.scrollWidth - head.clientWidth,
      roleText: role.textContent,
      roleInsideHead: roleBox.top >= headBox.top - 1 && roleBox.bottom <= headBox.bottom + 1,
      roleBeforeState: roleBox.right <= stateBox.left + 1,
      roleHeight: roleBox.height,
      stateHeight: stateBox.height,
      cardHeight,
      hiddenRoleHeight,
      headHeight,
      hiddenHeadHeight,
      titleWidth: titleBox.width,
      roleInViewport: roleBox.left >= 0 && roleBox.right <= window.innerWidth + 0.5,
      contrast,
      plainRoleCount: plain ? plain.querySelectorAll('.focus-role').length : -1,
      plainHasState: Boolean(plain && plain.querySelector('.focus-state')),
      titleSize,
      roleSize,
      stateSize,
      textSize,
      bandSize,
    }
  })()`)
}

interface DetailFacts {
  docOverflow: number
  bodyOverflow: number
  roleText: string
  roleInsideHead: boolean
  roleHeight: number
  badgeHeight: number
  headHeight: number
  hiddenHeadHeight: number
  roleInViewport: boolean
  contrast: number
  linkThere: boolean
  plainRoleCount: number
}

function detailFacts(context: PageContext): Promise<DetailFacts> {
  return context.evaluate<DetailFacts>(`(() => {
    const detail = document.getElementById('focus-detail')
    const head = detail.querySelector('.focus-detail-head')
    const role = detail.querySelector('.focus-detail-role')
    const badge = document.getElementById('focus-detail-badge')
    const link = detail.querySelector('.focus-detail-agent-link')
    if (!role) throw new Error("detail role missing")
    const parse = (value) => {
      const parts = String(value).match(/[0-9.]+/g) || []
      return parts.slice(0, 3).map(Number)
    }
    const lum = (rgb) => {
      const values = rgb.map((v) => {
        const c = v / 255
        return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
      })
      return 0.2126 * values[0] + 0.7152 * values[1] + 0.0722 * values[2]
    }
    const background = (node) => {
      for (let current = node; current; current = current.parentElement) {
        const raw = getComputedStyle(current).backgroundColor
        const parts = String(raw).match(/[0-9.]+/g) || []
        if (parts.length >= 3 && (parts.length < 4 || Number(parts[3]) > 0.1)) return raw
      }
      return 'rgb(255, 255, 255)'
    }
    const headBox = head.getBoundingClientRect()
    const roleBox = role.getBoundingClientRect()
    const badgeBox = badge.getBoundingClientRect()
    const colors = getComputedStyle(role)
    const l1 = lum(parse(colors.color))
    const l2 = lum(parse(background(role)))
    const contrast = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
    const headHeight = headBox.height
    role.style.display = 'none'
    const hiddenHeadHeight = head.getBoundingClientRect().height
    role.style.display = ''
    return {
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      roleText: role.textContent,
      roleInsideHead: roleBox.top >= headBox.top - 1 && roleBox.bottom <= headBox.bottom + 1,
      roleHeight: roleBox.height,
      badgeHeight: badgeBox.height,
      headHeight,
      hiddenHeadHeight,
      roleInViewport: roleBox.left >= 0 && roleBox.right <= window.innerWidth + 0.5,
      contrast,
      linkThere: Boolean(link),
      plainRoleCount: 0,
    }
  })()`)
}

async function verifyViewport(devtools: Devtools, url: string, width: number, height: number, mobile: boolean, theme: string): Promise<void> {
  const from = devtools.events.length
  const session = await openPage(devtools, `${url}#/focus`, width, height, mobile)
  const context = session.context
  try {
    await applyTheme(context, theme)
    await context.waitFor(`document.querySelector('.focus-item[data-focus-id="${ROLE_ID}"] .focus-role')`)
    await context.waitFor(`document.querySelector('.focus-item[data-focus-id="${PLAIN_ID}"]')`)
    await sleep(200)
    const facts = await cardFacts(context)
    assert.equal(facts.roleText, ROLE_NAME, `${width}px ${theme} list names the role`)
    assert.equal(facts.docOverflow, 0, `${width}px ${theme} document overflows`)
    assert.equal(facts.bodyOverflow, 0, `${width}px ${theme} body overflows`)
    assert.equal(facts.cardOverflow, 0, `${width}px ${theme} card overflows`)
    assert.equal(facts.headOverflow, 0, `${width}px ${theme} head overflows`)
    assert.equal(facts.roleInsideHead, true, `${width}px ${theme} role chip stays inside the title row`)
    assert.equal(facts.roleBeforeState, true, `${width}px ${theme} role chip sits before the state chip on one line`)
    assert.ok(facts.roleHeight <= facts.stateHeight + 0.5, `${width}px ${theme} role chip is no taller than the state chip`)
    assert.ok(Math.abs(facts.cardHeight - facts.hiddenRoleHeight) <= 0.5, `${width}px ${theme} role chip adds no card height`)
    assert.ok(Math.abs(facts.headHeight - facts.hiddenHeadHeight) <= 0.5, `${width}px ${theme} role chip adds no head height`)
    assert.ok(facts.titleWidth > 40, `${width}px ${theme} title keeps room to truncate`)
    assert.equal(facts.roleInViewport, true, `${width}px ${theme} role chip stays inside the viewport`)
    assert.ok(facts.contrast >= 4.5, `${width}px ${theme} role contrast ${facts.contrast.toFixed(2)}`)
    assert.equal(facts.plainRoleCount, 0, `${width}px ${theme} plain focus draws no role chip`)
    assert.equal(facts.plainHasState, true, `${width}px ${theme} plain focus keeps its state chip`)
    assert.equal(facts.titleSize, "16px", `${width}px ${theme} card title steps down to --text-body`)
    assert.equal(facts.roleSize, "12px", `${width}px ${theme} role chip stays on --text-micro`)
    assert.equal(facts.stateSize, "12px", `${width}px ${theme} state chip steps down to --text-micro`)
    assert.equal(facts.textSize, "12px", `${width}px ${theme} summary steps down to --text-micro`)
    assert.equal(facts.bandSize, "12px", `${width}px ${theme} card band steps down to --text-micro`)
    assert.ok(Math.abs(facts.roleHeight - facts.stateHeight) <= 0.5, `${width}px ${theme} role and state chips share one compact height`)
    assert.ok(facts.cardHeight <= (mobile ? 140 : 110), `${width}px ${theme} card stays compact at ${facts.cardHeight.toFixed(1)}px`)
    await context.evaluate(`(() => { location.hash = '#/focus/${ROLE_ID}'; return true })()`)
    await context.waitFor(`!document.getElementById('focus-detail').hidden && document.querySelector('.focus-detail-role')`)
    await sleep(200)
    const detail = await detailFacts(context)
    assert.equal(detail.roleText, ROLE_NAME, `${width}px ${theme} detail names the role`)
    assert.equal(detail.docOverflow, 0, `${width}px ${theme} detail overflows`)
    assert.equal(detail.bodyOverflow, 0, `${width}px ${theme} detail body overflows`)
    assert.equal(detail.roleInsideHead, true, `${width}px ${theme} detail role stays in the head row`)
    assert.ok(detail.roleHeight <= detail.badgeHeight + 0.5, `${width}px ${theme} detail role is no taller than the state badge`)
    assert.ok(Math.abs(detail.headHeight - detail.hiddenHeadHeight) <= 0.5, `${width}px ${theme} detail role adds no header height`)
    assert.equal(detail.roleInViewport, true, `${width}px ${theme} detail role stays inside the viewport`)
    assert.ok(detail.contrast >= 4.5, `${width}px ${theme} detail role contrast ${detail.contrast.toFixed(2)}`)
    assert.equal(detail.linkThere, true, `${width}px ${theme} detail keeps the agent link inline`)
    await context.evaluate(`(() => { location.hash = '#/focus/${PLAIN_ID}'; return true })()`)
    await context.waitFor(`document.getElementById('focus-detail-title')?.textContent === 'Plain focus'`)
    const plainDetail = await context.evaluate<number>(`document.querySelectorAll('#focus-detail .focus-role, #focus-detail .focus-detail-role').length`)
    assert.equal(plainDetail, 0, `${width}px ${theme} plain detail draws no role placeholder`)
    assert.equal(await context.evaluate<boolean>(`Boolean(document.querySelector('#focus-detail .focus-agent-link'))`), true)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${width}px ${theme} console has errors`)
  } finally {
    await devtools.send("Target.closeTarget", { targetId: session.targetId })
  }
}

test("focus role chips stay inline in the list and detail without adding rows at 1280 and 390 in both themes", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-focus-role-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-focus-role-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-focus-role-chrome-"))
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
      `--user-data-dir=${profile}`,
      `--remote-debugging-port=${port}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  )
  try {
    running = await startServer({
      root,
      agent: "focus-role-e2e",
      workspace,
      port: 0,
      host: "127.0.0.1",
      dream: false,
      scheduler: { enabled: false },
    })
    const db = running.ctx.memory.handle()
    assert.ok(db)
    createActorFocus(db, {
      id: ROLE_ID,
      title: "角色卡片",
      goal: "验证角色名 inline 展示且不新增行",
      cwd: workspace,
      sessionDir: path.join(root, "focus", ROLE_ID),
      roleId: "role-mqtt",
      roleName: ROLE_NAME,
      now: "2026-12-20T02:00:00.000Z",
    })
    updateActorFocusStatus(db, ROLE_ID, "running")
    createActorFocus(db, {
      id: PLAIN_ID,
      title: "Plain focus",
      goal: "没有指定角色的普通 focus",
      cwd: workspace,
      sessionDir: path.join(root, "focus", PLAIN_ID),
      now: "2026-12-20T01:00:00.000Z",
    })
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
