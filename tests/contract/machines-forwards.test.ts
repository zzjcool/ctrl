import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import http, { request as httpRequest } from "node:http"
import net from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test, type TestContext } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { rmTree } from "../support/scratch.ts"
import { startSshdFixture, type SshdFixture } from "../support/sshd.ts"

const TOKEN = "qkffjz-portfwd-contract-token-8m2n"
const FAKE_KEY = ["-----BEGIN OPENSSH PRIVATE KEY-----", "fake-contract-key-material", "-----END OPENSSH PRIVATE KEY-----", ""].join("\n")

interface Reply {
  status: number
  headers: Record<string, string | string[] | undefined>
  text: string
  json: any
}

interface HttpTarget {
  port: number
  close(): Promise<void>
}

let running: RunningServer
let root = ""
let workspace = ""
let home = ""
let cookie = ""
let sshd: SshdFixture | undefined

function idleLlm(): LlmClient {
  return {
    model: "fake-model",
    async complete(_request: LlmCompleteRequest): Promise<LlmResponse> {
      return {
        text: "(nothing to do)",
        toolCalls: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: "stop",
      }
    },
  }
}

function send(
  method: string,
  requestPath: string,
  body?: unknown,
  headers: Record<string, string> = {},
  authenticated = true,
): Promise<Reply> {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  return new Promise<Reply>((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: running.port,
        method,
        path: requestPath,
        headers: {
          ...(authenticated ? { cookie } : {}),
          ...(payload === undefined ? {} : { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) }),
          ...headers,
        },
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8")
          let json: unknown
          try {
            json = JSON.parse(text)
          } catch {
            json = undefined
          }
          resolve({ status: response.statusCode ?? 0, headers: response.headers, text, json })
        })
      },
    )
    req.on("error", reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

async function createMachine(name: string, overrides: Record<string, unknown> = {}): Promise<string> {
  const created = await send("POST", "/api/v1/machines", {
    name,
    host: "127.0.0.1",
    port: sshd?.port ?? 1,
    username: "root",
    auth: { type: "key", privateKey: sshd?.clientKey ?? FAKE_KEY },
    ...overrides,
  })
  assert.equal(created.status, 201, created.text)
  return String(created.json.id)
}

function requireSshd(t: TestContext): SshdFixture | undefined {
  if (sshd === undefined) {
    t.skip("sshd fixture is unavailable in this environment")
    return undefined
  }
  return sshd
}

async function createTrustedSshdMachine(t: TestContext, name: string): Promise<{ id: string; fixture: SshdFixture } | undefined> {
  const fixture = requireSshd(t)
  if (fixture === undefined) return undefined
  const id = await createMachine(name)
  const scan = await send("POST", `/api/v1/machines/${id}/test`)
  assert.equal(scan.status, 200, scan.text)
  assert.equal(scan.json.needsTrust, true)
  assert.match(String(scan.json.fingerprint), /^SHA256:/u)
  const trust = await send("POST", `/api/v1/machines/${id}/trust`, { fingerprint: scan.json.fingerprint })
  assert.equal(trust.status, 200, trust.text)
  assert.equal(trust.json.trusted, true)
  const online = await send("POST", `/api/v1/machines/${id}/test`)
  assert.equal(online.status, 200, online.text)
  assert.equal(online.json.ok, true, online.text)
  return { id, fixture }
}

function startHttpTarget(): Promise<HttpTarget> {
  return new Promise((resolve, reject) => {
    const sockets = new Set<net.Socket>()
    const server = http.createServer((request, response) => {
      response.setHeader("content-type", "text/plain")
      response.end(`forward-ok:${request.url ?? "/"}`)
    })
    server.on("connection", (socket) => {
      sockets.add(socket)
      socket.once("close", () => sockets.delete(socket))
    })
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address !== null ? address.port : 0
      resolve({
        port,
        close: () =>
          new Promise<void>((done) => {
            for (const socket of sockets) socket.destroy()
            server.close(() => done())
          }),
      })
    })
  })
}

async function fetchText(port: number, requestPath = "/"): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${port}${requestPath}`, { signal: AbortSignal.timeout(3000) })
  assert.equal(response.status, 200)
  return await response.text()
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address !== null ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

function occupyPort(): Promise<{ port: number; close(): Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address !== null ? address.port : 0
      resolve({
        port,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done())
          }),
      })
    })
  })
}

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port })
    const timer = setTimeout(() => {
      socket.destroy()
      resolve(false)
    }, 400)
    socket.once("connect", () => {
      clearTimeout(timer)
      socket.destroy()
      resolve(true)
    })
    socket.once("error", () => {
      clearTimeout(timer)
      socket.destroy()
      resolve(false)
    })
  })
}

async function waitClosed(port: number, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!(await portOpen(port))) return
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  throw new Error(`port ${port} stayed open`)
}

function invalidForwardBodies(): Array<Record<string, unknown>> {
  const bodies: Array<Record<string, unknown>> = []
  for (const localPort of [0, 65536, 7333, "7333", "abc", true]) bodies.push({ targetPort: 80, localPort })
  for (const targetHost of [" ", "user@host", "http://host", "-oProxyCommand=x", "host name", "bad\nhost"]) {
    bodies.push({ targetPort: 80, targetHost })
  }
  for (const targetPort of [0, 65536, 1.5, "80"]) bodies.push({ localPort: "auto", targetPort })
  for (const label of ["x".repeat(65), "bad\nlabel"]) bodies.push({ targetPort: 80, label })
  bodies.push({ targetPort: 80, autoStart: "yes" })
  bodies.push({ targetPort: 80, extra: true })
  return bodies
}

async function assertBadForwardBodies(machineId: string, bodies: Array<Record<string, unknown>>): Promise<void> {
  for (const body of bodies) {
    const reply = await send("POST", `/api/v1/machines/${machineId}/forwards`, body)
    assert.equal(reply.status, 400, JSON.stringify(body))
  }
}

before(async () => {
  root = mkdtempSync(path.join(tmpdir(), "ctrl-forwards-contract-root-"))
  workspace = mkdtempSync(path.join(tmpdir(), "ctrl-forwards-contract-work-"))
  home = mkdtempSync(path.join(tmpdir(), "ctrl-forwards-contract-home-"))
  sshd = await startSshdFixture()
  running = await startServer({
    root,
    agent: "machines-forwards-contract",
    workspace,
    port: 0,
    host: "127.0.0.1",
    authToken: TOKEN,
    model: "fake-model",
    dream: false,
    scheduler: { enabled: false },
    createLlm: () => idleLlm(),
    env: { ...process.env, HOME: home },
  })
  const login = await send("POST", "/api/v1/auth/login", { token: TOKEN }, {}, false)
  assert.equal(login.status, 200, login.text)
  const header = login.headers["set-cookie"]
  cookie = Array.isArray(header) ? String(header[0]) : String(header)
})

after(async () => {
  await running.close()
  sshd?.dispose()
  await rmTree(root)
  await rmTree(workspace)
  await rmTree(home)
})

test("forwards endpoints require authentication and reject cross-origin requests", async () => {
  const entries: Array<[string, string]> = [
    ["GET", "/api/v1/machines/local/forwards"],
    ["POST", "/api/v1/machines/local/forwards"],
    ["POST", "/api/v1/machines/mach-x/forwards/fwd-1/start"],
    ["DELETE", "/api/v1/machines/mach-x/forwards/fwd-1"],
  ]
  for (const [method, requestPath] of entries) {
    const body = method === "GET" || method === "DELETE" ? undefined : {}
    const anonymous = await send(method, requestPath, body, {}, false)
    assert.equal(anonymous.status, 401, `${method} ${requestPath}`)
    const foreign = await send(method, requestPath, body, { origin: "https://evil.example" })
    assert.equal(foreign.status, 403, `${method} ${requestPath}`)
  }
})

test("forward validation rejects bad fields, local machines and disabled machines", async () => {
  const localCreate = await send("POST", "/api/v1/machines/local/forwards", { targetPort: 80 })
  assert.equal(localCreate.status, 400, localCreate.text)
  const localList = await send("GET", "/api/v1/machines/local/forwards")
  assert.equal(localList.status, 200, localList.text)
  assert.deepEqual(localList.json.forwards, [])
  const localPatch = await send("PATCH", "/api/v1/machines/local/forwards/fwd-any", { label: "x" })
  assert.equal(localPatch.status, 400)
  const localStart = await send("POST", "/api/v1/machines/local/forwards/fwd-any/start")
  assert.equal(localStart.status, 400)
  const localDelete = await send("DELETE", "/api/v1/machines/local/forwards/fwd-any")
  assert.equal(localDelete.status, 400)
  const machineId = await createMachine("validate-forward-box", { auth: { type: "key", privateKey: FAKE_KEY } })
  await assertBadForwardBodies(machineId, invalidForwardBodies())
  const forward = await send("POST", `/api/v1/machines/${machineId}/forwards`, { localPort: "auto", targetPort: 80 })
  assert.equal(forward.status, 201, forward.text)
  const fid = String(forward.json.id)
  const disable = await send("PATCH", `/api/v1/machines/${machineId}`, { disabled: true })
  assert.equal(disable.status, 200, disable.text)
  const cleared = await send("GET", `/api/v1/machines/${machineId}/forwards`)
  assert.equal(cleared.status, 200, cleared.text)
  assert.deepEqual(cleared.json.forwards, [])
  const createDisabled = await send("POST", `/api/v1/machines/${machineId}/forwards`, { localPort: "auto", targetPort: 81 })
  assert.equal(createDisabled.status, 409, createDisabled.text)
  assert.equal(createDisabled.json.errorCode, "MACHINE_DISABLED")
  const patchDisabled = await send("PATCH", `/api/v1/machines/${machineId}/forwards/${fid}`, { label: "nope" })
  assert.equal(patchDisabled.status, 409, patchDisabled.text)
  const startDisabled = await send("POST", `/api/v1/machines/${machineId}/forwards/${fid}/start`)
  assert.equal(startDisabled.status, 409, startDisabled.text)
  await send("DELETE", `/api/v1/machines/${machineId}`)
})

test("forwards CRUD allocates ports, patches endpoints and reuses deleted ports", async () => {
  const machineId = await createMachine("crud-forward-box", { auth: { type: "key", privateKey: FAKE_KEY } })
  const initial = await send("GET", `/api/v1/machines/${machineId}/forwards`)
  assert.equal(initial.status, 200, initial.text)
  assert.deepEqual(initial.json.forwards, [])
  const first = await send("POST", `/api/v1/machines/${machineId}/forwards`, {
    label: "  web  ",
    localPort: "auto",
    targetPort: 8080,
  })
  assert.equal(first.status, 201, first.text)
  assert.match(String(first.json.id), /^fwd-/u)
  assert.equal(first.json.label, "web")
  assert.equal(first.json.targetHost, "127.0.0.1")
  assert.equal(typeof first.json.localPort, "number")
  assert.equal(first.json.autoStart, false)
  assert.equal(first.json.runtime.state, "stopped")
  assert.equal(first.json.runtime.attempts, 0)
  const manualPort = await freePort()
  const second = await send("POST", `/api/v1/machines/${machineId}/forwards`, {
    localPort: manualPort,
    targetHost: "localhost",
    targetPort: 8081,
  })
  assert.equal(second.status, 201, second.text)
  assert.equal(second.json.localPort, manualPort)
  const duplicate = await send("POST", `/api/v1/machines/${machineId}/forwards`, { localPort: manualPort, targetPort: 8082 })
  assert.equal(duplicate.status, 409, duplicate.text)
  assert.equal(duplicate.json.errorCode, "PORT_IN_USE")
  const occupied = await occupyPort()
  try {
    const blocked = await send("POST", `/api/v1/machines/${machineId}/forwards`, { localPort: occupied.port, targetPort: 8082 })
    assert.equal(blocked.status, 409, blocked.text)
    assert.equal(blocked.json.errorCode, "PORT_IN_USE")
  } finally {
    await occupied.close()
  }
  const ipv6 = await send("POST", `/api/v1/machines/${machineId}/forwards`, { localPort: "", targetHost: "[::1]", targetPort: 8443 })
  assert.equal(ipv6.status, 201, ipv6.text)
  assert.equal(ipv6.json.targetHost, "::1")
  assert.equal(typeof ipv6.json.localPort, "number")
  const nextPort = await freePort()
  const patched = await send("PATCH", `/api/v1/machines/${machineId}/forwards/${second.json.id}`, {
    localPort: nextPort,
    label: "changed",
    targetHost: "[::1]",
    targetPort: 9000,
    autoStart: true,
  })
  assert.equal(patched.status, 200, patched.text)
  assert.equal(patched.json.localPort, nextPort)
  assert.equal(patched.json.targetHost, "::1")
  assert.equal(patched.json.autoStart, true)
  const deleted = await send("DELETE", `/api/v1/machines/${machineId}/forwards/${second.json.id}`)
  assert.equal(deleted.status, 200, deleted.text)
  assert.deepEqual(deleted.json, { deleted: true, id: second.json.id, machineId })
  const gone = await send("GET", `/api/v1/machines/${machineId}/forwards/${second.json.id}`)
  assert.equal(gone.status, 404)
  const recreated = await send("POST", `/api/v1/machines/${machineId}/forwards`, { localPort: nextPort, targetPort: 9090 })
  assert.equal(recreated.status, 201, recreated.text)
  assert.equal(recreated.json.localPort, nextPort)
  const listed = await send("GET", `/api/v1/machines/${machineId}/forwards`)
  assert.equal(listed.status, 200, listed.text)
  assert.equal(listed.json.forwards.length, 3)
  await send("DELETE", `/api/v1/machines/${machineId}`)
})

test("unknown forward ids return 404 for every operation", async () => {
  const machineId = await createMachine("missing-forward-box", { auth: { type: "key", privateKey: FAKE_KEY } })
  try {
    const read = await send("GET", `/api/v1/machines/${machineId}/forwards/fwd-missing`)
    assert.equal(read.status, 404)
    const patch = await send("PATCH", `/api/v1/machines/${machineId}/forwards/fwd-missing`, { label: "x" })
    assert.equal(patch.status, 404)
    const start = await send("POST", `/api/v1/machines/${machineId}/forwards/fwd-missing/start`)
    assert.equal(start.status, 404)
    const stop = await send("POST", `/api/v1/machines/${machineId}/forwards/fwd-missing/stop`)
    assert.equal(stop.status, 404)
    const remove = await send("DELETE", `/api/v1/machines/${machineId}/forwards/fwd-missing`)
    assert.equal(remove.status, 404)
  } finally {
    await send("DELETE", `/api/v1/machines/${machineId}`)
  }
})

test("machine updates preserve forwards and forward audit omits keys and proxy passwords", async () => {
  const proxyPassword = "proxy-contract-secret-k2m9"
  const machineId = await createMachine("audit-forward-box", {
    auth: { type: "key", privateKey: FAKE_KEY },
    proxy: { type: "socks5", host: "127.0.0.1", port: 1080, username: "u", password: proxyPassword },
  })
  try {
    const created = await send("POST", `/api/v1/machines/${machineId}/forwards`, {
      label: "audit",
      localPort: "auto",
      targetHost: "127.0.0.1",
      targetPort: 8080,
    })
    assert.equal(created.status, 201, created.text)
    const forwardId = String(created.json.id)
    const updated = await send("PATCH", `/api/v1/machines/${machineId}/forwards/${forwardId}`, {
      label: "audit-2",
      targetPort: 8081,
    })
    assert.equal(updated.status, 200, updated.text)
    const renamed = await send("PATCH", `/api/v1/machines/${machineId}`, { name: "audit-forward-box-2", tags: ["ops"] })
    assert.equal(renamed.status, 200, renamed.text)
    const preserved = renamed.json.forwards.find((forward: { id: string }) => forward.id === forwardId)
    assert.ok(preserved)
    assert.equal(preserved.label, "audit-2")
    assert.equal(preserved.runtime.state, "stopped")
    const deleted = await send("DELETE", `/api/v1/machines/${machineId}/forwards/${forwardId}`)
    assert.equal(deleted.status, 200, deleted.text)
    const detail = await send("GET", `/api/v1/machines/${machineId}`)
    assert.equal(detail.status, 200, detail.text)
    assert.deepEqual(detail.json.forwards, [])
    const audit = await send("GET", `/api/v1/machines/${machineId}/audit`)
    assert.equal(audit.status, 200, audit.text)
    const actions = audit.json.items.map((item: { action: string }) => item.action)
    for (const action of ["forward.create", "forward.update", "forward.delete"]) {
      assert.ok(actions.includes(action), action)
    }
    assert.equal(audit.text.includes("fake-contract-key-material"), false)
    assert.equal(audit.text.includes(proxyPassword), false)
    assert.equal(audit.text.includes("BEGIN OPENSSH PRIVATE KEY"), false)
  } finally {
    await send("DELETE", `/api/v1/machines/${machineId}`)
  }
})

test("a machine accepts at most 16 forwards", async () => {
  const machineId = await createMachine("limit-forward-box", { auth: { type: "key", privateKey: FAKE_KEY } })
  try {
    for (let index = 0; index < 16; index += 1) {
      const created = await send("POST", `/api/v1/machines/${machineId}/forwards`, {
        localPort: "auto",
        targetPort: 8000 + index,
      })
      assert.equal(created.status, 201, created.text)
    }
    const extra = await send("POST", `/api/v1/machines/${machineId}/forwards`, { localPort: "auto", targetPort: 9000 })
    assert.equal(extra.status, 409, extra.text)
    assert.match(String(extra.json.error), /at most 16/u)
  } finally {
    await send("DELETE", `/api/v1/machines/${machineId}`)
  }
})

test("real sshd machine trusts, starts and stops a forward over the API", async (t: TestContext) => {
  const trusted = await createTrustedSshdMachine(t, "tunnel-box")
  if (trusted === undefined) return
  const target = await startHttpTarget()
  t.after(() => target.close())
  const created = await send("POST", `/api/v1/machines/${trusted.id}/forwards`, {
    localPort: "auto",
    targetHost: "127.0.0.1",
    targetPort: target.port,
  })
  assert.equal(created.status, 201, created.text)
  const forwardId = String(created.json.id)
  const localPort = Number(created.json.localPort)
  const started = await send("POST", `/api/v1/machines/${trusted.id}/forwards/${forwardId}/start`)
  assert.equal(started.status, 200, started.text)
  assert.equal(started.json.runtime.state, "running")
  assert.equal(typeof started.json.runtime.pid, "number")
  assert.equal(await fetchText(localPort, "/hello"), "forward-ok:/hello")
  const detail = await send("GET", `/api/v1/machines/${trusted.id}`)
  assert.equal(detail.status, 200, detail.text)
  const listed = detail.json.forwards.find((forward: { id: string }) => forward.id === forwardId)
  assert.ok(listed)
  assert.equal(listed.runtime.state, "running")
  assert.equal(listed.runtime.pid, started.json.runtime.pid)
  const stopped = await send("POST", `/api/v1/machines/${trusted.id}/forwards/${forwardId}/stop`)
  assert.equal(stopped.status, 200, stopped.text)
  assert.equal(stopped.json.runtime.state, "stopped")
  await waitClosed(localPort)
  await assert.rejects(() => fetch(`http://127.0.0.1:${localPort}/`, { signal: AbortSignal.timeout(1000) }))
  const removed = await send("DELETE", `/api/v1/machines/${trusted.id}/forwards/${forwardId}`)
  assert.equal(removed.status, 200, removed.text)
  const reused = await send("POST", `/api/v1/machines/${trusted.id}/forwards`, { localPort, targetPort: target.port })
  assert.equal(reused.status, 201, reused.text)
  assert.equal(reused.json.localPort, localPort)
  const audit = await send("GET", `/api/v1/machines/${trusted.id}/audit`)
  assert.equal(audit.status, 200, audit.text)
  assert.ok(audit.json.items.some((item: { action: string }) => item.action === "forward.start"))
  assert.ok(audit.json.items.some((item: { action: string }) => item.action === "forward.stop"))
  const deleted = await send("DELETE", `/api/v1/machines/${trusted.id}`)
  assert.equal(deleted.status, 200, deleted.text)
})

test("starting an untrusted forward returns HTTP 200 with error runtime", async (t: TestContext) => {
  const fixture = requireSshd(t)
  if (fixture === undefined) return
  const machineId = await createMachine("untrusted-forward-box")
  try {
    const created = await send("POST", `/api/v1/machines/${machineId}/forwards`, { localPort: "auto", targetPort: 80 })
    assert.equal(created.status, 201, created.text)
    const forwardId = String(created.json.id)
    const started = await send("POST", `/api/v1/machines/${machineId}/forwards/${forwardId}/start`)
    assert.equal(started.status, 200, started.text)
    assert.equal(started.json.runtime.state, "error")
    assert.equal(started.json.runtime.errorCode, "HOST_KEY_UNKNOWN")
    assert.match(String(started.json.runtime.lastError), /HOST_KEY_UNKNOWN/u)
    const stopped = await send("POST", `/api/v1/machines/${machineId}/forwards/${forwardId}/stop`)
    assert.equal(stopped.status, 200, stopped.text)
    assert.equal(stopped.json.runtime.state, "stopped")
    const audit = await send("GET", `/api/v1/machines/${machineId}/audit`)
    assert.equal(audit.status, 200, audit.text)
    assert.ok(audit.json.items.some((item: { action: string }) => item.action === "forward.start"))
    assert.equal(audit.text.includes("BEGIN OPENSSH PRIVATE KEY"), false)
  } finally {
    const deleted = await send("DELETE", `/api/v1/machines/${machineId}`)
    assert.equal(deleted.status, 200, deleted.text)
  }
})

test("deleting a machine stops a running forward and releases its local port", async (t: TestContext) => {
  const trusted = await createTrustedSshdMachine(t, "delete-running-box")
  if (trusted === undefined) return
  const target = await startHttpTarget()
  t.after(() => target.close())
  const created = await send("POST", `/api/v1/machines/${trusted.id}/forwards`, {
    localPort: "auto",
    targetPort: target.port,
  })
  assert.equal(created.status, 201, created.text)
  const forwardId = String(created.json.id)
  const localPort = Number(created.json.localPort)
  const started = await send("POST", `/api/v1/machines/${trusted.id}/forwards/${forwardId}/start`)
  assert.equal(started.status, 200, started.text)
  assert.equal(started.json.runtime.state, "running")
  const deleted = await send("DELETE", `/api/v1/machines/${trusted.id}`)
  assert.equal(deleted.status, 200, deleted.text)
  await waitClosed(localPort)
  const gone = await send("GET", `/api/v1/machines/${trusted.id}`)
  assert.equal(gone.status, 404)
})
