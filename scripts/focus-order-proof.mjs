// Real-render proof for the focus panel's group order.
//
// Starts a throwaway ctrl server, seeds one focus per bucket, drives a real
// headless Chrome over CDP, and asserts the rendered panel reads
// 等你处理 → 在跑 → 刚交付 · 未读 → the ordinary list. Screenshots land in --out.
//
// usage: node --experimental-strip-types scripts/focus-order-proof.mjs \
//          --out /tmp/focus-order [--chrome /path/to/chrome] [--widths 1280,390]
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { CHROME_PATH, VIEWPORT_HEIGHT } from "../src/web/experience.ts"
import { markFocusDelivered } from "../src/memory/focus-delivery.ts"
import { upsertFocus } from "../src/memory/focus.ts"
import { createQuestion } from "../src/memory/questions.ts"
import { startServer } from "../src/server/server.ts"

const DEVTOOLS_TIMEOUT_MS = 20_000
const RENDER_TIMEOUT_MS = 20_000
const SETTLE_MS = 400
const EXIT_OK = 0
const EXIT_FAILED = 1
const EXIT_BROKEN = 2

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function parseArgs(argv) {
  const opts = { out: "/tmp/focus-order", chrome: CHROME_PATH, widths: [1280, 390] }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    const value = argv[index + 1]
    if (flag === "--out") {
      opts.out = String(value ?? "").trim()
      index += 1
      continue
    }
    if (flag === "--chrome") {
      opts.chrome = String(value ?? "").trim() || CHROME_PATH
      index += 1
      continue
    }
    if (flag === "--widths") {
      const widths = String(value ?? "")
        .split(",")
        .map((part) => Number.parseInt(part.trim(), 10))
        .filter((width) => Number.isFinite(width) && width >= 240)
      if (widths.length === 0) throw new Error("--widths wants comma separated pixel widths")
      opts.widths = widths
      index += 1
      continue
    }
    throw new Error(`unknown argument ${flag}`)
  }
  return opts
}

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address !== null ? address.port : 0
      server.close(() => (port > 0 ? resolve(port) : reject(new Error("could not reserve a debugging port"))))
    })
  })
}

class Devtools {
  constructor() {
    this.socket = undefined
    this.nextId = 0
    this.pending = new Map()
  }

  async open(url) {
    this.socket = new WebSocket(url)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("the devtools socket never opened")), DEVTOOLS_TIMEOUT_MS)
      this.socket.addEventListener("open", () => {
        clearTimeout(timer)
        resolve()
      })
      this.socket.addEventListener("error", (event) => {
        clearTimeout(timer)
        reject(new Error(`the devtools socket failed: ${errorMessage(event?.message ?? event)}`))
      })
    })
    this.socket.addEventListener("message", (event) => {
      const payload = JSON.parse(String(event.data))
      if (payload.method === "Target.attachedToTarget") return
      const waiter = this.pending.get(payload.id)
      if (waiter === undefined) return
      this.pending.delete(payload.id)
      if (payload.error !== undefined) waiter.reject(new Error(payload.error.message ?? "devtools refused the command"))
      else waiter.resolve(payload.result ?? {})
    })
  }

  send(method, params = {}, sessionId = undefined) {
    const id = ++this.nextId
    const envelope = { id, method, params }
    if (sessionId !== undefined) envelope.sessionId = sessionId
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.socket.send(JSON.stringify(envelope))
      setTimeout(() => {
        if (!this.pending.has(id)) return
        this.pending.delete(id)
        reject(new Error(`devtools did not answer ${method} within ${DEVTOOLS_TIMEOUT_MS}ms`))
      }, DEVTOOLS_TIMEOUT_MS).unref?.()
    })
  }

  async createTarget(url) {
    const { targetId } = await this.send("Target.createTarget", { url })
    const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true })
    return { targetId, sessionId }
  }

  closeTarget(targetId) {
    return this.send("Target.closeTarget", { targetId }).catch(() => undefined)
  }

  close() {
    this.socket?.close()
  }
}

async function waitForDevtools(port, probe) {
  const deadline = Date.now() + DEVTOOLS_TIMEOUT_MS
  while (Date.now() < deadline) {
    const state = probe()
    if (typeof state === "string" && state !== "") throw new Error(`chrome could not start: ${state}`)
    if (typeof state === "number") throw new Error(`chrome exited with code ${state} before devtools answered`)
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1_000) })
      if (response.ok) {
        const body = await response.json()
        if (typeof body.webSocketDebuggerUrl === "string" && body.webSocketDebuggerUrl !== "") return body.webSocketDebuggerUrl
      }
    } catch {}
    await sleep(150)
  }
  throw new Error(`chrome devtools did not answer on port ${port} within ${DEVTOOLS_TIMEOUT_MS}ms`)
}

const ORDER_EXPRESSION = `(() => {
  const byId = (id) => document.getElementById(id)
  const panel = byId("focus-panel")
  const groupIds = ["focus-wait", "focus-run", "focus-unread", "focus-list"]
  const headOf = { "focus-wait": "focus-wait-head", "focus-run": "focus-run-head", "focus-unread": "focus-unread-head" }
  const rowsOf = (id) => Array.from(byId(id).children).map((row) => row.dataset.id ?? row.className)
  const blocks = Array.from(panel.children).map((node) => node.id || node.className)
  const present = groupIds.filter((id) => byId(id) !== null && byId(id).children.length + (headOf[id] && !byId(headOf[id]).hidden ? 1 : 0) > 0)
  const positions = groupIds.map((id) => {
    const head = headOf[id] === undefined ? byId(id) : byId(headOf[id])
    return { id, top: Math.round(head.getBoundingClientRect().top + window.scrollY) }
  })
  const heads = Object.fromEntries(Object.entries(headOf).map(([id, headId]) => [id, byId(headId).hidden ? "" : byId(headId).textContent]))
  return { blocks, present, positions, heads, rows: Object.fromEntries(groupIds.map((id) => [id, rowsOf(id)])) }
})()`

async function readOrder(devtools, sessionId) {
  const reply = await devtools.send("Runtime.evaluate", { expression: ORDER_EXPRESSION, returnByValue: true }, sessionId)
  return reply.result?.value
}

async function waitForPanel(devtools, sessionId) {
  const deadline = Date.now() + RENDER_TIMEOUT_MS
  while (Date.now() < deadline) {
    const value = await readOrder(devtools, sessionId)
    if (value !== null && typeof value === "object" && Array.isArray(value.rows?.["focus-run"]) && value.rows["focus-run"].length > 0) return value
    await sleep(200)
  }
  throw new Error("the focus panel never drew its 在跑 rows")
}

function orderOf(value) {
  return value.present
}

function assertOrder(value, label) {
  const order = orderOf(value)
  const expected = ["focus-wait", "focus-run", "focus-unread", "focus-list"].filter((id) => order.includes(id))
  const same = order.length === expected.length && order.every((id, index) => id === expected[index])
  if (!same) throw new Error(`${label}: the panel drew ${JSON.stringify(order)} instead of ${JSON.stringify(expected)}`)
  const tops = value.positions.map((entry) => entry.top)
  for (let index = 1; index < tops.length; index += 1) {
    if (tops[index] < tops[index - 1]) throw new Error(`${label}: ${value.positions[index].id} sits above ${value.positions[index - 1].id} on screen`)
  }
  for (const [id, ids] of Object.entries(value.rows)) {
    const unique = new Set(ids)
    if (unique.size !== ids.length) throw new Error(`${label}: ${id} drew a row twice: ${JSON.stringify(ids)}`)
  }
}

async function shoot(devtools, opts, width, url, sessionId) {
  await devtools.send("Emulation.setDeviceMetricsOverride", { width, height: VIEWPORT_HEIGHT, deviceScaleFactor: 1, mobile: false }, sessionId)
  await devtools.send("Page.navigate", { url }, sessionId)
  await sleep(SETTLE_MS)
  const clicked = await devtools.send(
    "Runtime.evaluate",
    { expression: `(() => { const button = document.querySelector('[data-work-open="focus"]'); if (button === null) return false; button.click(); return true })()`, returnByValue: true },
    sessionId,
  )
  if (clicked.result?.value !== true) throw new Error("the page has no focus rail button")
  const value = await waitForPanel(devtools, sessionId)
  assertOrder(value, `${width}px`)
  await sleep(SETTLE_MS)
  const shot = await devtools.send("Page.captureScreenshot", { format: "png", fromSurface: true }, sessionId)
  const file = path.join(opts.out, `focus-panel-${width}.png`)
  await writeFile(file, Buffer.from(String(shot.data ?? ""), "base64"))
  return { width, file, ...value }
}

async function seed(db) {
  const now = Date.parse("2026-12-14T09:00:00.000Z")
  upsertFocus(db, { id: "proof-run-a", text: "把 focus 面板的在跑区放在最上面", state: "doing", evidence: ["worker-1 正在跑"], now: new Date(now) })
  upsertFocus(db, { id: "proof-run-b", text: "补一行在跑区的样式", state: "doing", evidence: ["job-42 租约在身"], now: new Date(now - 60_000) })
  upsertFocus(db, { id: "proof-run-kid", text: "在跑下面的子行", state: "open", parent: "proof-run-b", now: new Date(now - 90_000) })
  upsertFocus(db, { id: "proof-open", text: "把 focus 面板的说明补一句", state: "open", now: new Date(now - 120_000) })
  upsertFocus(db, {
    id: "proof-wait",
    text: "要不要顺手改一下未读区的配色？",
    state: "blocked",
    why: "等用户定",
    now: new Date(now - 180_000),
  })
  const asked = createQuestion(db, { text: "要不要顺手改一下未读区的配色？", options: ["改", "不改"], focusId: "proof-wait", now: new Date(now - 180_000) })
  upsertFocus(db, { id: "proof-wait", blockedBy: [{ kind: "user", id: asked.id, met: false }], now: new Date(now - 180_000) })
  upsertFocus(db, { id: "proof-delivered", text: "在跑区已经交付", state: "done", now: new Date(now - 240_000) })
  markFocusDelivered(db, { focusId: "proof-delivered", deliveredAt: "2026-12-14T09:30:00.000Z", noticeSeq: 1201, noticeSummary: "在跑区落在未读上面" })
}

async function run() {
  const opts = parseArgs(process.argv.slice(2))
  await mkdir(opts.out, { recursive: true })
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-focus-order-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-focus-order-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-focus-order-chrome-"))
  const running = await startServer({ root, agent: "focus-order-proof", workspace, port: 0, host: "127.0.0.1", dream: false, scheduler: { enabled: false } })
  const port = await freePort()
  const chrome = spawn(
    opts.chrome,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--hide-scrollbars",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      `--window-size=${Math.max(...opts.widths)},${VIEWPORT_HEIGHT}`,
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  )
  let chromeStderr = ""
  let spawnFailure = ""
  chrome.stderr?.on("data", (chunk) => {
    chromeStderr += chunk.toString("utf8")
  })
  chrome.on("error", (error) => {
    spawnFailure = errorMessage(error)
  })
  const devtools = new Devtools()
  try {
    await seed(running.ctx.memory.handle())
    await devtools.open(await waitForDevtools(port, () => (spawnFailure !== "" ? spawnFailure : chrome.exitCode)))
    const shots = []
    for (const width of opts.widths) {
      const { targetId, sessionId } = await devtools.createTarget("about:blank")
      try {
        await devtools.send("Runtime.enable", {}, sessionId)
        await devtools.send("Page.enable", {}, sessionId)
        shots.push(await shoot(devtools, opts, width, running.url, sessionId))
      } finally {
        await devtools.closeTarget(targetId)
      }
    }
    const report = { url: running.url, out: opts.out, shots }
    await writeFile(path.join(opts.out, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8")
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    process.exitCode = EXIT_OK
  } catch (error) {
    const detail = chromeStderr.trim()
    throw new Error(detail === "" ? errorMessage(error) : `${errorMessage(error)} — ${detail}`)
  } finally {
    devtools.close()
    chrome.kill("SIGKILL")
    await running.close().catch(() => undefined)
    await rm(profile, { recursive: true, force: true }).catch(() => undefined)
    await rm(root, { recursive: true, force: true }).catch(() => undefined)
    await rm(workspace, { recursive: true, force: true }).catch(() => undefined)
  }
}

try {
  await run()
} catch (error) {
  process.stderr.write(`focus-order-proof failed: ${errorMessage(error)}\n`)
  process.exitCode = EXIT_BROKEN
}
