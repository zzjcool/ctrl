import assert from "node:assert/strict"
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test, type TestContext } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { knownHostsFile, machinesSecretsFile } from "../../src/machines/secrets.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { startSshdFixture, type SshdFixture } from "../support/sshd.ts"
import { rmTree } from "../support/scratch.ts"

const TOKEN = "sshcfg-contract-token-8f4c2a91"

interface Reply {
  status: number
  headers: Record<string, string | string[] | undefined>
  text: string
  json: any
}

interface RootSnapshot {
  knownHosts: string | null
  secrets: string | null
  machines: number
  audit: number
}

let running: RunningServer
let root = ""
let workspace = ""
let tempHome = ""
let savedHome: string | undefined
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

function skipWithoutSshd(t: TestContext): SshdFixture | undefined {
  if (sshd === undefined) t.skip("sshd fixture is unavailable in this environment")
  return sshd
}

function fileTextOrNull(file: string): string | null {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return null
  }
}

function countTable(table: "machines" | "machine_audit"): number {
  const db = running.ctx.memory.handle()
  if (db === undefined) throw new Error("memory database is unavailable")
  const row = db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get() as { total?: number } | undefined
  return Number(row?.total ?? 0)
}

function rootSnapshot(): RootSnapshot {
  return {
    knownHosts: fileTextOrNull(knownHostsFile(root)),
    secrets: fileTextOrNull(machinesSecretsFile(root)),
    machines: countTable("machines"),
    audit: countTable("machine_audit"),
  }
}

function assertNoSecretText(text: string, secret: string): void {
  const trimmed = secret.trim()
  assert.equal(text.includes(trimmed), false)
  for (const line of trimmed.split(/\r?\n/u)) {
    if (line.length >= 24) assert.equal(text.includes(line), false)
  }
}

function assertDraftSuccess(json: any): void {
  assert.equal(json.ok, true)
  assert.equal(json.state, "online")
  assert.equal(json.needsTrust, false)
  assert.equal(json.steps?.reach?.ok, true)
  assert.equal(json.steps?.hostKey?.ok, true)
  assert.equal(json.steps?.auth?.ok, true)
  assert.equal(json.steps?.probe?.ok, true)
  assert.equal(json.steps?.roots, undefined)
  assert.deepEqual(Object.keys(json.steps ?? {}).sort(), ["auth", "hostKey", "probe", "reach"])
  assert.equal(typeof json.health?.checkedAt, "string")
}

async function createApiMachine(fixture: SshdFixture): Promise<{ id: string; fingerprint: string }> {
  const created = await send("POST", "/api/v1/machines", {
    name: "draft-api-box",
    host: "127.0.0.1",
    port: fixture.port,
    username: "root",
    auth: { type: "key", privateKey: fixture.clientKey },
    tags: ["draft"],
  })
  assert.equal(created.status, 201, created.text)
  assert.equal(created.json.roots, undefined)
  assert.equal(created.json.defaultRoot, undefined)
  const id = String(created.json.id)
  const scan = await send("POST", `/api/v1/machines/${id}/test`)
  assert.equal(scan.status, 200, scan.text)
  assert.equal(scan.json.needsTrust, true)
  const fingerprint = String(scan.json.fingerprint)
  const trust = await send("POST", `/api/v1/machines/${id}/trust`, { fingerprint })
  assert.equal(trust.status, 200, trust.text)
  assert.equal(trust.json.trusted, true)
  const online = await send("POST", `/api/v1/machines/${id}/test`)
  assert.equal(online.status, 200, online.text)
  assert.equal(online.json.ok, true)
  return { id, fingerprint }
}

before(async () => {
  root = mkdtempSync(path.join(tmpdir(), "ctrl-draft-contract-root-"))
  workspace = mkdtempSync(path.join(tmpdir(), "ctrl-draft-contract-work-"))
  tempHome = mkdtempSync(path.join(tmpdir(), "ctrl-draft-contract-home-"))
  chmodSync(tempHome, 0o700)
  mkdirSync(path.join(tempHome, ".ssh"), { recursive: true, mode: 0o700 })
  chmodSync(path.join(tempHome, ".ssh"), 0o700)
  savedHome = process.env.HOME
  process.env.HOME = tempHome
  sshd = await startSshdFixture()
  if (sshd !== undefined) {
    const localKey = path.join(tempHome, ".ssh", "id_ed25519")
    copyFileSync(sshd.clientKeyPath, localKey)
    chmodSync(localKey, 0o600)
  }
  running = await startServer({
    root,
    agent: "draft-contract",
    workspace,
    port: 0,
    host: "127.0.0.1",
    authToken: TOKEN,
    model: "fake-model",
    dream: false,
    scheduler: { enabled: false },
    createLlm: () => idleLlm(),
  })
  const login = await send("POST", "/api/v1/auth/login", { token: TOKEN }, {}, false)
  assert.equal(login.status, 200, login.text)
  const header = login.headers["set-cookie"]
  cookie = Array.isArray(header) ? String(header[0]) : String(header)
})

after(async () => {
  sshd?.dispose()
  await running.close()
  if (savedHome === undefined) delete process.env.HOME
  else process.env.HOME = savedHome
  await rmTree(root)
  await rmTree(workspace)
  await rmTree(tempHome)
})

test("machines draft test endpoint is authenticated, method-restricted and origin-protected", async () => {
  const anonymous = await send("POST", "/api/v1/machines/test", { host: "127.0.0.1", port: 1, username: "root" }, {}, false)
  assert.equal(anonymous.status, 401)
  const get = await send("GET", "/api/v1/machines/test")
  assert.equal(get.status, 405)
  const foreign = await send("POST", "/api/v1/machines/test", { host: "127.0.0.1", port: 1, username: "root" }, { origin: "https://evil.example" })
  assert.equal(foreign.status, 403)
})

test("draft test scans trust and succeeds over HTTP without persisting machines, known_hosts or audit", async (t: TestContext) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const before = rootSnapshot()
  assert.equal(before.knownHosts, null)
  const body = {
    host: "127.0.0.1",
    port: fixture.port,
    username: "root",
    auth: { type: "key", privateKey: fixture.clientKey },
  }
  const first = await send("POST", "/api/v1/machines/test", body)
  assert.equal(first.status, 200, first.text)
  assert.equal(first.json.ok, false)
  assert.equal(first.json.needsTrust, true)
  assert.equal(first.json.errorCode, "HOST_KEY_UNKNOWN")
  assert.match(String(first.json.fingerprint), /^SHA256:/u)
  assertNoSecretText(first.text, fixture.clientKey)
  const second = await send("POST", "/api/v1/machines/test", { ...body, hostKeyFingerprint: first.json.fingerprint })
  assert.equal(second.status, 200, second.text)
  assertDraftSuccess(second.json)
  assertNoSecretText(second.text, fixture.clientKey)
  const list = await send("GET", "/api/v1/machines")
  assert.equal(list.status, 200)
  assert.deepEqual(list.json.machines.map((machine: { id: string }) => machine.id), ["local"])
  const after = rootSnapshot()
  assert.deepEqual(after, before)
  assert.equal(after.knownHosts, null)
  assert.equal(after.audit, 0)
  assert.equal(after.machines, 0)
})

test("machines draft test rejects invalid inputs with 400 and creates no machines", async () => {
  const before = rootSnapshot()
  const invalidKey = "draft-invalid-key-secret-3f6c"
  const cases: Array<{ body: Record<string, unknown>; code?: string }> = [
    { body: { port: 1, username: "root" } },
    { body: { host: "127.0.0.1", port: 70000, username: "root" } },
    { body: { host: "127.0.0.1", port: 1, username: "root", roots: [{ path: "/tmp", access: "rw" }] } },
    { body: { host: "127.0.0.1", port: 1, username: "root", defaultRoot: "/tmp" } },
    { body: { host: "127.0.0.1", port: 1, username: "root", auth: { type: "key", privateKey: invalidKey } }, code: "machines.error-ssh-config-identity-not-key" },
  ]
  for (const entry of cases) {
    const response = await send("POST", "/api/v1/machines/test", entry.body)
    assert.equal(response.status, 400, response.text)
    if (entry.code !== undefined) assert.equal(response.json.code, entry.code)
    assert.equal(response.text.includes(invalidKey), false)
  }
  const list = await send("GET", "/api/v1/machines")
  assert.equal(list.status, 200)
  assert.deepEqual(list.json.machines.map((machine: { id: string }) => machine.id), ["local"])
  assert.deepEqual(rootSnapshot(), before)
})

test("saved machine draft test rejects legacy roots fields and succeeds without changing machine record or audit", async (t: TestContext) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const { id } = await createApiMachine(fixture)
  const detailBefore = await send("GET", `/api/v1/machines/${id}`)
  assert.equal(detailBefore.status, 200, detailBefore.text)
  const auditBefore = await send("GET", `/api/v1/machines/${id}/audit`)
  assert.equal(auditBefore.status, 200, auditBefore.text)
  const before = rootSnapshot()
  for (const body of [
    { machineId: id, roots: [{ path: "/tmp", access: "rw" }] },
    { machineId: id, defaultRoot: "/tmp" },
  ]) {
    const rejected = await send("POST", "/api/v1/machines/test", body)
    assert.equal(rejected.status, 400, rejected.text)
    assert.match(String(rejected.json.error), /unexpected field/u)
  }
  const result = await send("POST", "/api/v1/machines/test", { machineId: id })
  assert.equal(result.status, 200, result.text)
  assertDraftSuccess(result.json)
  assertNoSecretText(result.text, fixture.clientKey)
  const detailAfter = await send("GET", `/api/v1/machines/${id}`)
  assert.equal(detailAfter.status, 200, detailAfter.text)
  assert.deepEqual(detailAfter.json, detailBefore.json)
  const auditAfter = await send("GET", `/api/v1/machines/${id}/audit`)
  assert.equal(auditAfter.status, 200, auditAfter.text)
  assert.deepEqual(auditAfter.json.items, auditBefore.json.items)
  assert.deepEqual(rootSnapshot(), before)
  const list = await send("GET", "/api/v1/machines")
  assert.equal(list.status, 200)
  const ids = list.json.machines.map((machine: { id: string }) => machine.id)
  assert.equal(ids.includes("local"), true)
  assert.equal(ids.includes(id), true)
  assert.equal(ids.length, 2)
})


test("machines ssh-agent status endpoint is authenticated, method-restricted and reports server-side availability", async () => {
  const anonymous = await send("GET", "/api/v1/machines/ssh-agent", undefined, {}, false)
  assert.equal(anonymous.status, 401)
  const get = await send("GET", "/api/v1/machines/ssh-agent")
  assert.equal(get.status, 200, get.text)
  assert.equal(typeof get.json.available, "boolean")
  if (!get.json.available) {
    assert.equal(["unset", "unreachable", "empty", "unavailable"].includes(get.json.reason), true)
  } else {
    assert.equal(Object.hasOwn(get.json, "reason"), false)
  }
  assert.equal(get.text.includes("PRIVATE KEY"), false)
  assert.equal(get.text.includes("SSH_AUTH_SOCK="), false)
  const post = await send("POST", "/api/v1/machines/ssh-agent", {})
  assert.equal(post.status, 405)
  const foreign = await send("GET", "/api/v1/machines/ssh-agent", undefined, { origin: "https://evil.example" })
  assert.equal(foreign.status, 403)
})

test("draft test with agent auth without server-side ssh-agent returns AUTH_AGENT_UNAVAILABLE without /dev/null noise", async (t: TestContext) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const savedSock = process.env.SSH_AUTH_SOCK
  try {
    delete process.env.SSH_AUTH_SOCK
    const body = { host: "127.0.0.1", port: fixture.port, username: "root", auth: { type: "agent" } }
    const scan = await send("POST", "/api/v1/machines/test", body)
    assert.equal(scan.status, 200, scan.text)
    assert.equal(scan.json.needsTrust, true)
    assert.match(String(scan.json.fingerprint), /^SHA256:/u)
    const result = await send("POST", "/api/v1/machines/test", { ...body, hostKeyFingerprint: scan.json.fingerprint })
    assert.equal(result.status, 200, result.text)
    assert.equal(result.json.ok, false)
    assert.equal(result.json.state, "auth_failed")
    assert.equal(result.json.errorCode, "AUTH_AGENT_UNAVAILABLE")
    assert.match(String(result.json.error), /SSH_AUTH_SOCK is not set/u)
    assert.equal(result.text.includes("/dev/null"), false)
    assert.equal(result.text.includes("bad permissions"), false)
    assert.equal(result.json.steps?.hostKey?.ok, true)
    assert.equal(result.json.steps?.auth?.ok, false)
    assert.equal(result.json.steps?.probe?.ok, false)
  } finally {
    if (savedSock === undefined) delete process.env.SSH_AUTH_SOCK
    else process.env.SSH_AUTH_SOCK = savedSock
  }
})


test("machines local SSH status reports default config, key metadata and actual HOME without leaking keys", async () => {
  const anonymous = await send("GET", "/api/v1/machines/ssh-local", undefined, {}, false)
  assert.equal(anonymous.status, 401)
  const get = await send("GET", "/api/v1/machines/ssh-local")
  assert.equal(get.status, 200, get.text)
  assert.equal(get.json.home, tempHome)
  assert.equal(get.json.available, true)
  assert.equal(get.json.hasConfig, false)
  assert.equal(get.json.hasUsableIdentity, true)
  assert.equal(get.json.config.exists, false)
  assert.equal(get.json.config.readable, false)
  assert.equal(Array.isArray(get.json.identities), true)
  const idKey = get.json.identities.find((entry: any) => entry.name === "id_ed25519")
  assert.equal(idKey?.exists, true)
  assert.equal(idKey?.usable, true)
  assert.equal(idKey?.modeOk, true)
  assert.equal(typeof get.json.agent?.available, "boolean")
  assert.equal(get.text.includes("PRIVATE KEY"), false)
  assert.equal(get.text.includes("SSH_AUTH_SOCK="), false)
  if (sshd !== undefined) assert.equal(get.text.includes(sshd.clientKey.trim()), false)
  const post = await send("POST", "/api/v1/machines/ssh-local", {})
  assert.equal(post.status, 405)
  const foreign = await send("GET", "/api/v1/machines/ssh-local", undefined, { origin: "https://evil.example" })
  assert.equal(foreign.status, 403)
})

test("local default auth draft test and machine create/test succeed over HTTP using temp HOME default key", async (t: TestContext) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const before = rootSnapshot()
  const body = { host: "127.0.0.1", port: fixture.port, username: "root", auth: { type: "local" } }
  const scan = await send("POST", "/api/v1/machines/test", body)
  assert.equal(scan.status, 200, scan.text)
  assert.equal(scan.json.needsTrust, true)
  assert.match(String(scan.json.fingerprint), /^SHA256:/u)
  assertNoSecretText(scan.text, fixture.clientKey)
  const result = await send("POST", "/api/v1/machines/test", { ...body, hostKeyFingerprint: scan.json.fingerprint })
  assert.equal(result.status, 200, result.text)
  assertDraftSuccess(result.json)
  assertNoSecretText(result.text, fixture.clientKey)
  assert.equal(result.text.includes("/dev/null"), false)
  assert.equal(result.text.includes("bad permissions"), false)
  assert.deepEqual(rootSnapshot(), before)

  const beforeCreate = rootSnapshot()
  const created = await send("POST", "/api/v1/machines", {
    name: "contract-local-box",
    host: "127.0.0.1",
    port: fixture.port,
    username: "root",
    auth: { type: "local" },
  })
  assert.equal(created.status, 201, created.text)
  assert.equal(created.json.authType, "local")
  assert.equal(created.json.hasCredential, false)
  assert.equal(created.json.credentialHint, "local-ssh")
  const id = String(created.json.id)
  try {
    const first = await send("POST", `/api/v1/machines/${id}/test`)
    assert.equal(first.status, 200, first.text)
    assert.equal(first.json.needsTrust, true)
    const trust = await send("POST", `/api/v1/machines/${id}/trust`, { fingerprint: first.json.fingerprint })
    assert.equal(trust.status, 200, trust.text)
    const online = await send("POST", `/api/v1/machines/${id}/test`)
    assert.equal(online.status, 200, online.text)
    assert.equal(online.json.ok, true)
    assert.equal(online.json.state, "online")
    const detail = await send("GET", `/api/v1/machines/${id}`)
    assert.equal(detail.status, 200, detail.text)
    assert.equal(detail.json.authType, "local")
    assert.equal(detail.json.hasCredential, false)
    assert.equal(rootSnapshot().secrets, beforeCreate.secrets)
    assert.equal(rootSnapshot().knownHosts?.includes("PRIVATE KEY") ?? false, false)
    assert.equal(created.text.includes(fixture.clientKey.trim()), false)
    assert.equal(detail.text.includes(fixture.clientKey.trim()), false)
  } finally {
    const deleted = await send("DELETE", `/api/v1/machines/${id}`)
    assert.equal(deleted.status, 200, deleted.text)
  }
})
