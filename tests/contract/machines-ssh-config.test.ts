import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { chmod, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import type { ToolContext } from "../../src/engine/types.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { createMachineManageTool } from "../../src/tools/machine-manage.ts"
import { rmTree } from "../support/scratch.ts"

const TOKEN = "sshcfg-contract-token-8f4c2a91"
const SECRET_COMMENT = "contract-config-comment-3d7b91"
const SECRET_PASSPHRASE = "contract-passphrase-5a1e28"
const KEY_HEADER = ["-----BEGIN", "OPENSSH", "PRIVATE", "KEY-----"].join(" ")
const KEY_FOOTER = ["-----END", "OPENSSH", "PRIVATE", "KEY-----"].join(" ")
const KEY_BODY = "Y29udHJhY3Qta2V5LWJvZHktNGY5YzJh"
const ENCRYPTED_HEADER = ["-----BEGIN", "ENCRYPTED", "PRIVATE", "KEY-----"].join(" ")
const ENCRYPTED_FOOTER = ["-----END", "ENCRYPTED", "PRIVATE", "KEY-----"].join(" ")
const FAKE_KEY = `${KEY_HEADER}\n${KEY_BODY}\n${KEY_FOOTER}\n`
const ENCRYPTED_KEY = `${ENCRYPTED_HEADER}\n${KEY_BODY}\n${ENCRYPTED_FOOTER}\n`
const EVIL_ORIGIN = "https://evil.example"
const TOOL_CTX: ToolContext = { cwd: "/tmp", allowBash: false, timeoutMs: 0, maxOutputChars: 0 }

interface Fixture {
  running: RunningServer
  root: string
  workspace: string
  home: string
  cookie: string
}

interface Reply {
  status: number
  headers: Record<string, string | string[] | undefined>
  text: string
  json: any
}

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

function requestOn(
  fixture: Fixture,
  method: string,
  requestPath: string,
  options: { body?: unknown; headers?: Record<string, string>; authenticated?: boolean } = {},
): Promise<Reply> {
  const authenticated = options.authenticated ?? true
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body)
  const headers: Record<string, string> = {
    ...(authenticated ? { cookie: fixture.cookie } : {}),
    ...(payload === undefined ? {} : { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) }),
    ...options.headers,
  }
  return new Promise<Reply>((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port: fixture.running.port, method, path: requestPath, headers },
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

async function startFixture(home: string, agentName: string): Promise<Fixture> {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-ssh-config-contract-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-ssh-config-contract-work-"))
  const running = await startServer({
    root,
    agent: agentName,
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
  const fixture: Fixture = { running, root, workspace, home, cookie: "" }
  const login = await requestOn(fixture, "POST", "/api/v1/auth/login", { body: { token: TOKEN }, authenticated: false })
  assert.equal(login.status, 200, login.text)
  const header = login.headers["set-cookie"]
  fixture.cookie = Array.isArray(header) ? String(header[0]) : String(header)
  return fixture
}

async function stopFixture(fixture: Fixture): Promise<void> {
  await fixture.running.close()
  await rmTree(fixture.root)
  await rmTree(fixture.workspace)
  await rmTree(fixture.home)
}

async function prepareConfiguredHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-ssh-config-contract-home-"))
  const sshDir = path.join(home, ".ssh")
  await mkdir(sshDir, { recursive: true, mode: 0o700 })
  const outsideConfig = path.join(home, "outside.conf")
  await writeFile(
    path.join(sshDir, "config"),
    [
      `# ${SECRET_COMMENT}`,
      `# passphrase ${SECRET_PASSPHRASE}`,
      "Host devbox",
      "  HostName 10.20.30.40",
      "  User devuser",
      "  Port 2202",
      "  IdentityFile ~/.ssh/id_contract_fixture",
      "  IdentitiesOnly yes",
      "Host encrypted-box",
      "  HostName 10.20.30.42",
      "  User keyuser",
      "  Port 22",
      "  IdentityFile ~/.ssh/id_encrypted_fixture",
      "Host jump-key-box",
      "  HostName 10.20.30.43",
      "  User jumpuser",
      "  Port 2204",
      "  IdentityFile ~/.ssh/id_jump_fixture",
      "  IdentitiesOnly yes",
      "  ProxyJump bastion.example",
      "Include ~/.ssh/included.conf",
      `Include ${outsideConfig}`,
      "",
    ].join("\n"),
    { mode: 0o600 },
  )
  await writeFile(
    path.join(sshDir, "included.conf"),
    ["Host included-box", "  HostName 10.20.30.41", "  User includeuser", "  Port 22", ""].join("\n"),
    { mode: 0o600 },
  )
  await writeFile(
    outsideConfig,
    ["Host outside-evil", "  HostName 10.20.30.99", "  User root", ""].join("\n"),
    { mode: 0o600 },
  )
  await writeFile(path.join(sshDir, "id_contract_fixture"), FAKE_KEY, { mode: 0o600 })
  await writeFile(path.join(sshDir, "id_encrypted_fixture"), ENCRYPTED_KEY, { mode: 0o600 })
  await writeFile(path.join(sshDir, "id_jump_fixture"), FAKE_KEY, { mode: 0o600 })
  await chmod(path.join(sshDir, "id_contract_fixture"), 0o600)
  await chmod(path.join(sshDir, "id_encrypted_fixture"), 0o600)
  await chmod(path.join(sshDir, "id_jump_fixture"), 0o600)
  return home
}

let fixture: Fixture

before(async () => {
  const home = await prepareConfiguredHome()
  fixture = await startFixture(home, "ssh-config-contract")
})

after(async () => {
  await stopFixture(fixture)
})

async function candidateByAlias(alias: string): Promise<Record<string, any>> {
  const reply = await requestOn(fixture, "GET", "/api/v1/machines/ssh-config")
  assert.equal(reply.status, 200, reply.text)
  const candidate = (reply.json.candidates as Array<Record<string, any>>).find((entry) => entry.alias === alias)
  assert.ok(candidate, `missing candidate ${alias}`)
  return candidate
}

test("machines ssh-config endpoint requires auth and refuses cross-origin requests", async () => {
  const anonymous = await requestOn(fixture, "GET", "/api/v1/machines/ssh-config", { authenticated: false })
  assert.equal(anonymous.status, 401)
  assert.match(String(anonymous.json.error), /unauthorized/i)
  const evilRead = await requestOn(fixture, "GET", "/api/v1/machines/ssh-config", { headers: { origin: EVIL_ORIGIN } })
  assert.equal(evilRead.status, 403)
  const evilWrite = await requestOn(fixture, "POST", "/api/v1/machines", {
    body: { name: "evil-write", host: "10.0.0.9", username: "root" },
    headers: { origin: EVIL_ORIGIN },
  })
  assert.equal(evilWrite.status, 403)
})

test("missing ssh config reports exists false with no candidates", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-ssh-config-missing-home-"))
  const missing = await startFixture(home, "ssh-config-missing")
  try {
    const reply = await requestOn(missing, "GET", "/api/v1/machines/ssh-config")
    assert.equal(reply.status, 200, reply.text)
    assert.equal(reply.json.source.exists, false)
    assert.equal(reply.json.source.readable, false)
    assert.deepEqual(reply.json.candidates, [])
    assert.ok(Array.isArray(reply.json.warnings))
  } finally {
    await stopFixture(missing)
  }
})

test("ssh-config inventory returns sanitized candidates from safe includes only", async () => {
  const reply = await requestOn(fixture, "GET", "/api/v1/machines/ssh-config")
  assert.equal(reply.status, 200, reply.text)
  assert.equal(reply.json.source.exists, true)
  assert.equal(reply.json.source.readable, true)
  const aliases = (reply.json.candidates as Array<{ alias: string }>).map((entry) => entry.alias)
  assert.ok(aliases.includes("devbox"))
  assert.ok(aliases.includes("included-box"))
  assert.equal(aliases.includes("outside-evil"), false)
  assert.ok((reply.json.warnings as Array<{ code: string }>).some((entry) => entry.code === "include-denied"))
  const devbox = (reply.json.candidates as Array<Record<string, any>>).find((entry) => entry.alias === "devbox")
  assert.ok(devbox)
  assert.match(String(devbox.id), /^sshcfg-/)
  assert.equal(devbox.user, "devuser")
  assert.equal(devbox.port, 2202)
  assert.equal(devbox.auth, "key")
  assert.equal(devbox.identityFiles.length, 1)
  assert.equal(devbox.identityFiles[0].modeOk, true)
  assert.equal(devbox.identityFiles[0].exists, true)
  assert.equal(devbox.identityFiles[0].basename, "id_contract_fixture")
  for (const secret of [KEY_HEADER, KEY_BODY, SECRET_COMMENT, SECRET_PASSPHRASE]) {
    assert.equal(reply.text.includes(secret), false)
  }
})

test("ssh-config inventory returns parsed ProxyJump for server config", async () => {
  const reply = await requestOn(fixture, "GET", "/api/v1/machines/ssh-config")
  assert.equal(reply.status, 200, reply.text)
  const candidate = (reply.json.candidates as Array<Record<string, any>>).find((entry) => entry.alias === "jump-key-box")
  assert.ok(candidate)
  assert.equal(candidate.supported, true)
  assert.deepEqual(candidate.proxy, { type: "jump", jump: "bastion.example" })
  assert.equal(candidate.unsupported.includes("ProxyJump"), false)
  assert.equal(candidate.unsupported.includes("ProxyCommand"), false)
  assert.equal(candidate.issues.includes("unsupported-transport"), false)
  assert.equal(candidate.auth, "key")
  assert.equal(candidate.identityFiles.length, 1)
  assert.equal(candidate.identityFiles[0].basename, "id_jump_fixture")
  assert.equal(
    (reply.json.warnings as Array<{ code: string; detail?: string }>).some(
      (entry) => entry.code === "unsupported-directive" && (entry.detail === "ProxyJump" || entry.detail === "ProxyCommand"),
    ),
    false,
  )
})

test("machines ssh-config parse returns ProxyCommand without executing it", async () => {
  const marker = path.join(fixture.home, "pasted-proxy-command-executed")
  const reply = await requestOn(fixture, "POST", "/api/v1/machines/ssh-config/parse", {
    body: {
      text: [
        "Host paste-proxy-box",
        "  HostName 10.20.30.44",
        "  User pasteuser",
        "  Port 22",
        `  ProxyCommand touch ${marker}`,
        "  ProxyJump fallback.example",
      ].join("\n"),
      origin: "paste",
    },
  })
  assert.equal(reply.status, 200, reply.text)
  assert.equal(existsSync(marker), false)
  const candidate = (reply.json.candidates as Array<Record<string, any>>).find((entry) => entry.alias === "paste-proxy-box")
  assert.ok(candidate)
  assert.equal(candidate.supported, true)
  assert.deepEqual(candidate.proxy, { type: "command", command: `touch ${marker}` })
  assert.deepEqual(candidate.unsupported, [])
  assert.equal(candidate.issues.includes("unsupported-transport"), false)
  assert.equal(
    (reply.json.warnings as Array<{ code: string; detail?: string }>).some(
      (entry) => entry.code === "unsupported-directive" && (entry.detail === "ProxyCommand" || entry.detail === "ProxyJump"),
    ),
    false,
  )
  assert.equal(existsSync(marker), false)
})

test("ssh-config-key create persists ProxyJump proxy from imported candidate", async () => {
  const candidate = await candidateByAlias("jump-key-box")
  assert.deepEqual(candidate.proxy, { type: "jump", jump: "bastion.example" })
  const created = await requestOn(fixture, "POST", "/api/v1/machines", {
    body: {
      name: "imported-jump-key",
      host: candidate.host,
      port: candidate.port,
      username: candidate.user,
      auth: { type: "ssh-config-key", candidateId: candidate.id, identityFileIndex: 0 },
      proxy: candidate.proxy,
    },
  })
  assert.equal(created.status, 201, created.text)
  assert.equal(created.json.authType, "key")
  assert.equal(created.json.hasCredential, true)
  assert.deepEqual(created.json.proxy, { type: "jump", jump: "bastion.example" })
  assert.equal(created.text.includes(KEY_BODY), false)
  const fetched = await requestOn(fixture, "GET", `/api/v1/machines/${String(created.json.id)}`)
  assert.equal(fetched.status, 200, fetched.text)
  assert.deepEqual(fetched.json.proxy, { type: "jump", jump: "bastion.example" })
  assert.equal(fetched.json.host, "10.20.30.43")
  assert.equal(fetched.json.port, 2204)
  assert.equal(fetched.json.username, "jumpuser")
  assert.equal(fetched.json.authType, "key")
  const duplicate = await candidateByAlias("jump-key-box")
  assert.deepEqual(duplicate.duplicateOf, { id: created.json.id, name: "imported-jump-key" })
})

test("ssh-config-key import stores a 0600 credential, audits cleanly and marks duplicates", async () => {
  const candidate = await candidateByAlias("devbox")
  const created = await requestOn(fixture, "POST", "/api/v1/machines", {
    body: {
      name: "imported-devbox",
      host: "10.20.30.40",
      port: 2202,
      username: "devuser",
      auth: { type: "ssh-config-key", candidateId: candidate.id, identityFileIndex: 0 },
    },
  })
  assert.equal(created.status, 201, created.text)
  assert.equal(created.json.hasCredential, true)
  assert.equal(created.json.authType, "key")
  assert.equal(Object.hasOwn(created.json, "privateKey"), false)
  assert.equal(created.text.includes(KEY_BODY), false)
  const secretsPath = path.join(fixture.root, "secrets", "machines.json")
  const secretsStat = await stat(secretsPath)
  assert.equal(secretsStat.mode & 0o777, 0o600)
  assert.equal((await readFile(secretsPath, "utf8")).includes(KEY_BODY), true)
  const audit = await requestOn(fixture, "GET", `/api/v1/machines/${String(created.json.id)}/audit`)
  assert.equal(audit.status, 200, audit.text)
  assert.equal(audit.text.includes(KEY_BODY), false)
  const createdAudit = (audit.json.items as Array<Record<string, any>>).find((item) => item.action === "create")
  assert.ok(createdAudit)
  assert.equal(createdAudit.detail.authType, "key")
  const duplicate = await candidateByAlias("devbox")
  assert.deepEqual(duplicate.duplicateOf, { id: created.json.id, name: "imported-devbox" })
})

test("ssh-config-key rejects unknown candidates and encrypted keys with error codes", async () => {
  const missingCandidate = await requestOn(fixture, "POST", "/api/v1/machines", {
    body: {
      name: "missing-candidate-machine",
      host: "10.20.30.50",
      username: "someone",
      auth: { type: "ssh-config-key", candidateId: "sshcfg-does-not-exist", identityFileIndex: 0 },
    },
  })
  assert.ok(missingCandidate.status >= 400 && missingCandidate.status < 500, missingCandidate.text)
  assert.equal(typeof missingCandidate.json.code, "string")
  assert.ok(missingCandidate.json.code.length > 0)

  const encryptedCandidate = await candidateByAlias("encrypted-box")
  assert.equal(encryptedCandidate.auth, "key")
  assert.equal(encryptedCandidate.identityFiles[0].modeOk, true)
  const encrypted = await requestOn(fixture, "POST", "/api/v1/machines", {
    body: {
      name: "encrypted-machine",
      host: "10.20.30.42",
      username: "keyuser",
      auth: { type: "ssh-config-key", candidateId: encryptedCandidate.id, identityFileIndex: 0 },
    },
  })
  assert.ok(encrypted.status >= 400 && encrypted.status < 500, encrypted.text)
  assert.equal(typeof encrypted.json.code, "string")
  assert.ok(encrypted.json.code.length > 0)
  assert.match(String(encrypted.json.code), /encrypted/i)
  assert.equal(encrypted.text.includes(KEY_BODY), false)
})

test("ssh-config endpoint rejects non-GET methods with 405", async () => {
  for (const method of ["POST", "PUT", "DELETE"]) {
    const reply = await requestOn(fixture, method, "/api/v1/machines/ssh-config", { body: {} })
    assert.equal(reply.status, 405, reply.text)
    assert.match(String(reply.json.error), /not allowed/i)
  }
})

test("machines ssh-config parse enforces auth, origin, method and content-type", async () => {
  const path = "/api/v1/machines/ssh-config/parse"
  const anonymous = await requestOn(fixture, "POST", path, {
    body: { text: "Host box\n  User root\n" },
    authenticated: false,
  })
  assert.equal(anonymous.status, 401)
  const evil = await requestOn(fixture, "POST", path, {
    body: { text: "Host box\n  User root\n" },
    headers: { origin: EVIL_ORIGIN },
  })
  assert.equal(evil.status, 403)
  for (const method of ["GET", "PUT", "DELETE", "PATCH"]) {
    const reply = await requestOn(fixture, method, path, method === "GET" ? {} : { body: {} })
    assert.equal(reply.status, 405, reply.text)
    assert.match(String(reply.json.error), /not allowed/i)
  }
  const wrongType = await requestOn(fixture, "POST", path, {
    body: { text: "Host box\n  User root\n" },
    headers: { "content-type": "text/plain" },
  })
  assert.equal(wrongType.status, 415, wrongType.text)
})

test("machines ssh-config parse rejects invalid text, origin and oversized input with error codes", async () => {
  const cases: Array<[Record<string, unknown>, number, string]> = [
    [{}, 400, "machines.error-ssh-config-text-invalid"],
    [{ text: 123 }, 400, "machines.error-ssh-config-text-invalid"],
    [{ text: "Host bad\n  User root\n", origin: "upload" }, 400, "machines.error-ssh-config-text-invalid"],
    [{ text: "Host bad\n  User root\n", origin: null }, 400, "machines.error-ssh-config-text-invalid"],
    [{ text: "Host bad\u0000\n  User root\n" }, 400, "machines.error-ssh-config-text-invalid"],
    [{ text: " \n\t\r\n " }, 400, "machines.error-ssh-config-text-empty"],
  ]
  for (const [body, status, code] of cases) {
    const reply = await requestOn(fixture, "POST", "/api/v1/machines/ssh-config/parse", { body })
    assert.equal(reply.status, status, reply.text)
    assert.equal(reply.json.code, code)
    assert.equal(reply.text.includes("Host bad"), false)
  }
  const oversized = `Host SECRET_BIG_BOX\n  User root\n#${"#".repeat(128 * 1024)}`
  const large = await requestOn(fixture, "POST", "/api/v1/machines/ssh-config/parse", { body: { text: oversized } })
  assert.equal(large.status, 413, large.text)
  assert.equal(large.json.code, "machines.error-ssh-config-text-too-large")
  assert.equal(large.text.includes("SECRET_BIG_BOX"), false)
})

test("machines ssh-config parse returns sanitized candidates, duplicates and warnings without reading server Includes", async () => {
  const existing = await requestOn(fixture, "POST", "/api/v1/machines", {
    body: { name: "upload-box", host: "10.20.30.77", port: 2299, username: "uploaduser", auth: { type: "agent" } },
  })
  assert.equal(existing.status, 201, existing.text)
  const uploadedText = [
    `# ${SECRET_COMMENT} UPLOAD_SECRET_MARKER`,
    `# ${SECRET_PASSPHRASE}`,
    `# ${KEY_HEADER}`,
    "Include ~/.ssh/included.conf",
    "Host upload-box",
    "  HostName 10.20.30.77",
    "  Port 2299",
    "  User uploaduser",
    "  IdentityFile ~/.ssh/id_upload_fixture",
    "  IdentitiesOnly yes",
  ].join("\n")
  const reply = await requestOn(fixture, "POST", "/api/v1/machines/ssh-config/parse", {
    body: { text: uploadedText, origin: "paste" },
  })
  assert.equal(reply.status, 200, reply.text)
  assert.equal(reply.json.source.kind, "paste")
  assert.equal(reply.json.source.container, false)
  assert.equal(reply.json.source.path, "")
  assert.equal(reply.json.source.displayPath, "")
  assert.equal(reply.json.source.exists, true)
  assert.equal(reply.json.source.readable, true)
  const candidates = reply.json.candidates as Array<Record<string, any>>
  assert.equal(Array.isArray(candidates), true)
  assert.equal(candidates.some((entry) => entry.alias === "included-box"), false)
  const candidate = candidates.find((entry) => entry.alias === "upload-box")
  assert.ok(candidate)
  assert.equal(candidate.name, "upload-box-2")
  assert.deepEqual(candidate.duplicateOf, { id: existing.json.id, name: "upload-box" })
  assert.match(String(candidate.id), /^sshcfg-local-[0-9a-f]{16}$/u)
  assert.equal(candidate.clientOnly, true)
  assert.equal(candidate.supported, true)
  assert.equal(candidate.auth, "key")
  assert.equal(candidate.issues.includes("identity-file-client"), true)
  assert.equal(candidate.identityFiles[0].clientOnly, true)
  assert.equal(candidate.identityFiles[0].path, "")
  assert.equal(candidate.identityFiles[0].displayPath, "~/.ssh/id_upload_fixture")
  assert.equal(candidate.identityFiles[0].basename, "id_upload_fixture")
  assert.equal(candidate.identityFiles[0].exists, false)
  assert.ok((reply.json.warnings as Array<{ code: string; detail?: string }>).some((entry) => entry.code === "include-unavailable" && entry.detail === "~/.ssh/included.conf"))
  for (const secret of [KEY_BODY, KEY_HEADER, SECRET_COMMENT, SECRET_PASSPHRASE, "UPLOAD_SECRET_MARKER", "included-box", "10.20.30.41"]) {
    assert.equal(reply.text.includes(secret), false)
  }
  const fileReply = await requestOn(fixture, "POST", "/api/v1/machines/ssh-config/parse", {
    body: { text: "Host file-box\n  HostName 10.20.30.78\n  User root\n", origin: "file" },
  })
  assert.equal(fileReply.status, 200, fileReply.text)
  assert.equal(fileReply.json.source.kind, "file")
})

test("machine_manage exposes no ssh-config import action", async () => {
  const tool = createMachineManageTool({ db: undefined, ctrlRoot: fixture.root })
  const schema = tool.parameters as { properties?: { action?: { enum?: string[] } } }
  const actions = schema.properties?.action?.enum ?? []
  assert.ok(actions.includes("list"))
  for (const action of ["ssh-config", "ssh-config-parse", "ssh_config_parse", "parse_ssh_config", "import_ssh_config"]) {
    assert.equal(actions.includes(action), false)
    const result = await tool.execute({ action }, TOOL_CTX)
    assert.equal(result.ok, false)
    assert.ok(result.output.length > 0)
  }
})
