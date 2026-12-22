import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import type { DatabaseSync } from "node:sqlite"
import { upsertFocus } from "../../src/memory/focus.ts"
import { createActorFocus, updateActorFocusState, updateActorFocusStatus } from "../../src/memory/focus-actor-ledger.ts"
import { createQuestion } from "../../src/memory/questions.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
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

const MOBILE: Viewport = { width: 390, height: 844, mobile: true }
const DESKTOP: Viewport = { width: 1280, height: 900, mobile: false }
const RUN_ID = "foc-count-e2e-running"
const IDLE_ID = "foc-count-e2e-idle"
const QUEUED_ID = "foc-count-e2e-queued"
const WAIT_ID = "foc-count-e2e-waiting"
const LEGACY_ID = "foc-count-e2e-legacy"
const DONE_ID = "foc-count-e2e-done"

interface PageFacts {
  statusFocus: string
  railActiveCountRemoved: boolean
  runHead: string
  queuedHead: string
  waitHead: string
  runIds: string[]
  queuedIds: string[]
  waitIds: string[]
  listIds: string[]
  docOverflow: number
  bodyOverflow: number
}

function readFacts(page: PageContext): Promise<PageFacts> {
  return page.evaluate<PageFacts>(`(() => {
    const text = (id) => document.getElementById(id)?.textContent ?? ""
    const ids = (id) => Array.from(document.querySelectorAll("#" + id + " .focus-item")).map((node) => node.dataset.focusId || node.dataset.id || "")
    return {
      statusFocus: text("status-focus"),
      railActiveCountRemoved: document.getElementById("focus-count") === null,
      runHead: text("focus-run-head"),
      queuedHead: text("focus-queued-head"),
      waitHead: text("focus-wait-head"),
      runIds: ids("focus-run"),
      queuedIds: ids("focus-queued"),
      waitIds: ids("focus-wait"),
      listIds: ids("focus-list"),
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
    }
  })()`)
}

function seedFixtures(db: DatabaseSync, root: string, workspace: string): void {
  const make = (id: string, title: string, day: number): void => {
    createActorFocus(db, {
      id,
      title,
      goal: `${title} goal`,
      cwd: workspace,
      sessionDir: path.join(root, "focus", id),
      now: `2026-12-22T03:${String(day).padStart(2, "0")}:00.000Z`,
    })
  }
  make(RUN_ID, "在跑 focus", 10)
  updateActorFocusStatus(db, RUN_ID, "running")
  make(IDLE_ID, "休眠 active focus", 11)
  updateActorFocusStatus(db, IDLE_ID, "hibernated")
  make(QUEUED_ID, "排队 focus", 12)
  updateActorFocusState(db, QUEUED_ID, "queued", { queuedAt: "2026-12-22T03:13:00.000Z" })
  make(WAIT_ID, "等你处理 focus", 13)
  const question = createQuestion(db, { text: "请确认发布窗口", focusId: WAIT_ID, options: ["现在", "稍后"], now: new Date("2026-12-22T03:14:00.000Z") })
  updateActorFocusState(db, WAIT_ID, "waiting_human", {
    blockedBy: [{ kind: "user", id: question.id, note: question.text }],
    reason: question.text,
    why: question.text,
    now: "2026-12-22T03:14:00.000Z",
  })
  upsertFocus(db, { id: LEGACY_ID, text: "legacy open focus", state: "open", now: new Date("2026-12-22T03:15:00.000Z") })
  make(DONE_ID, "已完成 focus", 16)
  updateActorFocusStatus(db, DONE_ID, "running")
  updateActorFocusState(db, DONE_ID, "done", { now: "2026-12-22T03:17:00.000Z", deliverable: "完成" })
}

function publish(bus: RunningServer["ctx"]["eventBus"], id: string, actorEvent: string): void {
  bus?.publish("focus.update", { id, actorEvent })
}

async function waitSnapshot(page: PageContext, expected: Partial<PageFacts>, label: string, timeoutMs = 20_000): Promise<PageFacts> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const facts = await readFacts(page)
    let ok = true
    for (const [key, value] of Object.entries(expected)) {
      if (JSON.stringify(facts[key as keyof PageFacts]) !== JSON.stringify(value)) ok = false
    }
    if (ok) return facts
    if (Date.now() > deadline) throw new Error(`${label} timed out waiting for ${JSON.stringify(expected)}; got ${JSON.stringify(facts)}`)
    await sleep(80)
  }
}

async function verifyViewport(devtools: Devtools, url: string, viewport: Viewport, theme: "light" | "dark"): Promise<void> {
  const from = devtools.events.length
  const label = `${viewport.width}px ${theme}`
  const page = await openPage(devtools, `${url}#/focus`, viewport, theme)
  try {
    await devtools.send(
      "Emulation.setDeviceMetricsOverride",
      { width: viewport.width, height: viewport.height, deviceScaleFactor: viewport.mobile ? 3 : 1, mobile: viewport.mobile },
      page.sessionId,
    )
    if (viewport.mobile) await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, page.sessionId)
    const facts = await waitSnapshot(
      page,
      {
        statusFocus: "1",
        railActiveCountRemoved: true,
        runHead: "在跑 1",
        queuedHead: "排队中 1",
        waitHead: "等你处理 1",
        runIds: [RUN_ID],
        queuedIds: [QUEUED_ID],
        waitIds: [WAIT_ID],
      },
      label,
    )
    assert.equal(facts.listIds.includes(RUN_ID), false, `${label} running card is not duplicated in the ordinary list`)
    assert.ok(facts.listIds.includes(IDLE_ID), `${label} hibernated active focus stays visible as an ordinary card`)
    assert.ok(facts.listIds.includes(LEGACY_ID), `${label} legacy open focus stays visible`)
    assert.equal(facts.docOverflow, 0, `${label} document does not overflow`)
    assert.equal(facts.bodyOverflow, 0, `${label} body does not overflow`)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${label} console has no errors`)
  } finally {
    await page.close()
  }
}

async function verifyTransitions(devtools: Devtools, page: PageContext, running: RunningServer, db: DatabaseSync, from: number): Promise<void> {
  await waitSnapshot(page, { statusFocus: "1", runHead: "在跑 1" }, "dynamic start")
  updateActorFocusStatus(db, RUN_ID, "hibernated")
  publish(running.ctx.eventBus, RUN_ID, "hibernated")
  const idleFacts = await waitSnapshot(page, { statusFocus: "0", runHead: "在跑 0", railActiveCountRemoved: true }, "ssE hibernation", 8_000)
  assert.ok(idleFacts.listIds.includes(RUN_ID), "the hibernated focus moves out of 在跑 into the ordinary list")

  await devtools.send("Network.setBlockedURLs", { urls: ["*/api/v1/focus*", "*/api/v1/counts*"] }, page.sessionId)
  updateActorFocusStatus(db, IDLE_ID, "running")
  publish(running.ctx.eventBus, IDLE_ID, "turn_start")
  await sleep(400)
  await devtools.send("Network.setBlockedURLs", { urls: [] }, page.sessionId)
  await waitSnapshot(page, { statusFocus: "1", runHead: "在跑 1", runIds: [IDLE_ID] }, "reconnect catch-up", 15_000)

  updateActorFocusState(db, QUEUED_ID, "active", { now: "2026-12-22T04:01:00.000Z" })
  updateActorFocusStatus(db, QUEUED_ID, "running")
  publish(running.ctx.eventBus, QUEUED_ID, "turn_start")
  await waitSnapshot(
    page,
    { statusFocus: "2", runHead: "在跑 2", queuedHead: "排队中 0", railActiveCountRemoved: true },
    "queued focus starts running",
    8_000,
  )

  updateActorFocusState(db, IDLE_ID, "done", { now: "2026-12-22T04:02:00.000Z" })
  updateActorFocusState(db, QUEUED_ID, "dropped", { reason: "test cleanup", now: "2026-12-22T04:02:01.000Z" })
  publish(running.ctx.eventBus, IDLE_ID, "turn_end")
  await waitSnapshot(
    page,
    { statusFocus: "0", runHead: "在跑 0", queuedHead: "排队中 0", waitHead: "等你处理 1", railActiveCountRemoved: true },
    "terminal states clear the running count",
    8_000,
  )

  await page.evaluate(`location.reload()`)
  await page.waitFor(`document.getElementById("status-focus")?.textContent === "0" && document.getElementById("focus-run-head")?.textContent === "在跑 0" && document.getElementById("focus-count") === null`, 20_000)
  const reloaded = await readFacts(page)
  assert.equal(reloaded.waitHead, "等你处理 1")
  assert.deepEqual(consoleErrors(devtools.events, from), [], "dynamic transitions keep the console clean")
}

test("the status bar focus count matches the panel across states, SSE updates, reconnect and reload at 390 and 1280 in both themes", { timeout: 180_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-focus-count-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-focus-count-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-focus-count-chrome-"))
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  let running: RunningServer | null = null
  try {
    running = await startServer({
      root,
      agent: "focus-count-e2e",
      workspace,
      port: 0,
      host: "127.0.0.1",
      dream: false,
      scheduler: { enabled: false },
      focusRuntime: new FakeFocusActorRuntime(),
    })
    const db = running.ctx.memory.handle()
    assert.ok(db)
    await sleep(300)
    seedFixtures(db, root, workspace)
    const devtools = await connect(await waitForSocket(port))
    const url = `http://127.0.0.1:${running.port}/`
    for (const viewport of [DESKTOP, MOBILE]) {
      for (const theme of ["light", "dark"] as const) await verifyViewport(devtools, url, viewport, theme)
    }
    const from = devtools.events.length
    const page = await openPage(devtools, `${url}#/focus`, DESKTOP, "light")
    await devtools.send("Network.enable", {}, page.sessionId)
    try {
      await verifyTransitions(devtools, page, running, db, from)
    } finally {
      await page.close()
    }
  } finally {
    await closeChrome(chrome)
    if (running !== null) await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
})
