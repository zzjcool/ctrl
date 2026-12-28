import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { after, before, test, type TestContext } from "node:test"
import { MachineError, MachineService } from "../../src/machines/service.ts"
import { knownHostsFile, machinesSecretsFile } from "../../src/machines/secrets.ts"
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
