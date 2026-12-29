import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync } from "node:fs"
import type { Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import type { AppContext } from "../../src/server/route-shared.ts"
import { createAppServer } from "../../src/server/server.ts"
import { closeTerminalServers } from "../../src/server/terminal-route.ts"
import { rmTreeSync } from "../support/scratch.ts"
import { connectWs, WsUpgradeError, type TestWsClient } from "../support/ws-client.ts"

const TOKEN = "terminal-route-test-token"

interface TestApp {
  server: Server
  ctx: AppContext
  port: number
  root: string
}

interface AuditRow {
  action: string
  ok: number
  detail_json: string | null
}

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${TOKEN}`, ...extra }
}

function socketUrl(
  machine = "local",
  options: { version?: string; cols?: number; rows?: number } = {},
): string {
  const version = options.version ?? "v1"
  const prefix = version === "" ? "/api" : `/api/${version}`
  const params = new URLSearchParams({ machine })
  if (options.cols !== undefined) params.set("cols", String(options.cols))
  if (options.rows !== undefined) params.set("rows", String(options.rows))
  return `${prefix}/terminal/ws?${params.toString()}`
}

async function startApp(env: Record<string, string> = {}): Promise<TestApp> {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-terminal-route-"))
  const workspace = path.join(root, "workspace")
  mkdirSync(workspace, { recursive: true })
  const app = createAppServer({
    root,
    workspace,
    requireAuth: true,
    authToken: TOKEN,
    env: {
      ...process.env,
      CTRL_TERMINAL_PING_MS: "0",
      CTRL_TERMINAL_IDLE_MS: "60000",
      ...env,
    },
  })
  await new Promise<void>((resolve) => app.server.listen(0, "127.0.0.1", resolve))
  const address = app.server.address() as AddressInfo
  return { server: app.server, ctx: app.ctx, port: address.port, root }
}

async function stopApp(app: TestApp): Promise<void> {
  await closeTerminalServers(app.ctx)
  await new Promise<void>((resolve) => {
    app.server.close(() => resolve())
    app.server.closeAllConnections?.()
  })
  app.ctx.memory.close()
  rmTreeSync(app.root)
}

async function withApp(
  env: Record<string, string>,
  run: (app: TestApp) => Promise<void>,
): Promise<void> {
  const app = await startApp(env)
  try {
    await run(app)
  } finally {
    await stopApp(app)
  }
}

async function waitJson(
  client: TestWsClient,
  predicate: (frame: Record<string, unknown>) => boolean,
  timeoutMs = 5000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const event = await client.nextEvent(Math.max(1, deadline - Date.now()))
    if (event.type === "text") {
      let parsed: unknown
      try {
        parsed = JSON.parse(event.text ?? "")
      } catch {
        continue
      }
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const frame = parsed as Record<string, unknown>
        if (predicate(frame)) return frame
      }
      continue
    }
    if (event.type === "close") {
      throw new Error(`socket closed (${event.code}) while waiting for frame`)
    }
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for frame`)
}

async function waitOutput(
  client: TestWsClient,
  predicate: (text: string) => boolean,
  timeoutMs = 5000,
): Promise<string> {
  const chunks: Buffer[] = []
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const event = await client.nextEvent(Math.max(1, deadline - Date.now()))
    if (event.type === "binary") {
      chunks.push(event.data)
      const text = Buffer.concat(chunks).toString("utf8")
      if (predicate(text)) return text
      continue
    }
    if (event.type === "close") {
      throw new Error(`socket closed (${event.code}) while waiting for output`)
    }
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for output`)
}

async function connectReady(
  app: TestApp,
  machine = "local",
  headers: Record<string, string> = authHeaders(),
  options: { version?: string; cols?: number; rows?: number } = {},
): Promise<{ client: TestWsClient; ready: Record<string, unknown> }> {
  const client = await connectWs({
    port: app.port,
    path: socketUrl(machine, options),
    headers,
  })
  const ready = await waitJson(client, (frame) => frame.type === "ready")
  return { client, ready }
}

async function expectUpgradeError(
  promise: Promise<unknown>,
  status: number,
): Promise<WsUpgradeError> {
  let failed: unknown
  try {
    await promise
  } catch (error) {
    failed = error
  }
  assert.ok(failed instanceof WsUpgradeError, `expected WsUpgradeError, got ${String(failed)}`)
  assert.equal(failed.status, status)
  return failed
}

function auditRows(app: TestApp, machineId = "local"): AuditRow[] {
  const db = app.ctx.memory.handle()
  assert.ok(db)
  return db
    .prepare("SELECT action, ok, detail_json FROM machine_audit WHERE machine_id = ? ORDER BY id ASC")
    .all(machineId) as unknown as AuditRow[]
}

function insertDisabledMachine(app: TestApp): string {
  const db = app.ctx.memory.handle()
  assert.ok(db)
  const id = "mach-disabled-route"
  const stamp = new Date().toISOString()
  db.prepare(
    "INSERT INTO machines (id, name, kind, host, port, username, tags_json, policy_json, state, created_at, updated_at) VALUES (?, ?, 'ssh', '127.0.0.1', 22, 'root', '[]', ?, 'unknown', ?, ?)",
  ).run(id, "disabled-route", JSON.stringify({ disabled: true, allowedRoleIds: [] }), stamp, stamp)
  return id
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

test("terminal upgrades enforce auth, origin, version, and path", async () => {
  await withApp({}, async (app) => {
    const noAuth = await expectUpgradeError(
      connectWs({ port: app.port, path: socketUrl() }),
      401,
    )
    assert.match(noAuth.body, /unauthorized/)

    const badOrigin = await expectUpgradeError(
      connectWs({
        port: app.port,
        path: socketUrl(),
        headers: authHeaders({ origin: "http://evil.example" }),
      }),
      403,
    )
    assert.match(badOrigin.body, /forbidden/)

    const badVersion = await expectUpgradeError(
      connectWs({
        port: app.port,
        path: socketUrl("local", { version: "v2" }),
        headers: authHeaders(),
      }),
      404,
    )
    assert.match(badVersion.body, /not found/)

    const badPath = await expectUpgradeError(
      connectWs({
        port: app.port,
        path: "/api/v1/terminal/other?machine=local",
        headers: authHeaders(),
      }),
      404,
    )
    assert.match(badPath.body, /not found/)
  })
})

test("cookie and bearer authentication open a local session", async () => {
  await withApp({}, async (app) => {
    const cookie = app.ctx.auth?.sessionCookie().split(";")[0] ?? ""
    const cookieClient = await connectWs({
      port: app.port,
      path: socketUrl(),
      headers: {
        cookie,
        origin: `http://127.0.0.1:${app.port}`,
      },
    })
    try {
      const ready = await waitJson(cookieClient, (frame) => frame.type === "ready")
      assert.equal(ready.type, "ready")
      cookieClient.sendText(JSON.stringify({ type: "ping" }))
      const pong = await waitJson(cookieClient, (frame) => frame.type === "pong")
      assert.equal(pong.type, "pong")
      cookieClient.sendText(JSON.stringify({ type: "close" }))
      const close = await cookieClient.waitClose()
      assert.equal(close.code, 1000)
    } finally {
      cookieClient.terminate()
    }
    const bearerClient = await connectWs({
      port: app.port,
      path: socketUrl("local", { version: "", cols: 120, rows: 40 }),
      headers: authHeaders(),
    })
    try {
      const ready = await waitJson(bearerClient, (frame) => frame.type === "ready")
      assert.equal(ready.cols, 120)
      assert.equal(ready.rows, 40)
      bearerClient.sendClose(1000, "bye")
      const close = await bearerClient.waitClose()
      assert.equal(close.code, 1000)
      assert.equal(close.reason, "bye")
    } finally {
      bearerClient.terminate()
    }
  })
})

test("unknown machines return MACHINE_UNKNOWN after handshake", async () => {
  await withApp({}, async (app) => {
    const client = await connectWs({
      port: app.port,
      path: socketUrl("missing-machine"),
      headers: authHeaders(),
    })
    try {
      const frame = await waitJson(client, (value) => value.type === "error")
      assert.equal(frame.code, "MACHINE_UNKNOWN")
      assert.equal(frame.message, "machine not found")
      const close = await client.waitClose()
      assert.equal(close.code, 1008)
    } finally {
      client.terminate()
    }
  })
})

test("disabled machines return MACHINE_DISABLED after handshake", async () => {
  await withApp({}, async (app) => {
    const id = insertDisabledMachine(app)
    const client = await connectWs({
      port: app.port,
      path: socketUrl(id),
      headers: authHeaders(),
    })
    try {
      const frame = await waitJson(client, (value) => value.type === "error")
      assert.equal(frame.code, "MACHINE_DISABLED")
      const close = await client.waitClose()
      assert.equal(close.code, 1008)
    } finally {
      client.terminate()
    }
  })
})

test("local session echoes input, resizes, exits, and audits safely", async () => {
  await withApp({}, async (app) => {
    const client = await connectWs({
      port: app.port,
      path: socketUrl(),
      headers: authHeaders(),
    })
    try {
      const ready = await waitJson(client, (frame) => frame.type === "ready")
      assert.equal(ready.transport, "local")
      assert.equal(ready.cols, 80)
      assert.equal(ready.rows, 24)
      const machine = ready.machine as Record<string, unknown>
      assert.equal(machine.id, "local")
      assert.equal(machine.kind, "local")
      assert.equal(typeof ready.sessionId, "string")

      client.sendBinary(Buffer.from("echo hello-world\r"))
      const hello = await waitOutput(client, (text) => text.includes("hello-world"), 8000)
      assert.match(hello, /hello-world/)

      client.sendText(JSON.stringify({ type: "resize", cols: 100, rows: 30 }))
      await sleep(80)
      client.sendBinary(Buffer.from("echo SECRET_MARKER_INPUT_7f31\r"))
      const marker = await waitOutput(client, (text) => text.includes("SECRET_MARKER_INPUT_7f31"), 8000)
      assert.match(marker, /SECRET_MARKER_INPUT_7f31/)

      client.sendBinary(Buffer.from("stty size\r"))
      const size = await waitOutput(client, (text) => text.includes("30 100"), 8000)
      assert.match(size, /30 100/)

      client.sendBinary(Buffer.from("exit 3\r"))
      const exit = await waitJson(client, (frame) => frame.type === "exit", 8000)
      assert.equal(exit.code, 3)
      const close = await client.waitClose(5000)
      assert.equal(close.code, 1000)
    } finally {
      client.terminate()
    }
    const rows = auditRows(app)
    const open = rows.filter((row) => row.action === "terminal.open").at(-1)
    const close = rows.filter((row) => row.action === "terminal.close").at(-1)
    assert.ok(open)
    assert.ok(close)
    const openDetail = JSON.parse(open.detail_json ?? "{}") as Record<string, unknown>
    const closeDetail = JSON.parse(close.detail_json ?? "{}") as Record<string, unknown>
    assert.equal(openDetail.transport, "local")
    assert.equal(closeDetail.reason, "exit")
    assert.equal(closeDetail.exitCode, 3)
    assert.equal(typeof closeDetail.durationMs, "number")
    for (const detail of [open.detail_json ?? "", close.detail_json ?? ""]) {
      assert.doesNotMatch(detail, /SECRET_MARKER_INPUT_7f31/)
      assert.doesNotMatch(detail, /hello-world/)
      assert.doesNotMatch(detail, /stty/)
    }
  })
})

test("global session limit rejects extra connections", async () => {
  await withApp(
    { CTRL_TERMINAL_MAX_SESSIONS: "1", CTRL_TERMINAL_MAX_PER_MACHINE: "2" },
    async (app) => {
      const first = await connectReady(app)
      const second = await connectWs({
        port: app.port,
        path: socketUrl(),
        headers: authHeaders(),
      })
      try {
        const frame = await waitJson(second, (value) => value.type === "error")
        assert.equal(frame.code, "TOO_MANY_SESSIONS")
        const close = await second.waitClose()
        assert.ok(close.code === 1013 || close.code === 4001)
        assert.equal(first.ready.type, "ready")
      } finally {
        first.client.terminate()
        second.terminate()
      }
    },
  )
})

test("per-machine session limit rejects a second session on the same machine", async () => {
  await withApp(
    { CTRL_TERMINAL_MAX_SESSIONS: "3", CTRL_TERMINAL_MAX_PER_MACHINE: "1" },
    async (app) => {
      const first = await connectReady(app)
      const second = await connectWs({
        port: app.port,
        path: socketUrl(),
        headers: authHeaders(),
      })
      try {
        const frame = await waitJson(second, (value) => value.type === "error")
        assert.equal(frame.code, "TOO_MANY_SESSIONS")
        const close = await second.waitClose()
        assert.ok(close.code === 1013 || close.code === 4001)
        assert.equal(first.ready.type, "ready")
      } finally {
        first.client.terminate()
        second.terminate()
      }
    },
  )
})

test("idle sessions time out with IDLE_TIMEOUT and audit reason idle", async () => {
  await withApp({ CTRL_TERMINAL_IDLE_MS: "200" }, async (app) => {
    const client = await connectWs({
      port: app.port,
      path: socketUrl(),
      headers: authHeaders(),
    })
    try {
      await waitJson(client, (frame) => frame.type === "ready")
      const frame = await waitJson(client, (value) => value.type === "error", 5000)
      assert.equal(frame.code, "IDLE_TIMEOUT")
      const close = await client.waitClose(5000)
      assert.equal(close.code, 4000)
    } finally {
      client.terminate()
    }
    const closes = auditRows(app).filter((row) => row.action === "terminal.close")
    assert.equal(closes.length, 1)
    const detail = JSON.parse(closes[0]!.detail_json ?? "{}") as Record<string, unknown>
    assert.equal(detail.reason, "idle")
  })
})

test("input rate limit closes an abusive session with BACKPRESSURE", async () => {
  await withApp({}, async (app) => {
    const client = await connectWs({
      port: app.port,
      path: socketUrl(),
      headers: authHeaders(),
    })
    try {
      await waitJson(client, (frame) => frame.type === "ready")
      const chunk = Buffer.alloc(120 * 1024, 0x61)
      for (let index = 0; index < 9; index += 1) client.sendBinary(chunk)
      const frame = await waitJson(client, (value) => value.type === "error", 5000)
      assert.equal(frame.code, "BACKPRESSURE")
      const close = await client.waitClose(5000)
      assert.equal(close.code, 1008)
    } finally {
      client.terminate()
    }
    const closes = auditRows(app).filter((row) => row.action === "terminal.close")
    assert.equal(closes.length, 1)
    const detail = JSON.parse(closes[0]!.detail_json ?? "{}") as Record<string, unknown>
    assert.equal(detail.reason, "backpressure")
  })
})

test("closeTerminalServers closes open sessions on shutdown", async () => {
  await withApp({}, async (app) => {
    const client = await connectWs({
      port: app.port,
      path: socketUrl(),
      headers: authHeaders(),
    })
    try {
      await waitJson(client, (frame) => frame.type === "ready")
      await closeTerminalServers(app.ctx)
      const close = await client.waitClose(3000)
      assert.ok(close.code === 1001 || close.code === 1000 || close.code === 1006)
      await closeTerminalServers(app.ctx)
    } finally {
      client.terminate()
    }
    const closes = auditRows(app).filter((row) => row.action === "terminal.close")
    assert.equal(closes.length, 1)
    const detail = JSON.parse(closes[0]!.detail_json ?? "{}") as Record<string, unknown>
    assert.equal(detail.reason, "shutdown")
  })
})

test("large terminal output streams without crashing", async () => {
  await withApp({}, async (app) => {
    const client = await connectWs({
      port: app.port,
      path: socketUrl(),
      headers: authHeaders(),
    })
    try {
      await waitJson(client, (frame) => frame.type === "ready")
      client.sendBinary(Buffer.from("seq 1 20000\r"))
      const output = await waitOutput(
        client,
        (text) => text.includes("19999") && /[\r\n]20000[\r\n]/.test(text),
        15000,
      )
      assert.match(output, /19999/)
      client.sendBinary(Buffer.from("echo STILL_ALIVE_MARKER\r"))
      const alive = await waitOutput(client, (text) => text.includes("STILL_ALIVE_MARKER"), 8000)
      assert.match(alive, /STILL_ALIVE_MARKER/)
      client.sendText(JSON.stringify({ type: "close" }))
      const close = await client.waitClose(5000)
      assert.equal(close.code, 1000)
    } finally {
      client.terminate()
    }
  })
})
