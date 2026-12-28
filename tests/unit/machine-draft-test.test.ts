import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { after, before, test, type TestContext } from "node:test"
import { MachineError, MachineService } from "../../src/machines/service.ts"
import { knownHostsFile, machinesSecretsFile } from "../../src/machines/secrets.ts"
import { sshBaseArgs } from "../../src/machines/ssh.ts"
import { openMemoryDb } from "../../src/memory/db.ts"
import { startSshdFixture, type SshdFixture } from "../support/sshd.ts"
import { rmTreeSync } from "../support/scratch.ts"

let sshd: SshdFixture | undefined

before(async () => {
  sshd = await startSshdFixture()
})

after(() => {
  sshd?.dispose()
})

function skipWithoutSshd(t: TestContext): SshdFixture | undefined {
  if (sshd === undefined) t.skip("sshd fixture is unavailable in this environment")
  return sshd
}

interface DraftEnv {
  root: string
  db: ReturnType<typeof openMemoryDb>
  service: MachineService
}

interface StorageSnapshot {
  machines: number
  audit: number
  knownHosts: string | null
  secrets: string | null
}

interface DraftStepsView {
  reach?: { ok?: boolean }
  hostKey?: { ok?: boolean; state?: string }
  auth?: { ok?: boolean }
  probe?: { ok?: boolean }
}

function createDraftEnv(t: TestContext, label: string): DraftEnv {
  const root = mkdtempSync(path.join(tmpdir(), `ctrl-draft-${label}-`))
  chmodSync(root, 0o700)
  const db = openMemoryDb(":memory:")
  const service = new MachineService({ db, ctrlRoot: root })
  t.after(() => {
    db.close()
    rmTreeSync(root)
  })
  return { root, db, service }
}

function draftBody(fixture: SshdFixture, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    host: "127.0.0.1",
    port: fixture.port,
    username: "root",
    auth: { type: "key", privateKey: fixture.clientKey },
    ...overrides,
  }
}

function keyBody(auth: unknown): Record<string, unknown> {
  return {
    host: "127.0.0.1",
    port: 1,
    username: "root",
    auth,
  }
}

function countRows(db: DraftEnv["db"], table: "machines" | "machine_audit"): number {
  const row = db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get() as { total?: number }
  return Number(row.total ?? 0)
}

function fileTextOrNull(file: string): string | null {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return null
  }
}

function storageSnapshot(env: DraftEnv): StorageSnapshot {
  return {
    machines: countRows(env.db, "machines"),
    audit: countRows(env.db, "machine_audit"),
    knownHosts: fileTextOrNull(knownHostsFile(env.root)),
    secrets: fileTextOrNull(machinesSecretsFile(env.root)),
  }
}

function machineSnapshot(env: DraftEnv, id: string): Record<string, unknown> {
  const row = env.db.prepare("SELECT * FROM machines WHERE id = ?").get(id)
  return {
    row: row === undefined ? null : (JSON.parse(JSON.stringify(row)) as unknown),
    view: env.service.view(id, { detail: true }),
    audit: env.service.audit(id),
    storage: storageSnapshot(env),
  }
}

function assertTextExcludes(text: string, secret: string): void {
  const trimmed = secret.trim()
  assert.equal(text.includes(trimmed), false)
  for (const line of trimmed.split(/\r?\n/u)) {
    if (line.length >= 24) assert.equal(text.includes(line), false)
  }
}

function assertNoSecret(payload: unknown, secret: string): void {
  assertTextExcludes(JSON.stringify(payload), secret)
}

function assertDraftSuccess(result: Record<string, unknown>): void {
  assert.equal(result.ok, true)
  assert.equal(result.state, "online")
  assert.equal(result.needsTrust, false)
  const steps = result.steps as DraftStepsView
  assert.equal(steps.reach?.ok, true)
  assert.equal(steps.hostKey?.ok, true)
  assert.equal(steps.auth?.ok, true)
  assert.equal(steps.probe?.ok, true)
  assert.deepEqual(Object.keys(steps).sort(), ["auth", "hostKey", "probe", "reach"])
  assert.equal(typeof (result.health as { checkedAt?: unknown } | undefined)?.checkedAt, "string")
}

async function setupSavedDraft(fixture: SshdFixture, t: TestContext, label: string): Promise<{ env: DraftEnv; id: string; fingerprint: string }> {
  const env = createDraftEnv(t, label)
  const created = env.service.create({
    name: `draft-saved-${label}`,
    host: "127.0.0.1",
    port: fixture.port,
    username: "root",
    auth: { type: "key", privateKey: fixture.clientKey },
    tags: ["dev"],
  })
  const id = String(created.id)
  const first = await env.service.test(id)
  assert.equal(first.needsTrust, true)
  const fingerprint = String(first.fingerprint)
  await env.service.trust(id, { fingerprint })
  const online = await env.service.test(id)
  assert.equal(online.ok, true)
  assert.equal(online.state, "online")
  return { env, id, fingerprint }
}

function makeEncryptedKey(root: string): string {
  const keyPath = path.join(root, "encrypted_key")
  const generated = spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "draft-passphrase", "-f", keyPath], { encoding: "utf8" })
  if (generated.status === 0) return readFileSync(keyPath, "utf8")
  return `${["-----BEGIN", "ENCRYPTED", "PRIVATE", "KEY-----"].join(" ")}\ndraft-encrypted-key-secret-6b2f\n${["-----END", "ENCRYPTED", "PRIVATE", "KEY-----"].join(" ")}\n`
}

async function draftKeyError(service: MachineService, input: Record<string, unknown>, code: string, secret: string): Promise<void> {
  await assert.rejects(
    () => service.testDraft(input),
    (error: unknown) => {
      assert.ok(error instanceof MachineError)
      assert.equal(error.status, 400)
      assert.equal(error.body?.code, code)
      assertTextExcludes(error.message, secret)
      return true
    },
  )
}

test("new draft test requires trust then succeeds without writing machine state or credentials", async (t: TestContext) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const env = createDraftEnv(t, "new")
  const before = storageSnapshot(env)
  const body = draftBody(fixture)
  const first = await env.service.testDraft(body)
  assert.equal(first.ok, false)
  assert.equal(first.needsTrust, true)
  assert.equal(first.errorCode, "HOST_KEY_UNKNOWN")
  assert.match(String(first.fingerprint), /^SHA256:/u)
  assertNoSecret(first, fixture.clientKey)
  assert.deepEqual(storageSnapshot(env), before)
  const second = await env.service.testDraft({ ...body, hostKeyFingerprint: first.fingerprint })
  assertDraftSuccess(second)
  assertNoSecret(second, fixture.clientKey)
  assert.deepEqual(storageSnapshot(env), before)
  assert.equal(countRows(env.db, "machines"), 0)
  assert.equal(existsSync(knownHostsFile(env.root)), false)
  assert.equal(existsSync(machinesSecretsFile(env.root)), false)
})

test("draft test rejects a mismatched confirmed fingerprint as host_key_changed", async (t: TestContext) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const env = createDraftEnv(t, "wrong-fingerprint")
  const before = storageSnapshot(env)
  const result = await env.service.testDraft({ ...draftBody(fixture), hostKeyFingerprint: "SHA256:not-the-scanned-fingerprint" })
  assert.equal(result.ok, false)
  assert.equal(result.state, "host_key_changed")
  assert.equal(result.errorCode, "HOST_KEY_CHANGED")
  assert.equal(result.needsTrust, false)
  const steps = result.steps as DraftStepsView
  assert.equal(steps.hostKey?.ok, false)
  assert.equal(steps.hostKey?.state, "changed")
  assert.deepEqual(storageSnapshot(env), before)
})

test("draft test rejects malformed, encrypted and oversized private keys with coded 400 errors", async (t: TestContext) => {
  const env = createDraftEnv(t, "keys")
  const invalidKey = "draft-not-a-private-key-secret-5f2c"
  await draftKeyError(env.service, keyBody({ type: "key", privateKey: invalidKey }), "machines.error-ssh-config-identity-not-key", invalidKey)
  const encryptedKey = makeEncryptedKey(env.root)
  await draftKeyError(env.service, keyBody({ type: "key", privateKey: encryptedKey }), "machines.error-ssh-config-identity-encrypted", encryptedKey)
  const hugeKey = `${["-----BEGIN", "OPENSSH", "PRIVATE", "KEY-----"].join(" ")}\ndraft-huge-key-secret-8e4a\n${"A".repeat(128 * 1024 + 16)}\n${["-----END", "OPENSSH", "PRIVATE", "KEY-----"].join(" ")}\n`
  await draftKeyError(env.service, keyBody({ type: "key", privateKey: hugeKey }), "machines.error-ssh-config-identity-too-large", hugeKey)
  assert.equal(countRows(env.db, "machines"), 0)
  assert.equal(countRows(env.db, "machine_audit"), 0)
})

test("draft test reports auth_failed for a valid unauthorized key and scrubs the key", async (t: TestContext) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const env = createDraftEnv(t, "unauthorized")
  const unauthorizedKey = readFileSync(fixture.hostKeyPath, "utf8")
  const body = draftBody(fixture, { auth: { type: "key", privateKey: unauthorizedKey } })
  const before = storageSnapshot(env)
  const scan = await env.service.testDraft(body)
  assert.equal(scan.needsTrust, true)
  assertNoSecret(scan, unauthorizedKey)
  const result = await env.service.testDraft({ ...body, hostKeyFingerprint: scan.fingerprint })
  assert.equal(result.ok, false)
  assert.equal(result.state, "auth_failed")
  assert.equal(result.errorCode, "AUTH_FAILED")
  const steps = result.steps as DraftStepsView
  assert.equal(steps.hostKey?.ok, true)
  assert.equal(steps.auth?.ok, false)
  assert.equal(steps.probe?.ok, false)
  assert.match(String(result.error), /AUTH_FAILED/u)
  assertNoSecret(result, unauthorizedKey)
  assert.deepEqual(storageSnapshot(env), before)
})

test("saved machine draft test rejects legacy roots fields without changing machine record", async (t: TestContext) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const { env, id } = await setupSavedDraft(fixture, t, "legacy-roots")
  const before = machineSnapshot(env, id)
  const inputs: Array<Record<string, unknown>> = [
    { machineId: id, roots: [{ path: env.root, access: "rw" }] },
    { machineId: id, defaultRoot: "/tmp" },
    { ...draftBody(fixture), roots: [{ path: env.root, access: "rw" }] },
    { ...draftBody(fixture), defaultRoot: "/tmp" },
  ]
  for (const input of inputs) {
    await assert.rejects(
      () => env.service.testDraft(input),
      (error: unknown) => {
        assert.ok(error instanceof MachineError)
        assert.equal(error.status, 400)
        assert.match(error.message, /unexpected field/u)
        return true
      },
    )
  }
  assert.deepEqual(machineSnapshot(env, id), before)
})

test("saved machine draft test succeeds and leaves stored machine, audit, known_hosts and secrets unchanged", async (t: TestContext) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const { env, id } = await setupSavedDraft(fixture, t, "unchanged")
  const before = machineSnapshot(env, id)
  const result = await env.service.testDraft({ machineId: id })
  assertDraftSuccess(result)
  assert.equal((result.steps as Record<string, unknown>).roots, undefined)
  assert.deepEqual(machineSnapshot(env, id), before)
})

test("saved machine draft test does not reuse an old pin after host or port changes", async (t: TestContext) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const { env, id, fingerprint } = await setupSavedDraft(fixture, t, "endpoint")
  const before = machineSnapshot(env, id)
  const hostChanged = await env.service.testDraft({ machineId: id, host: "0.0.0.0" })
  assert.equal(hostChanged.ok, false)
  assert.equal(hostChanged.needsTrust, true)
  assert.equal(hostChanged.errorCode, "HOST_KEY_UNKNOWN")
  assert.equal(hostChanged.fingerprint, fingerprint)
  const second = await startSshdFixture()
  if (second === undefined) {
    t.skip("second sshd fixture is unavailable in this environment")
    return
  }
  t.after(() => second.dispose())
  const portChanged = await env.service.testDraft({ machineId: id, port: second.port })
  assert.equal(portChanged.ok, false)
  assert.equal(portChanged.needsTrust, true)
  assert.equal(portChanged.errorCode, "HOST_KEY_UNKNOWN")
  assert.match(String(portChanged.fingerprint), /^SHA256:/u)
  assert.notEqual(portChanged.fingerprint, fingerprint)
  assert.deepEqual(machineSnapshot(env, id), before)
})

test("saved machine draft test blocks a changed known_hosts key without rewriting it", async (t: TestContext) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const { env, id } = await setupSavedDraft(fixture, t, "tamper")
  const original = readFileSync(knownHostsFile(env.root), "utf8").trim()
  const alias = original.split(/\s+/u)[0] as string
  const clientPub = readFileSync(`${fixture.clientKeyPath}.pub`, "utf8").trim().split(/\s+/u).slice(0, 2).join(" ")
  const tampered = `${alias} ${clientPub}\n`
  writeFileSync(knownHostsFile(env.root), tampered, { mode: 0o600 })
  const before = machineSnapshot(env, id)
  const result = await env.service.testDraft({ machineId: id })
  assert.equal(result.ok, false)
  assert.equal(result.state, "host_key_changed")
  assert.equal(result.errorCode, "HOST_KEY_CHANGED")
  assert.equal(result.needsTrust, false)
  const steps = result.steps as DraftStepsView
  assert.equal(steps.hostKey?.ok, false)
  assert.equal(steps.hostKey?.state, "changed")
  assert.equal(readFileSync(knownHostsFile(env.root), "utf8"), tampered)
  assert.deepEqual(machineSnapshot(env, id), before)
})

test("draft test returns CANCELLED when the caller signal is already aborted", async (t: TestContext) => {
  const env = createDraftEnv(t, "aborted")
  const controller = new AbortController()
  controller.abort()
  const result = await env.service.testDraft(
    {
      host: "127.0.0.1",
      port: 1,
      username: "root",
      auth: { type: "key", privateKey: `${["-----BEGIN", "OPENSSH", "PRIVATE", "KEY-----"].join(" ")}\ndraft-aborted-key-7c3e\n${["-----END", "OPENSSH", "PRIVATE", "KEY-----"].join(" ")}\n` },
    },
    { signal: controller.signal },
  )
  assert.equal(result.ok, false)
  assert.equal(result.errorCode, "CANCELLED")
  assert.equal(result.needsTrust, false)
  assert.match(String(result.error), /CANCELLED/u)
  const steps = result.steps as DraftStepsView
  assert.equal(steps.hostKey?.ok, false)
  assert.equal(countRows(env.db, "machines"), 0)
  assert.equal(countRows(env.db, "machine_audit"), 0)
})


interface TestAgent {
  sock: string
  stop(): void
}

async function startTestAgent(t: TestContext, root: string, label: string): Promise<TestAgent> {
  const sock = path.join(root, `${label}.sock`)
  const child = spawn("ssh-agent", ["-a", sock, "-s"], { stdio: ["ignore", "pipe", "pipe"] })
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("ssh-agent did not start")), 5000)
    child.stdout?.once("data", () => {
      clearTimeout(timer)
      resolve()
    })
    child.once("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
  const stop = (): void => { try { child.kill("SIGTERM") } catch {} }
  t.after(stop)
  return { sock, stop }
}

async function withSshAuthSock<T>(sock: string | undefined, run: () => Promise<T>): Promise<T> {
  const previous = process.env.SSH_AUTH_SOCK
  if (sock === undefined) delete process.env.SSH_AUTH_SOCK
  else process.env.SSH_AUTH_SOCK = sock
  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env.SSH_AUTH_SOCK
    else process.env.SSH_AUTH_SOCK = previous
  }
}

function sshMachineArgFixture(): Parameters<typeof sshBaseArgs>[0] {
  return {
    id: "mach-args",
    name: "args",
    kind: "ssh",
    host: "127.0.0.1",
    port: 2222,
    username: "root",
    tags: [],
    policy: { disabled: false, allowedRoleIds: [] },
    state: "unknown",
    createdAt: "",
    updatedAt: "",
  }
}

test("ssh arguments never use /dev/null as an identity file and preserve key and agent modes", () => {
  const machine = sshMachineArgFixture()
  const agentArgs = sshBaseArgs(machine, "/tmp/ctrl-root")
  assert.equal(agentArgs.includes("IdentityFile=/dev/null"), false)
  assert.equal(agentArgs.includes("IdentityFile=none"), true)
  assert.equal(agentArgs.includes("IdentitiesOnly=yes"), false)
  assert.deepEqual(agentArgs.slice(0, 2), ["-F", "/dev/null"])
  const keyArgs = sshBaseArgs(machine, "/tmp/ctrl-root", "/tmp/ctrl-mkey-test/id")
  assert.equal(keyArgs.includes("IdentityFile=/dev/null"), false)
  assert.equal(keyArgs.includes("IdentityFile=none"), false)
  assert.equal(keyArgs.includes("-i"), true)
  assert.equal(keyArgs[keyArgs.indexOf("-i") + 1], "/tmp/ctrl-mkey-test/id")
  assert.equal(keyArgs.includes("IdentitiesOnly=yes"), true)
})

test("agent auth without a usable server-side ssh-agent returns AUTH_AGENT_UNAVAILABLE without /dev/null noise", async (t: TestContext) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const env = createDraftEnv(t, "agent-unavailable")
  const body = { host: "127.0.0.1", port: fixture.port, username: "root", auth: { type: "agent" } }
  const scan = await env.service.testDraft(body)
  assert.equal(scan.needsTrust, true)
  const confirmed = { ...body, hostKeyFingerprint: scan.fingerprint }
  const unset = await withSshAuthSock(undefined, () => env.service.testDraft(confirmed))
  assert.equal(unset.ok, false)
  assert.equal(unset.state, "auth_failed")
  assert.equal(unset.errorCode, "AUTH_AGENT_UNAVAILABLE")
  assert.match(String(unset.error), /AUTH_AGENT_UNAVAILABLE/u)
  assert.match(String(unset.error), /SSH_AUTH_SOCK is not set/u)
  assert.doesNotMatch(String(unset.error), /\/dev\/null|bad permissions/iu)
  const staleSock = path.join(env.root, "missing-agent.sock")
  const stale = await withSshAuthSock(staleSock, () => env.service.testDraft(confirmed))
  assert.equal(stale.state, "auth_failed")
  assert.equal(stale.errorCode, "AUTH_AGENT_UNAVAILABLE")
  assert.match(String(stale.error), /stale or inaccessible/u)
  assert.doesNotMatch(String(stale.error), /\/dev\/null|bad permissions/iu)
  const emptyAgent = await startTestAgent(t, env.root, "empty")
  const empty = await withSshAuthSock(emptyAgent.sock, () => env.service.testDraft(confirmed))
  assert.equal(empty.state, "auth_failed")
  assert.equal(empty.errorCode, "AUTH_AGENT_UNAVAILABLE")
  assert.match(String(empty.error), /no loaded keys/u)
  assert.doesNotMatch(String(empty.error), /\/dev\/null|bad permissions/iu)
  assert.deepEqual(storageSnapshot(env), { machines: 0, audit: 0, knownHosts: null, secrets: null })
})

test("agent auth succeeds with a loaded key and reports rejected agent keys as AUTH_FAILED", async (t: TestContext) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const env = createDraftEnv(t, "agent-ok")
  const agent = await startTestAgent(t, env.root, "good")
  const add = spawnSync("ssh-add", [fixture.clientKeyPath], { env: { ...process.env, SSH_AUTH_SOCK: agent.sock }, encoding: "utf8" })
  assert.equal(add.status, 0, add.stderr)
  const body = { host: "127.0.0.1", port: fixture.port, username: "root", auth: { type: "agent" } }
  const result = await withSshAuthSock(agent.sock, async () => {
    const scan = await env.service.testDraft(body)
    assert.equal(scan.needsTrust, true)
    return await env.service.testDraft({ ...body, hostKeyFingerprint: scan.fingerprint })
  })
  assertDraftSuccess(result)
  assertNoSecret(result, fixture.clientKey)

  const created = await withSshAuthSock(agent.sock, async () => {
    const machine = env.service.create({
      name: "agent-saved",
      host: "127.0.0.1",
      port: fixture.port,
      username: "root",
      auth: { type: "agent" },
    })
    const id = String(machine.id)
    const scan = await env.service.test(id)
    assert.equal(scan.needsTrust, true)
    await env.service.trust(id, { fingerprint: String(scan.fingerprint) })
    const online = await env.service.test(id)
    assert.equal(online.ok, true)
    assert.equal(online.state, "online")
    return id
  })
  const noAgent = await withSshAuthSock(undefined, async () => {
    const tested = await env.service.test(created)
    const probed = await env.service.probe(created)
    return { tested, probed }
  })
  assert.equal(noAgent.tested.ok, false)
  assert.equal(noAgent.tested.state, "auth_failed")
  assert.equal(noAgent.tested.errorCode, "AUTH_AGENT_UNAVAILABLE")
  assert.equal(noAgent.probed.ok, false)
  assert.equal(noAgent.probed.errorCode, "AUTH_AGENT_UNAVAILABLE")
  assert.doesNotMatch(JSON.stringify(noAgent), /\/dev\/null|bad permissions/iu)

  const badAgent = await startTestAgent(t, env.root, "bad")
  const addBad = spawnSync("ssh-add", [fixture.hostKeyPath], { env: { ...process.env, SSH_AUTH_SOCK: badAgent.sock }, encoding: "utf8" })
  assert.equal(addBad.status, 0, addBad.stderr)
  const rejected = await withSshAuthSock(badAgent.sock, () => env.service.testDraft({ ...body, hostKeyFingerprint: result.fingerprint }))
  assert.equal(rejected.state, "auth_failed")
  assert.equal(rejected.errorCode, "AUTH_FAILED")
  assert.match(String(rejected.error), /SSH authentication failed/u)
  assert.doesNotMatch(String(rejected.error), /\/dev\/null|bad permissions/iu)
})

test("stored private keys that are invalid, encrypted or missing fail with AUTH_KEY_INVALID before ssh and never leak key material", async (t: TestContext) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const env = createDraftEnv(t, "key-invalid")
  const encryptedKey = makeEncryptedKey(env.root)
  const cases: Array<{ name: string; auth: Record<string, unknown>; match: RegExp; secret?: string }> = [
    { name: "legacy-not-pem", auth: { type: "key", privateKey: "fake-key-string-SECRET-MARKER" }, match: /not a valid OpenSSH or PEM private key/u, secret: "fake-key-string-SECRET-MARKER" },
    { name: "stored-encrypted", auth: { type: "key", privateKey: encryptedKey }, match: /encrypted private keys are not supported/u, secret: encryptedKey },
    { name: "missing-secret", auth: { type: "secret-ref", ref: "secret://machines/missing/key" }, match: /missing or unreadable/u },
  ]
  for (const entry of cases) {
    const created = env.service.create({ name: `bad-key-${entry.name}`, host: "127.0.0.1", port: fixture.port, username: "root", auth: entry.auth })
    const id = String(created.id)
    const scan = await env.service.test(id)
    assert.equal(scan.needsTrust, true, `${entry.name}: scan needs trust`)
    await env.service.trust(id, { fingerprint: String(scan.fingerprint) })
    const result = await env.service.test(id)
    assert.equal(result.ok, false, `${entry.name}: test fails`)
    assert.equal(result.state, "auth_failed", `${entry.name}: auth_failed state`)
    assert.equal(result.errorCode, "AUTH_KEY_INVALID", `${entry.name}: error code`)
    assert.match(String(result.error), entry.match, `${entry.name}: clear message`)
    assert.doesNotMatch(String(result.error), /\/dev\/null|bad permissions|\/tmp\/ctrl-mkey-/iu)
    if (entry.secret !== undefined) assertNoSecret(result, entry.secret)
  }
  const valid = env.service.create({ name: "credential-update", host: "127.0.0.1", port: fixture.port, username: "root", auth: { type: "key", privateKey: fixture.clientKey } })
  const id = String(valid.id)
  const badKey = "not-a-private-key-SECRET-UPDATE"
  await assert.rejects(
    () => Promise.resolve().then(() => env.service.setCredential(id, { type: "key", privateKey: badKey })),
    (error: unknown) => {
      assert.ok(error instanceof MachineError)
      assert.equal(error.status, 400)
      assert.equal(error.body?.code, "machines.error-ssh-config-identity-not-key")
      assert.equal(error.message.includes(badKey), false)
      return true
    },
  )
  await assert.rejects(
    () => Promise.resolve().then(() => env.service.setCredential(id, { type: "key", key: encryptedKey })),
    (error: unknown) => {
      assert.ok(error instanceof MachineError)
      assert.equal(error.status, 400)
      assert.equal(error.body?.code, "machines.error-ssh-config-identity-encrypted")
      assertTextExcludes(error.message, encryptedKey)
      return true
    },
  )
  assert.equal(env.service.view(id, { detail: true }).hasCredential, true)
})
