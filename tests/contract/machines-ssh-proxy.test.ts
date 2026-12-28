import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, mkdtempSync } from "node:fs"
import { request as httpRequest } from "node:http"
import net from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test, type TestContext } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { rmTree } from "../support/scratch.ts"
import { startSocks5Proxy, type Socks5ProxyHandle } from "../support/socks5.ts"
import { startSshdFixture, type SshdFixture } from "../support/sshd.ts"

const TOKEN = "proxy-contract-token-7r3m9e60"
const SOCKS_USER = "proxy-user"
const SOCKS_PASSWORD = "qzxvb-socks-pass-4m2p"
const COMMAND_SECRET = "secret"
const COMMAND_PROXY = `ssh -o ProxyCommand=nc -X 5 -x https://user:${COMMAND_SECRET}@127.0.0.1:1080 %h %p`
const BULLETS = "\u2022\u2022\u2022\u2022"

interface Reply {
  status: number
  headers: Record<string, string | string[] | undefined>
  text: string
  json: any
}

let running: RunningServer
let root = ""
let workspace = ""
let tempHome = ""
let savedHome: string | undefined
let cookie = ""
let sshd: SshdFixture | undefined
let socks5: Socks5ProxyHandle | undefined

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
          ...(payload === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }),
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

function assertNoSecretText(text: string, secret: string): void {
  const trimmed = secret.trim()
  assert.equal(text.includes(trimmed), false)
  for (const line of trimmed.split(/\r?\n/u)) {
    if (line.length >= 24) assert.equal(text.includes(line), false)
  }
}

function assertNoProxyPasswordLeak(text: string, secret: string): void {
  assertNoSecretText(text, secret)
  assert.equal(text.includes("password"), false)
}

function requireFixtures(t: TestContext): { sshd: SshdFixture; socks5: Socks5ProxyHandle } | undefined {
  if (sshd === undefined || socks5 === undefined) {
    t.skip("sshd fixture is unavailable in this environment")
    return undefined
  }
  return { sshd, socks5 }
}

function closedPort(): Promise<number> {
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

async function createJumpProxyMachine(): Promise<string> {
  const jump = await send("POST", "/api/v1/machines", {
    name: "proxy-jump-box",
    host: "127.0.0.1",
    port: 1,
    username: "root",
    auth: { type: "agent" },
    proxy: { type: "jump", jump: "bastion.example" },
  })
  assert.equal(jump.status, 201, jump.text)
  assert.deepEqual(jump.json.proxy, { type: "jump", jump: "bastion.example" })
  assert.equal(Object.hasOwn(jump.json.proxy, "password"), false)
  return String(jump.json.id)
}

async function createCommandProxyMachine(name: string, commandValue: string, exact: boolean): Promise<string> {
  const command = await send("POST", "/api/v1/machines", {
    name,
    host: "127.0.0.1",
    port: 1,
    username: "root",
    auth: { type: "agent" },
    proxy: { type: "command", command: commandValue },
  })
  assert.equal(command.status, 201, command.text)
  assert.equal(command.json.proxy.type, "command")
  if (exact) assert.equal(command.json.proxy.command, commandValue)
  assert.equal(Object.hasOwn(command.json.proxy, "password"), false)
  return String(command.json.id)
}

async function createSocksProxyMachine(): Promise<string> {
  const socks = await send("POST", "/api/v1/machines", {
    name: "proxy-socks-box",
    host: "127.0.0.1",
    port: 1,
    username: "root",
    auth: { type: "agent" },
    proxy: {
      type: "socks5",
      host: "127.0.0.1",
      port: 1080,
      username: SOCKS_USER,
      password: SOCKS_PASSWORD,
    },
  })
  assert.equal(socks.status, 201, socks.text)
  assert.equal(socks.json.proxy.type, "socks5")
  assert.equal(socks.json.proxy.host, "127.0.0.1")
  assert.equal(socks.json.proxy.port, 1080)
  assert.equal(socks.json.proxy.username, SOCKS_USER)
  assert.equal(socks.json.proxy.hasPassword, true)
  assert.equal(Object.hasOwn(socks.json.proxy, "password"), false)
  assertNoProxyPasswordLeak(socks.text, SOCKS_PASSWORD)
  return String(socks.json.id)
}

async function assertProxyListMasking(commandId: string, socksId: string): Promise<void> {
  const listed = await send("GET", "/api/v1/machines")
  assert.equal(listed.status, 200, listed.text)
  assert.equal(listed.text.includes("secret@"), false)
  assert.equal(listed.text.includes(COMMAND_SECRET), false)
  assert.equal(listed.text.includes("tok999@"), false)
  assert.equal(listed.text.includes(`alice:${BULLETS}@`), true)
  assert.equal(listed.text.includes(BULLETS), true)
  assertNoProxyPasswordLeak(listed.text, SOCKS_PASSWORD)
  const listedCommand = listed.json.machines.find((machine: { id: string }) => machine.id === commandId)
  assert.ok(listedCommand)
  assert.equal(listedCommand.proxy.type, "command")
  assert.equal(listedCommand.proxy.command.includes("secret@"), false)
  assert.equal(listedCommand.proxy.command.includes(BULLETS), true)
  const listedSocks = listed.json.machines.find((machine: { id: string }) => machine.id === socksId)
  assert.ok(listedSocks)
  assert.equal(listedSocks.proxy.hasPassword, true)
  assert.equal(Object.hasOwn(listedSocks.proxy, "password"), false)
}

async function assertProxyDetailsAndAudits(jumpId: string, commandId: string, socksId: string): Promise<void> {
  const jumpDetail = await send("GET", `/api/v1/machines/${jumpId}`)
  assert.equal(jumpDetail.status, 200, jumpDetail.text)
  assert.deepEqual(jumpDetail.json.proxy, { type: "jump", jump: "bastion.example" })
  const commandDetail = await send("GET", `/api/v1/machines/${commandId}`)
  assert.equal(commandDetail.status, 200, commandDetail.text)
  assert.equal(commandDetail.json.proxy.type, "command")
  assert.equal(typeof commandDetail.json.proxy.command, "string")
  assert.equal(commandDetail.text.includes(SOCKS_PASSWORD), false)
  assert.equal(commandDetail.text.includes("password"), false)
  const socksDetail = await send("GET", `/api/v1/machines/${socksId}`)
  assert.equal(socksDetail.status, 200, socksDetail.text)
  assert.equal(socksDetail.json.proxy.type, "socks5")
  assert.equal(socksDetail.json.proxy.hasPassword, true)
  assert.equal(Object.hasOwn(socksDetail.json.proxy, "password"), false)
  assertNoProxyPasswordLeak(socksDetail.text, SOCKS_PASSWORD)
  const commandAudit = await send("GET", `/api/v1/machines/${commandId}/audit`)
  assert.equal(commandAudit.status, 200, commandAudit.text)
  assert.equal(commandAudit.text.includes("secret@"), false)
  assert.equal(commandAudit.text.includes(COMMAND_PROXY), false)
  assertNoProxyPasswordLeak(commandAudit.text, SOCKS_PASSWORD)
  const socksAudit = await send("GET", `/api/v1/machines/${socksId}/audit`)
  assert.equal(socksAudit.status, 200, socksAudit.text)
  assertNoProxyPasswordLeak(socksAudit.text, SOCKS_PASSWORD)
}

async function assertProxyPatchClearFlow(): Promise<void> {
  const created = await send("POST", "/api/v1/machines", {
    name: "proxy-patch-box",
    host: "127.0.0.1",
    port: 1,
    username: "root",
    auth: { type: "agent" },
    proxy: { type: "jump", jump: "bastion.example" },
  })
  assert.equal(created.status, 201, created.text)
  const id = String(created.json.id)
  const preserved = await send("PATCH", `/api/v1/machines/${id}`, { name: "proxy-patch-box-2" })
  assert.equal(preserved.status, 200, preserved.text)
  assert.deepEqual(preserved.json.proxy, { type: "jump", jump: "bastion.example" })
  const preservedDetail = await send("GET", `/api/v1/machines/${id}`)
  assert.equal(preservedDetail.status, 200, preservedDetail.text)
  assert.deepEqual(preservedDetail.json.proxy, { type: "jump", jump: "bastion.example" })
  const clearedNull = await send("PATCH", `/api/v1/machines/${id}`, { proxy: null })
  assert.equal(clearedNull.status, 200, clearedNull.text)
  assert.equal(Object.hasOwn(clearedNull.json, "proxy"), false)
  const detailAfterNull = await send("GET", `/api/v1/machines/${id}`)
  assert.equal(Object.hasOwn(detailAfterNull.json, "proxy"), false)
  const commandProxy = await send("PATCH", `/api/v1/machines/${id}`, {
    proxy: { type: "command", command: COMMAND_PROXY },
  })
  assert.equal(commandProxy.status, 200, commandProxy.text)
  assert.equal(commandProxy.json.proxy.type, "command")
  assert.equal(commandProxy.json.proxy.command, COMMAND_PROXY)
  const clearedNone = await send("PATCH", `/api/v1/machines/${id}`, { proxy: { type: "none" } })
  assert.equal(clearedNone.status, 200, clearedNone.text)
  assert.equal(Object.hasOwn(clearedNone.json, "proxy"), false)
  const detailAfterNone = await send("GET", `/api/v1/machines/${id}`)
  assert.equal(Object.hasOwn(detailAfterNone.json, "proxy"), false)
}

async function assertSocksPatchPasswordFlow(): Promise<void> {
  const socks = await send("POST", "/api/v1/machines", {
    name: "proxy-socks-patch-box",
    host: "127.0.0.1",
    port: 22,
    username: "root",
    auth: { type: "agent" },
    proxy: {
      type: "socks5",
      host: "127.0.0.1",
      port: 1080,
      username: SOCKS_USER,
      password: SOCKS_PASSWORD,
    },
  })
  assert.equal(socks.status, 201, socks.text)
  const socksId = String(socks.json.id)
  assert.equal(socks.json.proxy.hasPassword, true)
  const socksOmitted = await send("PATCH", `/api/v1/machines/${socksId}`, { name: "proxy-socks-patch-box-2" })
  assert.equal(socksOmitted.status, 200, socksOmitted.text)
  assert.equal(socksOmitted.json.proxy.hasPassword, true)
  assertNoProxyPasswordLeak(socksOmitted.text, SOCKS_PASSWORD)
  const socksNoPasswordField = await send("PATCH", `/api/v1/machines/${socksId}`, {
    proxy: { type: "socks5", host: "127.0.0.1", port: 1081, username: SOCKS_USER },
  })
  assert.equal(socksNoPasswordField.status, 200, socksNoPasswordField.text)
  assert.equal(socksNoPasswordField.json.proxy.host, "127.0.0.1")
  assert.equal(socksNoPasswordField.json.proxy.port, 1081)
  assert.equal(socksNoPasswordField.json.proxy.hasPassword, true)
  assert.equal(Object.hasOwn(socksNoPasswordField.json.proxy, "password"), false)
  assertNoProxyPasswordLeak(socksNoPasswordField.text, SOCKS_PASSWORD)
  const socksDetailKept = await send("GET", `/api/v1/machines/${socksId}`)
  assert.equal(socksDetailKept.status, 200, socksDetailKept.text)
  assert.equal(socksDetailKept.json.proxy.hasPassword, true)
  assertNoProxyPasswordLeak(socksDetailKept.text, SOCKS_PASSWORD)
  const socksCleared = await send("PATCH", `/api/v1/machines/${socksId}`, {
    proxy: {
      type: "socks5",
      host: "127.0.0.1",
      port: 1081,
      username: SOCKS_USER,
      password: "",
    },
  })
  assert.equal(socksCleared.status, 200, socksCleared.text)
  assert.equal(socksCleared.json.proxy.hasPassword, false)
  assertNoProxyPasswordLeak(socksCleared.text, SOCKS_PASSWORD)
  const socksDetailCleared = await send("GET", `/api/v1/machines/${socksId}`)
  assert.equal(socksDetailCleared.status, 200, socksDetailCleared.text)
  assert.equal(socksDetailCleared.json.proxy.hasPassword, false)
  assertNoProxyPasswordLeak(socksDetailCleared.text, SOCKS_PASSWORD)
}

before(async () => {
  root = mkdtempSync(path.join(tmpdir(), "ctrl-proxy-contract-root-"))
  workspace = mkdtempSync(path.join(tmpdir(), "ctrl-proxy-contract-work-"))
  tempHome = mkdtempSync(path.join(tmpdir(), "ctrl-proxy-contract-home-"))
  chmodSync(tempHome, 0o700)
  mkdirSync(path.join(tempHome, ".ssh"), { recursive: true, mode: 0o700 })
  chmodSync(path.join(tempHome, ".ssh"), 0o700)
  savedHome = process.env.HOME
  process.env.HOME = tempHome
  sshd = await startSshdFixture()
  if (sshd !== undefined) {
    socks5 = await startSocks5Proxy({
      targetHost: "127.0.0.1",
      targetPort: sshd.port,
      username: SOCKS_USER,
      password: SOCKS_PASSWORD,
    })
  }
  running = await startServer({
    root,
    agent: "machines-proxy-contract",
    workspace,
    port: 0,
    host: "127.0.0.1",
    authToken: TOKEN,
    model: "fake-model",
    dream: false,
    scheduler: { enabled: false },
    createLlm: () => idleLlm(),
    env: { ...process.env, HOME: tempHome },
  })
  const login = await send("POST", "/api/v1/auth/login", { token: TOKEN }, {}, false)
  assert.equal(login.status, 200, login.text)
  const header = login.headers["set-cookie"]
  cookie = Array.isArray(header) ? String(header[0]) : String(header)
})

after(async () => {
  await socks5?.close()
  sshd?.dispose()
  await running.close()
  if (savedHome === undefined) delete process.env.HOME
  else process.env.HOME = savedHome
  await rmTree(root)
  await rmTree(workspace)
  await rmTree(tempHome)
})

test("machines proxy endpoints require authentication and reject cross-origin writes", async () => {
  const machineBody = {
    name: "csrf-proxy-box",
    host: "127.0.0.1",
    port: 1,
    username: "root",
    auth: { type: "agent" },
    proxy: { type: "jump", jump: "bastion.example" },
  }
  const anonymousCreate = await send("POST", "/api/v1/machines", machineBody, {}, false)
  assert.equal(anonymousCreate.status, 401)
  const foreignCreate = await send("POST", "/api/v1/machines", machineBody, { origin: "https://evil.example" })
  assert.equal(foreignCreate.status, 403)
  const draftBody = {
    host: "127.0.0.1",
    port: 1,
    username: "root",
    auth: { type: "agent" },
    proxy: { type: "jump", jump: "bastion.example" },
  }
  const anonymousDraft = await send("POST", "/api/v1/machines/test", draftBody, {}, false)
  assert.equal(anonymousDraft.status, 401)
  const foreignDraft = await send("POST", "/api/v1/machines/test", draftBody, { origin: "https://evil.example" })
  assert.equal(foreignDraft.status, 403)
  const parseBody = { text: "Host proxy-box\n  ProxyJump bastion.example\n", origin: "paste" }
  const anonymousParse = await send("POST", "/api/v1/machines/ssh-config/parse", parseBody, {}, false)
  assert.equal(anonymousParse.status, 401)
  const foreignParse = await send("POST", "/api/v1/machines/ssh-config/parse", parseBody, { origin: "https://evil.example" })
  assert.equal(foreignParse.status, 403)
  const anonymousList = await send("GET", "/api/v1/machines", undefined, {}, false)
  assert.equal(anonymousList.status, 401)
})

test("machine create returns jump, command and socks5 proxies while list masks command credentials", async () => {
  const jumpId = await createJumpProxyMachine()
  const commandId = await createCommandProxyMachine("proxy-command-box", COMMAND_PROXY, true)
  const bareCommand = "ssh -o ProxyCommand=nc -X 5 -x alice:tok999@127.0.0.1:1080 %h %p"
  await createCommandProxyMachine("proxy-bare-command-box", bareCommand, false)
  const socksId = await createSocksProxyMachine()
  await assertProxyListMasking(commandId, socksId)
  await assertProxyDetailsAndAudits(jumpId, commandId, socksId)
})

test("proxy validation rejects invalid jump, command and socks5 inputs across create, patch and draft test", async () => {
  const target = await send("POST", "/api/v1/machines", {
    name: "proxy-validation-target",
    host: "127.0.0.1",
    port: 1,
    username: "root",
    auth: { type: "agent" },
  })
  assert.equal(target.status, 201, target.text)
  const targetId = String(target.json.id)
  assert.equal(target.text.includes('"proxy"'), false)
  const invalidProxies: unknown[] = [
    { type: "command", command: "ssh -o ProxyCommand=foo\nbar" },
    { type: "command", command: "ssh -o ProxyCommand=foo\u0000bar" },
    { type: "command", command: "ssh -o ProxyCommand=foo\u0007bar" },
    { type: "jump", jump: "bastion host" },
    { type: "jump", jump: "-oProxyCommand=evil" },
    { type: "socks5", host: "127.0.0.1", port: 0 },
    { type: "socks5", host: "127.0.0.1", port: 65536 },
    { type: "socks5", host: "127.0.0.1 bad", port: 1080 },
    { type: "socks5", host: "bad host", port: 1080 },
    { type: "http", host: "127.0.0.1", port: 8080 },
    { type: "jump", jump: "bastion.example", extra: "x" },
    { type: "command", command: "ssh bastion", extra: "x" },
    { type: "socks5", host: "127.0.0.1", port: 1080, extra: "x" },
    { type: "none", extra: "x" },
  ]

  for (const [index, proxy] of invalidProxies.entries()) {
    const created = await send("POST", "/api/v1/machines", {
      name: `proxy-invalid-${index}`,
      host: "127.0.0.1",
      port: 22,
      username: "root",
      auth: { type: "agent" },
      proxy,
    })
    assert.equal(created.status, 400, created.text)
    assert.equal(created.json.code, "machines.error-proxy-invalid")
    const patched = await send("PATCH", `/api/v1/machines/${targetId}`, { proxy })
    assert.equal(patched.status, 400, patched.text)
    assert.equal(patched.json.code, "machines.error-proxy-invalid")
    const drafted = await send("POST", "/api/v1/machines/test", {
      host: "127.0.0.1",
      port: 2222,
      username: "root",
      auth: { type: "agent" },
      proxy,
    })
    assert.equal(drafted.status, 400, drafted.text)
    assert.equal(drafted.json.code, "machines.error-proxy-invalid")
  }
  const targetDetail = await send("GET", `/api/v1/machines/${targetId}`)
  assert.equal(targetDetail.status, 200, targetDetail.text)
  assert.equal(Object.hasOwn(targetDetail.json, "proxy"), false)

  const omitted = await send("POST", "/api/v1/machines", {
    name: "proxy-omitted-box",
    host: "127.0.0.1",
    port: 22,
    username: "root",
    auth: { type: "agent" },
  })
  assert.equal(omitted.status, 201, omitted.text)
  assert.equal(omitted.text.includes('"proxy"'), false)
  const omittedDetail = await send("GET", `/api/v1/machines/${String(omitted.json.id)}`)
  assert.equal(omittedDetail.status, 200, omittedDetail.text)
  assert.equal(Object.hasOwn(omittedDetail.json, "proxy"), false)
})

test("proxy patch preserves omitted values, clears with null or none, and manages socks5 hasPassword", async () => {
  await assertProxyPatchClearFlow()
  await assertSocksPatchPasswordFlow()
})

test("draft test through socks5 proxy returns needsTrust and online, and dead proxy reports PROXY_FAILED", async (t: TestContext) => {
  const fixtures = requireFixtures(t)
  if (fixtures === undefined) return
  const body = {
    host: "127.0.0.1",
    port: fixtures.sshd.port,
    username: "root",
    auth: { type: "key", privateKey: fixtures.sshd.clientKey },
    proxy: {
      type: "socks5",
      host: "127.0.0.1",
      port: fixtures.socks5.port,
      username: SOCKS_USER,
      password: SOCKS_PASSWORD,
    },
  }
  const scan = await send("POST", "/api/v1/machines/test", body)
  assert.equal(scan.status, 200, scan.text)
  assert.equal(scan.json.ok, false)
  assert.equal(scan.json.needsTrust, true)
  assert.equal(scan.json.errorCode, "HOST_KEY_UNKNOWN")
  assert.match(String(scan.json.fingerprint), /^SHA256:/u)
  assertNoProxyPasswordLeak(scan.text, SOCKS_PASSWORD)
  assertNoSecretText(scan.text, fixtures.sshd.clientKey)

  const online = await send("POST", "/api/v1/machines/test", {
    ...body,
    hostKeyFingerprint: scan.json.fingerprint,
  })
  assert.equal(online.status, 200, online.text)
  assert.equal(online.json.ok, true)
  assert.equal(online.json.state, "online")
  assert.equal(online.json.needsTrust, false)
  assert.equal(online.json.steps?.reach?.ok, true)
  assert.equal(online.json.steps?.hostKey?.ok, true)
  assert.equal(online.json.steps?.auth?.ok, true)
  assert.equal(online.json.steps?.probe?.ok, true)
  assertNoProxyPasswordLeak(online.text, SOCKS_PASSWORD)
  assertNoSecretText(online.text, fixtures.sshd.clientKey)

  const deadPort = await closedPort()
  const dead = await send("POST", "/api/v1/machines/test", {
    ...body,
    proxy: {
      type: "socks5",
      host: "127.0.0.1",
      port: deadPort,
      username: SOCKS_USER,
      password: SOCKS_PASSWORD,
    },
  })
  assert.equal(dead.status, 200, dead.text)
  assert.equal(dead.json.ok, false)
  assert.equal(dead.json.state, "offline")
  assert.equal(dead.json.errorCode, "PROXY_FAILED")
  assert.notEqual(dead.json.errorCode, "AUTH_FAILED")
  assertNoProxyPasswordLeak(dead.text, SOCKS_PASSWORD)
  assertNoSecretText(dead.text, fixtures.sshd.clientKey)
})

test("created machine trusts, tests online and keeps socks5 credentials masked", async (t: TestContext) => {
  const fixtures = requireFixtures(t)
  if (fixtures === undefined) return
  const created = await send("POST", "/api/v1/machines", {
    name: "proxy-lifecycle-box",
    host: "127.0.0.1",
    port: fixtures.sshd.port,
    username: "root",
    auth: { type: "key", privateKey: fixtures.sshd.clientKey },
    proxy: {
      type: "socks5",
      host: "127.0.0.1",
      port: fixtures.socks5.port,
      username: SOCKS_USER,
      password: SOCKS_PASSWORD,
    },
  })
  assert.equal(created.status, 201, created.text)
  assert.equal(created.json.proxy.type, "socks5")
  assert.equal(created.json.proxy.hasPassword, true)
  assert.equal(Object.hasOwn(created.json.proxy, "password"), false)
  assertNoProxyPasswordLeak(created.text, SOCKS_PASSWORD)
  assertNoSecretText(created.text, fixtures.sshd.clientKey)
  const id = String(created.json.id)
  try {
    const scan = await send("POST", `/api/v1/machines/${id}/test`)
    assert.equal(scan.status, 200, scan.text)
    assert.equal(scan.json.ok, false)
    assert.equal(scan.json.needsTrust, true)
    assert.match(String(scan.json.fingerprint), /^SHA256:/u)
    assertNoProxyPasswordLeak(scan.text, SOCKS_PASSWORD)
    assertNoSecretText(scan.text, fixtures.sshd.clientKey)
    const trust = await send("POST", `/api/v1/machines/${id}/trust`, { fingerprint: scan.json.fingerprint })
    assert.equal(trust.status, 200, trust.text)
    assert.equal(trust.json.trusted, true)
    assertNoProxyPasswordLeak(trust.text, SOCKS_PASSWORD)
    assertNoSecretText(trust.text, fixtures.sshd.clientKey)
    const online = await send("POST", `/api/v1/machines/${id}/test`)
    assert.equal(online.status, 200, online.text)
    assert.equal(online.json.ok, true)
    assert.equal(online.json.state, "online")
    assertNoProxyPasswordLeak(online.text, SOCKS_PASSWORD)
    assertNoSecretText(online.text, fixtures.sshd.clientKey)
    const list = await send("GET", "/api/v1/machines")
    assert.equal(list.status, 200, list.text)
    const listed = list.json.machines.find((machine: { id: string }) => machine.id === id)
    assert.ok(listed)
    assert.equal(listed.proxy.hasPassword, true)
    assert.equal(Object.hasOwn(listed.proxy, "password"), false)
    assertNoProxyPasswordLeak(list.text, SOCKS_PASSWORD)
    assertNoSecretText(list.text, fixtures.sshd.clientKey)
    const detail = await send("GET", `/api/v1/machines/${id}`)
    assert.equal(detail.status, 200, detail.text)
    assert.equal(detail.json.proxy.hasPassword, true)
    assert.equal(Object.hasOwn(detail.json.proxy, "password"), false)
    assertNoProxyPasswordLeak(detail.text, SOCKS_PASSWORD)
    assertNoSecretText(detail.text, fixtures.sshd.clientKey)
    const audit = await send("GET", `/api/v1/machines/${id}/audit`)
    assert.equal(audit.status, 200, audit.text)
    assertNoProxyPasswordLeak(audit.text, SOCKS_PASSWORD)
    assertNoSecretText(audit.text, fixtures.sshd.clientKey)
    assert.ok(audit.json.items.some((item: { action: string }) => item.action === "trust"))
    assert.ok(audit.json.items.some((item: { action: string }) => item.action === "test"))
  } finally {
    const deleted = await send("DELETE", `/api/v1/machines/${id}`)
    assert.equal(deleted.status, 200, deleted.text)
  }
})

test("ssh-config parse returns proxy candidates without executing ProxyCommand or ProxyJump", async () => {
  const marker = path.join(workspace, "ssh-config-proxy-marker")
  const parse = await send("POST", "/api/v1/machines/ssh-config/parse", {
    text: [
      "Host proxy-command-box",
      "  HostName 10.20.30.40",
      "  User cmduser",
      `  ProxyCommand touch ${marker}`,
      "Host proxy-jump-box",
      "  HostName 10.20.30.41",
      "  User jumpuser",
      "  ProxyJump bastion.example",
      "Host fdpass-box",
      "  HostName 10.20.30.42",
      "  User fdpassuser",
      "  ProxyCommand nc %h %p",
      "  ProxyUseFdpass yes",
    ].join("\n"),
    origin: "paste",
  })
  assert.equal(parse.status, 200, parse.text)
  assert.equal(existsSync(marker), false)
  const candidates = parse.json.candidates as Array<Record<string, any>>
  const command = candidates.find((entry) => entry.alias === "proxy-command-box")
  assert.ok(command)
  assert.deepEqual(command.proxy, { type: "command", command: `touch ${marker}` })
  assert.equal(command.supported, true)
  const jump = candidates.find((entry) => entry.alias === "proxy-jump-box")
  assert.ok(jump)
  assert.deepEqual(jump.proxy, { type: "jump", jump: "bastion.example" })
  assert.equal(jump.supported, true)
  const fdpass = candidates.find((entry) => entry.alias === "fdpass-box")
  assert.ok(fdpass)
  assert.equal(fdpass.supported, false)
  assert.ok((fdpass.unsupported as string[]).includes("ProxyUseFdpass"))
  assert.equal(existsSync(marker), false)
  const created = await send("POST", "/api/v1/machines", {
    name: "proxy-from-ssh-config",
    host: "10.20.30.40",
    port: 22,
    username: "cmduser",
    auth: { type: "agent" },
    proxy: command.proxy,
  })
  assert.equal(created.status, 201, created.text)
  assert.deepEqual(created.json.proxy, { type: "command", command: `touch ${marker}` })
  assert.equal(existsSync(marker), false)
})
