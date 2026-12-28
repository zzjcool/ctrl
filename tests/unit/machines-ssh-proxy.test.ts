import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { resolveRemotePath, validateRemoteDirectory } from "../../src/machines/remote-env.ts"
import { machineProxyPasswordRef, machinesSecretsFile } from "../../src/machines/secrets.ts"
import { MachineError, MachineService } from "../../src/machines/service.ts"
import { classifySshStderr, execSsh, shellQuote, sshBaseArgs, writeKnownHostsEntry } from "../../src/machines/ssh.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import type { Machine, MachineProxy } from "../../src/shared/machine-types.ts"
import { startSocks5Proxy, type Socks5ProxyHandle } from "../support/socks5.ts"
import { startSshdFixture, type SshdFixture } from "../support/sshd.ts"
import { rmTreeSync } from "../support/scratch.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const helperPath = path.join(repoRoot, "src/machines/socks5-connect.ts")

let sshd: SshdFixture | undefined
let jumpSshd: SshdFixture | undefined

before(async () => {
  sshd = await startSshdFixture()
  jumpSshd = await startSshdFixture()
  if (sshd !== undefined && jumpSshd !== undefined) authorizeTargetOnJump(sshd, jumpSshd)
})

after(() => {
  jumpSshd?.dispose()
  sshd?.dispose()
})

function skipWithoutSshd(t: TestContext): SshdFixture | undefined {
  if (sshd === undefined) t.skip("sshd fixture is unavailable in this environment")
  return sshd
}

function skipWithoutJump(t: TestContext): { target: SshdFixture; jump: SshdFixture } | undefined {
  if (sshd === undefined || jumpSshd === undefined) {
    t.skip("sshd or jump sshd fixture is unavailable in this environment")
    return undefined
  }
  return { target: sshd, jump: jumpSshd }
}

interface TestEnv {
  root: string
  homeDir: string
  db: ReturnType<typeof openMemoryDb>
  service: MachineService
}

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  chmodSync(dir, 0o700)
  return dir
}

function createEnv(t: TestContext, label: string): TestEnv {
  const root = tempDir(`ctrl-proxy-${label}-`)
  const homeDir = tempDir(`ctrl-proxy-home-${label}-`)
  mkdirSync(path.join(homeDir, ".ssh"), { recursive: true, mode: 0o700 })
  chmodSync(path.join(homeDir, ".ssh"), 0o700)
  const db = openMemoryDb(":memory:")
  const service = new MachineService({ db, ctrlRoot: root, homeDir })
  t.after(() => {
    db.close()
    rmTreeSync(root)
    rmTreeSync(homeDir)
  })
  return { root, homeDir, db, service }
}

function assertNoSecretText(payload: unknown, secret: string): void {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload)
  const trimmed = secret.trim()
  assert.equal(text.includes(trimmed), false)
  for (const line of trimmed.split(/\r?\n/u)) {
    if (line.length >= 24) assert.equal(text.includes(line), false)
  }
}

function pubKeyLine(file: string): string {
  return readFileSync(`${file}.pub`, "utf8").trim().split(/\s+/u).slice(0, 2).join(" ")
}

function writePrivate(file: string, content: string): string {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, content, { mode: 0o600 })
  chmodSync(file, 0o600)
  return file
}

function authorizeTargetOnJump(target: SshdFixture, jump: SshdFixture): void {
  const pub = pubKeyLine(target.clientKeyPath)
  const file = path.join(jump.dir, "authorized_keys")
  const existing = existsSync(file) ? readFileSync(file, "utf8") : ""
  if (existing.includes(pub)) return
  writePrivate(file, `${existing.trimEnd()}\n${pub}\n`)
}

function writeJumpKnownHosts(homeDir: string, jump: SshdFixture, overrideKeyLine?: string): string {
  const known = path.join(homeDir, ".ssh", "known_hosts")
  const keyLine = overrideKeyLine ?? pubKeyLine(jump.hostKeyPath)
  writePrivate(known, `[127.0.0.1]:${jump.port} ${keyLine}\n127.0.0.1 ${keyLine}\n`)
  return known
}

function writeHomeConfig(homeDir: string, lines: string[]): string {
  return writePrivate(path.join(homeDir, ".ssh", "config"), `${lines.join("\n")}\n`)
}

function bastionConfigLines(jump: SshdFixture, keyPath: string, knownPath: string): string[] {
  return [
    "Host bastion",
    "  HostName 127.0.0.1",
    `  Port ${jump.port}`,
    "  User root",
    `  IdentityFile ${keyPath}`,
    "  IdentitiesOnly yes",
    `  UserKnownHostsFile ${knownPath}`,
    "  StrictHostKeyChecking yes",
  ]
}

function pinTargetHostKey(env: TestEnv, machine: Pick<Machine, "id">, target: SshdFixture): void {
  const parts = pubKeyLine(target.hostKeyPath).split(" ")
  writeKnownHostsEntry(env.root, machine, { algo: parts[0] as string, key: parts[1] as string })
}

function machineFixture(overrides: Partial<Machine> = {}): Machine {
  return {
    id: "mach-proxy-args",
    name: "proxy-args",
    kind: "ssh",
    host: "127.0.0.1",
    port: 2222,
    username: "root",
    tags: [],
    policy: { disabled: false, allowedRoleIds: [] },
    state: "unknown",
    createdAt: "",
    updatedAt: "",
    ...overrides,
  }
}

function assertProxyFailure(result: Record<string, unknown>, secrets: readonly string[]): void {
  assert.equal(result.ok, false)
  assert.equal(result.state, "offline")
  assert.equal(result.errorCode, "PROXY_FAILED")
  assert.equal(result.needsTrust, false)
  const error = String(result.error)
  assert.match(error, /proxy|ProxyJump\/ProxyCommand\/SOCKS5/u)
  assert.equal(error.includes("AUTH_FAILED"), false)
  for (const secret of secrets) assertNoSecretText(result, secret)
}

function assertDraftOnline(result: Record<string, unknown>): void {
  assert.equal(result.ok, true)
  assert.equal(result.state, "online")
  assert.equal(result.needsTrust, false)
  const steps = result.steps as Record<string, { ok?: boolean }>
  assert.equal(steps.reach?.ok, true)
  assert.equal(steps.hostKey?.ok, true)
  assert.equal(steps.auth?.ok, true)
  assert.equal(steps.probe?.ok, true)
}

async function startProxy(t: TestContext, options: Parameters<typeof startSocks5Proxy>[0]): Promise<Socks5ProxyHandle> {
  const proxy = await startSocks5Proxy(options)
  t.after(() => proxy.close())
  return proxy
}

async function closedPort(): Promise<number> {
  const server = net.createServer()
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject)
      resolve()
    })
  })
  const address = server.address()
  const port = typeof address === "object" && address !== null ? address.port : 0
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error !== undefined) reject(error)
      else resolve()
    })
  })
  return port
}

function proxyErrorPredicate(expectedCode: string): (error: unknown) => boolean {
  return (error: unknown) => {
    assert.ok(error instanceof MachineError)
    assert.equal(error.status, 400)
    assert.equal(error.body?.code, expectedCode)
    return true
  }
}

test("proxy validation accepts jump, command and socks5 and update clears or preserves proxy", async (t: TestContext) => {
  const env = createEnv(t, "parse")
  const invalidProxies: unknown[] = [
    { type: "command", command: "nc host 22\nwhoami" },
    { type: "jump", jump: "root@bastion extra" },
    { type: "jump", jump: "-oProxyCommand=id" },
    { type: "socks5", host: "127.0.0.1", port: 0 },
    { type: "socks5", host: "127.0.0.1", port: 65536 },
    { type: "socks5", host: "127.0.0.1 bad", port: 1080 },
    { type: "bogus" },
    [{ type: "jump", jump: "bastion" }],
    { type: "jump", jump: "bastion", command: "nc %h %p" },
  ]
  for (let index = 0; index < invalidProxies.length; index += 1) {
    await assert.rejects(
      async () => env.service.create({ name: `invalid-proxy-${index}`, host: "127.0.0.1", port: 22, username: "root", proxy: invalidProxies[index] }),
      proxyErrorPredicate("machines.error-proxy-invalid"),
    )
  }
  const jump = env.service.create({ name: "jump-box", host: "127.0.0.1", port: 22, username: "root", proxy: { type: "jump", jump: "root@bastion:2222" } })
  const jumpId = String(jump.id)
  assert.deepEqual(env.service.view(jumpId, { detail: true }).proxy, { type: "jump", jump: "root@bastion:2222" })
  await assert.rejects(
    async () => env.service.update(jumpId, { proxy: { type: "socks5", host: "127.0.0.1", port: 0 } }),
    proxyErrorPredicate("machines.error-proxy-invalid"),
  )
  const command = env.service.create({ name: "command-box", host: "127.0.0.1", port: 22, username: "root", proxy: { type: "command", command: "nc %h %p" } })
  assert.deepEqual(env.service.view(String(command.id), { detail: true }).proxy, { type: "command", command: "nc %h %p" })
  const socks = env.service.create({ name: "socks-box", host: "127.0.0.1", port: 22, username: "root", proxy: { type: "socks5", host: "127.0.0.1", port: 1080, username: "u" } })
  assert.deepEqual(env.service.view(String(socks.id), { detail: true }).proxy, { type: "socks5", host: "127.0.0.1", port: 1080, username: "u", hasPassword: false })
  const kept = env.service.update(jumpId, { tags: ["kept"] })
  assert.deepEqual(kept.proxy, { type: "jump", jump: "root@bastion:2222" })
  const cleared = env.service.update(jumpId, { proxy: { type: "none" } })
  assert.equal(Object.hasOwn(cleared, "proxy"), false)
  assert.equal(env.service.get(jumpId)?.proxy, undefined)
  const secretCommand = "socks5://user:supersecret@proxy.example:1080"
  const masked = env.service.create({ name: "mask-command", host: "127.0.0.1", port: 22, username: "root", proxy: { type: "command", command: secretCommand } })
  const maskedId = String(masked.id)
  assert.equal((env.service.view(maskedId, { detail: true }).proxy as { command: string }).command, secretCommand)
  const listText = JSON.stringify(env.service.list())
  assert.equal(listText.includes("user:supersecret"), false)
  assert.match(listText, /socks5:\/\/user:••••@proxy\.example:1080/u)
  const auditText = JSON.stringify(env.service.audit(maskedId))
  assert.equal(auditText.includes(secretCommand), false)
  assert.equal(auditText.includes("supersecret"), false)
  const audit = env.service.audit(maskedId) as { items: Array<{ detail?: Record<string, unknown> }> }
  for (const item of audit.items) {
    if (item.detail !== undefined) assert.equal(Object.hasOwn(item.detail, "command"), false)
  }
})

test("sshBaseArgs preserves old args and adds jump, command, socks5 and accept-new options", () => {
  const noProxy = sshBaseArgs(machineFixture(), "/tmp/ctrl-root")
  assert.deepEqual(noProxy.slice(0, 2), ["-F", "/dev/null"])
  assert.equal(noProxy.includes("-J"), false)
  assert.equal(noProxy.some((arg) => arg.startsWith("ProxyCommand=")), false)
  assert.equal(noProxy.includes("StrictHostKeyChecking=yes"), true)
  const acceptNew = sshBaseArgs(machineFixture(), "/tmp/ctrl-root", undefined, { strictHostKeyChecking: "accept-new" })
  assert.equal(acceptNew.includes("StrictHostKeyChecking=accept-new"), true)
  const jumpArgs = sshBaseArgs(machineFixture({ proxy: { type: "jump", jump: "root@bastion" } }), "/tmp/ctrl-root")
  assert.deepEqual(jumpArgs.slice(0, 4), ["-F", "/dev/null", "-J", "root@bastion"])
  assert.equal(jumpArgs.some((arg) => arg.startsWith("ProxyCommand=")), false)
  const commandArgs = sshBaseArgs(machineFixture({ proxy: { type: "command", command: "nc %h %p" } }), "/tmp/ctrl-root")
  assert.deepEqual(commandArgs.slice(0, 4), ["-F", "/dev/null", "-o", "ProxyCommand=nc %h %p"])
  const secretProxy = { type: "socks5", host: "127.0.0.1", port: 1080, username: "u", password: "socks-secret-argv" } as unknown as MachineProxy
  const socksArgs = sshBaseArgs(machineFixture({ proxy: secretProxy }), "/tmp/ctrl-root")
  const proxyCommand = socksArgs.find((arg) => arg.startsWith("ProxyCommand="))
  assert.ok(proxyCommand !== undefined)
  assert.match(proxyCommand, /socks5-connect/u)
  assert.match(proxyCommand, /--proxy '127\.0\.0\.1:1080' '%h' '%p'/u)
  assert.equal(JSON.stringify(socksArgs).includes("socks-secret-argv"), false)
  assert.equal(JSON.stringify(socksArgs).includes("password"), false)
})

test("classifySshStderr maps proxy failures before auth and connection codes", () => {
  assert.equal(classifySshStderr("CTRL_PROXY_ERROR: SOCKS5 proxy authentication failed\nPermission denied (publickey).", true, { proxy: true }), "PROXY_FAILED")
  assert.equal(classifySshStderr("CTRL_PROXY_ERROR: authentication failed", false, { proxy: false }), "PROXY_FAILED")
  assert.equal(classifySshStderr("Connection closed by UNKNOWN port 65535", true, { proxy: true }), "PROXY_FAILED")
  assert.equal(classifySshStderr("Connection closed by UNKNOWN port 65535", true, { proxy: false }), "CONNECTION_LOST")
  assert.equal(classifySshStderr("Permission denied (publickey).", true, { proxy: true }), "AUTH_FAILED")
  assert.equal(classifySshStderr("Host key verification failed.", true, { proxy: true }), "PROXY_FAILED")
  assert.equal(classifySshStderr("REMOTE HOST IDENTIFICATION HAS CHANGED!", true, { proxy: true }), "HOST_KEY_CHANGED")
  assert.equal(classifySshStderr("changed and you have requested strict checking", true, { proxy: true }), "HOST_KEY_CHANGED")
})

test("socks5 proxy supports draft trust test exec path resolution and secret-free views", async (t: TestContext) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const env = createEnv(t, "socks-flow")
  const remoteDir = tempDir("ctrl-proxy-remote-")
  t.after(() => rmTreeSync(remoteDir))
  const proxy = await startProxy(t, { targetHost: "127.0.0.1", targetPort: fixture.port })
  const proxyInput = { type: "socks5", host: "127.0.0.1", port: proxy.port }
  const body = {
    host: "127.0.0.1",
    port: fixture.port,
    username: "root",
    auth: { type: "key", privateKey: fixture.clientKey },
    proxy: proxyInput,
  }
  const first = await env.service.testDraft(body)
  assert.equal(first.ok, false)
  assert.equal(first.needsTrust, true)
  assert.match(String(first.fingerprint), /^SHA256:/u)
  assertNoSecretText(first, fixture.clientKey)
  const confirmed = await env.service.testDraft({ ...body, hostKeyFingerprint: first.fingerprint })
  assertDraftOnline(confirmed)
  assertNoSecretText(confirmed, fixture.clientKey)
  const created = env.service.create({
    name: "socks-flow",
    host: "127.0.0.1",
    port: fixture.port,
    username: "root",
    auth: { type: "key", privateKey: fixture.clientKey },
    proxy: proxyInput,
  })
  const id = String(created.id)
  assert.equal((created.proxy as { type: string; hasPassword?: boolean }).hasPassword, false)
  await env.service.trust(id, { fingerprint: String(first.fingerprint) })
  const online = await env.service.test(id)
  assert.equal(online.ok, true)
  assert.equal(online.state, "online")
  const machine = env.service.get(id)
  assert.ok(machine)
  const echoed = await execSsh(machine, env.root, `cd -- ${shellQuote(remoteDir)} && printf socks-echo-ok`)
  assert.equal(echoed.exitCode, 0, echoed.stderr.toString())
  assert.equal(echoed.stdout.toString(), "socks-echo-ok")
  assert.equal(await validateRemoteDirectory(machine, env.root, "/tmp"), "/tmp")
  assert.equal(await validateRemoteDirectory(machine, env.root, remoteDir), remoteDir)
  const resolved = await resolveRemotePath(machine, env.root, remoteDir)
  assert.equal(resolved.resolvedPath, remoteDir)
  assert.equal(resolved.inputPath, remoteDir)
  assert.equal(resolved.kind, "dir")
  const listText = JSON.stringify(env.service.list())
  assertNoSecretText(listText, fixture.clientKey)
  const detail = env.service.view(id, { detail: true })
  assertNoSecretText(detail, fixture.clientKey)
  const detailProxy = detail.proxy as Record<string, unknown>
  assert.equal(detailProxy.hasPassword, false)
  assert.equal(Object.hasOwn(detailProxy, "password"), false)
  assert.ok(proxy.targets.some((entry) => entry.host === "127.0.0.1" && entry.port === fixture.port))
})

test("socks5 auth stores write-only proxy secret and keeps it across updates until delete", async (t: TestContext) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const env = createEnv(t, "socks-auth")
  const proxySecret = "socks-secret-p5k2-r8wq"
  const proxyUser = "proxy-user"
  const proxy = await startProxy(t, { targetHost: "127.0.0.1", targetPort: fixture.port, username: proxyUser, password: proxySecret })
  const proxyInput = { type: "socks5", host: "127.0.0.1", port: proxy.port, username: proxyUser, password: proxySecret }
  const body = {
    host: "127.0.0.1",
    port: fixture.port,
    username: "root",
    auth: { type: "key", privateKey: fixture.clientKey },
    proxy: proxyInput,
  }
  const first = await env.service.testDraft(body)
  assert.equal(first.needsTrust, true)
  assert.match(String(first.fingerprint), /^SHA256:/u)
  assertNoSecretText(first, fixture.clientKey)
  assertNoSecretText(first, proxySecret)
  const confirmed = await env.service.testDraft({ ...body, hostKeyFingerprint: first.fingerprint })
  assertDraftOnline(confirmed)
  assertNoSecretText(confirmed, proxySecret)
  const created = env.service.create({
    name: "socks-auth",
    host: "127.0.0.1",
    port: fixture.port,
    username: "root",
    auth: { type: "key", privateKey: fixture.clientKey },
    proxy: proxyInput,
  })
  const id = String(created.id)
  assert.equal((created.proxy as { hasPassword?: boolean }).hasPassword, true)
  assertNoSecretText(created, proxySecret)
  const secretsFile = machinesSecretsFile(env.root)
  const secretsBefore = readFileSync(secretsFile, "utf8")
  assert.equal(secretsBefore.includes(proxySecret), true)
  assert.equal(secretsBefore.includes(`machines:${id}:proxy`), true)
  await env.service.trust(id, { fingerprint: String(first.fingerprint) })
  const online = await env.service.test(id)
  assert.equal(online.ok, true)
  assert.equal(online.state, "online")
  for (const payload of [created, env.service.view(id), env.service.view(id, { detail: true }), env.service.list(), env.service.audit(id)]) {
    assertNoSecretText(payload, proxySecret)
    assertNoSecretText(payload, fixture.clientKey)
  }
  const audit = env.service.audit(id) as { items: Array<{ detail?: Record<string, unknown> }> }
  for (const item of audit.items) {
    if (item.detail !== undefined) assert.equal(Object.hasOwn(item.detail, "command"), false)
  }
  const updated = env.service.update(id, { proxy: { type: "socks5", host: "127.0.0.1", port: proxy.port, username: proxyUser } })
  assert.equal((updated.proxy as { hasPassword?: boolean }).hasPassword, true)
  assert.equal(readFileSync(secretsFile, "utf8").includes(proxySecret), true)
  const stillOnline = await env.service.test(id)
  assert.equal(stillOnline.ok, true)
  assert.equal(stillOnline.state, "online")
  const wrongSecret = "wrong-secret-wmuk-sgmo"
  const wrongDraft = await env.service.testDraft({
    host: "127.0.0.1",
    port: fixture.port,
    username: "root",
    auth: { type: "key", privateKey: fixture.clientKey },
    proxy: { type: "socks5", host: "127.0.0.1", port: proxy.port, username: proxyUser, password: wrongSecret },
  })
  assertProxyFailure(wrongDraft, [fixture.clientKey, proxySecret, wrongSecret])
  env.service.update(id, { proxy: { type: "socks5", host: "127.0.0.1", port: proxy.port, username: proxyUser, password: wrongSecret } })
  const wrongTest = await env.service.test(id)
  assertProxyFailure(wrongTest, [fixture.clientKey, proxySecret, wrongSecret])
  const deleted = env.service.delete(id)
  assert.equal(deleted.deleted, true)
  const secretsAfter = existsSync(secretsFile) ? readFileSync(secretsFile, "utf8") : ""
  assert.equal(secretsAfter.includes(proxySecret), false)
  assert.equal(secretsAfter.includes(wrongSecret), false)
  assert.equal(secretsAfter.includes(`machines:${id}:proxy`), false)
  assert.equal(secretsAfter.includes(machineProxyPasswordRef(id)), false)
  assert.equal(secretsAfter.includes(`machines:${id}:key`), false)
})

test("dead or wrong proxy and cancelled drafts report PROXY_FAILED or CANCELLED without auth errors", async (t: TestContext) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const env = createEnv(t, "socks-fail")
  const deadPort = await closedPort()
  const draftBody = {
    host: "127.0.0.1",
    port: fixture.port,
    username: "root",
    auth: { type: "key", privateKey: fixture.clientKey },
    proxy: { type: "socks5", host: "127.0.0.1", port: deadPort },
  }
  const deadDraft = await env.service.testDraft(draftBody)
  assertProxyFailure(deadDraft, [fixture.clientKey])
  const deadMachine = env.service.create({
    name: "dead-proxy",
    host: "127.0.0.1",
    port: fixture.port,
    username: "root",
    auth: { type: "key", privateKey: fixture.clientKey },
    proxy: { type: "socks5", host: "127.0.0.1", port: deadPort },
  })
  const deadId = String(deadMachine.id)
  const deadTest = await env.service.test(deadId)
  assertProxyFailure(deadTest, [fixture.clientKey])
  const rejectProxy = await startProxy(t, { targetHost: "127.0.0.1", targetPort: deadPort })
  const wrongPortDraft = await env.service.testDraft({ ...draftBody, proxy: { type: "socks5", host: "127.0.0.1", port: rejectProxy.port } })
  assertProxyFailure(wrongPortDraft, [fixture.clientKey])
  env.service.update(deadId, { proxy: { type: "socks5", host: "127.0.0.1", port: rejectProxy.port } })
  const wrongPortTest = await env.service.test(deadId)
  assertProxyFailure(wrongPortTest, [fixture.clientKey])
  const silent = await startProxy(t, { targetHost: "127.0.0.1", targetPort: fixture.port, silent: true })
  const controller = new AbortController()
  let closeTimer: NodeJS.Timeout | undefined
  const timer = setTimeout(() => {
    controller.abort()
    closeTimer = setTimeout(() => { void silent.close() }, 150)
  }, 200)
  const started = Date.now()
  try {
    const cancelled = await env.service.testDraft(
      { ...draftBody, proxy: { type: "socks5", host: "127.0.0.1", port: silent.port } },
      { signal: controller.signal },
    )
    assert.equal(cancelled.ok, false)
    assert.equal(cancelled.errorCode, "CANCELLED")
    assert.equal(cancelled.needsTrust, false)
    assert.ok(Date.now() - started < 5_000)
  } finally {
    clearTimeout(timer)
    if (closeTimer !== undefined) clearTimeout(closeTimer)
  }
  const preAborted = new AbortController()
  preAborted.abort()
  const immediate = await env.service.testDraft(draftBody, { signal: preAborted.signal })
  assert.equal(immediate.ok, false)
  assert.equal(immediate.errorCode, "CANCELLED")
})

test("explicit ProxyCommand through the socks5 helper expands target host and port", async (t: TestContext) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const env = createEnv(t, "proxy-command")
  const proxy = await startProxy(t, { targetHost: "127.0.0.1", targetPort: fixture.port })
  const command = `${process.execPath} --experimental-strip-types ${helperPath} --proxy 127.0.0.1:${proxy.port} %h %p`
  const proxyInput = { type: "command", command }
  const body = {
    host: "127.0.0.1",
    port: fixture.port,
    username: "root",
    auth: { type: "key", privateKey: fixture.clientKey },
    proxy: proxyInput,
  }
  const first = await env.service.testDraft(body)
  assert.equal(first.needsTrust, true)
  assert.match(String(first.fingerprint), /^SHA256:/u)
  const confirmed = await env.service.testDraft({ ...body, hostKeyFingerprint: first.fingerprint })
  assertDraftOnline(confirmed)
  assert.ok(proxy.targets.some((entry) => entry.host === "127.0.0.1" && entry.port === fixture.port))
  const created = env.service.create({
    name: "command-proxy",
    host: "127.0.0.1",
    port: fixture.port,
    username: "root",
    auth: { type: "key", privateKey: fixture.clientKey },
    proxy: proxyInput,
  })
  const id = String(created.id)
  pinTargetHostKey(env, { id }, fixture)
  const online = await env.service.test(id)
  assert.equal(online.ok, true)
  assert.equal(online.state, "online")
  assert.ok(proxy.targets.some((entry) => entry.host === "127.0.0.1" && entry.port === fixture.port))
})

test("ProxyJump works with explicit jump and config ProxyJump and execs remote commands", async (t: TestContext) => {
  const fixtures = skipWithoutJump(t)
  if (fixtures === undefined) return
  const { target, jump } = fixtures
  const env = createEnv(t, "jump-flow")
  const keyPath = writePrivate(path.join(env.homeDir, ".ssh", "id_ed25519"), target.clientKey)
  const knownPath = writeJumpKnownHosts(env.homeDir, jump)
  writeHomeConfig(env.homeDir, [
    ...bastionConfigLines(jump, keyPath, knownPath),
    "",
    "Host jumper",
    "  HostName 127.0.0.1",
    `  Port ${target.port}`,
    "  User root",
    `  IdentityFile ${keyPath}`,
    "  IdentitiesOnly yes",
    "  ProxyJump bastion",
  ])
  const explicitBody = {
    host: "127.0.0.1",
    port: target.port,
    username: "root",
    auth: { type: "local" },
    proxy: { type: "jump", jump: "root@bastion" },
  }
  const first = await env.service.testDraft(explicitBody)
  assert.equal(first.needsTrust, true)
  assert.match(String(first.fingerprint), /^SHA256:/u)
  const confirmed = await env.service.testDraft({ ...explicitBody, hostKeyFingerprint: first.fingerprint })
  assertDraftOnline(confirmed)
  const created = env.service.create({
    name: "jump-explicit",
    host: "127.0.0.1",
    port: target.port,
    username: "root",
    auth: { type: "local" },
    proxy: { type: "jump", jump: "root@bastion" },
  })
  const id = String(created.id)
  pinTargetHostKey(env, { id }, target)
  const online = await env.service.test(id)
  assert.equal(online.ok, true)
  assert.equal(online.state, "online")
  const machine = env.service.get(id)
  assert.ok(machine)
  const executed = await execSsh(machine, env.root, "printf jump-exec-ok", { homeDir: env.homeDir })
  assert.equal(executed.exitCode, 0, executed.stderr.toString())
  assert.equal(executed.stdout.toString(), "jump-exec-ok")
  const configBody = { host: "jumper", port: target.port, username: "root", auth: { type: "local" } }
  const configFirst = await env.service.testDraft(configBody)
  assert.equal(configFirst.needsTrust, true)
  assert.match(String(configFirst.fingerprint), /^SHA256:/u)
  const configConfirmed = await env.service.testDraft({ ...configBody, hostKeyFingerprint: configFirst.fingerprint })
  assertDraftOnline(configConfirmed)
  const createdConfig = env.service.create({
    name: "jump-config",
    host: "jumper",
    port: target.port,
    username: "root",
    auth: { type: "local" },
  })
  const configId = String(createdConfig.id)
  pinTargetHostKey(env, { id: configId }, target)
  const configOnline = await env.service.test(configId)
  assert.equal(configOnline.ok, true)
  assert.equal(configOnline.state, "online")
})

test("ProxyJump rejects missing or wrong jump host keys without returning a trust fingerprint", async (t: TestContext) => {
  const fixtures = skipWithoutJump(t)
  if (fixtures === undefined) return
  const { target, jump } = fixtures
  const env = createEnv(t, "jump-hostkey")
  const keyPath = writePrivate(path.join(env.homeDir, ".ssh", "id_ed25519"), target.clientKey)
  const knownPath = writeJumpKnownHosts(env.homeDir, jump)
  writeHomeConfig(env.homeDir, bastionConfigLines(jump, keyPath, knownPath))
  const body = {
    host: "127.0.0.1",
    port: target.port,
    username: "root",
    auth: { type: "local" },
    proxy: { type: "jump", jump: "root@bastion" },
  }
  writePrivate(knownPath, "")
  const missing = await env.service.testDraft(body)
  assert.equal(missing.ok, false)
  assert.equal(missing.needsTrust, false)
  assert.equal(missing.fingerprint, undefined)
  assert.equal(missing.errorCode === "PROXY_FAILED" || String(missing.errorCode).startsWith("HOST_KEY"), true)
  assert.match(String(missing.error), /PROXY_FAILED|HOST_KEY|Host key/iu)
  assertNoSecretText(missing, target.clientKey)
  const wrongKeyLine = pubKeyLine(target.hostKeyPath)
  writePrivate(knownPath, `[127.0.0.1]:${jump.port} ${wrongKeyLine}\n127.0.0.1 ${wrongKeyLine}\n`)
  const wrong = await env.service.testDraft(body)
  assert.equal(wrong.ok, false)
  assert.equal(wrong.needsTrust, false)
  assert.equal(wrong.fingerprint, undefined)
  assert.equal(wrong.errorCode === "PROXY_FAILED" || String(wrong.errorCode).startsWith("HOST_KEY"), true)
  assert.match(String(wrong.error), /PROXY_FAILED|HOST_KEY|Host key/iu)
  assertNoSecretText(wrong, target.clientKey)
})

test("local ssh config ProxyCommand with socks5 supports draft trust test exec and explicit proxy args", async (t: TestContext) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const env = createEnv(t, "local-command")
  const proxy = await startProxy(t, { targetHost: "127.0.0.1", targetPort: fixture.port })
  const keyPath = writePrivate(path.join(env.homeDir, ".ssh", "id_ed25519"), fixture.clientKey)
  const command = `${process.execPath} --experimental-strip-types ${helperPath} --proxy 127.0.0.1:${proxy.port} %h %p`
  const configPath = writeHomeConfig(env.homeDir, [
    "Host proxied",
    "  HostName 127.0.0.1",
    `  Port ${fixture.port}`,
    "  User root",
    `  IdentityFile ${keyPath}`,
    "  IdentitiesOnly yes",
    `  ProxyCommand ${command}`,
  ])
  const body = { host: "proxied", port: fixture.port, username: "root", auth: { type: "local" } }
  const first = await env.service.testDraft(body)
  assert.equal(first.needsTrust, true)
  assert.match(String(first.fingerprint), /^SHA256:/u)
  const confirmed = await env.service.testDraft({ ...body, hostKeyFingerprint: first.fingerprint })
  assertDraftOnline(confirmed)
  assert.ok(proxy.targets.some((entry) => entry.host === "127.0.0.1" && entry.port === fixture.port))
  const created = env.service.create({
    name: "local-proxy-command",
    host: "proxied",
    port: fixture.port,
    username: "root",
    auth: { type: "local" },
  })
  const id = String(created.id)
  pinTargetHostKey(env, { id }, fixture)
  const online = await env.service.test(id)
  assert.equal(online.ok, true)
  assert.equal(online.state, "online")
  const machine = env.service.get(id)
  assert.ok(machine)
  const executed = await execSsh(machine, env.root, "printf local-proxy-exec", { homeDir: env.homeDir })
  assert.equal(executed.exitCode, 0, executed.stderr.toString())
  assert.equal(executed.stdout.toString(), "local-proxy-exec")
  const localMachine = machineFixture({
    id: "mach-local-proxy",
    host: "proxied",
    port: fixture.port,
    credentialRef: "auth://local",
    proxy: { type: "jump", jump: "root@bastion" },
  })
  const jumpArgs = sshBaseArgs(localMachine, env.root, undefined, { localConfig: configPath, defaultIdentityFiles: [keyPath] })
  assert.deepEqual(jumpArgs.slice(0, 4), ["-F", configPath, "-J", "root@bastion"])
  const commandArgs = sshBaseArgs(
    { ...localMachine, proxy: { type: "command", command: "nc %h %p" } },
    env.root,
    undefined,
    { localConfig: configPath, defaultIdentityFiles: [keyPath] },
  )
  assert.deepEqual(commandArgs.slice(0, 4), ["-F", configPath, "-o", "ProxyCommand=nc %h %p"])
})
