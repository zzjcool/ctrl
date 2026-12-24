import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent"
import { createActorFocus, updateActorFocusStatus } from "../../src/memory/focus-actor-ledger.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { agentHome } from "../../src/server/agents.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { DaemonFocusActorRuntime } from "../../src/runtime/focus-client.ts"
import { startFocusDaemon } from "../../src/runtime/focus-daemon.ts"
import { focusRuntimeSocketPath } from "../../src/runtime/focus-protocol.ts"
import { createEchoFocusSessionFactory } from "../../src/runtime/focus-session.ts"
import { resolveFocusDaemonBuildId } from "../../src/runtime/focus-build.ts"
import type { WorkerRunSpec, WorkerSessionLike } from "../../src/runtime/inprocess-worker.ts"
import {
  closeChrome,
  consoleErrors,
  connect,
  freePort,
  openPage,
  sleep,
  spawnChrome,
  waitForSocket,
  type Devtools,
  type PageContext,
  type Viewport,
} from "../support/cdp-page.ts"
import { rmTree } from "../support/scratch.ts"

const AGENT = "focus-worker-rate"
const WORKER_FOCUS = "foc-rate-worker"
const IDLE_FOCUS = "foc-rate-idle"
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false }
const MOBILE: Viewport = { width: 390, height: 844, mobile: true }
const STATS_TIP_ID = "focus-card-stats-tip"

class StreamingWorkerSession implements WorkerSessionLike {
  private readonly spec: WorkerRunSpec
  private readonly steps: number
  private readonly listeners = new Set<(event: AgentSessionEvent) => void>()
  private aborted = false

  constructor(spec: WorkerRunSpec) {
    this.spec = spec
    this.steps = spec.task.includes("long") ? 5 : 3
  }

  subscribe(listener: (event: AgentSessionEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(record: Record<string, unknown>): void {
    for (const listener of [...this.listeners]) listener(record as unknown as AgentSessionEvent)
  }

  async prompt(): Promise<void> {
    this.emit({ type: "turn_start" })
    for (let step = 0; step < this.steps && !this.aborted; step += 1) {
      for (let index = 0; index < 6 && !this.aborted; index += 1) {
        await sleep(150)
        if (this.aborted) break
        this.emit({
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", delta: `${this.spec.jobId}:${step}:${index}:${"x".repeat(64)}\n` },
        })
      }
      if (this.aborted) break
      this.emit({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: `step ${step}` }],
          usage: { input: 20, output: 200, cacheRead: 0, cacheWrite: 0 },
          model: "fake-model",
        },
      })
      await sleep(40)
    }
    this.emit({ type: "turn_end" })
  }

  async steer(): Promise<void> {}

  async followUp(): Promise<void> {}

  async abort(): Promise<void> {
    this.aborted = true
  }

  dispose(): void {
    this.listeners.clear()
  }
}

interface StatsRows {
  rate: string
  tokens: string
  elapsed: string
  visible: boolean
  overflow: number
}

interface Fixture {
  root: string
  workspace: string
  profile: string
  home: string
  dbPath: string
  running: RunningServer
  daemon: Awaited<ReturnType<typeof startFocusDaemon>>
  workerClient: DaemonFocusActorRuntime
}

interface Case {
  name: string
  viewport: Viewport
  theme: "light" | "dark"
  reload: boolean
}

function parseRate(text: string): number {
  const match = /(\d+(?:\.\d+)?)\s*(k?)\s*tok\/s/u.exec(text)
  if (!match) return 0
  const value = Number(match[1])
  return match[2] === "k" ? value * 1000 : value
}

function parseTokens(text: string): number {
  const match = /(\d+(?:\.\d+)?)\s*(M|k)?\s*tok/u.exec(text)
  if (!match) return 0
  const value = Number(match[1])
  if (match[2] === "M") return value * 1_000_000
  if (match[2] === "k") return value * 1_000
  return value
}

async function openFixture(): Promise<Fixture> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-rate-e2e-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-rate-e2e-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-rate-e2e-chrome-"))
  const home = agentHome(root, AGENT)
  mkdirSync(home, { recursive: true })
  const dbPath = memoryDbPath(home)
  const seedDb = openMemoryDb(dbPath)
  seedDb.close()
  const socketPath = focusRuntimeSocketPath(home)
  const daemon = await startFocusDaemon({
    socketPath,
    agentHome: home,
    buildId: resolveFocusDaemonBuildId(),
    sessionFactory: createEchoFocusSessionFactory(),
    workerFactory: async ({ spec }) => new StreamingWorkerSession(spec),
  })
  const running = await startServer({
    root,
    agent: AGENT,
    workspace,
    port: 0,
    host: "127.0.0.1",
    dream: false,
    scheduler: { enabled: false },
  })
  const db = running.ctx.memory.handle()
  assert.ok(db)
  const now = Date.now()
  createActorFocus(db, {
    id: WORKER_FOCUS,
    title: "Worker 实时速率",
    goal: "验证仅 worker 输出 token 时焦点当前速率实时上升、多 worker 叠加、总量同步增长并衰减到零。",
    cwd: workspace,
    sessionDir: path.join(root, "focus", WORKER_FOCUS),
    stages: ["输出", "验收"],
    stageCurrent: "输出",
    now: new Date(now - 30_000).toISOString(),
  })
  updateActorFocusStatus(db, WORKER_FOCUS, "running")
  createActorFocus(db, {
    id: IDLE_FOCUS,
    title: "无 Worker 的空闲 Focus",
    goal: "验证不同 Focus 的速率窗口互不串联。",
    cwd: workspace,
    sessionDir: path.join(root, "focus", IDLE_FOCUS),
    stages: ["输出"],
    stageCurrent: "输出",
    now: new Date(now - 20_000).toISOString(),
  })
  updateActorFocusStatus(db, IDLE_FOCUS, "running")
  const serviceRuntime = (running.ctx.focusActors as unknown as { deps?: { runtime?: DaemonFocusActorRuntime } })?.deps?.runtime
  assert.ok(serviceRuntime instanceof DaemonFocusActorRuntime, "the server focus runtime is wired")
  await serviceRuntime.pingDaemon()
  const workerClient = new DaemonFocusActorRuntime({ agentHome: home, socketPath, buildId: resolveFocusDaemonBuildId() })
  await workerClient.pingDaemon()
  return { root, workspace, profile, home, dbPath, running, daemon, workerClient }
}

async function closeFixture(fixture: Fixture, chrome: ReturnType<typeof spawnChrome>): Promise<void> {
  await closeChrome(chrome)
  await fixture.workerClient.close()
  await fixture.running.close()
  await fixture.daemon.close().catch(() => undefined)
  await rmTree(fixture.root)
  await rmTree(fixture.workspace)
  await rmTree(fixture.profile)
}

async function startWorker(fixture: Fixture, focusId: string, tag: string, long: boolean): Promise<string> {
  const jobId = `rate-${tag}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
  const dir = path.join(fixture.root, "jobs", jobId)
  mkdirSync(path.dirname(path.join(dir, "out.log")), { recursive: true })
  await fixture.workerClient.workerRequest("worker_start", {
    spec: {
      jobId,
      focusId,
      cwd: fixture.workspace,
      task: long ? "long stream" : "stream",
      readOnly: false,
      sessionDir: path.join(dir, "pi"),
      logPath: path.join(dir, "out.log"),
      memoryDbPath: fixture.dbPath,
    },
  })
  return jobId
}

async function apiTps(running: RunningServer, focusId: string): Promise<number> {
  const response = await fetch(`${running.url}/api/v1/focus/${encodeURIComponent(focusId)}/stats`)
  assert.equal(response.status, 200)
  const payload = (await response.json()) as { stats?: { tps?: number | null } }
  return typeof payload.stats?.tps === "number" ? payload.stats.tps : 0
}

async function waitApiTps(running: RunningServer, focusId: string, predicate: (tps: number) => boolean, timeoutMs: number): Promise<number> {
  const deadline = Date.now() + timeoutMs
  let last = 0
  while (Date.now() < deadline) {
    last = await apiTps(running, focusId)
    if (predicate(last)) return last
    await sleep(80)
  }
  assert.fail(`focus ${focusId} tps never satisfied predicate, last=${last}`)
}

async function pointOf(page: PageContext, selector: string, scroll = true): Promise<{ x: number; y: number }> {
  const point = await page.evaluate<{ x: number; y: number } | null>(`(async () => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (!node) return null
    if (${scroll ? "true" : "false"} && typeof node.scrollIntoView === "function") {
      node.scrollIntoView({ block: "center", behavior: "instant" })
      await new Promise((resolve) => setTimeout(resolve, 80))
    }
    const rect = node.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    return { x: Math.round(rect.left + rect.width * 0.5), y: Math.round(rect.top + rect.height * 0.5) }
  })()`)
  assert.ok(point, `missing visible element for ${selector}`)
  return point
}

async function tap(devtools: Devtools, page: PageContext, point: { x: number; y: number }): Promise<void> {
  await devtools.send(
    "Input.dispatchTouchEvent",
    { type: "touchStart", touchPoints: [{ x: point.x, y: point.y, id: 1, radiusX: 4, radiusY: 4, force: 1 }] },
    page.sessionId,
  )
  await sleep(60)
  await devtools.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, page.sessionId)
  await sleep(140)
}

async function clickPoint(devtools: Devtools, page: PageContext, point: { x: number; y: number }, mobile: boolean): Promise<void> {
  if (mobile) {
    await tap(devtools, page, point)
    return
  }
  await devtools.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y }, page.sessionId)
  await sleep(30)
  await devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 }, page.sessionId)
  await devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 }, page.sessionId)
  await sleep(180)
}

async function revealWork(page: PageContext, mobile: boolean, focusId: string): Promise<void> {
  const ready = `!document.getElementById("work").hidden && document.querySelector('.focus-item[data-focus-id="${focusId}"]')?.getBoundingClientRect().width > 0`
  if (await page.evaluate<boolean>(`Boolean(${ready})`)) {
    await sleep(120)
    return
  }
  if (mobile) {
    const toggle = await pointOf(page, "#panel-toggle")
    await tap(page.devtools, page, toggle)
    await page.waitFor("document.body.classList.contains('panel-open')", 5000)
    await sleep(260)
  }
  const entry = await pointOf(page, '[data-work-open="focus"]')
  await clickPoint(page.devtools, page, entry, mobile)
  await page.waitFor(ready, 10000)
  await sleep(360)
}

function readStats(page: PageContext): Promise<StatsRows> {
  return page.evaluate<StatsRows>(`(() => {
    const tip = document.getElementById(${JSON.stringify(STATS_TIP_ID)})
    const rows = tip ? Array.from(tip.querySelectorAll(".focus-stats-row")) : []
    const value = (key) => {
      const node = rows.find((row) => String(row.querySelector(".focus-stats-key")?.textContent || "") === key)
      return String(node?.querySelector(".focus-stats-value")?.textContent || "")
    }
    const rect = tip ? tip.getBoundingClientRect() : { width: 0, height: 0 }
    return {
      rate: value("当前速率"),
      tokens: value("已消耗"),
      elapsed: value("已执行"),
      visible: Boolean(tip) && tip.hidden !== true && rect.width > 0 && rect.height > 0,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  })()`)
}

async function waitStats(page: PageContext, predicate: (rows: StatsRows) => boolean, label: string, timeoutMs: number): Promise<StatsRows> {
  const deadline = Date.now() + timeoutMs
  let last: StatsRows = { rate: "", tokens: "", elapsed: "", visible: false, overflow: 0 }
  while (Date.now() < deadline) {
    last = await readStats(page)
    if (last.visible && predicate(last)) return last
    await sleep(120)
  }
  assert.fail(`${label} never satisfied, last=${JSON.stringify(last)}`)
}

async function openStats(page: PageContext, mobile: boolean, focusId: string): Promise<StatsRows> {
  const chip = await pointOf(page, `li.focus-item[data-focus-id="${focusId}"] .focus-state`)
  await clickPoint(page.devtools, page, chip, mobile)
  return await waitStats(page, (rows) => rows.visible && rows.rate !== "", `stats popover for ${focusId}`, 4000)
}

async function runCase(
  devtools: Devtools,
  fixture: Fixture,
  scenario: Case,
  shotsDir: string,
): Promise<void> {
  const errorsFrom = devtools.events.length
  const page = await openPage(devtools, fixture.running.url, scenario.viewport, scenario.theme)
  try {
    if (scenario.viewport.mobile) {
      await devtools.send(
        "Emulation.setDeviceMetricsOverride",
        { width: scenario.viewport.width, height: scenario.viewport.height, deviceScaleFactor: 3, mobile: true },
        page.sessionId,
      )
    }
    await revealWork(page, scenario.viewport.mobile, WORKER_FOCUS)
    const initial = await openStats(page, scenario.viewport.mobile, WORKER_FOCUS)
    assert.equal(initial.rate, "0 tok/s", `${scenario.name} starts idle at zero rate`)
    const beforeTokens = parseTokens(initial.tokens)
    assert.equal(await apiTps(fixture.running, IDLE_FOCUS), 0, `${scenario.name} idle focus has no rate`)
    await startWorker(fixture, WORKER_FOCUS, `${scenario.name}-a`, true)
    const mid = await waitStats(
      page,
      (rows) => parseTokens(rows.tokens) > beforeTokens,
      `${scenario.name} worker tokens appear in focus total`,
      7000,
    )
    if (shotsDir !== "") await page.screenshot(path.join(shotsDir, `${scenario.name}-active-worker.png`))
    const rate1 = parseRate(mid.rate)
    assert.ok(rate1 > 0, `${scenario.name} worker-only token stream must raise current rate above zero, got ${mid.rate}`)
    const api1 = await waitApiTps(fixture.running, WORKER_FOCUS, (tps) => tps > 0, 2000)
    assert.ok(api1 > 0, `${scenario.name} stats API exposes live worker rate`)
    assert.equal(await apiTps(fixture.running, IDLE_FOCUS), 0, `${scenario.name} another focus never inherits worker rate`)
    await startWorker(fixture, WORKER_FOCUS, `${scenario.name}-b`, false)
    const peak = await waitApiTps(fixture.running, WORKER_FOCUS, (tps) => tps > api1 * 1.35, 4000)
    assert.ok(peak > api1, `${scenario.name} a second worker adds its output rate (${api1} -> ${peak})`)
    const boosted = await waitStats(
      page,
      (rows) => parseRate(rows.rate) > 0,
      `${scenario.name} UI keeps live rate with parallel workers`,
      4000,
    )
    if (shotsDir !== "") await page.screenshot(path.join(shotsDir, `${scenario.name}-multi-worker.png`))
    assert.ok(parseRate(boosted.rate) > 0, `${scenario.name} UI shows positive rate with two workers`)
    assert.ok(parseTokens(boosted.tokens) > beforeTokens, `${scenario.name} total tokens keep growing with workers`)
    assert.equal(boosted.overflow, 0, `${scenario.name} stats popover causes no horizontal overflow`)
    if (scenario.reload) {
      await page.evaluate("window.__rateReloadMarker = true; location.reload()")
      await page.waitFor(
        `typeof window.__rateReloadMarker === "undefined" && Boolean(document.getElementById("composer")) && !document.getElementById("timeline").classList.contains("is-booting")`,
        20000,
      )
      await sleep(320)
      await revealWork(page, scenario.viewport.mobile, WORKER_FOCUS)
      const reloaded = await openStats(page, scenario.viewport.mobile, WORKER_FOCUS)
      assert.ok(parseRate(reloaded.rate) > 0, `${scenario.name} rate recovers after page refresh, got ${reloaded.rate}`)
    }
    const idle = await waitStats(
      page,
      (rows) => rows.rate === "0 tok/s",
      `${scenario.name} worker rate decays to zero`,
      scenario.reload ? 14000 : 12000,
    )
    if (shotsDir !== "") await page.screenshot(path.join(shotsDir, `${scenario.name}-decayed-zero.png`))
    assert.ok(parseTokens(idle.tokens) > beforeTokens, `${scenario.name} consumed tokens remain after rate decays`)
    assert.deepEqual(consoleErrors(devtools.events, errorsFrom), [], `${scenario.name} logs no console errors`)
  } finally {
    await page.close().catch(() => undefined)
  }
}

test("focus current rate tracks worker-only streaming, parallel workers, refresh and idle decay across themes and viewports", { timeout: 180_000 }, async () => {
  const fixture = await openFixture()
  const port = await freePort()
  const chrome = spawnChrome(fixture.profile, port)
  const devtools = await connect(await waitForSocket(port))
  const shotsDir = process.env.CTRL_RATE_SHOTS_DIR?.trim() ?? ""
  try {
    const cases: Case[] = [
      { name: "desktop-light", viewport: DESKTOP, theme: "light", reload: true },
      { name: "desktop-dark", viewport: DESKTOP, theme: "dark", reload: false },
      { name: "mobile-light", viewport: MOBILE, theme: "light", reload: false },
      { name: "mobile-dark", viewport: MOBILE, theme: "dark", reload: false },
    ]
    for (const scenario of cases) await runCase(devtools, fixture, scenario, shotsDir)
  } finally {
    devtools.close()
    await closeFixture(fixture, chrome)
  }
})
