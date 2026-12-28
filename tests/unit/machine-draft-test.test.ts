import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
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
  workDir: string
  readonlyDir: string
  filePath: string
  db: ReturnType<typeof openMemoryDb>
  service: MachineService
}

interface StorageSnapshot {
  machines: number
  audit: number
  knownHosts: string | null
  secrets: string | null
}

interface RootsStepView {
  ok: boolean
  items: Array<{ path?: string; access?: string; ok?: boolean; code?: string }>
  defaultRoot?: { path?: string; ok?: boolean; code?: string }
}

interface DraftStepsView {
  reach?: { ok?: boolean }
  hostKey?: { ok?: boolean; state?: string }
  auth?: { ok?: boolean }
  probe?: { ok?: boolean }
  roots?: { ok?: boolean; items?: Array<{ ok?: boolean }>; defaultRoot?: { ok?: boolean } }
}

function createDraftEnv(t: TestContext, label: string): DraftEnv {
  const root = mkdtempSync(path.join(tmpdir(), `ctrl-draft-${label}-`))
  chmodSync(root, 0o700)
  const workDir = path.join(root, "work")
  const readonlyDir = path.join(root, "readonly")
  mkdirSync(workDir, { recursive: true })
  mkdirSync(readonlyDir, { recursive: true })
  const filePath = path.join(workDir, "root-file.txt")
  writeFileSync(filePath, "not a directory\n")
  writeFileSync(path.join(workDir, "hello.txt"), "draft-hello\n")
  const db = openMemoryDb(":memory:")
  const service = new MachineService({ db, ctrlRoot: root })
  t.after(() => {
    db.close()
    rmTreeSync(root)
  })
  return { root, workDir, readonlyDir, filePath, db, service }
}

function draftBody(fixture: SshdFixture, env: DraftEnv, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    host: "127.0.0.1",
    port: fixture.port,
    username: "root",
    auth: { type: "key", privateKey: fixture.clientKey },
    roots: [{ path: env.workDir, access: "rw" }, { path: env.readonlyDir, access: "ro" }],
    defaultRoot: env.workDir,
    ...overrides,
  }
}

function keyBody(auth: unknown): Record<string, unknown> {
  return {
    host: "127.0.0.1",
    port: 1,
    username: "root",
    roots: [{ path: "/tmp", access: "rw" }],
    defaultRoot: "/tmp",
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

function rootsStep(result: Record<string, unknown>): RootsStepView {
  const steps = result.steps as { roots?: RootsStepView } | undefined
  return steps?.roots ?? { ok: false, items: [] }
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
  assert.equal(steps.roots?.ok, true)
  assert.ok((steps.roots?.items?.length ?? 0) > 0)
  assert.equal(steps.roots?.items?.every((item) => item.ok === true), true)
  assert.equal(steps.roots?.defaultRoot?.ok, true)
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
    roots: [{ path: env.workDir, access: "rw" }, { path: env.readonlyDir, access: "ro" }],
    defaultRoot: env.workDir,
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
  const body = draftBody(fixture, env)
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
  const result = await env.service.testDraft({ ...draftBody(fixture, env), hostKeyFingerprint: "SHA256:not-the-scanned-fingerprint" })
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
  const body = draftBody(fixture, env, { auth: { type: "key", privateKey: unauthorizedKey } })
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

test("saved machine draft tests explain missing and non-directory roots and reject out-of-bounds defaultRoot", async (t: TestContext) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const { env, id } = await setupSavedDraft(fixture, t, "roots")
  const before = machineSnapshot(env, id)
  const missing = path.join(env.root, "missing-draft-dir")
  const missingResult = await env.service.testDraft({ machineId: id, roots: [{ path: missing, access: "rw" }], defaultRoot: missing })
  assert.equal(missingResult.ok, false)
  assert.equal(missingResult.errorCode, "ROOT_NOT_FOUND")
  const missingRoots = rootsStep(missingResult)
  assert.equal(missingRoots.ok, false)
  assert.equal(missingRoots.items[0]?.path, missing)
  assert.equal(missingRoots.items[0]?.ok, false)
  assert.equal(missingRoots.items[0]?.code, "missing")
  assert.equal(missingRoots.defaultRoot?.code, "missing")
  const notDirResult = await env.service.testDraft({
    machineId: id,
    roots: [{ path: env.workDir, access: "rw" }, { path: env.filePath, access: "rw" }],
    defaultRoot: env.workDir,
  })
  assert.equal(notDirResult.ok, false)
  assert.equal(notDirResult.errorCode, "ROOT_NOT_FOUND")
  const notDirRoots = rootsStep(notDirResult)
  assert.equal(notDirRoots.items[1]?.path, env.filePath)
  assert.equal(notDirRoots.items[1]?.ok, false)
  assert.equal(notDirRoots.items[1]?.code, "not_dir")
  const fileDefaultResult = await env.service.testDraft({
    machineId: id,
    roots: [{ path: env.workDir, access: "rw" }],
    defaultRoot: env.filePath,
  })
  assert.equal(fileDefaultResult.ok, false)
  assert.equal(fileDefaultResult.errorCode, "ROOT_NOT_FOUND")
  assert.equal(rootsStep(fileDefaultResult).defaultRoot?.ok, false)
  assert.equal(rootsStep(fileDefaultResult).defaultRoot?.code, "not_dir")
  await assert.rejects(
    () => env.service.testDraft({ machineId: id, defaultRoot: "/etc" }),
    (error: unknown) => {
      assert.equal((error as { status?: number }).status, 400)
      return true
    },
  )
  assert.deepEqual(machineSnapshot(env, id), before)
})

test("saved machine draft test uses draft roots and leaves stored machine, audit, known_hosts and secrets unchanged", async (t: TestContext) => {
  const fixture = skipWithoutSshd(t)
  if (fixture === undefined) return
  const { env, id } = await setupSavedDraft(fixture, t, "unchanged")
  const before = machineSnapshot(env, id)
  const result = await env.service.testDraft({
    machineId: id,
    roots: [{ path: env.readonlyDir, access: "ro" }],
    defaultRoot: env.readonlyDir,
  })
  assertDraftSuccess(result)
  const roots = rootsStep(result)
  assert.equal(roots.ok, true)
  assert.equal(roots.items.length, 1)
  assert.equal(roots.items[0]?.path, env.readonlyDir)
  assert.equal(roots.items[0]?.ok, true)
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
      roots: [{ path: "/tmp", access: "rw" }],
      defaultRoot: "/tmp",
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
