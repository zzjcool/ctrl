import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { createRoleService } from "../../src/focus/roles.ts"
import { createRemoteCodingToolDefinitions, type RemoteToolRuntime } from "../../src/machines/remote-tools.ts"
import { MachineService } from "../../src/machines/service.ts"
import { machinesSecretsFile } from "../../src/machines/secrets.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { resolveFocusPiConfig } from "../../src/runtime/pi-config.ts"
import { handleMachinesRoutes } from "../../src/server/machines-routes.ts"
import type { AppContext } from "../../src/server/route-shared.ts"
import { roleTemplates } from "../../src/shared/machine-types.ts"
import { startSshdFixture, type SshdFixture } from "../support/sshd.ts"
import { rmTreeSync } from "../support/scratch.ts"

let sshd: SshdFixture | undefined

before(async () => {
  sshd = await startSshdFixture()
})

after(() => {
  sshd?.dispose()
})

function skipWithoutSshd(t: { skip(message?: string): void }): SshdFixture | undefined {
  if (sshd === undefined) t.skip("sshd fixture is unavailable in this environment")
  return sshd
}

function tempRoot(prefix: string): string {
  const root = mkdtempSync(path.join(tmpdir(), prefix))
  chmodSync(root, 0o700)
  return root
}

function writePrivate(filePath: string, content: string, mode = 0o600): void {
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  writeFileSync(filePath, content, { mode })
  chmodSync(filePath, mode)
}

interface ImportEnv {
  root: string
  homeDir: string
  sshDir: string
  keyPath: string
  configPath: string
  workDir: string
  db: ReturnType<typeof openMemoryDb>
  service: MachineService
}

function setupEnv(fixture: SshdFixture, prefix: string, extraConfig: string[] = []): ImportEnv {
  const root = tempRoot(prefix)
  const homeDir = path.join(root, "home")
  const sshDir = path.join(homeDir, ".ssh")
  const workDir = path.join(root, "work")
  mkdirSync(homeDir, { recursive: true, mode: 0o700 })
  mkdirSync(sshDir, { recursive: true, mode: 0o700 })
  mkdirSync(workDir, { recursive: true, mode: 0o700 })
  writeFileSync(path.join(workDir, "hello.txt"), "remote-hello\n")
  const keyPath = path.join(sshDir, "client_key")
  writePrivate(keyPath, fixture.clientKey, 0o600)
  const configPath = path.join(sshDir, "config")
  const configLines = [
    "Host dev-box",
    "    HostName 127.0.0.1",
    `    Port ${fixture.port}`,
    "    User root",
    "    IdentityFile ~/.ssh/client_key",
    "    IdentitiesOnly yes",
    ...extraConfig,
  ]
  writePrivate(configPath, `${configLines.join("\n")}\n`, 0o600)
  const db = openMemoryDb(":memory:")
  const service = new MachineService({ db, ctrlRoot: root, homeDir })
  return { root, homeDir, sshDir, keyPath, configPath, workDir, db, service }
}

function disposal(env: ImportEnv): void {
  env.db.close()
  rmTreeSync(env.root)
}

interface FileSnapshot {
  content: string
  mode: number
  mtimeMs: number
  size: number
}

function fileSnapshot(file: string): FileSnapshot {
  const stat = statSync(file)
  return { content: readFileSync(file, "utf8"), mode: stat.mode & 0o777, mtimeMs: stat.mtimeMs, size: stat.size }
}

interface CandidateView {
  id: string
  alias: string
  name: string
  host: string
  port: number
  user: string
  supported: boolean
  duplicateOf?: { id: string; name: string }
  identityFiles: Array<{ index: number; displayPath: string; basename: string; exists: boolean; modeOk: boolean }>
}

interface CandidateInventory {
  source: { container: boolean; exists: boolean; readable: boolean; displayPath: string }
  candidates: CandidateView[]
  warnings: Array<{ code: string; detail?: string }>
}

function candidateByAlias(inventory: CandidateInventory, alias: string): CandidateView {
  const candidate = inventory.candidates.find((entry) => entry.alias === alias)
  assert.ok(candidate, `candidate ${alias} should exist`)
  return candidate
}

function privateHeading(kind: "BEGIN" | "END", words: string[]): string {
  const dashes = "-".repeat(5)
  return `${dashes}${kind} ${words.join(" ")}${dashes}`
}

function encryptedPkcs8Key(): string {
  const words = ["ENCRYPTED", "PRIVATE", "KEY"]
  return [privateHeading("BEGIN", words), "ENCRYPTED_PAYLOAD_MARKER", privateHeading("END", words), ""].join("\n")
}

async function runTool(
  defs: Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>,
  name: string,
  params: Record<string, unknown>,
  cwd: string,
): Promise<{ isError: boolean; text: string; thrown?: string }> {
  const def = defs.get(name)
  assert.ok(def, `tool ${name} should exist`)
  try {
    const raw = await def.execute(`call-${name}`, params, undefined, undefined, { cwd })
    const result = raw as { content?: Array<{ text?: string }>; isError?: boolean }
    return {
      isError: result.isError === true,
      text: (result.content ?? []).map((item) => item.text ?? "").join("\n"),
    }
  } catch (error) {
    return { isError: true, text: "", thrown: error instanceof Error ? error.message : String(error) }
  }
}

interface FakeRouteResponse {
  writableEnded: boolean
  destroyed: boolean
  headersSent: boolean
  status: number
  text: string
  headers: Record<string, unknown>
  writeHead(status: number, headers: Record<string, unknown>): FakeRouteResponse
  setHeader(name: string, value: unknown): void
  end(chunk?: unknown): void
}

function fakeRouteResponse(): FakeRouteResponse {
  return {
    writableEnded: false,
    destroyed: false,
    headersSent: false,
    status: 0,
    text: "",
    headers: {} as Record<string, unknown>,
    writeHead(status: number, headers: Record<string, unknown>) {
      this.status = status
      this.headers = headers
      this.headersSent = true
      return this
    },
    setHeader(name: string, value: unknown) {
      this.headers[name] = value
    },
    end(chunk?: unknown) {
      if (chunk !== undefined) {
        this.text = typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8")
      }
      this.writableEnded = true
    },
  }
}

function createExistingCandidateMachines(env: ImportEnv, fixture: SshdFixture): unknown {
  const existingDev = env.service.create({
    name: "dev-box",
    host: "127.0.0.1",
    port: fixture.port,
    username: "root",
    auth: { type: "agent" },
    tags: ["dev"],
    roots: [{ path: env.workDir, access: "rw" }],
    defaultRoot: env.workDir,
  })
  env.service.create({
    name: "fresh-box",
    host: "10.0.0.99",
    port: 22,
    username: "root",
    auth: { type: "agent" },
  })
  return existingDev.id
}

function assertCandidateInventory(env: ImportEnv, fixture: SshdFixture, existingDevId: unknown): void {
  const keyBefore = fileSnapshot(env.keyPath)
  const configBefore = fileSnapshot(env.configPath)
  const inventory = env.service.sshConfigCandidates(false) as unknown as CandidateInventory
  assert.equal(inventory.source.container, false)
  assert.equal(inventory.source.exists, true)
  assert.equal(inventory.source.readable, true)
  assert.equal(inventory.source.displayPath, "~/.ssh/config")

  const dev = candidateByAlias(inventory, "dev-box")
  assert.equal(dev.name, "dev-box-2")
  assert.equal(dev.host, "127.0.0.1")
  assert.equal(dev.port, fixture.port)
  assert.equal(dev.user, "root")
  assert.deepEqual(dev.duplicateOf, { id: String(existingDevId), name: "dev-box" })
  assert.equal(dev.identityFiles[0]?.displayPath, "~/.ssh/client_key")
  assert.equal(dev.identityFiles[0]?.exists, true)
  assert.equal(dev.identityFiles[0]?.modeOk, true)

  const fresh = candidateByAlias(inventory, "fresh-box")
  assert.equal(fresh.name, "fresh-box-2")
  assert.equal(fresh.duplicateOf, undefined)
  assert.equal(fresh.user, "deploy")

  const serialized = JSON.stringify(inventory)
  assert.equal(serialized.includes(fixture.clientKey.slice(0, 40)), false)
  assert.equal(serialized.includes("privateKey"), false)

  const containerInventory = env.service.sshConfigCandidates(true) as unknown as CandidateInventory
  assert.equal(containerInventory.source.container, true)
  assert.equal(candidateByAlias(containerInventory, "dev-box").name, "dev-box-2")
  assert.equal(JSON.stringify(containerInventory).includes(fixture.clientKey.slice(0, 40)), false)

  assert.deepEqual(fileSnapshot(env.keyPath), keyBefore)
  assert.deepEqual(fileSnapshot(env.configPath), configBefore)
}

async function fetchSshConfigRoute(env: ImportEnv, fixture: SshdFixture, response: FakeRouteResponse): Promise<void> {
  const ctx = {
    root: env.root,
    env: { HOME: env.homeDir, CTRL_CONTAINER: "1" },
    memory: { handle: () => env.db },
  } as unknown as AppContext
  const handled = await handleMachinesRoutes(
    { method: "GET", headers: {} } as unknown as IncomingMessage,
    response as unknown as ServerResponse,
    ctx,
    new URL("http://127.0.0.1/api/v1/machines/ssh-config"),
    "GET",
    ["api", "machines", "ssh-config"],
  )
  assert.equal(handled, true)
  assert.equal(response.status, 200)
  assert.equal(response.text.includes(fixture.clientKey.slice(0, 40)), false)
  const routePayload = JSON.parse(response.text) as CandidateInventory
  assert.equal(routePayload.source.container, true)
  assert.equal(candidateByAlias(routePayload, "dev-box").name, "dev-box-2")
}

async function createSshConfigMachine(
  env: ImportEnv,
  fixture: SshdFixture,
): Promise<{ id: string; keyBefore: FileSnapshot; configBefore: FileSnapshot }> {
  const keyBefore = fileSnapshot(env.keyPath)
  const configBefore = fileSnapshot(env.configPath)
  const inventory = env.service.sshConfigCandidates(false) as unknown as CandidateInventory
  const candidate = candidateByAlias(inventory, "dev-box")
  assert.equal(JSON.stringify(inventory).includes(fixture.clientKey.slice(0, 40)), false)

  const created = env.service.create({
    name: candidate.name,
    host: candidate.host,
    port: candidate.port,
    username: candidate.user,
    auth: { type: "ssh-config-key", candidateId: candidate.id, identityFileIndex: 0 },
    tags: ["dev"],
    roots: [{ path: env.workDir, access: "rw" }],
    defaultRoot: env.workDir,
  })
  const id = String(created.id)
  assert.equal(created.name, "dev-box")
  assert.equal(created.host, "127.0.0.1")
  assert.equal(created.port, fixture.port)
  assert.equal(created.username, "root")
  assert.equal(created.authType, "key")
  assert.equal(created.hasCredential, true)
  assert.match(String(created.credentialHint), /^••••/u)
  assert.equal(JSON.stringify(created).includes(fixture.clientKey.slice(0, 40)), false)

  const list = env.service.list()
  assert.ok(list.some((machine) => machine.id === id))
  assert.equal(JSON.stringify(list).includes(fixture.clientKey.slice(0, 40)), false)

  const createdAudit = env.service.audit(id) as { items: Array<{ action: string; detail?: { authType?: string } }> }
  assert.ok(createdAudit.items.some((item) => item.action === "create" && item.detail?.authType === "key"))
  assert.equal(JSON.stringify(createdAudit).includes(fixture.clientKey.slice(0, 40)), false)

  const secretsPath = machinesSecretsFile(env.root)
  assert.equal(existsSync(secretsPath), true)
  assert.equal(statSync(secretsPath).mode & 0o777, 0o600)
  return { id, keyBefore, configBefore }
}

async function verifySshConfigMachine(env: ImportEnv, fixture: SshdFixture, id: string): Promise<void> {
  const tested = await env.service.test(id) as {
    ok?: boolean
    state?: string
    needsTrust?: boolean
    fingerprint?: string
    algo?: string
  }
  assert.equal(tested.needsTrust, true)
  assert.match(String(tested.fingerprint), /^SHA256:/u)
  assert.ok(tested.algo !== undefined && tested.algo !== "")

  await assert.rejects(
    () => env.service.trust(id, { fingerprint: "SHA256:definitely-wrong" }),
    (error: unknown) => {
      const failure = error as { status?: number; body?: { errorCode?: string } }
      assert.equal(failure.status, 409)
      assert.equal(failure.body?.errorCode, "HOST_KEY_CHANGED")
      return true
    },
  )

  const trusted = await env.service.trust(id, { fingerprint: String(tested.fingerprint) }) as {
    ok?: boolean
    trusted?: boolean
    fingerprint?: string
  }
  assert.equal(trusted.ok, true)
  assert.equal(trusted.trusted, true)
  assert.equal(trusted.fingerprint, tested.fingerprint)

  const online = await env.service.test(id) as { ok?: boolean; state?: string; needsTrust?: boolean }
  assert.equal(online.needsTrust, false)
  assert.equal(online.state, "online")
  assert.equal(online.ok, true)

  const probe = await env.service.probe(id) as { ok?: boolean }
  assert.equal(probe.ok, true)

  const finalAudit = env.service.audit(id) as { items: Array<{ action: string }> }
  assert.ok(finalAudit.items.some((item) => item.action === "trust"))
  assert.ok(finalAudit.items.some((item) => item.action === "test"))
  assert.equal(JSON.stringify(finalAudit).includes(fixture.clientKey.slice(0, 40)), false)
  assert.equal(JSON.stringify(env.service.view(id, { detail: true })).includes(fixture.clientKey.slice(0, 40)), false)
}

async function runRemoteToolsForImportedMachine(env: ImportEnv, id: string): Promise<void> {
  const config = resolveFocusPiConfig({ ctrlRoot: env.root })
  const roleService = createRoleService({ db: env.db, config })
  const template = roleTemplates().find((entry) => entry.id === "preset-remote-developer")
  assert.ok(template)
  const policy = {
    ...template.machinePolicy,
    machines: { ...template.machinePolicy.machines, default: id },
    limits: { bashTimeoutSec: 2, maxConcurrent: 2 },
  }
  const role = await roleService.createRole({ name: "ssh-import-dev", workdir: env.workDir, machinePolicy: policy })

  const pi = await import("@earendil-works/pi-coding-agent")
  const runtime: RemoteToolRuntime = {
    machineId: id,
    roleId: role.id,
    focusId: "foc-ssh-config-import",
    cwd: env.workDir,
    ctrlRoot: env.root,
    db: env.db,
  }
  const defs = createRemoteCodingToolDefinitions(pi, runtime)
  const tools = new Map(defs.map((def) => [def.name, def as unknown as { execute: (...args: unknown[]) => Promise<unknown> }]))

  const readResult = await runTool(tools, "read", { path: "hello.txt" }, env.workDir)
  assert.equal(readResult.isError, false)
  assert.equal(readResult.text.trim(), "remote-hello")

  const bashResult = await runTool(tools, "bash", { command: "cat hello.txt" }, env.workDir)
  assert.equal(bashResult.isError, false)
  assert.ok(bashResult.text.includes("remote-hello"))
}

test("ssh config candidates hide key material, dedupe names, detect duplicates and serve the route", async (t) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const env = setupEnv(fixture, "ctrl-ssh-import-candidates-", [
    "",
    "Host fresh-box",
    "    HostName 127.0.0.1",
    `    Port ${fixture.port}`,
    "    User deploy",
    "    IdentityFile ~/.ssh/client_key",
  ])
  try {
    const existingDevId = createExistingCandidateMachines(env, fixture)
    assertCandidateInventory(env, fixture, existingDevId)
    const response = fakeRouteResponse()
    await fetchSshConfigRoute(env, fixture, response)
  } finally {
    disposal(env)
  }
})

test("imports a config key through MachineService, pins host key and runs remote tools", async (t) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const env = setupEnv(fixture, "ctrl-ssh-import-flow-")
  try {
    const { id, keyBefore, configBefore } = await createSshConfigMachine(env, fixture)
    await verifySshConfigMachine(env, fixture, id)
    await runRemoteToolsForImportedMachine(env, id)
    assert.deepEqual(fileSnapshot(env.keyPath), keyBefore)
    assert.deepEqual(fileSnapshot(env.configPath), configBefore)
  } finally {
    disposal(env)
  }
})

test("encrypted key import returns a 4xx error code and leaves the database and secrets untouched", async (t) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const env = setupEnv(fixture, "ctrl-ssh-import-encrypted-", [
    "",
    "Host encrypted-box",
    "    HostName 127.0.0.1",
    `    Port ${fixture.port}`,
    "    User root",
    "    IdentityFile ~/.ssh/encrypted_key",
  ])
  try {
    const encryptedPath = path.join(env.sshDir, "encrypted_key")
    writePrivate(encryptedPath, encryptedPkcs8Key(), 0o600)
    const encryptedBefore = fileSnapshot(encryptedPath)
    const inventory = env.service.sshConfigCandidates(false) as unknown as CandidateInventory
    const candidate = candidateByAlias(inventory, "encrypted-box")
    assert.equal(candidate.supported, true)
    assert.equal(candidate.identityFiles[0]?.modeOk, true)

    const beforeMachines = env.service.list()
    const beforeRemote = env.service.remoteMachines()
    const secretsPath = machinesSecretsFile(env.root)
    const secretsExisted = existsSync(secretsPath)
    const secretsBefore = secretsExisted ? readFileSync(secretsPath, "utf8") : undefined

    assert.throws(
      () => env.service.create({
        name: candidate.name,
        host: candidate.host,
        port: candidate.port,
        username: candidate.user,
        auth: { type: "ssh-config-key", candidateId: candidate.id, identityFileIndex: 0 },
        tags: ["dev"],
        roots: [{ path: env.workDir, access: "rw" }],
        defaultRoot: env.workDir,
      }),
      (error: unknown) => {
        const failure = error as { status?: number; body?: { code?: string }; message?: string }
        assert.equal(failure.status, 400)
        assert.equal(failure.body?.code, "machines.error-ssh-config-identity-encrypted")
        assert.equal(String(failure.message).includes("ENCRYPTED_PAYLOAD_MARKER"), false)
        return true
      },
    )

    assert.equal(env.service.remoteMachines().length, beforeRemote.length)
    assert.equal(env.service.list().length, beforeMachines.length)
    assert.equal(env.service.remoteMachines().some((machine) => machine.name === "encrypted-box"), false)
    assert.equal(existsSync(secretsPath), secretsExisted)
    if (secretsExisted) assert.equal(readFileSync(secretsPath, "utf8"), secretsBefore)
    assert.deepEqual(fileSnapshot(encryptedPath), encryptedBefore)
  } finally {
    disposal(env)
  }
})
