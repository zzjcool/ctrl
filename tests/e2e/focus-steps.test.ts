import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { createActorFocus, updateActorFocusState } from "../../src/memory/focus-actor-ledger.ts"
import { memoryDbPath, openMemoryDb } from "../../src/memory/db.ts"
import { recordLlmRequest } from "../../src/memory/llm-requests.ts"
import { agentHome } from "../../src/server/agents.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { startFocusDaemon } from "../../src/runtime/focus-daemon.ts"
import { focusRuntimeSocketPath } from "../../src/runtime/focus-protocol.ts"
import type { FocusSessionBackend, FocusSessionFactory } from "../../src/runtime/focus-session.ts"
import type { FocusActorMessage } from "../../src/ports/focus-actor.ts"
import { resolveFocusDaemonBuildId } from "../../src/runtime/focus-build.ts"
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
import { rmTree } from "../support/scratch.ts"

const AGENT = "focus-steps-e2e"
const HISTORY_ID = "foc-steps-history"
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false }
const MOBILE: Viewport = { width: 390, height: 844, mobile: true }
const HISTORY_STEPS = 147
const HISTORY_CALLS = 235
const LIVE_STEPS = 12
const LIVE_ADDED = 4

class StepFocusSession implements FocusSessionBackend {
  private readonly listeners = new Set<(event: { kind: any; data: Record<string, unknown> }) => void>()
  private disposed = false
  private busy = false

  subscribe(listener: (event: { kind: any; data: Record<string, unknown> }) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(kind: string, data: Record<string, unknown>): void {
    for (const listener of [...this.listeners]) listener({ kind, data })
  }

  async prompt(message: FocusActorMessage): Promise<void> {
    if (this.disposed) throw new Error("step session disposed")
    if (this.busy) return
    this.busy = true
    try {
      this.emit("turn_start", { messageId: message.id, mode: message.mode })
      for (let index = 0; index < LIVE_ADDED && !this.disposed; index += 1) {
        this.emit("progress", { phase: "step_start" })
        this.emit("text", { text: `step ${index + 1}`, messageId: message.id })
        await sleep(index === 0 ? 3500 : 650)
        if (this.disposed) return
        this.emit("usage", { promptTokens: 20, completionTokens: 10, cachedTokens: 0, model: "fake-step-model" })
      }
      if (!this.disposed) this.emit("turn_end", { messageId: message.id })
    } finally {
      this.busy = false
    }
  }

  async steer(): Promise<void> {}

  async followUp(): Promise<void> {}

  isBusy(): boolean {
    return this.busy
  }

  clearQueue(): void {}

  async abort(): Promise<void> {
    if (!this.busy) return
    this.busy = false
    this.emit("turn_end", { aborted: true })
  }

  dispose(): void {
    this.disposed = true
    this.busy = false
    this.listeners.clear()
  }
}

const stepSessionFactory: FocusSessionFactory = {
  create: async () => new StepFocusSession(),
}

interface Fixture {
  root: string
  workspace: string
  profile: string
  running: RunningServer
  daemon: Awaited<ReturnType<typeof startFocusDaemon>>
}

interface StepObservation {
  ribbon: string
  steps: number
  calls: number
  ribbonTitle: string
  statTitle: string
  visible: boolean
  overflow: number
}

interface Case {
  name: string
  viewport: Viewport
  theme: "light" | "dark"
  liveId: string
}

function parseCount(text: string): number {
  const match = /(\d+)/u.exec(text)
  return match ? Number(match[1]) : 0
}

function seedFocus(db: ReturnType<typeof openMemoryDb>, id: string, title: string, nowMs: number): void {
  createActorFocus(db, {
    id,
    title,
    goal: "验证 Focus 详情步数与主 actor LLM 步数一致，历史回填后显示真实值并实时增长。",
    cwd: "/workspace",
    sessionDir: path.join("/tmp", "focus-steps", id),
    stages: ["查步骤", "验证", "回报"],
    stageCurrent: "验证",
    now: new Date(nowMs).toISOString(),
  })
}

function seedUsage(db: ReturnType<typeof openMemoryDb>, id: string, focusCalls: number, workerCalls: number, compactionCalls: number, baseMs: number): void {
  let index = 0
  const add = (kind: string, agentKind: string, count: number, input: number, output: number): void => {
    for (let step = 0; step < count; step += 1) {
      recordLlmRequest(db, {
        id: `step-${id}-${kind}-${step}`,
        ts: new Date(baseMs + index * 1000).toISOString(),
        kind,
        agentKind,
        focusId: id,
        model: "fake-step-model",
        inputTokens: input,
        outputTokens: output,
        cachedTokens: 0,
        durationMs: 120,
      })
      index += 1
    }
  }
  add("focus_actor", "focus", focusCalls, 100, 20)
  add("worker", "worker", workerCalls, 50, 10)
  add("focus_compaction", "compaction", compactionCalls, 40, 10)
}

async function openFixture(liveIds: string[]): Promise<Fixture> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-steps-e2e-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-steps-e2e-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-steps-e2e-chrome-"))
  const home = agentHome(root, AGENT)
  mkdirSync(home, { recursive: true })
  const dbPath = memoryDbPath(home)
  const seedDb = openMemoryDb(dbPath)
  seedDb.close()
  const daemon = await startFocusDaemon({
    socketPath: focusRuntimeSocketPath(home),
    agentHome: home,
    buildId: resolveFocusDaemonBuildId(),
    sessionFactory: stepSessionFactory,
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
  seedFocus(db, HISTORY_ID, "历史 Focus 真实步数回填", now - 300_000)
  seedUsage(db, HISTORY_ID, HISTORY_STEPS, HISTORY_CALLS - HISTORY_STEPS - 1, 1, now - 280_000)
  updateActorFocusState(db, HISTORY_ID, "done", {
    now: new Date(now - 200_000).toISOString(),
    deliverable: "历史 Focus 已完成。",
    evidence: ["历史 Focus 步数应显示 147，而非 0"],
  })
  for (const [index, id] of liveIds.entries()) {
    seedFocus(db, id, `进行中的 Focus ${index + 1}`, now - 120_000 + index * 1000)
    seedUsage(db, id, LIVE_STEPS, 0, 0, now - 100_000 + index * 1000)
  }
  return { root, workspace, profile, running, daemon }
}

async function closeFixture(fixture: Fixture, chrome: ReturnType<typeof spawnChrome>): Promise<void> {
  await closeChrome(chrome)
  await fixture.running.close()
  await fixture.daemon.close().catch(() => undefined)
  await rmTree(fixture.root)
  await rmTree(fixture.workspace)
  await rmTree(fixture.profile)
}

async function openDetail(page: PageContext, id: string): Promise<void> {
  await page.evaluate(`(() => { location.hash = "#/focus/${id}"; return true })()`)
  await page.waitFor(
    `(() => { const d = document.getElementById("focus-detail"); return Boolean(d && !d.hidden && d.dataset.focusId === ${JSON.stringify(id)} && d.querySelector(".focus-deck") && d.querySelector(".fd-ribbon-cell") && !d.querySelector(".focus-detail-section-skeleton")) })()`,
    20_000,
  )
  await sleep(320)
  await page.evaluate(`(() => { const b = document.querySelector('.focus-deck-tab[data-tab="run"]'); if (b) b.click(); return true })()`)
  await sleep(320)
}

async function reloadPage(page: PageContext): Promise<void> {
  await page.evaluate("window.__stepsReloadMarker = true; location.reload()")
  await page.waitFor(
    `typeof window.__stepsReloadMarker === "undefined" && Boolean(document.getElementById("composer")) && !document.getElementById("timeline").classList.contains("is-booting")`,
    20_000,
  )
  await sleep(360)
}

function readSteps(page: PageContext): Promise<StepObservation> {
  return page.evaluate<StepObservation>(`(() => {
    const ribbon = document.querySelector('.fd-ribbon-cell[data-ribbon="运行"]')
    const tiles = Array.from(document.querySelectorAll(".fd-stat"))
    const tile = (label) => tiles.find((entry) => String(entry.querySelector(".fd-stat-label")?.textContent || "") === label)
    const stepsTile = tile("步骤")
    const callsTile = tile("调用")
    const rect = stepsTile ? stepsTile.getBoundingClientRect() : { width: 0, height: 0 }
    return {
      ribbon: String(ribbon?.querySelector(".fd-ribbon-value")?.textContent || ""),
      steps: Number((String(stepsTile?.querySelector(".fd-stat-value")?.textContent || "").match(/\\d+/) || ["0"])[0]),
      calls: Number((String(callsTile?.querySelector(".fd-stat-value")?.textContent || "").match(/\\d+/) || ["0"])[0]),
      ribbonTitle: String(ribbon?.title || ""),
      statTitle: String(stepsTile?.title || ""),
      visible: Boolean(stepsTile) && stepsTile.getClientRects().length > 0 && rect.width > 0 && rect.height > 0,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }
  })()`)
}

async function waitSteps(page: PageContext, predicate: (value: StepObservation) => boolean, label: string, timeoutMs: number): Promise<StepObservation> {
  const deadline = Date.now() + timeoutMs
  let last: StepObservation = { ribbon: "", steps: 0, calls: 0, ribbonTitle: "", statTitle: "", visible: false, overflow: 0 }
  while (Date.now() < deadline) {
    last = await readSteps(page)
    if (predicate(last)) return last
    await sleep(120)
  }
  assert.fail(`${label} never satisfied, last=${JSON.stringify(last)}`)
}

async function saveShot(page: PageContext, shotsDir: string, name: string): Promise<void> {
  if (shotsDir === "") return
  mkdirSync(shotsDir, { recursive: true })
  await page.screenshot(path.join(shotsDir, `${name}.png`))
}

async function runCase(devtools: Devtools, fixture: Fixture, scenario: Case, shotsDir: string): Promise<void> {
  const errorsFrom = devtools.events.length
  const page = await openPage(devtools, fixture.running.url, scenario.viewport, scenario.theme)
  const service = fixture.running.ctx.focusActors
  assert.ok(service)
  try {
    if (scenario.viewport.mobile) {
      await devtools.send("Emulation.setDeviceMetricsOverride", { width: scenario.viewport.width, height: scenario.viewport.height, deviceScaleFactor: 3, mobile: true }, page.sessionId)
    }
    await openDetail(page, HISTORY_ID)
    const history = await waitSteps(
      page,
      (value) => value.visible && value.steps === HISTORY_STEPS && value.ribbon === `${HISTORY_STEPS} 步` && value.calls === HISTORY_CALLS,
      `${scenario.name} completed Focus backfills true steps`,
      8_000,
    )
    assert.ok(history.ribbonTitle.includes("步骤=主 Focus actor"), `${scenario.name} ribbon explains the step definition`)
    assert.ok(history.statTitle.includes("主 Focus actor"), `${scenario.name} telemetry tile explains the step definition`)
    assert.equal(history.overflow, 0, `${scenario.name} history detail has no horizontal overflow`)
    await saveShot(page, shotsDir, `${scenario.name}-history-done`)
    await reloadPage(page)
    await openDetail(page, HISTORY_ID)
    const historyReloaded = await waitSteps(
      page,
      (value) => value.visible && value.steps === HISTORY_STEPS && value.ribbon === `${HISTORY_STEPS} 步`,
      `${scenario.name} completed Focus stays 147 after refresh`,
      8_000,
    )
    assert.equal(historyReloaded.calls, HISTORY_CALLS, `${scenario.name} calls stay aligned after refresh`)
    await openDetail(page, scenario.liveId)
    const initial = await waitSteps(
      page,
      (value) => value.visible && value.steps === LIVE_STEPS && value.ribbon === `${LIVE_STEPS} 步`,
      `${scenario.name} live Focus starts from persisted steps`,
      8_000,
    )
    assert.ok(initial.overflow === 0, `${scenario.name} live detail initially has no overflow`)
    const sent = await service.sendMessage({ focusId: scenario.liveId, sender: "human", text: "grow steps" })
    assert.equal(sent.ok, true, `${scenario.name} live Focus accepts the message`)
    const growing = await waitSteps(
      page,
      (value) => value.steps > LIVE_STEPS && value.steps < LIVE_STEPS + LIVE_ADDED,
      `${scenario.name} live Focus grows while the turn is still running`,
      8_000,
    )
    assert.equal(growing.ribbon, `${growing.steps} 步`, `${scenario.name} ribbon tracks the live step count`)
    await saveShot(page, shotsDir, `${scenario.name}-live-growing`)
    const final = await waitSteps(
      page,
      (value) => value.steps === LIVE_STEPS + LIVE_ADDED && value.ribbon === `${LIVE_STEPS + LIVE_ADDED} 步` && value.calls === LIVE_STEPS + LIVE_ADDED,
      `${scenario.name} live Focus reaches the exact final step count`,
      12_000,
    )
    assert.equal(final.overflow, 0, `${scenario.name} final detail has no horizontal overflow`)
    const db = fixture.running.ctx.memory.handle()
    assert.ok(db)
    updateActorFocusState(db, scenario.liveId, "done", {
      now: new Date().toISOString(),
      deliverable: "实时步数验证完成。",
      evidence: ["步骤从 12 增长到 16"],
    })
    await reloadPage(page)
    await openDetail(page, scenario.liveId)
    const frozen = await waitSteps(
      page,
      (value) => value.visible && value.steps === LIVE_STEPS + LIVE_ADDED && value.ribbon === `${LIVE_STEPS + LIVE_ADDED} 步`,
      `${scenario.name} completed live Focus keeps its final step count after refresh`,
      8_000,
    )
    assert.equal(frozen.calls, LIVE_STEPS + LIVE_ADDED, `${scenario.name} final calls equal all LLM calls`)
    assert.equal(frozen.overflow, 0, `${scenario.name} frozen detail has no horizontal overflow`)
    await sleep(500)
    assert.equal((await readSteps(page)).steps, LIVE_STEPS + LIVE_ADDED, `${scenario.name} completed Focus freezes its steps`)
    await saveShot(page, shotsDir, `${scenario.name}-live-done`)
    assert.deepEqual(consoleErrors(devtools.events, errorsFrom), [], `${scenario.name} logs no console errors`)
  } finally {
    await page.close().catch(() => undefined)
  }
}

test("focus detail shows backfilled, live-growing and frozen Focus steps across themes and viewports", { timeout: 240_000 }, async () => {
  const cases: Case[] = [
    { name: "desktop-light", viewport: DESKTOP, theme: "light", liveId: "foc-steps-live-desktop-light" },
    { name: "desktop-dark", viewport: DESKTOP, theme: "dark", liveId: "foc-steps-live-desktop-dark" },
    { name: "mobile-light", viewport: MOBILE, theme: "light", liveId: "foc-steps-live-mobile-light" },
    { name: "mobile-dark", viewport: MOBILE, theme: "dark", liveId: "foc-steps-live-mobile-dark" },
  ]
  const fixture = await openFixture(cases.map((entry) => entry.liveId))
  const port = await freePort()
  const chrome = spawnChrome(fixture.profile, port)
  const devtools = await connect(await waitForSocket(port))
  const shotsDir = process.env.CTRL_STEPS_SHOTS_DIR?.trim() ?? ""
  try {
    for (const scenario of cases) await runCase(devtools, fixture, scenario, shotsDir)
  } finally {
    devtools.close()
    await closeFixture(fixture, chrome)
  }
})
